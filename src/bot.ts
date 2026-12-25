import { setTimeout as delay } from "node:timers/promises";
import { DISCORD_API, USER_AGENT } from "./notify.ts";
import { endOf, type Showing } from "./schedule.ts";

const GATEWAY = "wss://gateway.discord.gg";
const HELLO_TIMEOUT_MS = 30_000;
const MAX_WAIT_MS = 5 * 60_000;
/** Closing with 1000 would end the session, so it could not be resumed. */
const KEEP_SESSION = 4000;
/** Wrong token or settings: trying again cannot help. */
const FATAL = new Set([4004, 4010, 4011, 4012, 4013, 4014]);
const SESSION_LOST = new Set([1000, 1001, 4007, 4009]);
const ONLY_YOU = 64;
const MAX_EMBEDS = 10;
const RED = 0xe01a22;

const COMMAND = {
	name: "bookings",
	description: "Show everyone's upcoming AMC movies",
	type: 1,
	integration_types: [0],
	contexts: [0, 1], // Servers, and direct messages with the bot.
};

export interface Reply {
	content?: string;
	embeds?: {
		title: string;
		description: string;
		color: number;
		thumbnail?: { url: string };
	}[];
}

const escapeMarkdown = (text: string) => text.replace(/[\\*_~`|>[\]()#]/g, "\\$&");

/**
 * Everyone's movies that have not ended. Never says which theatre, or anyone's email address.
 * Discord shows <t:...> in each reader's own time zone, and <@...> in an embed pings nobody.
 */
export function bookingsReply(showings: readonly Showing[], now: number): Reply {
	const upcoming = showings
		.filter((s) => !s.cancelled && endOf(s) > now)
		.sort((a, b) => a.start - b.start);
	if (upcoming.length === 0) return { content: "No upcoming movies are booked." };

	const seconds = (ms: number) => Math.floor(ms / 1000);
	const more = upcoming.length - MAX_EMBEDS;
	const count = `**${upcoming.length} upcoming ${upcoming.length === 1 ? "movie" : "movies"}**`;
	return {
		content: more > 0 ? `${count} (showing the next ${MAX_EMBEDS})` : count,
		embeds: upcoming.slice(0, MAX_EMBEDS).map((s) => ({
			title: escapeMarkdown(s.title.slice(0, 100)),
			description: [
				`🗓️ <t:${seconds(s.start)}:F>`,
				s.start <= now ? "🍿 **Playing now**" : `⏳ <t:${seconds(s.start)}:R>`,
				`🏁 Ends about <t:${seconds(endOf(s))}:t>`,
				`👤 ${s.account ? `<@${s.account}>` : "Not linked to anyone"}`,
			].join("\n"),
			color: RED,
			...(s.posterUrl ? { thumbnail: { url: s.posterUrl } } : {}),
		})),
	};
}

export interface BotOptions {
	token: string;
	/** Discord user IDs that may use the command. */
	isAllowed: (userId: string) => boolean;
	bookings: () => Reply;
	fetch?: typeof fetch;
	connect?: (url: string) => WebSocket;
	sleep?: (ms: number, signal: AbortSignal) => Promise<unknown>;
	log?: (message: string) => void;
}

interface Interaction {
	id: string;
	token: string;
	type: number;
	data?: { name?: string };
	user?: { id: string };
	member?: { user?: { id: string } };
}

/** Answers slash commands. Discord sends them over an outgoing connection, so no port is opened. */
export class Bot {
	readonly #o: Required<BotOptions>;
	#session: { id: string; url: string } | undefined;
	#sequence: number | null = null;
	#failures = 0;

	constructor(options: BotOptions) {
		this.#o = {
			fetch: globalThis.fetch,
			connect: (url) => new WebSocket(url),
			sleep: (ms, signal) => delay(ms, undefined, { signal }).catch(() => {}),
			log: console.log,
			...options,
		};
	}

	/** Stays connected until told to stop. Never throws, so it cannot take the status down. */
	async run(signal: AbortSignal): Promise<void> {
		while (!signal.aborted) {
			const code = await this.#connection(signal);
			if (signal.aborted) return;
			if (FATAL.has(code)) {
				this.#o.log(`ERROR: Discord refused the bot (${code}). Check DISCORD_BOT_TOKEN.`);
				return;
			}
			this.#failures++;
			// After a few failures the address to resume at may itself be the problem.
			if (SESSION_LOST.has(code) || this.#failures >= 3) this.#session = undefined;
			if (this.#failures === 5) this.#o.log("The bot cannot reach Discord, still trying.");
			// Discord asks for a random wait of 1 to 5 seconds before starting a new session.
			const wait = Math.min(1000 * 2 ** (this.#failures - 1), MAX_WAIT_MS);
			await this.#o.sleep(wait + Math.random() * 4000, signal);
		}
	}

	/** Resolves with the close code once the connection has ended. */
	#connection(signal: AbortSignal): Promise<number> {
		const { promise, resolve } = Promise.withResolvers<number>();
		let socket: WebSocket;
		try {
			socket = this.#o.connect(`${this.#session?.url ?? GATEWAY}/?v=10&encoding=json`);
		} catch {
			this.#session = undefined;
			return Promise.resolve(KEEP_SESSION);
		}
		let acknowledged = true;
		let beat: NodeJS.Timeout | undefined;
		let done = false;

		const finish = (code: number) => {
			if (done) return;
			done = true;
			clearTimeout(beat);
			clearTimeout(noHello);
			signal.removeEventListener("abort", stop);
			resolve(code);
		};
		// Does not wait for the other side: a dead connection would never answer.
		const close = (code: number) => {
			finish(code);
			try {
				socket.close(code);
			} catch {}
		};
		const stop = () => close(1000);
		const send = (op: number, d: unknown) => {
			if (socket.readyState === 1) socket.send(JSON.stringify({ op, d }));
		};
		const heartbeat = (interval: number, wait: number) => {
			beat = setTimeout(() => {
				if (!acknowledged) return close(KEEP_SESSION);
				acknowledged = false;
				send(1, this.#sequence);
				heartbeat(interval, interval);
			}, wait);
		};
		const noHello = setTimeout(() => {
			this.#session = undefined;
			close(KEEP_SESSION);
		}, HELLO_TIMEOUT_MS);

		signal.addEventListener("abort", stop);
		socket.addEventListener("close", (event) => finish(event.code));
		socket.addEventListener("error", () => finish(KEEP_SESSION));
		socket.addEventListener("message", (event) => {
			if (done) return;
			const { op, d, s, t } = JSON.parse(String(event.data));
			if (typeof s === "number") this.#sequence = s;
			if (op === 10) {
				clearTimeout(noHello);
				heartbeat(d.heartbeat_interval, d.heartbeat_interval * Math.random());
				if (this.#session) {
					const { id } = this.#session;
					send(6, { token: this.#o.token, session_id: id, seq: this.#sequence });
				} else {
					this.#sequence = null;
					const name = "amc-discord-status";
					const properties = { os: "linux", browser: name, device: name };
					// Commands arrive without asking for any intent, so it cannot read messages.
					send(2, { token: this.#o.token, intents: 0, properties });
				}
			} else if (op === 1) {
				send(1, this.#sequence);
			} else if (op === 11) {
				acknowledged = true;
			} else if (op === 7) {
				close(KEEP_SESSION);
			} else if (op === 9) {
				if (!d) this.#session = undefined;
				close(KEEP_SESSION);
			} else if (op === 0) {
				if (t === "READY") {
					this.#session = { id: d.session_id, url: d.resume_gateway_url };
					this.#failures = 0;
					void this.#register(String(d.application.id));
				} else if (t === "RESUMED") {
					this.#failures = 0;
				} else if (t === "INTERACTION_CREATE") {
					void this.#answer(d);
				}
			}
		});
		return promise;
	}

	async #register(applicationId: string): Promise<void> {
		// Adds or updates this one command and leaves any others alone.
		const ok = await this.#post("The command", `/applications/${applicationId}/commands`, COMMAND);
		if (ok) this.#o.log("The bot is ready for /bookings.");
	}

	async #answer(interaction: Interaction): Promise<void> {
		if (interaction.type !== 2 || interaction.data?.name !== COMMAND.name) return;
		const userId = interaction.member?.user?.id ?? interaction.user?.id ?? "";
		let reply: Reply;
		try {
			reply = this.#o.isAllowed(userId)
				? this.#o.bookings()
				: { content: "Only people whose AMC tickets are linked here can see the bookings." };
		} catch (error) {
			this.#o.log(`The bookings could not be read: ${(error as Error).message}`);
			reply = { content: "Something went wrong. Check the logs." };
		}
		await this.#post("The reply", `/interactions/${interaction.id}/${interaction.token}/callback`, {
			type: 4,
			data: { ...reply, flags: ONLY_YOU, allowed_mentions: { parse: [] } },
		});
	}

	/** Never logs the path: it can hold a token. */
	async #post(what: string, path: string, body: unknown): Promise<boolean> {
		try {
			const response = await this.#o.fetch(`${DISCORD_API}${path}`, {
				method: "POST",
				headers: {
					Authorization: `Bot ${this.#o.token}`,
					"Content-Type": "application/json",
					"User-Agent": USER_AGENT,
				},
				body: JSON.stringify(body),
				signal: AbortSignal.timeout(10_000),
			});
			if (!response.ok) this.#o.log(`${what} was refused by Discord: HTTP ${response.status}`);
			return response.ok;
		} catch {
			this.#o.log(`${what} could not be sent: no connection.`);
			return false;
		}
	}
}
