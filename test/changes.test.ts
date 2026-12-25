import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { changeKind, decideChange, findShowtimes, refundedTickets } from "../src/changes.ts";
import { handleMessage } from "../src/mail.ts";
import { Store } from "../src/store.ts";

// cancellation.txt follows a real email. The other change emails here are guesses.
const ZONE = "America/Chicago";
const ORDER = "1234567890";
const order = readFileSync(new URL("./fixtures/order.txt", import.meta.url), "utf8");
const cancellation = readFileSync(new URL("./fixtures/cancellation.txt", import.meta.url), "utf8");
const CANCELLED = "Fwd: Your A-List Reservation Cancelation";
const at = (iso: string) => Date.parse(iso);
const OLD = at("2030-03-05T19:45:00Z"); // 1:45 PM 3/5/2030
const NEW = at("2030-03-07T01:30:00Z"); // 7:30 PM 3/6/2030

const showing = (confirmation: string, orderNumber: string | null = ORDER) => ({
	confirmation,
	orderNumber,
	title: "Movie",
	start: OLD,
	runtimeMinutes: null,
	runtimeCheckedAt: null,
	posterUrl: null,
	email: null,
	account: null,
	cancelled: false,
});
const decide = (subject: string, body: string, showings = [showing("0123456789")]) =>
	decideChange(subject, body, ZONE, showings);

test("an ordinary order is not a change, although it mentions refunds", () => {
	expect(changeKind("Your AMC Order Number 1 from 3/1/2030", order)).toBeUndefined();
});

test("reads AMC's cancellation email, for stored and unknown tickets", () => {
	expect(decide(CANCELLED, cancellation)).toEqual({ cancel: ["0123456789"] });
	expect(decide(CANCELLED, cancellation, [])).toEqual({ cancel: ["0123456789"] });
	expect(changeKind("Your visit", cancellation)).toBe("cancel");
	const split = cancellation.replace("#: 0123456789", "#:\nhttps://example.com/x\n0123456789");
	expect(refundedTickets(split)).toEqual(["0123456789"]);
	const two = cancellation.replace(
		"Refund Summary",
		"Confirmation #: 0123456790\n\nRefund Summary",
	);
	expect(refundedTickets(two)).toEqual(["0123456789", "0123456790"]);
	expect(refundedTickets(order)).toEqual([]);
});

test.each([
	["booking first", ["order", "cancel"]],
	["cancellation first", ["cancel", "order"]],
])("a cancelled booking stays cancelled: %s", async (_name, sequence) => {
	const store = new Store(":memory:");
	const options = {
		zone: ZONE,
		isLinked: () => true,
		save: store.saveTickets.bind(store),
		showings: store.showings.bind(store),
		isChangeApplied: store.isChangeApplied.bind(store),
		applyChange: (id: string, action: Parameters<Store["applyChange"]>[1]) =>
			store.applyChange(id, action, OLD),
	};
	const emails: Record<string, [string, string]> = {
		order: ["Your AMC Entourage Order Number 1", order],
		cancel: [CANCELLED, cancellation],
	};
	for (const name of sequence) {
		const [subject = "", body = ""] = emails[name] ?? [];
		await handleMessage(
			Buffer.from(`Content-Type: text/plain; charset=utf-8\r\n\r\n${body}`),
			{ from: "jo@example.com", subject, messageId: name },
			options,
		);
	}
	expect(store.showings()).toMatchObject([{ confirmation: "0123456789", cancelled: true }]);
	expect(store.setCancelled("0123456789", false)).toBe(true);
	store.saveTickets(
		[{ confirmation: "0123456789", orderNumber: ORDER, title: "Movie", start: NEW }],
		"jo@example.com",
	);
	expect(store.showings()[0]?.cancelled).toBe(false);
});

test("the small print of an A-List reservation is not a cancellation", () => {
	const text = `Cancel your reservation
now so another movie fan can see the show.
Note: If your ticket is not scanned at the theatre and your
reservation was not canceled in advance of showtime, it will count.
A-List membership may be canceled if four (4) reservations are not scanned.
No refunds after printed showtime.
Membership terms are subject to change. Monthly recurring charge until cancellation.`;
	expect(changeKind("Your AMC Entourage Order Number 1 from 3/1/2030", text)).toBeUndefined();
});

test.each([
	["cancel", "Your A-List reservation has been\ncanceled."],
	["move", "Your showtime has\nchanged."],
	["move", "Your movie has been postponed."],
	["move", "New showtime: 7:30 PM 3/6/2030"],
])("reads the change from the text, even when it wraps: %s", (kind, text) => {
	expect(changeKind("About your visit", text)).toBe(kind);
});

