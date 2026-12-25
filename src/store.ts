import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Action } from "./changes.ts";
import { emailKey } from "./email.ts";
import type { Ticket } from "./parser.ts";
import type { Showing } from "./schedule.ts";
import type { MovieInfo } from "./tmdb.ts";

export interface Tokens {
	accessToken: string;
	refreshToken: string;
	/** Unix milliseconds. */
	expiresAt: number;
}

/** Everything Discord is told. Never the theatre, auditorium or seat. */
export interface Status {
	title: string;
	/** Estimated end, Unix milliseconds. */
	endsAt: number;
	posterUrl: string | null;
}

export interface Session {
	token: string;
	status: Status;
	updatedAt: number;
}

export interface TestStatus {
	title: string;
	until: number;
	posterUrl: string | null;
}

interface State {
	heartbeat: number;
}

/** Kept separately for each Discord account. */
interface AccountState {
	tokens: Tokens;
	session: Session;
	test_status: TestStatus;
}

export interface Account {
	/** Discord user ID. */
	id: string;
	username: string;
	/** Linked email addresses, as typed. Empty once the last one is unlinked. */
	emails: string[];
}

/** All persistent state. The file holds Discord tokens: treat it as a secret. */
export class Store {
	readonly #db: DatabaseSync;

	constructor(path: string) {
		if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
		this.#db = new DatabaseSync(path);
		this.#db.exec(`
			PRAGMA busy_timeout = 5000;
			CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
			CREATE TABLE IF NOT EXISTS showings (
				confirmation TEXT PRIMARY KEY,
				order_number TEXT,
				title TEXT NOT NULL,
				start INTEGER NOT NULL,
				runtime_minutes INTEGER,
				runtime_checked_at INTEGER,
				poster_url TEXT,
				cancelled INTEGER NOT NULL DEFAULT 0,
				email TEXT
			) STRICT;
			CREATE TABLE IF NOT EXISTS accounts (
				id TEXT PRIMARY KEY,
				username TEXT NOT NULL
			) STRICT;
			CREATE TABLE IF NOT EXISTS links (
				email TEXT PRIMARY KEY,
				address TEXT NOT NULL,
				account TEXT NOT NULL
			) STRICT;
			CREATE TABLE IF NOT EXISTS refunded (
				confirmation TEXT PRIMARY KEY,
				at INTEGER NOT NULL
			) STRICT;
			CREATE TABLE IF NOT EXISTS applied_changes (
				message_id TEXT PRIMARY KEY,
				at INTEGER NOT NULL
			) STRICT;
		`);
		this.#transaction(() => this.#upgrade());
	}

	/** Brings a database from before several accounts were supported up to date. */
	#upgrade(): void {
		const columns = this.#db
			.prepare("PRAGMA table_info(showings)")
			.all()
			.map((column) => column.name);
		if (!columns.includes("order_number")) {
			this.#db.exec("ALTER TABLE showings ADD COLUMN order_number TEXT");
		}
		if (columns.includes("email")) return;
		this.#db.exec("ALTER TABLE showings ADD COLUMN email TEXT");
		// The single login was not tied to an address, so it has to be linked again.
		this.#db.exec("DELETE FROM state WHERE key IN ('tokens', 'session', 'test_status')");
	}

	#transaction(work: () => void): void {
		this.#db.exec("BEGIN IMMEDIATE");
		try {
			work();
			this.#db.exec("COMMIT");
		} catch (error) {
			this.#db.exec("ROLLBACK");
			throw error;
		}
	}

	// --- State ---

	get<K extends keyof State>(key: K): State[K] | undefined {
		return this.#read(key) as State[K] | undefined;
	}

	set<K extends keyof State>(key: K, value: State[K] | undefined): void {
		this.#write(key, value);
	}

	#read(key: string): unknown {
		const row = this.#db.prepare("SELECT value FROM state WHERE key = ?").get(key);
		return row ? JSON.parse(String(row.value)) : undefined;
	}

	#write(key: string, value: unknown): void {
		if (value === undefined) {
			this.#db.prepare("DELETE FROM state WHERE key = ?").run(key);
			return;
		}
		this.#db
			.prepare(
				"INSERT INTO state (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
			)
			.run(key, JSON.stringify(value));
	}

	isAlerted(problem: string): boolean {
		return (
			this.#db.prepare("SELECT 1 FROM state WHERE key = ?").get(`alert:${problem}`) !== undefined
		);
	}

	setAlerted(problem: string, alerted: boolean): void {
		this.#write(`alert:${problem}`, alerted ? true : undefined);
	}

	// --- Accounts ---

	account(id: string) {
		return {
			get: <K extends keyof AccountState>(key: K) =>
				this.#read(`${id}/${key}`) as AccountState[K] | undefined,
			set: <K extends keyof AccountState>(key: K, value: AccountState[K] | undefined): void =>
				this.#write(`${id}/${key}`, value),
			/**
			 * Replaces or removes the login, unless a newer one replaced it meanwhile (for example,
			 * `auth` was run while the main loop was refreshing).
			 */
			replaceTokens: (old: Tokens, next: Tokens | undefined): boolean => {
				const key = `${id}/tokens`;
				const result = next
					? this.#db
							.prepare("UPDATE state SET value = ? WHERE key = ? AND value = ?")
							.run(JSON.stringify(next), key, JSON.stringify(old))
					: this.#db
							.prepare("DELETE FROM state WHERE key = ? AND value = ?")
							.run(key, JSON.stringify(old));
				return Number(result.changes) === 1;
			},
		};
	}

	accounts(): Account[] {
		const links = this.#db.prepare("SELECT address, account FROM links ORDER BY address").all();
		return this.#db
			.prepare("SELECT id, username FROM accounts ORDER BY username, id")
			.all()
			.map((row) => ({
				id: String(row.id),
				username: String(row.username),
				emails: links.filter((l) => l.account === row.id).map((l) => String(l.address)),
			}));
	}

	/** An address belongs to one account; an account may have several addresses. */
	link(address: string, account: Omit<Account, "emails">, tokens: Tokens): void {
		this.#transaction(() => {
			this.#db
				.prepare(
					"INSERT INTO accounts (id, username) VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET username = excluded.username",
				)
				.run(account.id, account.username);
			this.#db
				.prepare(
					"INSERT INTO links (email, address, account) VALUES (?, ?, ?) ON CONFLICT (email) DO UPDATE SET address = excluded.address, account = excluded.account",
				)
				.run(emailKey(address), address, account.id);
			this.account(account.id).set("tokens", tokens);
		});
	}

	unlink(address: string): boolean {
		const result = this.#db.prepare("DELETE FROM links WHERE email = ?").run(emailKey(address));
		return Number(result.changes) === 1;
	}

	/** The account linked to this address. */
	linkedAccount(address: string): string | undefined {
		const row = this.#db
			.prepare("SELECT account FROM links WHERE email = ?")
			.get(emailKey(address));
		return row ? String(row.account) : undefined;
	}

	/** Forgets an account and its login, unless an address was linked to it meanwhile. */
	removeUnlinkedAccount(id: string): void {
		this.#transaction(() => {
			if (this.#db.prepare("SELECT 1 FROM links WHERE account = ?").get(id)) return;
			this.#db.prepare("DELETE FROM accounts WHERE id = ?").run(id);
			const account = this.account(id);
			for (const key of ["tokens", "session", "test_status"] as const) account.set(key, undefined);
			for (const problem of ["discord", "discord-login"])
				this.setAlerted(`${problem}:${id}`, false);
		});
	}

	// --- Showings ---

	showings(): Showing[] {
		return this.#db
			.prepare(
				"SELECT showings.*, links.account FROM showings LEFT JOIN links ON links.email = showings.email ORDER BY start, confirmation",
			)
			.all()
			.map((row) => ({
				confirmation: String(row.confirmation),
				orderNumber: row.order_number === null ? null : String(row.order_number),
				title: String(row.title),
				start: Number(row.start),
				runtimeMinutes: row.runtime_minutes === null ? null : Number(row.runtime_minutes),
				runtimeCheckedAt: row.runtime_checked_at === null ? null : Number(row.runtime_checked_at),
				posterUrl: row.poster_url === null ? null : String(row.poster_url),
				email: row.email === null ? null : String(row.email),
				account: row.account === null ? null : String(row.account),
				cancelled: Number(row.cancelled) === 1,
			}));
	}

	/**
	 * Safe to repeat. A new title or time drops the old runtime; a cancellation is kept, and so is
	 * the first known address.
	 */
	saveTickets(tickets: readonly Ticket[], email: string | null): void {
		const save = this.#db.prepare(`
			INSERT INTO showings (confirmation, order_number, title, start, email, cancelled)
			VALUES (?, ?, ?, ?, ?, EXISTS (SELECT 1 FROM refunded WHERE confirmation = ?))
			ON CONFLICT (confirmation) DO UPDATE SET
				title = excluded.title, start = excluded.start,
				runtime_minutes = NULL, runtime_checked_at = NULL, poster_url = NULL
			WHERE title <> excluded.title OR start <> excluded.start
		`);
		const own = this.#db.prepare(
			"UPDATE showings SET email = ? WHERE confirmation = ? AND email IS NULL",
		);
		this.#transaction(() => {
			for (const t of tickets) {
				save.run(t.confirmation, t.orderNumber, t.title, t.start, email, t.confirmation);
				own.run(email, t.confirmation);
			}
		});
	}

	/** Gives a ticket to whoever this address belongs to. */
	assign(confirmation: string, address: string): boolean {
		const result = this.#db
			.prepare("UPDATE showings SET email = ? WHERE confirmation = ?")
			.run(emailKey(address), confirmation);
		return Number(result.changes) === 1;
	}

	/** The title guards against the ticket changing during the lookup. */
	setMovie(showing: Showing, movie: MovieInfo | null, checkedAt: number): void {
		this.#db
			.prepare(
				"UPDATE showings SET runtime_minutes = ?, poster_url = ?, runtime_checked_at = ? WHERE confirmation = ? AND title = ?",
			)
			.run(
				movie?.runtimeMinutes ?? null,
				movie?.posterUrl ?? null,
				checkedAt,
				showing.confirmation,
				showing.title,
			);
	}

	isChangeApplied(messageId: string): boolean {
		return (
			this.#db.prepare("SELECT 1 FROM applied_changes WHERE message_id = ?").get(messageId) !==
			undefined
		);
	}

	/** Remembers the email, because reading a reschedule twice could undo it. */
	applyChange(messageId: string, action: Action, now: number): void {
		this.#transaction(() => {
			if ("cancel" in action) {
				// Remembered, so a booking that is read after its cancellation is never shown.
				this.#db.prepare("DELETE FROM refunded WHERE at < ?").run(now - 365 * 24 * 60 * 60 * 1000);
				const remember = this.#db.prepare(
					"INSERT OR IGNORE INTO refunded (confirmation, at) VALUES (?, ?)",
				);
				for (const confirmation of action.cancel) {
					this.setCancelled(confirmation, true);
					remember.run(confirmation, now);
				}
			} else {
				this.#db
					.prepare("UPDATE showings SET start = ? WHERE confirmation = ?")
					.run(action.start, action.move);
			}
			this.#db
				.prepare("DELETE FROM applied_changes WHERE at < ?")
				.run(now - 90 * 24 * 60 * 60 * 1000);
			this.#db
				.prepare("INSERT OR IGNORE INTO applied_changes (message_id, at) VALUES (?, ?)")
				.run(messageId, now);
		});
	}

	setCancelled(confirmation: string, cancelled: boolean): boolean {
		const result = this.#db
			.prepare("UPDATE showings SET cancelled = ? WHERE confirmation = ?")
			.run(cancelled ? 1 : 0, confirmation);
		return Number(result.changes) === 1;
	}

	remove(confirmation: string): void {
		this.#db.prepare("DELETE FROM showings WHERE confirmation = ?").run(confirmation);
	}

	close(): void {
		this.#db.close();
	}
}
