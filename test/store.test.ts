import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "vitest";
import { Store } from "../src/store.ts";

const tokens = { accessToken: "a", refreshToken: "r", expiresAt: 1 };
const ticket = { confirmation: "1", orderNumber: null, title: "Movie", start: 1 };

test("one account can have several addresses, and an address moves when linked again", () => {
	const store = new Store(":memory:");
	store.link("jo.do@gmail.com", { id: "1", username: "jo" }, tokens);
	store.link("jo@example.com", { id: "1", username: "jo" }, tokens);
	expect(store.accounts()).toEqual([
		{ id: "1", username: "jo", emails: ["jo.do@gmail.com", "jo@example.com"] },
	]);
	store.link("JODO@gmail.com", { id: "2", username: "sam" }, tokens);
	expect(store.linkedAccount("jo.do@gmail.com")).toBe("2");
	expect(store.accounts()[0]?.emails).toEqual(["jo@example.com"]);
});

test("a ticket keeps its first address, follows links, and can be reassigned", () => {
	const store = new Store(":memory:");
	const owner = () => store.showings()[0]?.account;
	store.saveTickets([ticket], null);
	store.saveTickets([ticket], "jo@example.com");
	store.saveTickets([ticket], "sam@example.com");
	expect(owner()).toBeNull();
	store.link("jo@example.com", { id: "1", username: "jo" }, tokens);
	store.link("sam@example.com", { id: "2", username: "sam" }, tokens);
	expect(owner()).toBe("1");
	expect(store.assign("1", "Sam@example.com")).toBe(true);
	expect(owner()).toBe("2");
	expect(store.assign("9", "sam@example.com")).toBe(false);
});

test("removing an account deletes its login, but not while an address is linked", () => {
	const store = new Store(":memory:");
	store.link("jo@example.com", { id: "1", username: "jo" }, tokens);
	store.removeUnlinkedAccount("1");
	expect(store.account("1").get("tokens")).toEqual(tokens);
	expect(store.unlink("JO@example.com")).toBe(true);
	store.removeUnlinkedAccount("1");
	expect(store.account("1").get("tokens")).toBeUndefined();
	expect(store.accounts()).toEqual([]);
});

test("a database from the single-account version keeps its tickets", () => {
	const folder = mkdtempSync(join(tmpdir(), "amc-"));
	try {
		const path = join(folder, "state.db");
		const old = new DatabaseSync(path);
		old.exec(`
			CREATE TABLE state (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
			CREATE TABLE showings (
				confirmation TEXT PRIMARY KEY, title TEXT NOT NULL, start INTEGER NOT NULL,
				runtime_minutes INTEGER, runtime_checked_at INTEGER, poster_url TEXT,
				cancelled INTEGER NOT NULL DEFAULT 0
			) STRICT;
			INSERT INTO state VALUES ('tokens', '{}');
			INSERT INTO showings (confirmation, title, start) VALUES ('1', 'Movie', 1);
		`);
		old.close();
		new Store(path).close();
		const store = new Store(path);
		expect(store.showings()).toMatchObject([{ title: "Movie", email: null, account: null }]);
		store.close();
		const after = new DatabaseSync(path);
		expect(after.prepare("SELECT * FROM state").all()).toEqual([]);
		after.close();
	} finally {
		rmSync(folder, { recursive: true });
	}
});
