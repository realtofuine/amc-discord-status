import type { Store } from "./store.ts";

export const DISCORD_API = "https://discord.com/api/v10";
export const USER_AGENT = "DiscordBot (https://github.com/realtofuine/amc-discord-status, 1)";

export interface NotifyTargets {
	/** Direct message from the app's bot. The two must share a server. */
	discord?: { botToken: string; userId: string } | undefined;
	/** Plain-text POST. Works with ntfy topic URLs. */
	url?: string | undefined;
}

/** Sends one message per problem until it is resolved. */
export class Notifier {
	readonly #store: Store;
	readonly #targets: NotifyTargets;
	readonly #fetch: typeof fetch;

	constructor(store: Store, targets: NotifyTargets, fetcher: typeof fetch = fetch) {
		this.#store = store;
		this.#targets = targets;
		this.#fetch = fetcher;
	}

	/**
	 * Messages must not contain movie, order or account details. Returns false only if every
	 * configured target failed.
	 */
	async send(message: string): Promise<boolean> {
		const text = `AMC status: ${message}`;
		const { discord, url } = this.#targets;
		const results: boolean[] = [];
		if (discord) results.push(await this.#sendDiscord(discord.botToken, discord.userId, text));
		if (url) results.push((await this.#post("Alert", url, {}, text)) !== undefined);
		return results.length === 0 || results.includes(true);
	}

	async problem(key: string, message: string): Promise<void> {
		if (this.#store.isAlerted(key)) return;
		if (await this.send(message)) this.#store.setAlerted(key, true);
	}

	resolved(key: string): void {
		this.#store.setAlerted(key, false);
	}

	async #sendDiscord(botToken: string, userId: string, content: string): Promise<boolean> {
		const headers = {
			Authorization: `Bot ${botToken}`,
			"Content-Type": "application/json",
			"User-Agent": USER_AGENT,
		};
		const open = JSON.stringify({ recipient_id: userId });
		const channel = await this.#post(
			"Discord DM",
			`${DISCORD_API}/users/@me/channels`,
			headers,
			open,
		);
		if (typeof channel?.id !== "string") return false;
		const sent = await this.#post(
			"Discord DM",
			`${DISCORD_API}/channels/${channel.id}/messages`,
			headers,
			JSON.stringify({ content }),
		);
		return sent !== undefined;
	}

	/** The reply, or undefined if it failed. Never logs the URL: it may be a secret. */
	async #post(
		what: string,
		url: string,
		headers: Record<string, string>,
		body: string,
	): Promise<Record<string, unknown> | undefined> {
		try {
			const response = await this.#fetch(url, {
				method: "POST",
				headers,
				body,
				signal: AbortSignal.timeout(10_000),
			});
			const reply = (await response.json().catch(() => ({}))) as Record<string, unknown> | null;
			if (response.ok) return reply ?? {};
			console.error(`${what} could not be sent: HTTP ${response.status}${hint(reply?.code)}`);
		} catch {
			console.error(`${what} could not be sent: no connection.`);
		}
		return undefined;
	}
}

function hint(code: unknown): string {
	if (code === 50007 || code === 50278) {
		return ". The bot and you must share a server that allows direct messages.";
	}
	if (code === 0) return ". Check DISCORD_BOT_TOKEN.";
	return typeof code === "number" ? ` (Discord code ${code})` : "";
}
