import { expect, test } from "vitest";
import { AuthorizationLost, Discord, DiscordError } from "../src/discord.ts";
import { Store } from "../src/store.ts";

const DAY = 86_400_000;
const STATUS = { title: "Movie", endsAt: 5000, posterUrl: null };
type Call = { path: string; auth: string; body: string };

function setup(
	replies: [number, object?][],
	expiresIn = 7 * DAY,
	clientSecret: string | undefined = "secret",
) {
	const store = new Store(":memory:").account("me");
	store.set("tokens", {
		accessToken: "a1",
		refreshToken: "r1",
		expiresAt: expiresIn,
	});
	const calls: Call[] = [];
	const waits: number[] = [];
	let time = 0;
	const discord = new Discord({
		clientId: "app",
		clientSecret,
		account: store,
		now: () => time,
		sleep: async (ms) => {
			waits.push(ms);
			time += ms;
		},
		log: () => {},
		fetch: async (url, init) => {
			calls.push({
				path: String(url).replace("https://discord.com/api/v10", ""),
				auth: new Headers(init?.headers).get("authorization") ?? "",
				body: String(init?.body ?? ""),
			});
			const next = replies.shift();
			if (!next) throw new Error("unexpected request");
			return new Response(next[1] ? JSON.stringify(next[1]) : null, {
				status: next[0],
			});
		},
	});
	return { store, calls, waits, discord };
}

const device = {
	device_code: "d",
	user_code: "U",
	verification_uri_complete: "https://discord.com/activate?user_code=U",
	expires_in: 300,
	interval: 5,
};
const granted = {
	access_token: "a2",
	refresh_token: "r2",
	expires_in: 604800,
	scope: "s",
};

test("device login waits for approval, slows down when asked, and saves tokens", async () => {
	const t = setup([
		[200, device],
		[400, { error: "authorization_pending" }],
		[400, { error: "slow_down" }],
		[200, granted],
	]);
	let url = "";
	await t.discord.login((shown) => {
		url = shown;
	});
	expect(url).toBe(device.verification_uri_complete);
	expect(t.waits).toEqual([5000, 5000, 10000]);
	expect(t.store.get("tokens")).toMatchObject({
		accessToken: "a2",
		refreshToken: "r2",
	});
	expect(t.calls[0]?.auth).toBe(`Basic ${btoa("app:secret")}`);
});

test("a declined login fails and keeps the old login", async () => {
	const t = setup([
		[200, device],
		[400, { error: "access_denied" }],
	]);
	await expect(t.discord.login(() => {})).rejects.toThrow("declined");
	expect(t.store.get("tokens")?.accessToken).toBe("a1");
});

test("status sends the required fields, then updates using the newest session token", async () => {
	const t = setup([
		[200, { token: "s1", activities: [{ type: 3, name: "Movie" }] }],
		[200, { token: "s2", activities: [] }],
		[200, { token: "s3", activities: [] }],
	]);
	await t.discord.setStatus(STATUS);
	await t.discord.setStatus(STATUS);
	await t.discord.setStatus(STATUS);
	const activity = {
		type: 3,
		name: "at AMC Theatres",
		details: "Movie",
		status_display_type: 2,
		application_id: "app",
		platform: "desktop",
		timestamps: { end: 5000 },
	};
	expect(JSON.parse(t.calls[0]?.body ?? "")).toEqual({
		activities: [activity],
	});
	expect(JSON.parse(t.calls[1]?.body ?? "")).toEqual({
		activities: [activity],
		token: "s1",
	});
	expect(JSON.parse(t.calls[2]?.body ?? "")).toMatchObject({ token: "s2" });
	expect(t.store.get("session")?.token).toBe("s3");
});

test("202 and 429 are waited out, not treated as success", async () => {
	const t = setup([
		[202, { retry_after: 4000 }],
		[202, { retry_after: 3 }],
		[429, { retry_after: 1.5 }],
		[200, { token: "s1" }],
	]);
	await t.discord.setStatus(STATUS);
	expect(t.waits).toEqual([4000, 3000, 1500]);
});

test("a rejected stored session is replaced once", async () => {
	const t = setup([[404], [200, { token: "new" }]]);
	t.store.set("session", { token: "old", status: STATUS, updatedAt: 0 });
	await t.discord.setStatus(STATUS);
	expect(t.calls[1]?.body).not.toContain("old");
	expect(t.store.get("session")?.token).toBe("new");
});

