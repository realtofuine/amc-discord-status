import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { changeKind, decideChange, findShowtimes } from "../src/changes.ts";
import { handleMessage } from "../src/mail.ts";
import { Store } from "../src/store.ts";

// The change emails here are guesses: no real one has been seen.
const ZONE = "America/Chicago";
const ORDER = "1234567890";
const order = readFileSync(new URL("./fixtures/order.txt", import.meta.url), "utf8");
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
	await send("Refund", `Order ${ORDER}`, "d");
	expect(store.showings()[0]?.cancelled).toBe(true);
	expect(store.setCancelled("0123456789", false)).toBe(true);
	expect(store.showings()[0]?.cancelled).toBe(false);
});
