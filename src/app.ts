import { AuthorizationLost, type Discord, DiscordError } from "./discord.ts";
import type { MailResult } from "./mail.ts";
import type { Notifier } from "./notify.ts";
import { activeShowing, endOf } from "./schedule.ts";
import type { Status, Store, TestStatus } from "./store.ts";
import type { MovieInfo } from "./tmdb.ts";

const MINUTE = 60_000;
const REFRESH_EVERY_MS = 10 * MINUTE;
const KEEP_ENDED_MS = 7 * 24 * 60 * MINUTE;
const RUNTIME_RETRY_MS = 60 * MINUTE;
const HEARTBEAT_LIMIT_MS = 3 * MINUTE;
const FAILURES_BEFORE_ALERT = 3;

export interface AppOptions {
	store: Store;
	discord: Pick<Discord, "keepLoginFresh" | "setStatus" | "clearStatus">;
	notifier: Notifier;
	pollMail: () => Promise<MailResult>;
	lookUp: (title: string, start: number) => Promise<MovieInfo | null>;
	startDelayMinutes: number;
	now?: () => number;
	log?: (message: string) => void;
}

/** Delay before retrying: doubles from one minute up to `max`, with jitter. */
function backoff(failures: number, max: number): number {
	return Math.min(MINUTE * 2 ** (failures - 1), max) * (0.75 + Math.random() * 0.25);
}

/** Mail and status are separate steps, so an outage of one never stops the other. */
export class App {
	readonly #o: Required<AppOptions>;
	#statusFailures = 0;
	#statusRetryAt = 0;
	#mailFailures = 0;
	#mailRetryAt = 0;

	constructor(options: AppOptions) {
		this.#o = { now: Date.now, log: console.log, ...options };
	}

	/** Run every minute. Never throws. */
	async statusStep(): Promise<void> {
		const { store, notifier, now } = this.#o;
		store.set("heartbeat", now());
		if (now() < this.#statusRetryAt) return;
		if (!store.get("tokens")) {
			await this.#loginNeeded();
			return;
		}
		try {
			await this.#o.discord.keepLoginFresh();
			await this.#updateStatus();
			if (this.#statusFailures > 0) this.#o.log("Discord is working again.");
			this.#statusFailures = 0;
			notifier.resolved("discord-login");
			notifier.resolved("discord");
		} catch (error) {
			if (error instanceof AuthorizationLost) {
				this.#o.log(`ERROR: ${error.message}`);
				await this.#loginNeeded();
				return;
			}
			this.#statusFailures++;
			const asked = error instanceof DiscordError ? (error.retryAfterMs ?? 0) : 0;
			this.#statusRetryAt = now() + Math.max(asked, backoff(this.#statusFailures, 5 * MINUTE));
			this.#o.log(`Discord update failed, will retry: ${(error as Error).message}`);
			if (this.#statusFailures >= FAILURES_BEFORE_ALERT) {
				await notifier.problem("discord", "Discord updates keep failing. Check the logs.");
			}
		}
	}

	async #loginNeeded(): Promise<void> {
		const key = "discord-login";
		if (this.#o.store.isAlerted(key)) return;
		this.#o.log("ERROR: No Discord login. Run auth to link the account.");
		await this.#o.notifier.problem(key, "Discord login needed. Run auth to link the account.");
	}

	async #updateStatus(): Promise<void> {
		const { store, discord, now, log } = this.#o;
		const test = store.get("test_status");
		if (test && test.until <= now()) store.set("test_status", undefined);
		const status = test && test.until > now() ? testStatus(test) : this.#showingStatus();
		const session = store.get("session");
		if (!status) {
			if (!session) return;
			await discord.clearStatus();
			log("Status cleared.");
			return;
		}
		const same = session && sameStatus(session.status, status);
		if (same && now() - session.updatedAt < REFRESH_EVERY_MS) return;
		await discord.setStatus(status);
		if (session?.status.title !== status.title) log("Status set.");
	}

	#showingStatus(): Status | undefined {
		const { store, now, startDelayMinutes } = this.#o;
		const showing = activeShowing(store.showings(), now(), startDelayMinutes);
		if (!showing) return undefined;
		return { title: showing.title, endsAt: endOf(showing), posterUrl: showing.posterUrl };
	}

	/** Run every five minutes. Never throws. */
	async mailStep(): Promise<void> {
		const { store, notifier, now, log } = this.#o;
		if (now() >= this.#mailRetryAt) {
			try {
				const { unclear, changed } = await this.#o.pollMail();
				if (this.#mailFailures > 0) log("Email is working again.");
				this.#mailFailures = 0;
				notifier.resolved("mail");
				if (changed > 0) {
					await notifier.send(
						"A ticket was cancelled or moved because of an AMC email. Run list to check.",
					);
				}
				if (unclear > 0) {
					await notifier.send(
						"An AMC email was not clear, so nothing was changed. See the Parse-Failed folder.",
					);
				}
			} catch (error) {
				this.#mailFailures++;
				this.#mailRetryAt = now() + backoff(this.#mailFailures, 30 * MINUTE);
				const rejected =
					(error as { authenticationFailed?: boolean }).authenticationFailed === true;
				log(
					`Email check failed, will retry: ${rejected ? "login was rejected" : (error as Error).message}`,
				);
				if (rejected || this.#mailFailures >= FAILURES_BEFORE_ALERT) {
					await notifier.problem("mail", "The mailbox cannot be read. Check the IMAP settings.");
				}
			}
		}
		await this.#lookUpMovies();
		for (const showing of store.showings()) {
			if (endOf(showing) + KEEP_ENDED_MS < now()) store.remove(showing.confirmation);
		}
	}

	async #lookUpMovies(): Promise<void> {
		const { store, now, log } = this.#o;
		for (const showing of store.showings()) {
			if (showing.runtimeMinutes !== null || showing.cancelled || endOf(showing) < now()) continue;
			if (now() - (showing.runtimeCheckedAt ?? 0) < RUNTIME_RETRY_MS) continue;
			let movie: MovieInfo | null = null;
			try {
				movie = await this.#o.lookUp(showing.title, showing.start);
				if (!movie?.runtimeMinutes) {
					log("No runtime found for a movie; assuming 150 minutes for now.");
				}
			} catch (error) {
				log(`Movie lookup failed, will retry: ${(error as Error).message}`);
			}
			store.setMovie(showing, movie, now());
		}
	}
}

const testStatus = (test: TestStatus): Status => ({
	title: test.title,
	endsAt: test.until,
	posterUrl: test.posterUrl,
});

const sameStatus = (a: Status, b: Status) =>
	a.title === b.title && a.endsAt === b.endsAt && a.posterUrl === b.posterUrl;

/** Undefined when healthy, otherwise the reason. */
export function healthProblem(store: Store, now: number): string | undefined {
	const heartbeat = store.get("heartbeat");
	if (heartbeat === undefined || now - heartbeat > HEARTBEAT_LIMIT_MS) {
		return "The main loop is not running.";
	}
	return store.get("tokens") ? undefined : "No Discord login. Run auth.";
}
