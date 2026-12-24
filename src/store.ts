import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Action } from "./changes.ts";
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
	tokens: Tokens;
	session: Session;
	test_status: TestStatus;
	heartbeat: number;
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
				cancelled INTEGER NOT NULL DEFAULT 0
			) STRICT;
			CREATE TABLE IF NOT EXISTS applied_changes (
				message_id TEXT PRIMARY KEY,
				at INTEGER NOT NULL
			) STRICT;
		`);
	}

	// --- State ---

	get<K extends keyof State>(key: K): State[K] | undefined {
		const row = this.#db.prepare("SELECT value FROM state WHERE key = ?").get(key);
		return row ? (JSON.parse(String(row.value)) as State[K]) : undefined;
	}

	set<K extends keyof State>(key: K, value: State[K] | undefined): void {
		this.#write(key, value);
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

	/**
	 * Replaces or removes the login, unless a newer one replaced it meanwhile (for example,
	 * `auth` was run while the main loop was refreshing).
	 */
	replaceTokens(old: Tokens, next: Tokens | undefined): boolean {
		const result = next
			? this.#db
					.prepare("UPDATE state SET value = ? WHERE key = 'tokens' AND value = ?")
					.run(JSON.stringify(next), JSON.stringify(old))
			: this.#db
					.prepare("DELETE FROM state WHERE key = 'tokens' AND value = ?")
					.run(JSON.stringify(old));
		return Number(result.changes) === 1;
	}

	isAlerted(problem: string): boolean {
		return (
			this.#db.prepare("SELECT 1 FROM state WHERE key = ?").get(`alert:${problem}`) !== undefined
		);
	}

	setAlerted(problem: string, alerted: boolean): void {
		this.#write(`alert:${problem}`, alerted ? true : undefined);
	}

	// --- Showings ---

	showings(): Showing[] {
		return this.#db
			.prepare("SELECT * FROM showings ORDER BY start, confirmation")
			.all()
			.map((row) => ({
				confirmation: String(row.confirmation),
				orderNumber: row.order_number === null ? null : String(row.order_number),
				title: String(row.title),
				start: Number(row.start),
				runtimeMinutes: row.runtime_minutes === null ? null : Number(row.runtime_minutes),
				runtimeCheckedAt: row.runtime_checked_at === null ? null : Number(row.runtime_checked_at),
				posterUrl: row.poster_url === null ? null : String(row.poster_url),
				cancelled: Number(row.cancelled) === 1,
			}));
	}

	/** Safe to repeat. A new title or time drops the old runtime; a cancellation is kept. */
	saveTickets(tickets: readonly Ticket[]): void {
		const save = this.#db.prepare(`
			INSERT INTO showings (confirmation, order_number, title, start) VALUES (?, ?, ?, ?)
			ON CONFLICT (confirmation) DO UPDATE SET
				title = excluded.title, start = excluded.start,
				runtime_minutes = NULL, runtime_checked_at = NULL, poster_url = NULL
			WHERE title <> excluded.title OR start <> excluded.start
		`);
		this.#db.exec("BEGIN IMMEDIATE");
		try {
			for (const t of tickets) save.run(t.confirmation, t.orderNumber, t.title, t.start);
			this.#db.exec("COMMIT");
		} catch (error) {
			this.#db.exec("ROLLBACK");
			throw error;
		}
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
		this.#db.exec("BEGIN IMMEDIATE");
		try {
			if ("cancel" in action) {
				for (const confirmation of action.cancel) this.setCancelled(confirmation, true);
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
			this.#db.exec("COMMIT");
		} catch (error) {
			this.#db.exec("ROLLBACK");
			throw error;
		}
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
