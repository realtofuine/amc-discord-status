import { beforeEach, expect, test } from "vitest";
import { App, healthProblem } from "../src/app.ts";
import { AuthorizationLost, DiscordError } from "../src/discord.ts";
import type { MailResult } from "../src/mail.ts";
import { Notifier } from "../src/notify.ts";
import { activeShowing, endOf } from "../src/schedule.ts";
import { type Status, Store } from "../src/store.ts";

const MIN = 60_000;
const NOTHING: MailResult = { unclear: 0, changed: 0, unlinked: 0 };
const POSTER = "https://image.tmdb.org/t/p/w500/a.jpg";
const START = Date.parse("2030-03-06T05:15:00Z"); // 11:15 PM in Chicago: crosses midnight.
const END = START + (30 + 120) * MIN;
const TOKENS = { accessToken: "a", refreshToken: "r", expiresAt: START * 2 };
const JO = "jo@example.com";
const SAM = "sam@example.com";
const ticket = (confirmation: string, title: string, start = START) => ({
	confirmation,
	orderNumber: null,
	title,
	start,
});

let store: Store;
let now: number;
let calls: string[];
let shown: Status[];
let alerts: string[];
/** By account. */
let discordErrors: Record<string, Error | undefined>;
let mail: () => Promise<MailResult>;
let app: App;

function newApp(startDelayMinutes = 0) {
	return new App({
		store,
		startDelayMinutes,
		now: () => now,
		log: () => {},
		discord: (id) => {
			const who = id === "jo" ? "" : `${id}: `;
			const act = (call: string, apply: () => void) => {
				const error = discordErrors[id];
				if (error) throw error;
				calls.push(who + call);
				apply();
			};
			return {
				keepLoginFresh: async () => {},
				setStatus: async (status) =>
					act(`set ${status.title}`, () => {
						shown.push(status);
						store.account(id).set("session", { token: "s", status, updatedAt: now });
					}),
				clearStatus: async () => act("clear", () => store.account(id).set("session", undefined)),
			};
		},
		notifier: new Notifier(store, { url: "https://alerts.test" }, async (_url, init) => {
			alerts.push(String(init?.body));
			return new Response();
		}),
		pollMail: () => mail(),
		lookUp: async () => ({ runtimeMinutes: 120, posterUrl: POSTER }),
	});
}

async function at(time: number) {
	now = time;
	await app.statusStep();
}

beforeEach(() => {
	store = new Store(":memory:");
	store.link(JO, { id: "jo", username: "jo" }, TOKENS);
	now = START - 60 * MIN;
	calls = [];
	shown = [];
	alerts = [];
	discordErrors = {};
	mail = async () => NOTHING;
	app = newApp();
});

test("shows from start to end across midnight, refreshing every 10 minutes", async () => {
	store.saveTickets([ticket("1", "Movie"), ticket("1", "Movie")], JO);
	await app.mailStep();
	expect(store.showings()).toHaveLength(1);
	for (let t = START - MIN; t <= END + 2 * MIN; t += MIN) await at(t);
	expect(calls[0]).toBe("set Movie");
	expect(calls.filter((c) => c === "set Movie")).toHaveLength(15);
	expect(calls.at(-1)).toBe("clear");
	expect(calls.filter((c) => c === "clear")).toHaveLength(1);
	expect(now - END).toBe(2 * MIN);
});

test("schedule boundaries, cancellation, overlap, fallback runtime and delayed start", () => {
	store.saveTickets([ticket("1", "First"), ticket("2", "Second", START + 60 * MIN)], JO);
	const all = store.showings();
	expect(activeShowing(all, START - 1)).toBeUndefined();
	expect(activeShowing(all, START)?.title).toBe("First");
	expect(activeShowing(all, START + 60 * MIN)?.title).toBe("Second");
	expect(activeShowing(all, START, 30)).toBeUndefined();
	expect(activeShowing(all, START + 30 * MIN, 30)?.title).toBe("First");
	expect(endOf({ start: START, runtimeMinutes: null })).toBe(START + 180 * MIN);
	expect(activeShowing(all, START + 240 * MIN)).toBeUndefined();
	store.setCancelled("2", true);
	expect(activeShowing(store.showings(), START + 60 * MIN)?.title).toBe("First");
});

test("cancelling during the movie clears it, and re-reading the email does not undo that", async () => {
	store.saveTickets([ticket("1", "Movie")], JO);
	await at(START);
	store.setCancelled("1", true);
	store.saveTickets([ticket("1", "Movie", START + MIN)], JO);
	await at(START + MIN);
	await at(START + 2 * MIN);
	expect(calls).toEqual(["set Movie", "clear"]);
});

test("a restart mid-movie resumes without a new status", async () => {
	store.saveTickets([ticket("1", "Movie")], JO);
	await at(START);
	app = newApp();
	await at(START + MIN);
	expect(calls).toEqual(["set Movie"]);
	await at(START + 10 * MIN);
	expect(calls).toEqual(["set Movie", "set Movie"]);
});

test("a test status expires by itself", async () => {
	store.account("jo").set("test_status", { title: "Test", until: now + 5 * MIN, posterUrl: null });
	await at(now);
	await at(now + 5 * MIN);
	expect(calls).toEqual(["set Test", "clear"]);
});

