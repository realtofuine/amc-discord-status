import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { Bot, bookingsReply } from "../src/bot.ts";
import type { Showing } from "../src/schedule.ts";

const NOW = Date.parse("2030-03-05T18:00:00Z");
const HOUR = 3_600_000;
const showing = (title: string, start: number, extra: Partial<Showing> = {}): Showing => ({
	confirmation: "0123456789",
	orderNumber: "1234567890",
	title,
	start,
	runtimeMinutes: 120,
	runtimeCheckedAt: null,
	posterUrl: null,
	email: "jo@example.com",
	account: "42",
	cancelled: false,
	...extra,
});

test("lists everyone's movies that have not ended, soonest first", () => {
	const reply = bookingsReply(
		[
			showing("Later", NOW + 48 * HOUR, { account: "43", posterUrl: "https://example.com/p.png" }),
			showing("Now", NOW - HOUR),
			showing("Over", NOW - 5 * HOUR),
			showing("Cancelled", NOW + HOUR, { cancelled: true }),
			showing("Stranger's *film*", NOW + 72 * HOUR, { account: null }),
		],
		NOW,
	);
	const t = (ms: number) => ms / 1000;
	expect(reply.content).toBe("**3 upcoming movies**");
	expect(reply.embeds?.map((e) => e.title)).toEqual(["Now", "Later", "Stranger's \\*film\\*"]);
	expect(reply.embeds?.[0]?.description).toContain("Playing now");
	expect(reply.embeds?.[1]).toMatchObject({
		description: [
			`🗓️ <t:${t(NOW + 48 * HOUR)}:F>`,
			`⏳ <t:${t(NOW + 48 * HOUR)}:R>`,
			`🏁 Ends about <t:${t(NOW + 50.5 * HOUR)}:t>`,
			"👤 <@43>",
		].join("\n"),
		thumbnail: { url: "https://example.com/p.png" },
	});
	expect(JSON.stringify(reply)).not.toMatch(/example\.com"|0123456789|1234567890|jo@/);
});

test("says when nothing is booked, and stays within Discord's limit", () => {
	expect(bookingsReply([], NOW)).toEqual({ content: "No upcoming movies are booked." });
	const many = Array.from({ length: 12 }, (_, i) => showing("x".repeat(300), NOW + (i + 1) * HOUR));
	const reply = bookingsReply(many, NOW);
	expect(reply.embeds).toHaveLength(10);
	expect(reply.content).toContain("12 upcoming movies** (showing the next 10)");
	expect(reply.embeds?.[0]?.title).toHaveLength(100);
});

class Socket extends EventTarget {
	readyState = 1;
	sent: { op: number; d: Record<string, unknown> }[] = [];
	closed: number | undefined;
	readonly url: string;
	constructor(url: string) {
		super();
		this.url = url;
	}
	send(text: string) {
		this.sent.push(JSON.parse(text));
	}
	close(code: number) {
		this.closed = code;
		this.readyState = 3;
	}
	receive(op: number, d: unknown = null, extra: object = {}) {
		this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ op, d, ...extra }) }));
	}
	drop(code: number) {
		this.dispatchEvent(Object.assign(new Event("close"), { code }));
	}
}

let sockets: Socket[];
let posts: [string, Record<string, unknown>][];
let logs: string[];
let stop: AbortController;
let running: Promise<void>;
const latest = () => sockets.at(-1) as Socket;
const settle = () => vi.advanceTimersByTimeAsync(0);
const ready = { session_id: "s1", resume_gateway_url: "wss://resume", application: { id: "7" } };
const ask = (userId: string, extra: object = {}) => ({
	id: "9",
	token: "TOKEN",
	type: 2,
	data: { name: "bookings" },
	member: { user: { id: userId } },
	...extra,
});

