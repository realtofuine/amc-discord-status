import { setTimeout as delay } from "node:timers/promises";
import type { Status, Store, Tokens } from "./store.ts";

const API = "https://discord.com/api/v10";
const SCOPES = "openid sdk.social_layer_presence";
const REFRESH_BEFORE_MS = 2 * 24 * 60 * 60 * 1000;
const SESSION_LIFETIME_MS = 20 * 60 * 1000;
const MAX_ATTEMPTS = 4;
const MAX_INLINE_WAIT_MS = 30_000;
const WATCHING = 3;
/** Reads "Watching at AMC Theatres" above the title. The chain only, never which theatre. */
const PLACE = "at AMC Theatres";
/** Makes the short status in member lists read "Watching <movie>", not the chain. */
const SHOW_DETAILS = 2;

/** Never carries tokens: only the status and Discord's own error text. */
export class DiscordError extends Error {
	readonly status: number;
	/** How long Discord asked us to wait, if it did. */
	readonly retryAfterMs: number | undefined;
	constructor(action: string, reply: Reply) {
		const { status, body } = reply;
		const detail = [body.error, body.error_description, body.code, body.message]
			.filter((part) => part !== undefined)
			.join(" ");
		super(`${action}: HTTP ${status}${detail ? ` (${detail})` : ""}`);
		this.status = status;
		this.retryAfterMs = status === 429 ? retryAfterMs(reply) : undefined;
	}
}

/** Someone has to log in again. */
export class AuthorizationLost extends Error {}

type Json = Record<string, unknown>;
interface Reply {
	status: number;
	headers: Headers;
	body: Json;
}

export interface Options {
	clientId: string;
	/** Omit only for a test app with Public Client turned on. */
	clientSecret?: string | undefined;
	/** One account's stored login and session. */
	account: ReturnType<Store["account"]>;
	fetch?: typeof fetch;
	sleep?: (ms: number) => Promise<unknown>;
	now?: () => number;
	log?: (message: string) => void;
}

export class Discord {
	readonly #o: Required<Omit<Options, "clientSecret">> & Pick<Options, "clientSecret">;

