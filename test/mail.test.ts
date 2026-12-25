import { readFileSync } from "node:fs";
import { ImapFlow } from "imapflow";
import { expect, test } from "vitest";
import { type MailOptions, pollMail } from "../src/mail.ts";
import { Store } from "../src/store.ts";

// Needs a disposable IMAP server that accepts any login, such as GreenMail:
// docker run -p 3143:3143 -e GREENMAIL_OPTS="-Dgreenmail.setup.test.imap
//   -Dgreenmail.hostname=0.0.0.0 -Dgreenmail.auth.disabled" greenmail/standalone:2.1.9
const host = process.env.IMAP_TEST_HOST;

test.skipIf(!host)("files each email correctly on a real IMAP server", async () => {
	const store = new Store(":memory:");
	const tokens = { accessToken: "a", refreshToken: "r", expiresAt: 0 };
	store.link("me@example.com", { id: "me", username: "me" }, tokens);
	store.link("jo.do@gmail.com", { id: "jo", username: "jo" }, tokens);
	const options: MailOptions = {
		host: host ?? "",
		port: 3143,
		secure: false,
		user: `test${Date.now()}@example.com`,
		password: "x",
		zone: "America/Chicago",
		isLinked: (address) => store.linkedAccount(address) !== undefined,
		save: (tickets, email) => store.saveTickets(tickets, email),
		showings: () => store.showings(),
		isChangeApplied: (id) => store.isChangeApplied(id),
		applyChange: (id, action) => store.applyChange(id, action, Date.now()),
		log: () => {},
	};
	const client = new ImapFlow({
		host: options.host,
		port: 3143,
		secure: false,
		auth: { user: options.user, pass: "x" },
		logger: false,
	});
	await client.connect();
	const order = readFileSync(new URL("./fixtures/order.txt", import.meta.url), "utf8");
	const add = (from: string, subject: string, body: string, to = "x@example.com") =>
		client.append(
			"INBOX",
			`From: <${from}>\r\nTo: <${to}>\r\nSubject: ${subject}\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: 8bit\r\n\r\n${body.replace(/\n/g, "\r\n")}`,
		);
	const amc = "noreply@email.amctheatres.com";
	const another = order
		.replaceAll("0123456789", "5555555555")
		.replaceAll("1234567890", "777777777");
	const stray = order.replaceAll("0123456789", "6666666666").replaceAll("1234567890", "888888888");
	await add(amc, "Your AMC Order Number 1 from 3/1/2030", order, "JoDo@gmail.com");
	await add("me@example.com", "Fwd: Your AMC Order Number 2", another);
	await add(amc, "Your AMC Order Number 5", stray);
	await add("stranger@example.com", "Your AMC Order Number 3", order);
	await add(amc, "Your AMC Order Number 4", "A new layout");
	await add(amc, "Your AMC refund", "Order Number: 1234567890");
	await add("stranger@example.com", "Refund", "Not AMC");
	const cancellation = readFileSync(
		new URL("./fixtures/cancellation.txt", import.meta.url),
		"utf8",
	);
	await add(
		"me@example.com",
		"Fwd: Your A-List Reservation Cancelation",
		cancellation.replaceAll("0123456789", "9999999999").replaceAll("1234567890", "333333333"),
	);
	await add(amc, "Happy birthday", "Free popcorn");
	const renumber = (confirmation: string, orderNumber: string) =>
		order.replaceAll("0123456789", confirmation).replaceAll("1234567890", orderNumber);
	const entourage = renumber("7777777777", "999999999");
	await add("me@example.com", "Fwd: Your AMC Entourage Order Number 6", entourage);
	await add(amc, "Enjoy the show", renumber("8888888888", "444444444"), "jodo@gmail.com");
	await add(amc, "About your visit", "Order Number: 777777777");

	expect(await pollMail(options)).toEqual({ unclear: 2, changed: 2, unlinked: 1 });
	expect(store.showings()).toMatchObject([
		{ confirmation: "0123456789", account: "jo", cancelled: true },
		{ confirmation: "5555555555", account: "me", cancelled: false },
		{ confirmation: "6666666666", account: null, email: "x@example.com" },
		{ confirmation: "7777777777", account: "me", cancelled: false },
		{ confirmation: "8888888888", account: "jo", cancelled: false },
	]);
	expect(await pollMail(options)).toEqual({ unclear: 0, changed: 0, unlinked: 0 });

	const counts: Record<string, number | undefined> = {};
	for (const path of ["INBOX", "Processed", "Parse-Failed", "Ignored"]) {
		const status = await client.status(path, { messages: true });
		counts[path] = status ? status.messages : undefined;
	}
	expect(counts).toEqual({ INBOX: 1, Processed: 7, "Parse-Failed": 2, Ignored: 2 });
	await client.logout();
});