test("login is refreshed early and saved before the next call", async () => {
	const t = setup(
		[
			[200, granted],
			[200, { token: "s1" }],
		],
		DAY,
	);
	await t.discord.setStatus(STATUS);
	expect(t.calls[0]?.body).toContain("refresh_token=r1");
	expect(t.calls[1]?.auth).toBe("Bearer a2");
	expect(t.store.get("tokens")?.refreshToken).toBe("r2");
});

test("401 refreshes once, then reports authorization lost", async () => {
	const t = setup([[401], [200, granted], [401]]);
	await expect(t.discord.setStatus(STATUS)).rejects.toThrow(AuthorizationLost);
});

test("invalid_grant means log in again; a server error does not", async () => {
	const lost = setup([[400, { error: "invalid_grant" }]]);
	await expect(lost.discord.refresh()).rejects.toThrow(AuthorizationLost);
	expect(lost.store.get("tokens")).toBeUndefined();
	const down = setup([[503]]);
	await expect(down.discord.refresh()).rejects.not.toThrow(AuthorizationLost);
	expect(down.store.get("tokens")?.refreshToken).toBe("r1");
});

test("a refresh does not overwrite a newer login", () => {
	const { store } = setup([]);
	const old = store.get("tokens");
	if (!old) throw new Error("no tokens");
	store.set("tokens", { ...old, accessToken: "new-login" });
	expect(store.replaceTokens(old, { ...old, accessToken: "late" })).toBe(false);
	expect(store.get("tokens")?.accessToken).toBe("new-login");
});

test("clear forgets the session, including one that already expired", async () => {
	const t = setup([[204], [404]]);
	for (const token of ["s1", "s2"]) {
		t.store.set("session", { token, status: STATUS, updatedAt: 0 });
		await t.discord.clearStatus();
		expect(t.store.get("session")).toBeUndefined();
	}
	await t.discord.clearStatus();
	expect(t.calls).toHaveLength(2);
});

test("a session older than 20 minutes is not reused", async () => {
	const t = setup([[200, { token: "new" }]]);
	t.store.set("session", { token: "old", status: STATUS, updatedAt: -21 * 60_000 });
	await t.discord.setStatus(STATUS);
	expect(t.calls[0]?.body).not.toContain("old");
});

test("a long rate limit is left to the caller", async () => {
	const t = setup([[429, { retry_after: 600 }]]);
	const error = await t.discord.setStatus(STATUS).catch((e: unknown) => e);
	expect(error).toBeInstanceOf(DiscordError);
	expect((error as DiscordError).retryAfterMs).toBe(600_000);
	expect(t.waits).toEqual([]);
});

test("a failed early renewal does not block a login that still works", async () => {
	const t = setup([[503], [200, { token: "s1" }]], DAY);
	await t.discord.setStatus(STATUS);
	expect(t.calls[1]?.auth).toBe("Bearer a1");
});

test("a failed clear keeps the session so it can be retried", async () => {
	const t = setup([[500]]);
	t.store.set("session", { token: "s1", status: STATUS, updatedAt: 0 });
	await expect(t.discord.clearStatus()).rejects.toThrow("500");
	expect(t.store.get("session")?.token).toBe("s1");
});

test("without a secret, the client ID goes in the form and no Basic header is sent", async () => {
	const t = setup([[200, granted]], 7 * DAY, "");
	await t.discord.refresh();
	expect(t.calls[0]?.auth).toBe("");
	expect(t.calls[0]?.body).toContain("client_id=app");
});

test("the poster is included when there is one", async () => {
	const t = setup([[200, { token: "s1" }]]);
	await t.discord.setStatus({ ...STATUS, posterUrl: "https://image.tmdb.org/t/p/w500/a.jpg" });
	expect(JSON.parse(t.calls[0]?.body ?? "").activities[0].assets).toEqual({
		large_image: "https://image.tmdb.org/t/p/w500/a.jpg",
	});
});

test("reads who logged in", async () => {
	const t = setup([
		[200, { id: "42", username: "jo" }],
		[200, {}],
	]);
	expect(await t.discord.whoAmI()).toEqual({ id: "42", username: "jo" });
	await expect(t.discord.whoAmI()).rejects.toThrow("who logged in");
});