	constructor(options: Options) {
		this.#o = {
			fetch: globalThis.fetch,
			sleep: (ms) => delay(ms),
			now: Date.now,
			log: console.log,
			...options,
		};
	}

	// --- Login ---

	/** Device login: the account owner approves on any device, so no callback is needed. */
	async login(show: (url: string, minutes: number) => void): Promise<string> {
		const start = await this.#oauth("/oauth2/device/authorize", {
			scope: SCOPES,
		});
		if (start.status !== 200) throw new DiscordError("Starting login", start);

		const lifetime = Number(start.body.expires_in ?? 300);
		let interval = Number(start.body.interval ?? 5);
		const deadline = this.#o.now() + lifetime * 1000;
		show(
			String(
				start.body.verification_uri_complete ??
					`${start.body.verification_uri} (code: ${start.body.user_code})`,
			),
			Math.floor(lifetime / 60),
		);

		while (this.#o.now() < deadline) {
			await this.#o.sleep(interval * 1000);
			let reply: Reply;
			try {
				reply = await this.#oauth("/oauth2/token", {
					grant_type: "urn:ietf:params:oauth:grant-type:device_code",
					device_code: String(start.body.device_code),
				});
			} catch {
				continue; // A network blip must not waste the owner's approval.
			}
			if (reply.status === 200) {
				const tokens = this.#parseTokens(reply.body);
				this.#o.account.set("tokens", tokens);
				return String(reply.body.scope ?? "");
			}
			if (reply.status === 429) {
				await this.#o.sleep(retryAfterMs(reply));
				continue;
			}
			if (reply.status >= 500 || reply.body.error === "authorization_pending") continue;
			if (reply.body.error === "slow_down") {
				interval += 5;
				continue;
			}
			if (reply.body.error === "access_denied") throw new Error("Login was declined.");
			if (reply.body.error === "expired_token") break;
			throw new DiscordError("Finishing login", reply);
		}
		throw new Error("The login link expired. Run auth again for a new one.");
	}

	/** Renews early, so the login stays alive even when no movie is booked. */
	async keepLoginFresh(): Promise<void> {
		const remaining = this.#requireTokens().expiresAt - this.#o.now();
		if (remaining >= REFRESH_BEFORE_MS) return;
		try {
			await this.refresh();
		} catch (error) {
			if (error instanceof AuthorizationLost || remaining <= 0) throw error;
			this.#o.log(`Login renewal failed, will retry: ${(error as Error).message}`);
		}
	}

	/** Returns whether Discord changed the refresh token. */
	async refresh(): Promise<boolean> {
		const old = this.#requireTokens();
		const reply = await this.#oauth("/oauth2/token", {
			grant_type: "refresh_token",
			refresh_token: old.refreshToken,
		});
		if (reply.body.error === "invalid_grant") {
			// Another process may have refreshed or logged in first.
			if (this.#requireTokens().refreshToken !== old.refreshToken) return true;
			this.#o.account.replaceTokens(old, undefined);
			throw new AuthorizationLost("Discord no longer accepts this login. Run auth again.");
		}
		if (reply.status !== 200) throw new DiscordError("Refreshing login", reply);
		const next = this.#parseTokens(reply.body, old.refreshToken);
		this.#o.account.replaceTokens(old, next);
		return next.refreshToken !== old.refreshToken;
	}

	async whoAmI(): Promise<{ id: string; username: string }> {
		const reply = await this.#api("GET", "/users/@me");
		if (reply.status !== 200) throw new DiscordError("Reading account", reply);
		if (typeof reply.body.id !== "string") throw new Error("Discord did not say who logged in.");
		return { id: reply.body.id, username: String(reply.body.username) };
	}

	// --- Status ---

	/** Creates the session, or refreshes the stored one. */
	async setStatus(status: Status): Promise<void> {
		const payload = {
			activities: [
				{
					type: WATCHING,
					name: PLACE,
					details: Array.from(status.title).slice(0, 128).join(""),
					status_display_type: SHOW_DETAILS,
					application_id: this.#o.clientId,
					platform: "desktop",
					// Milliseconds. With only an end, Discord counts down the time left.
					timestamps: { end: status.endsAt },
					...(status.posterUrl ? { assets: { large_image: status.posterUrl } } : {}),
				},
			],
		};
		const stored = this.#o.account.get("session");
		const alive = stored && this.#o.now() - stored.updatedAt < SESSION_LIFETIME_MS;
		let reply = await this.#api("POST", "/users/@me/headless-sessions", {
			...payload,
			...(alive ? { token: stored.token } : {}),
		});
		if (alive && (reply.status === 400 || reply.status === 404)) {
			this.#o.log(`Stored session was rejected (HTTP ${reply.status}); creating a new one.`);
			this.#o.account.set("session", undefined);
			reply = await this.#api("POST", "/users/@me/headless-sessions", payload);
		}
		if (reply.status !== 200 && reply.status !== 201) {
			throw new DiscordError("Setting status", reply);
		}
		if (typeof reply.body.token !== "string") {
			throw new Error(`Setting status: HTTP ${reply.status}, but no session token was returned.`);
		}
		this.#o.account.set("session", {
			token: reply.body.token,
			status,
			updatedAt: this.#o.now(),
		});
	}

	/** Does nothing if no status is up. */
	async clearStatus(): Promise<void> {
		const stored = this.#o.account.get("session");
		if (!stored) return;
		const reply = await this.#api("POST", "/users/@me/headless-sessions/delete", {
			token: stored.token,
		});
		const gone = reply.status === 400 || reply.status === 404;
		if (!gone && (reply.status < 200 || reply.status > 299)) {
			throw new DiscordError("Clearing status", reply);
		}
		this.#o.account.set("session", undefined);
	}

	// --- Requests ---

	#requireTokens(): Tokens {
		const tokens = this.#o.account.get("tokens");
		if (!tokens) throw new AuthorizationLost("Not logged in. Run auth first.");
		return tokens;
	}

	#parseTokens(body: Json, previousRefreshToken?: string): Tokens {
		const refreshToken = body.refresh_token ?? previousRefreshToken;
		if (typeof body.access_token !== "string" || typeof refreshToken !== "string") {
			throw new Error("Discord's login reply had no usable tokens.");
		}
		return {
			accessToken: body.access_token,
			refreshToken,
			expiresAt: this.#o.now() + Number(body.expires_in ?? 604800) * 1000,
		};
	}

	#oauth(path: string, form: Record<string, string>): Promise<Reply> {
		const { clientId, clientSecret } = this.#o;
		if (!clientSecret) {
			const body = new URLSearchParams({ ...form, client_id: clientId });
			return this.#send(path, { method: "POST", body });
		}
		const credentials = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");
		return this.#send(path, {
			method: "POST",
			headers: { Authorization: `Basic ${credentials}` },
			body: new URLSearchParams(form),
		});
	}

	/** Authenticated call. Waits out 202 (app not cached yet) and 429, and refreshes once on 401. */
	async #api(method: string, path: string, body?: Json): Promise<Reply> {
		await this.keepLoginFresh();
		let refreshed = false;
		for (let attempt = 1; ; attempt++) {
			const reply = await this.#send(path, {
				method,
				headers: {
					Authorization: `Bearer ${this.#requireTokens().accessToken}`,
					...(body ? { "Content-Type": "application/json" } : {}),
				},
				...(body ? { body: JSON.stringify(body) } : {}),
			});
			if (reply.status === 401) {
				if (refreshed) {
					this.#o.account.replaceTokens(this.#requireTokens(), undefined);
					throw new AuthorizationLost("Discord rejected the login. Run auth again.");
				}
				await this.refresh();
				refreshed = true;
				continue;
			}
			if (reply.status !== 202 && reply.status !== 429) return reply;
			const wait = reply.status === 202 ? notCachedMs(reply) : retryAfterMs(reply);
			// A long wait is left to the caller, so the main loop keeps running.
			if (attempt >= MAX_ATTEMPTS || wait > MAX_INLINE_WAIT_MS) return reply;
			this.#o.log(`Discord asked us to wait (HTTP ${reply.status}); retrying in ${wait / 1000}s.`);
			await this.#o.sleep(wait);
		}
	}

	async #send(path: string, init: RequestInit): Promise<Reply> {
		const response = await this.#o.fetch(`${API}${path}`, {
			...init,
			signal: AbortSignal.timeout(20_000),
		});
		const text = await response.text();
		let body: unknown;
		try {
			body = JSON.parse(text);
		} catch {
			body = undefined;
		}
		return {
			status: response.status,
			headers: response.headers,
			body: typeof body === "object" && body !== null ? (body as Json) : {},
		};
	}
}

function retryAfterMs(reply: Reply): number {
	const seconds = Number(reply.body.retry_after ?? reply.headers.get("retry-after") ?? 5);
	return Math.ceil(Math.max(Number.isFinite(seconds) ? seconds : 5, 1) * 1000);
}

/** Existing clients disagree on whether a 202's retry_after is seconds or milliseconds. */
function notCachedMs(reply: Reply): number {
	const value = Number(reply.body.retry_after ?? 5);
	const ms = value > 100 ? value : value * 1000;
	return Math.min(Math.max(Number.isFinite(ms) ? ms : 5000, 1000), MAX_INLINE_WAIT_MS);
}
