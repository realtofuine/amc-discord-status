import { afterEach, expect, test, vi } from "vitest";
import { notifyTargets } from "../src/config.ts";
import { Notifier } from "../src/notify.ts";
import { Store } from "../src/store.ts";

afterEach(() => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

const discord = { botToken: "SECRET", userId: "123456789012345678" };

test("sends a Discord DM as the bot", async () => {
	const calls: [string, string | null, unknown][] = [];
	const notifier = new Notifier(new Store(":memory:"), { discord }, async (url, init) => {
		const auth = new Headers(init?.headers).get("authorization");
		calls.push([String(url), auth, JSON.parse(String(init?.body))]);
		return Response.json({ id: "42" });
	});
	expect(await notifier.send("Hello")).toBe(true);
	expect(calls).toEqual([
		[
			"https://discord.com/api/v10/users/@me/channels",
			"Bot SECRET",
			{ recipient_id: discord.userId },
		],
		[
			"https://discord.com/api/v10/channels/42/messages",
			"Bot SECRET",
			{ content: "AMC status: Hello" },
		],
	]);
});

test("a refused DM explains itself, is retried, and never logs the token", async () => {
	const errors = vi.spyOn(console, "error").mockImplementation(() => {});
	const store = new Store(":memory:");
	const notifier = new Notifier(store, { discord }, async () =>
		Response.json({ code: 50278 }, { status: 403 }),
	);
	await notifier.problem("mail", "Broken");
	expect(store.isAlerted("mail")).toBe(false);
	expect(String(errors.mock.calls)).toContain("share a server");
	expect(String(errors.mock.calls)).not.toContain("SECRET");
});

test("settings must be complete and use the numeric ID", () => {
	vi.stubEnv("DISCORD_BOT_TOKEN", "SECRET");
	vi.stubEnv("NOTIFY_DISCORD_USER_ID", "");
	expect(() => notifyTargets()).toThrow("both");
	vi.stubEnv("NOTIFY_DISCORD_USER_ID", "someone");
	expect(() => notifyTargets()).toThrow("numeric");
	vi.stubEnv("NOTIFY_DISCORD_USER_ID", discord.userId);
	expect(notifyTargets().discord).toEqual(discord);
});
