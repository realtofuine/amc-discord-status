#!/usr/bin/env node
import { setTimeout as delay } from "node:timers/promises";
import { DateTime } from "luxon";
import { App, healthProblem } from "./app.ts";
import { Bot, bookingsReply } from "./bot.ts";
import { notifyTargets, optional, required, startDelayMinutes, theatreZone } from "./config.ts";
import { Discord } from "./discord.ts";
import { isEmail } from "./email.ts";
import { pollMail } from "./mail.ts";
import { Notifier } from "./notify.ts";
import { activeShowing, endOf } from "./schedule.ts";
import { type Account, Store } from "./store.ts";
import { Tmdb } from "./tmdb.ts";

const HELP = `Commands
  run                             Watch the mailbox and update Discord (default)
  auth <email>                    Link the Discord account for an AMC email address
  unlink <email>                  Stop showing that address's tickets
  people                          Show who is linked
  list                            Show stored tickets
  assign <confirmation> <email>   Move a ticket to another person
  cancel <confirmation>           Never show this ticket
  restore <confirmation>          Undo a cancellation
  clear [email]                   Clear the status and skip the current movie
  test-status [email] <title>     Show a test status for 5 minutes
  test-notify                     Send yourself a test alert
  health                          Check the main loop and the Discord logins

The email is only needed when several Discord accounts are linked, except in auth, unlink and assign.`;

/** `run` is the only process that updates Discord; other commands leave it instructions. */
const SOON = "Takes effect within about a minute while the app is running.";

function discordClient(account: ReturnType<Store["account"]>, signal?: AbortSignal): Discord {
	const { DISCORD_CLIENT_ID: clientId } = required("DISCORD_CLIENT_ID");
	const clientSecret =
		optional("DISCORD_PUBLIC_CLIENT") === "1"
			? undefined
			: required("DISCORD_CLIENT_SECRET").DISCORD_CLIENT_SECRET;
	return new Discord({
		clientId,
		clientSecret,
		account,
		sleep: (ms) => delay(ms, undefined, signal ? { signal } : {}),
	});
}

function requireEmail(address: string | undefined, usage: string): string {
	if (!address || !isEmail(address)) throw new Error(`Usage: ${usage}`);
	return address;
}

/** The account for an address, or the only one if no address is given. */
function pickAccount(store: Store, address: string | undefined): Account {
	const linked = store.accounts().filter((account) => account.emails.length > 0);
	if (linked.length === 0) throw new Error("No Discord account is linked. Run auth.");
	if (address) {
		const id = store.linkedAccount(address);
		const found = linked.find((account) => account.id === id);
		if (!found) throw new Error("That address is not linked. Run people to see who is.");
		return found;
	}
	const [only, another] = linked;
	if (!only || another) throw new Error("Several accounts are linked, so add an email address.");
	return only;
}

async function every(ms: number, signal: AbortSignal, step: () => Promise<void>): Promise<void> {
	while (!signal.aborted) {
		await step();
		await delay(ms, undefined, { signal }).catch(() => {});
	}
}

async function run(store: Store): Promise<void> {
	const stop = new AbortController();
	for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => stop.abort());

	const env = required("IMAP_USER", "IMAP_PASSWORD", "TMDB_API_KEY");
	const zone = theatreZone();
	const tmdb = new Tmdb(env.TMDB_API_KEY);
	discordClient(store.account("")); // Reports missing settings at once.
	const targets = notifyTargets();
	const bot =
		targets.discord &&
		new Bot({
			token: targets.discord.botToken,
			isAllowed: (id) =>
				id === targets.discord?.userId ||
				store.accounts().some((account) => account.id === id && account.emails.length > 0),
			bookings: () => bookingsReply(store.showings(), Date.now()),
		});
	const app = new App({
		store,
		discord: (id) => discordClient(store.account(id), stop.signal),
		notifier: new Notifier(store, targets),
		lookUp: (title, start) => tmdb.lookUp(title, start),
		startDelayMinutes: startDelayMinutes(),
		pollMail: () =>
			pollMail({
				host: optional("IMAP_HOST") ?? "imap.gmail.com",
				user: env.IMAP_USER,
				password: env.IMAP_PASSWORD,
				zone,
				isLinked: (address) => store.linkedAccount(address) !== undefined,
				save: (tickets, email) => store.saveTickets(tickets, email),
				showings: () => store.showings(),
				isChangeApplied: (id) => store.isChangeApplied(id),
				applyChange: (id, action) => store.applyChange(id, action, Date.now()),
			}),
	});
	console.log("Started.");
	await Promise.all([
		every(60_000, stop.signal, () => app.statusStep()),
		every(5 * 60_000, stop.signal, () => app.mailStep()),
		bot?.run(stop.signal),
	]);
	// The status is left up on purpose: a restart resumes it, and otherwise it soon expires.
	console.log("Stopped.");
}

function people(store: Store): void {
	const accounts = store.accounts().filter((account) => account.emails.length > 0);
	if (accounts.length === 0) console.log("Nobody is linked. Run auth.");
	for (const { id, username, emails } of accounts) {
		const state = store.account(id).get("tokens") ? "linked" : "LOGIN LOST, run auth again";
		console.log(`${username}  ${emails.join(", ")}  (${state})`);
	}
}