beforeEach(async () => {
	vi.useFakeTimers();
	sockets = [];
	posts = [];
	logs = [];
	stop = new AbortController();
	const bot = new Bot({
		token: "SECRET",
		isAllowed: (id) => id === "42",
		bookings: () => ({ content: "Movies" }),
		connect: (url) => {
			sockets.push(new Socket(url));
			return latest() as unknown as WebSocket;
		},
		fetch: async (url, init) => {
			posts.push([String(url), JSON.parse(String(init?.body))]);
			return new Response(null, { status: 204 });
		},
		sleep: async () => {},
		log: (message) => logs.push(message),
	});
	running = bot.run(stop.signal);
	latest().receive(10, { heartbeat_interval: 1000 });
	latest().receive(0, ready, { s: 1, t: "READY" });
	await settle();
});

afterEach(async () => {
	stop.abort();
	await running;
	vi.useRealTimers();
});

test("logs in without asking to read messages, and adds the command", () => {
	expect(latest().url).toBe("wss://gateway.discord.gg/?v=10&encoding=json");
	expect(latest().sent[0]).toMatchObject({ op: 2, d: { token: "SECRET", intents: 0 } });
	expect(posts).toMatchObject([
		["https://discord.com/api/v10/applications/7/commands", { name: "bookings" }],
	]);
});

test("answers linked people only, privately, in servers and direct messages", async () => {
	posts = [];
	latest().receive(0, ask("42"), { s: 2, t: "INTERACTION_CREATE" });
	latest().receive(0, ask("1", { member: undefined, user: { id: "42" } }), {
		s: 3,
		t: "INTERACTION_CREATE",
	});
	latest().receive(0, ask("666"), { s: 4, t: "INTERACTION_CREATE" });
	latest().receive(0, ask("42", { data: { name: "other" } }), { s: 5, t: "INTERACTION_CREATE" });
	await settle();
	expect(posts.map(([url]) => url)).toEqual(
		Array(3).fill("https://discord.com/api/v10/interactions/9/TOKEN/callback"),
	);
	expect(posts.map(([, body]) => body)).toMatchObject([
		{ type: 4, data: { content: "Movies", flags: 64 } },
		{ type: 4, data: { content: "Movies", flags: 64 } },
		{ type: 4, data: { content: expect.stringContaining("Only people"), flags: 64 } },
	]);
});

test("resumes after a drop, and starts over when the session is gone", async () => {
	latest().drop(1006);
	await settle();
	expect(latest().url).toBe("wss://resume/?v=10&encoding=json");
	latest().receive(10, { heartbeat_interval: 1000 });
	expect(latest().sent[0]).toMatchObject({ op: 6, d: { session_id: "s1", seq: 1 } });

	latest().receive(9, false);
	await settle();
	expect(sockets).toHaveLength(3);
	latest().receive(10, { heartbeat_interval: 1000 });
	expect(latest().sent[0]).toMatchObject({ op: 2 });
});

test("stops trying to resume when that keeps failing", async () => {
	for (let i = 0; i < 3; i++) {
		latest().drop(1006);
		await settle();
	}
	expect(sockets.map((s) => new URL(s.url).host)).toEqual([
		"gateway.discord.gg",
		"resume",
		"resume",
		"gateway.discord.gg",
	]);
});

test("sends heartbeats, and replaces a connection that stops answering", async () => {
	const first = latest();
	await vi.advanceTimersByTimeAsync(1000);
	expect(first.sent.filter(({ op }) => op === 1)).toEqual([{ op: 1, d: 1 }]);
	first.receive(11);
	await vi.advanceTimersByTimeAsync(1000);
	expect(first.sent.filter(({ op }) => op === 1)).toHaveLength(2);
	expect(sockets).toHaveLength(1);
	await vi.advanceTimersByTimeAsync(1000);
	expect(first.closed).toBe(4000);
	expect(sockets).toHaveLength(2);
});

test("gives up on a refused token without showing it", async () => {
	latest().drop(4004);
	await running;
	expect(sockets).toHaveLength(1);
	expect(logs.join()).toContain("DISCORD_BOT_TOKEN");
	expect(logs.join()).not.toContain("SECRET");
});