test.each([
	["AMC Refund Confirmation", `Order Number: ${ORDER}`],
	["Your order was cancelled", "Ticket Confirmation#: 0123456789"],
	[`Your AMC Order Number ${ORDER}`, "Your tickets have been refunded."],
	["Your refund", `${order}\nRefund Total: $10.00`],
])("cancels a known ticket: %s", (subject, body) => {
	expect(decide(subject, body)).toEqual({ cancel: ["0123456789"] });
});

test("cancels only the named ticket of an order", () => {
	const two = [showing("0123456789"), showing("0123456790")];
	expect(decide("Refund", `Order ${ORDER}, ticket 0123456790`, two)).toEqual({
		cancel: ["0123456790"],
	});
	expect(decide("Refund", `Order ${ORDER}`, two)).toBeUndefined();
});

test.each([
	["partial refund", "Partial refund", `Order ${ORDER}`],
	["unknown order", "Refund", "Order 9999999999"],
	["no number", "Refund", "Your money is on its way"],
	["both kinds", "Cancelled or rescheduled", `Order ${ORDER}`],
	["no new time", "Rescheduled", `Order ${ORDER}`],
	["two new times", "Rescheduled", `Order ${ORDER} 7:30 PM 3/6/2030 8:30 PM 3/6/2030`],
])("does nothing when unclear: %s", (_name, subject, body) => {
	expect(decide(subject, body)).toBeUndefined();
});

test.each([
	"New showtime: 7:30 PM 3/6/2030",
	"Was 1:45 PM 3/5/2030, now 7:30 PM 3/6/2030",
	"Wednesday, March 6, 2030 at 7:30 p.m.",
])("moves a rescheduled ticket: %s", (text) => {
	expect(decide("Your movie was rescheduled", `Order Number: ${ORDER}\n${text}`)).toEqual({
		move: "0123456789",
		start: NEW,
	});
});

test("finds dates written either way", () => {
	expect(findShowtimes("7:30PM on 3/6/2030 | Mar 6, 2030 7:30 PM", ZONE)).toEqual([NEW]);
	expect(findShowtimes("03/06/2030 19:30", ZONE)).toEqual([NEW]);
	expect(findShowtimes("Order Date: 3/6/2030", ZONE)).toEqual([]);
});

test("a change email is applied once, end to end, and never throws a ticket away", async () => {
	const store = new Store(":memory:");
	const options = {
		zone: ZONE,
		isLinked: () => false,
		save: store.saveTickets.bind(store),
		showings: store.showings.bind(store),
		isChangeApplied: store.isChangeApplied.bind(store),
		applyChange: (id: string, action: Parameters<Store["applyChange"]>[1]) =>
			store.applyChange(id, action, OLD),
	};
	const send = (subject: string, body: string, id: string) =>
		handleMessage(
			Buffer.from(`Content-Type: text/plain; charset=utf-8\r\n\r\n${body}`),
			{ from: "jo@example.com", subject, messageId: id },
			options,
		);
	expect(await send(`Your AMC Order Number ${ORDER}`, order, "a")).toBe("unlinked");
	expect(store.showings()[0]).toMatchObject({
		orderNumber: ORDER,
		start: OLD,
		email: "jo@example.com",
	});

	const moved = `Order ${ORDER}: was 1:45 PM 3/5/2030, now 7:30 PM 3/6/2030`;
	expect(await send("Rescheduled", moved, "b")).toBe("change");
	expect(await send("Rescheduled", moved, "b")).toBe("change");
	expect(store.showings()[0]?.start).toBe(NEW);

	await expect(send("Partial refund", `Order ${ORDER}`, "c")).rejects.toThrow("not clear");
	expect(store.showings()[0]?.cancelled).toBe(false);

	expect(await send("This week", "Our popcorn deal has been cancelled.", "e")).toBe("other");
	await expect(send("About your visit", `Order ${ORDER}`, "f")).rejects.toThrow("stored ticket");
	expect(store.showings()[0]?.cancelled).toBe(false);
	expect(await send("About your visit", `Order ${ORDER} has been\ncanceled.`, "d")).toBe("change");
	expect(store.showings()[0]?.cancelled).toBe(true);
	expect(store.setCancelled("0123456789", false)).toBe(true);
	expect(store.showings()[0]?.cancelled).toBe(false);
});