function list(store: Store): void {
	const showings = store.showings();
	const names = new Map(store.accounts().map((account) => [account.id, account.username]));
	if (showings.length === 0) console.log("No tickets stored.");
	const local = (ms: number) => DateTime.fromMillis(ms, { zone: theatreZone() });
	for (const s of showings) {
		const notes = [
			s.runtimeMinutes === null ? "runtime unknown, assuming 150 min" : `${s.runtimeMinutes} min`,
			...(s.cancelled ? ["cancelled"] : []),
		].join(", ");
		const who =
			names.get(s.account ?? "") ?? `NOT SHOWN: ${s.email ?? "unknown email"} is not linked`;
		const start = local(s.start).toFormat("ccc d LLL yyyy h:mm a");
		const end = local(endOf(s)).toFormat("h:mm a ZZZZ");
		console.log(`${s.confirmation}  ${start} to ${end}  ${s.title}  (${notes})  ${who}`);
	}
}

async function main([command = "run", ...args]: string[]): Promise<void> {
	if (["help", "--help", "-h"].includes(command)) {
		console.log(HELP);
		return;
	}
	const known = [
		"run",
		"auth",
		"unlink",
		"people",
		"assign",
		"list",
		"cancel",
		"restore",
		"clear",
		"test-status",
		"test-notify",
		"health",
	];
	if (!known.includes(command)) throw new Error(`Unknown command: ${command}\n\n${HELP}`);

	const store = new Store(optional("DB_PATH") ?? "data/state.db");
	try {
		if (command === "run") {
			await run(store);
		} else if (command === "auth") {
			const email = requireEmail(args[0], "auth <email address that AMC writes to>");
			// Nothing is stored until we know who approved, so a failure keeps the old login.
			const login = new Store(":memory:").account("new");
			const discord = discordClient(login);
			await discord.login((url, minutes) => {
				console.log(`The account owner should open this within ${minutes} minutes and approve:\n`);
				console.log(`  ${url}\n\nWaiting...`);
			});
			const account = await discord.whoAmI();
			const tokens = login.get("tokens");
			if (!tokens) throw new Error("Discord did not return a login.");
			store.link(email, account, tokens);
			console.log(`Linked ${email} to Discord account ${account.username}.`);
		} else if (command === "unlink") {
			const email = requireEmail(args[0], "unlink <email>");
			if (!store.unlink(email)) throw new Error("That address is not linked.");
			console.log(`Unlinked. ${SOON}`);
		} else if (command === "people") {
			people(store);
		} else if (command === "assign") {
			const usage = "assign <confirmation> <email>";
			const email = requireEmail(args[1], usage);
			if (!store.assign(args[0] ?? "", email)) {
				throw new Error("No ticket has that confirmation number.");
			}
			const linked = store.linkedAccount(email) !== undefined;
			console.log(
				linked ? `Assigned. ${SOON}` : "Assigned, but that address is not linked. Run auth.",
			);
		} else if (command === "list") {
			list(store);
		} else if (command === "cancel" || command === "restore") {
			const [confirmation] = args;
			if (!confirmation) throw new Error(`Usage: ${command} <confirmation>. See list for numbers.`);
			if (!store.setCancelled(confirmation, command === "cancel"))
				throw new Error("No ticket has that confirmation number.");
			console.log(`${command === "cancel" ? "Cancelled" : "Restored"}. ${SOON}`);
		} else if (command === "clear") {
			const { id } = pickAccount(store, args[0]);
			store.account(id).set("test_status", undefined);
			for (;;) {
				const own = store.showings().filter((showing) => showing.account === id);
				const showing = activeShowing(own, Date.now());
				if (!showing) break;
				store.setCancelled(showing.confirmation, true);
			}
			console.log(`Clearing. ${SOON}`);
		} else if (command === "test-status") {
			const email = args[0] && isEmail(args[0]) ? args.shift() : undefined;
			const title = args.join(" ").trim();
			if (!title) throw new Error("Usage: test-status [email] <title>");
			const { id } = pickAccount(store, email);
			// Uses the real poster when TMDB is configured and knows the title.
			const key = optional("TMDB_API_KEY");
			const movie = key
				? await new Tmdb(key).lookUp(title, Date.now()).catch((error: Error) => {
						console.error(`No poster: ${error.message}`);
						return null;
					})
				: null;
			store.account(id).set("test_status", {
				title,
				until: Date.now() + 5 * 60_000,
				posterUrl: movie?.posterUrl ?? null,
			});
			console.log(`Test status requested for 5 minutes. ${SOON}`);
		} else if (command === "test-notify") {
			const targets = notifyTargets();
			if (!targets.discord && !targets.url) throw new Error("No alerts are set up in .env.");
			if (!(await new Notifier(store, targets).send("This is a test alert."))) {
				throw new Error("The test alert was not sent.");
			}
			console.log("Test alert sent.");
		} else {
			const problem = healthProblem(store, Date.now());
			if (problem) throw new Error(problem);
			console.log("Healthy.");
		}
	} finally {
		store.close();
	}
}

main(process.argv.slice(2)).catch((error: unknown) => {
	console.error(error instanceof Error ? error.message : String(error));
	process.exitCode = 1;
});
