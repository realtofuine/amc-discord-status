import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { parseMessage } from "../src/mail.ts";
import { hasTicket, htmlToText, isOrderSubject, parseOrder } from "../src/parser.ts";

const ZONE = "America/Chicago";
const read = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
const order = read("order.txt");
const at = (time: string) => order.replace("1:45 PM 3/5/2030", time);
const start = (text: string) => new Date(parseOrder(text, ZONE)[0]?.start ?? 0).toISOString();

test("reads a ticket, keeping the leading zero and decoding the title", () => {
	expect(parseOrder(order, ZONE)).toEqual([
		{
			confirmation: "0123456789",
			orderNumber: "1234567890",
			title: "Example & Movie: Part 2",
			start: Date.parse("2030-03-05T19:45:00Z"),
		},
	]);
});

test("reads several tickets", () => {
	const tickets = parseOrder(read("order-multiple.txt"), ZONE);
	expect(tickets.map((t) => [t.confirmation, t.title])).toEqual([
		["0123456789", "Example Movie"],
		["0123456790", "Late Movie"],
	]);
});

test("reads a manually forwarded, quoted, bold copy", () => {
	const forwarded = `---------- Forwarded message ---------\nFrom: AMC Theatres\n${order
		.replace("Example &amp; Movie: Part 2", "*Example &amp; Movie: Part 2*")
		.replace(/^/gm, "> ")
		.replace(/\n/g, "\r\n")}`;
	expect(parseOrder(forwarded, ZONE)[0]?.title).toBe("Example & Movie: Part 2");
});

test.each([
	["after the title", "Example &amp; Movie: Part 2 [image: Rating]"],
	["after a bold title", "*Example &amp; Movie: Part 2* [image: Rating]"],
	["on its own line", "[image: Poster]\nExample &amp; Movie: Part 2"],
	["wrapped", "Example &amp; Movie: Part 2 [image:\nRating]"],
])("ignores Gmail's image labels: %s", (_name, title) => {
	const forwarded = order.replace("Example &amp; Movie: Part 2", title);
	expect(parseOrder(forwarded, ZONE)).toEqual(parseOrder(order, ZONE));
});

test("falls back to the HTML body, and prefers text", async () => {
	const html = `<html><head><style>p{}</style></head><body>${order
		.split("\n")
		.map((line) => `<tr><td><a href="https://example.com/x">${line}</a></td></tr>`)
		.join("")}</body></html>`;
	expect(parseOrder(htmlToText(html), ZONE)).toEqual(parseOrder(order, ZONE));
	const mail = [
		"Content-Type: multipart/alternative; boundary=b",
		"",
		"--b",
		"Content-Type: text/plain; charset=utf-8",
		"",
		"Please view this email in a browser.",
		"--b",
		"Content-Type: text/html; charset=utf-8",
		"",
		html,
		"--b--",
	].join("\r\n");
	expect(await parseMessage(Buffer.from(mail), ZONE)).toEqual(parseOrder(order, ZONE));
});

test("daylight saving, noon and midnight", () => {
	expect(start(at("1:45 PM 3/9/2030"))).toBe("2030-03-09T19:45:00.000Z");
	expect(start(at("1:45 PM 3/10/2030"))).toBe("2030-03-10T18:45:00.000Z");
	expect(start(at("1:45 PM 11/3/2030"))).toBe("2030-11-03T19:45:00.000Z");
	expect(start(at("12:05 AM 3/5/2030"))).toBe("2030-03-05T06:05:00.000Z");
	expect(start(at("12:05 PM 3/5/2030"))).toBe("2030-03-05T18:05:00.000Z");
});

test.each([
	["promo", "Free popcorn this weekend!"],
	["no showtime", at("")],
	["impossible date", at("1:45 PM 13/45/2030")],
	["two showtimes", at("1:45 PM 3/5/2030\n\n2:45 PM 3/5/2030")],
	["no confirmation", order.replace("0123456789", "")],
	["no title", order.replace("Example &amp; Movie: Part 2", "")],
])("rejects a malformed order without quoting it: %s", (_name, text) => {
	expect(() => parseOrder(text, ZONE)).toThrow(/^(?!.*(Example|0123456789)).+$/);
});

test("subjects", () => {
	expect(isOrderSubject("Your AMC Order Number 123 from 3/1/2030")).toBe(true);
	expect(isOrderSubject("Fwd: Your AMC Order Number 123 from 3/1/2030")).toBe(true);
	expect(isOrderSubject("Fwd: Your AMC Entourage Order Number 123 from 3/1/2030")).toBe(true);
	expect(isOrderSubject("Happy birthday from AMC")).toBe(false);
});

test("recognises a ticket by its content", () => {
	expect(hasTicket(order)).toBe(true);
	expect(hasTicket("Get tickets now for 1:45 PM 3/5/2030")).toBe(false);
});
