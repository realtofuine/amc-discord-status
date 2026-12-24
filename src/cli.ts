#!/usr/bin/env node
import { setTimeout as delay } from "node:timers/promises";
import { DateTime } from "luxon";
import { App, healthProblem } from "./app.ts";
import {
	allowedForwarders,
	notifyTargets,
	optional,
	required,
	startDelayMinutes,
	theatreZone,
} from "./config.ts";
import { Discord } from "./discord.ts";
import { pollMail } from "./mail.ts";
import { Notifier } from "./notify.ts";
import { activeShowing, endOf } from "./schedule.ts";
import { Store } from "./store.ts";
import { Tmdb } from "./tmdb.ts";

const HELP = `Commands
  run                     Watch the mailbox and update Discord (default)
  auth                    Link a Discord account
  list                    Show stored tickets
  cancel <confirmation>   Never show this ticket
  restore <confirmation>  Undo a cancellation
  clear                   Clear the status and skip the current movie
  test-status <title>     Show a test status for 5 minutes
  test-notify             Send yourself a test alert
  health                  Check the main loop and the Discord login`;

/** `run` is the only process that updates Discord; other commands leave it instructions. */
const SOON = "Takes effect within about a minute while the app is running.";

function discordClient(store: Store, signal?: AbortSignal): Discord {
	const { DISCORD_CLIENT_ID: clientId } = required("DISCORD_CLIENT_ID");
	const clientSecret =
		optional("DISCORD_PUBLIC_CLIENT") === "1"
			? undefined
			: required("DISCORD_CLIENT_SECRET").DISCORD_CLIENT_SECRET;
	return new Discord({
		clientId,
		clientSecret,
		store,
		sleep: (ms) => delay(ms, undefined, signal ? { signal } : {}),
	});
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
	const forwarders = allowedForwarders();
	const tmdb = new Tmdb(env.TMDB_API_KEY);
	const app = new App({
		store,
		discord: discordClient(store, stop.signal),
		notifier: new Notifier(store, notifyTargets()),
		lookUp: (title, start) => tmdb.lookUp(title, start),
		startDelayMinutes: startDelayMinutes(),
		pollMail: () =>
			pollMail({
				host: optional("IMAP_HOST") ?? "imap.gmail.com",
				user: env.IMAP_USER,
				password: env.IMAP_PASSWORD,
				zone,
				forwarders,
				save: (tickets) => store.saveTickets(tickets),
				showings: () => store.showings(),
				isChangeApplied: (id) => store.isChangeApplied(id),
				applyChange: (id, action) => store.applyChange(id, action, Date.now()),
			}),
	});
	console.log("Started.");
	await Promise.all([
		every(60_000, stop.signal, () => app.statusStep()),
		every(5 * 60_000, stop.signal, () => app.mailStep()),
	]);
	// The status is left up on purpose: a restart resumes it, and otherwise it soon expires.
	console.log("Stopped.");
}

function list(store: Store): void {
	const showings = store.showings();
	if (showings.length === 0) console.log("No tickets stored.");
	const local = (ms: number) => DateTime.fromMillis(ms, { zone: theatreZone() });
	for (const s of showings) {
		const notes = [
			s.runtimeMinutes === null ? "runtime unknown, assuming 150 min" : `${s.runtimeMinutes} min`,
			...(s.cancelled ? ["cancelled"] : []),
		].join(", ");
		const start = local(s.start).toFormat("ccc d LLL yyyy h:mm a");
		const end = local(endOf(s)).toFormat("h:mm a ZZZZ");
		console.log(`${s.confirmation}  ${start} to ${end}  ${s.title}  (${notes})`);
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
			const discord = discordClient(store);
			await discord.login((url, minutes) => {
				console.log(`The account owner should open this within ${minutes} minutes and approve:\n`);
				console.log(`  ${url}\n\nWaiting...`);
			});
			console.log(`Linked Discord account: ${await discord.username()}`);
		} else if (command === "list") {
			list(store);
		} else if (command === "cancel" || command === "restore") {
			const [confirmation] = args;
			if (!confirmation) throw new Error(`Usage: ${command} <confirmation>. See list for numbers.`);
			if (!store.setCancelled(confirmation, command === "cancel"))
				throw new Error("No ticket has that confirmation number.");
			console.log(`${command === "cancel" ? "Cancelled" : "Restored"}. ${SOON}`);
		} else if (command === "clear") {
			store.set("test_status", undefined);
			for (;;) {
				const showing = activeShowing(store.showings(), Date.now());
				if (!showing) break;
				store.setCancelled(showing.confirmation, true);
			}
			console.log(`Clearing. ${SOON}`);
		} else if (command === "test-status") {
			const title = args.join(" ").trim();
			if (!title) throw new Error("Usage: test-status <title>");
			// Uses the real poster when TMDB is configured and knows the title.
			const key = optional("TMDB_API_KEY");
			const movie = key
				? await new Tmdb(key).lookUp(title, Date.now()).catch((error: Error) => {
						console.error(`No poster: ${error.message}`);
						return null;
					})
				: null;
			store.set("test_status", {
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
