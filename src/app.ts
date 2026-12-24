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
	/** The client for one account, given its Discord user ID. */
	discord: (account: string) => Pick<Discord, "keepLoginFresh" | "setStatus" | "clearStatus">;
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
	/** By account, so trouble with one person's Discord never holds up another's. */
	readonly #trouble = new Map<string, { failures: number; retryAt: number }>();
	#mailFailures = 0;
	#mailRetryAt = 0;

	constructor(options: AppOptions) {
		this.#o = { now: Date.now, log: console.log, ...options };
	}

	/** Run every minute. Never throws. */
	async statusStep(): Promise<void> {
		const { store, notifier, now, log } = this.#o;
		store.set("heartbeat", now());
		const accounts = store.accounts();
		const nobody = "discord-login";
		if (accounts.some((account) => account.emails.length > 0)) {
			notifier.resolved(nobody);
		} else if (!store.isAlerted(nobody)) {
			log("ERROR: No Discord account is linked. Run auth.");
			await notifier.problem(nobody, "No Discord account is linked. Run auth.");
		}
		await Promise.all(
			accounts.map(({ id, emails }) =>
				emails.length > 0 ? this.#accountStep(id) : this.#forget(id),
			),
		);
	}

	/** If clearing fails, the status still expires within 20 minutes. */
	async #forget(id: string): Promise<void> {
		await this.#o
			.discord(id)
			.clearStatus()
			.catch(() => {});
		this.#o.store.removeUnlinkedAccount(id);
		this.#trouble.delete(id);
	}

	async #accountStep(id: string): Promise<void> {
		const { store, notifier, now, log } = this.#o;
		const trouble = this.#trouble.get(id);
		if (trouble && now() < trouble.retryAt) return;
		if (!store.account(id).get("tokens")) {
			await this.#loginLost(id);
			return;
		}
		try {
			await this.#o.discord(id).keepLoginFresh();
			await this.#updateStatus(id);
			if (trouble) log("Discord is working again.");
			this.#trouble.delete(id);
			notifier.resolved(`discord-login:${id}`);
			notifier.resolved(`discord:${id}`);
		} catch (error) {
			if (error instanceof AuthorizationLost) {
				log(`ERROR: ${error.message}`);
				await this.#loginLost(id);
				return;
			}
			const failures = (trouble?.failures ?? 0) + 1;
			const asked = error instanceof DiscordError ? (error.retryAfterMs ?? 0) : 0;
			const retryAt = now() + Math.max(asked, backoff(failures, 5 * MINUTE));
			this.#trouble.set(id, { failures, retryAt });
			log(`Discord update failed, will retry: ${(error as Error).message}`);
			if (failures >= FAILURES_BEFORE_ALERT) {
				await notifier.problem(
					`discord:${id}`,
					"Discord updates keep failing for an account. Check the logs.",
				);
			}
		}
	}

	async #loginLost(id: string): Promise<void> {
		const key = `discord-login:${id}`;
		if (this.#o.store.isAlerted(key)) return;
		this.#o.log("ERROR: A Discord login was lost. Run people to see whose, then auth.");
		await this.#o.notifier.problem(
			key,
			"A Discord login was lost. Run people to see whose, then auth.",
		);
	}

	async #updateStatus(id: string): Promise<void> {
		const { store, now, log } = this.#o;
		const account = store.account(id);
		const discord = this.#o.discord(id);
		const test = account.get("test_status");
		if (test && test.until <= now()) account.set("test_status", undefined);
		const status = test && test.until > now() ? testStatus(test) : this.#showingStatus(id);
		const session = account.get("session");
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

	#showingStatus(id: string): Status | undefined {
		const { store, now, startDelayMinutes } = this.#o;
		const own = store.showings().filter((showing) => showing.account === id);
		const showing = activeShowing(own, now(), startDelayMinutes);
		if (!showing) return undefined;
		return { title: showing.title, endsAt: endOf(showing), posterUrl: showing.posterUrl };
	}

	/** Run every five minutes. Never throws. */
	async mailStep(): Promise<void> {
		const { store, notifier, now, log } = this.#o;
		if (now() >= this.#mailRetryAt) {
			try {
				const { unclear, changed, unlinked } = await this.#o.pollMail();
				if (this.#mailFailures > 0) log("Email is working again.");
				this.#mailFailures = 0;
				notifier.resolved("mail");
				if (changed > 0) {
					await notifier.send(
						"A ticket was cancelled or moved because of an AMC email. Run list to check.",
					);
				}
				if (unlinked > 0) {
					await notifier.send(
						"A ticket is for an email address with no Discord account. Run list, then auth or assign.",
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
	const linked = store.accounts().filter((account) => account.emails.length > 0);
	if (linked.length === 0) return "No Discord account is linked. Run auth.";
	const lost = linked.filter((account) => !store.account(account.id).get("tokens"));
	return lost.length > 0
		? `Discord login lost for ${lost.map((account) => account.username).join(", ")}. Run auth.`
		: undefined;
}
