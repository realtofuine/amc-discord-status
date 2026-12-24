import { readFileSync } from "node:fs";
import { ImapFlow } from "imapflow";
import { expect, test } from "vitest";
import { type MailOptions, pollMail } from "../src/mail.ts";
import type { Ticket } from "../src/parser.ts";

// Needs a disposable IMAP server that accepts any login, such as GreenMail:
// docker run -p 3143:3143 -e GREENMAIL_OPTS="-Dgreenmail.setup.test.imap
//   -Dgreenmail.hostname=0.0.0.0 -Dgreenmail.auth.disabled" greenmail/standalone:2.1.9
const host = process.env.IMAP_TEST_HOST;

test.skipIf(!host)("files each email correctly on a real IMAP server", async () => {
	const saved: Ticket[] = [];
	const options: MailOptions = {
		host: host ?? "",
		port: 3143,
		secure: false,
		user: `test${Date.now()}@example.com`,
		password: "x",
		zone: "America/Chicago",
		forwarders: ["me@example.com"],
		save: (tickets) => saved.push(...tickets),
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
	const add = (from: string, subject: string, body: string) =>
		client.append(
			"INBOX",
			`From: <${from}>\r\nTo: <x@example.com>\r\nSubject: ${subject}\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: 8bit\r\n\r\n${body.replace(/\n/g, "\r\n")}`,
		);
	const amc = "noreply@email.amctheatres.com";
	await add(amc, "Your AMC Order Number 1 from 3/1/2030", order);
	await add("me@example.com", "Fwd: Your AMC Order Number 2", order);
	await add("stranger@example.com", "Your AMC Order Number 3", order);
	await add(amc, "Your AMC Order Number 4", "A new layout");
	await add(amc, "Happy birthday", "Free popcorn");

	expect(await pollMail(options)).toBe(1);
	expect(saved.map((t) => t.confirmation)).toEqual(["0123456789", "0123456789"]);
	expect(await pollMail(options)).toBe(0);

	const counts: Record<string, number | undefined> = {};
	for (const path of ["INBOX", "Processed", "Parse-Failed", "Ignored"]) {
		const status = await client.status(path, { messages: true });
		counts[path] = status ? status.messages : undefined;
	}
	expect(counts).toEqual({ INBOX: 1, Processed: 2, "Parse-Failed": 1, Ignored: 1 });
	await client.logout();
});