test("a changed time drops the old runtime", async () => {
	store.saveTickets([ticket("1", "Movie")], JO);
	await app.mailStep();
	expect(store.showings()[0]?.runtimeMinutes).toBe(120);
	store.saveTickets([ticket("1", "Movie", START + MIN)], JO);
	expect(store.showings()[0]).toMatchObject({ start: START + MIN, runtimeMinutes: null });
});

test("a mail outage does not stop the status, alerts once, and recovers", async () => {
	store.saveTickets([ticket("1", "Movie")], JO);
	mail = async () => {
		throw new Error("down");
	};
	for (let i = 0; i < 8; i++) {
		now += 31 * MIN;
		await app.mailStep();
	}
	expect(alerts).toHaveLength(1);
	await at(START);
	expect(calls).toEqual(["set Movie"]);
	mail = async () => NOTHING;
	now += 24 * 60 * MIN;
	await app.mailStep();
	expect(store.isAlerted("mail")).toBe(false);
});

test("a lost login alerts once, is unhealthy, and recovers after auth", async () => {
	discordErrors.jo = new AuthorizationLost("lost");
	const tokens = store.account("jo").get("tokens");
	await at(now);
	store.account("jo").set("tokens", undefined);
	await at(now + MIN);
	expect(alerts).toHaveLength(1);
	expect(healthProblem(store, now)).toContain("auth");
	store.account("jo").set("tokens", tokens);
	discordErrors = {};
	await at(now + MIN);
	expect(healthProblem(store, now)).toBeUndefined();
	expect(store.isAlerted("discord-login:jo")).toBe(false);
	expect(healthProblem(store, now + 4 * MIN)).toContain("main loop");
});

test("waits as long as Discord asks", async () => {
	store.saveTickets([ticket("1", "Movie")], JO);
	discordErrors.jo = new DiscordError("x", {
		status: 429,
		headers: new Headers({ "retry-after": "600" }),
		body: {},
	});
	await at(START);
	discordErrors = {};
	await at(START + 9 * MIN);
	expect(calls).toEqual([]);
	await at(START + 10 * MIN);
	expect(calls).toEqual(["set Movie"]);
});

test("unclear and changed bookings alert without details, and old showings are removed", async () => {
	mail = async () => ({ unclear: 1, changed: 1, unlinked: 1 });
	store.saveTickets([ticket("1", "Movie")], JO);
	await app.mailStep();
	expect(alerts).toEqual([
		"AMC status: A ticket was cancelled or moved because of an AMC email. Run list to check.",
		"AMC status: A ticket is for an email address with no Discord account. Run list, then auth or assign.",
		"AMC status: An AMC email was not clear, so nothing was changed. See the Parse-Failed folder.",
	]);
	mail = async () => NOTHING;
	now = END + 7 * 24 * 60 * MIN;
	await app.mailStep();
	expect(store.showings()).toHaveLength(1);
	now += MIN;
	await app.mailStep();
	expect(store.showings()).toHaveLength(0);
});

test("shows only title, end and poster, and corrects the end once the runtime is known", async () => {
	store.saveTickets([ticket("1", "Movie")], JO);
	await at(START);
	await app.mailStep();
	await at(START + MIN);
	await at(START + 2 * MIN);
	expect(shown).toEqual([
		{ title: "Movie", endsAt: START + 180 * MIN, posterUrl: null },
		{ title: "Movie", endsAt: END, posterUrl: POSTER },
	]);
});

test("two people see only their own movies, and one broken login does not affect the other", async () => {
	store.link(SAM, { id: "sam", username: "sam" }, TOKENS);
	store.saveTickets([ticket("1", "Jo's movie")], JO);
	store.saveTickets([ticket("2", "Sam's movie")], SAM);
	store.saveTickets([ticket("3", "Nobody's movie")], "stranger@example.com");
	discordErrors.jo = new AuthorizationLost("lost");
	await at(START);
	expect(calls).toEqual(["sam: set Sam's movie"]);
	expect(alerts).toEqual([
		"AMC status: A Discord login was lost. Run people to see whose, then auth.",
	]);
	discordErrors.jo = new Error("down");
	discordErrors.sam = undefined;
	await at(START + 10 * MIN);
	discordErrors = {};
	await at(START + 20 * MIN);
	expect(calls).toEqual([
		"sam: set Sam's movie",
		"sam: set Sam's movie",
		"set Jo's movie",
		"sam: set Sam's movie",
	]);
});

test("unlinking clears the status and deletes the login, even if Discord is down", async () => {
	store.link(SAM, { id: "sam", username: "sam" }, TOKENS);
	store.saveTickets([ticket("1", "Movie")], JO);
	store.saveTickets([ticket("2", "Movie")], SAM);
	await at(START);
	store.unlink(JO);
	store.unlink(SAM);
	discordErrors.sam = new Error("down");
	await at(START + MIN);
	expect(calls).toEqual(["set Movie", "sam: set Movie", "clear"]);
	expect(store.accounts()).toEqual([]);
	expect(store.account("sam").get("tokens")).toBeUndefined();
	await at(START + 2 * MIN);
	await at(START + 3 * MIN);
	expect(alerts).toEqual(["AMC status: No Discord account is linked. Run auth."]);
	expect(healthProblem(store, now)).toContain("linked");
});
