import { ImapFlow } from "imapflow";
import PostalMime, { type Email } from "postal-mime";
import {
	type Action,
	changeKind,
	decideChange,
	isChangeSubject,
	namesKnownTicket,
} from "./changes.ts";
import { bookingEmail, isAmc } from "./email.ts";
import { hasTicket, htmlToText, isOrderSubject, parseOrder, type Ticket } from "./parser.ts";
import type { Showing } from "./schedule.ts";

export const Folder = {
	Processed: "Processed",
	Failed: "Parse-Failed",
	Ignored: "Ignored",
} as const;
type Folder = (typeof Folder)[keyof typeof Folder];

const MAX_BYTES = 5 * 1024 * 1024;
const POLL_TIMEOUT_MS = 2 * 60 * 1000;

export interface MailOptions {
	host: string;
	port?: number;
	secure?: boolean;
	user: string;
	password: string;
	zone: string;
	/** Whether this address has a Discord account. Those people may also forward by hand. */
	isLinked: (address: string) => boolean;
	/** Must store the tickets before returning: the email is moved afterwards. */
	save: (tickets: Ticket[], email: string | null) => void;
	showings: () => Showing[];
	/** Must store the change before returning, and may be asked about the same email again. */
	applyChange: (messageId: string, action: Action) => void;
	isChangeApplied: (messageId: string) => boolean;
	log?: (message: string) => void;
}

export interface MailResult {
	/** Emails that need a person to look at them. */
	unclear: number;
	/** Refund, cancellation and reschedule emails that were applied. */
	changed: number;
	/** Orders for an address that has no Discord account. */
	unlinked: number;
}

function readBodies(mail: Email): string[] {
	const bodies = [mail.text, mail.html ? htmlToText(mail.html) : undefined].filter(
		(body): body is string => Boolean(body?.trim()),
	);
	if (bodies.length === 0) throw new Error("the email has no body");
	return bodies;
}

/** The result for the first body it works for: text is tried before HTML. */
function firstWorking<T>(bodies: string[], read: (body: string) => T): T {
	let problem: unknown;
	for (const body of bodies) {
		try {
			return read(body);
		} catch (error) {
			problem = error;
		}
	}
	throw problem;
}

export async function parseMessage(source: Uint8Array, zone: string): Promise<Ticket[]> {
	return firstWorking(readBodies(await PostalMime.parse(source)), (body) => parseOrder(body, zone));
}

/**
 * Stores what one email says, and returns what it was. Goes by the content, because AMC uses
 * several subjects. Throws if the email is about a ticket but it is not clear what it says.
 */
export async function handleMessage(
	source: Uint8Array,
	envelope: { from: string; subject: string; messageId: string },
	options: Pick<
		MailOptions,
		"zone" | "isLinked" | "save" | "showings" | "applyChange" | "isChangeApplied"
	>,
): Promise<"order" | "unlinked" | "change" | "other"> {
	const { from, subject, messageId } = envelope;
	const mail = await PostalMime.parse(source);
	const bodies = readBodies(mail);
	const isOrder = isOrderSubject(subject) || bodies.some(hasTicket);
	const isKnown = bodies.some((body) => namesKnownTicket(subject, body, options.showings()));
	// Such as an offer. Its text may well mention refunds, so that alone means nothing.
	if (!isOrder && !isKnown && !isChangeSubject(subject)) return "other";
	if (!bodies.some((body) => changeKind(subject, body))) {
		if (!isOrder) throw new Error("it names a stored ticket, but not what happened to it");
		const email = bookingEmail(
			{
				from,
				to: (mail.to ?? []).flatMap((to) => to.address ?? []),
				forwardedFor: mail.headers.find((header) => header.key === "x-forwarded-for")?.value,
			},
			options.isLinked,
		);
		options.save(
			firstWorking(bodies, (body) => parseOrder(body, options.zone)),
			email,
		);
		return email && options.isLinked(email) ? "order" : "unlinked";
	}
	if (messageId && options.isChangeApplied(messageId)) return "change";
	const action = firstWorking(bodies, (body) => {
		const decided = decideChange(subject, body, options.zone, options.showings());
		if (!decided) throw new Error("a refund or change that is not clear");
		return decided;
	});
	options.applyChange(messageId, action);
	return "change";
}

/**
 * Handles every email in the inbox from AMC or a linked person, oldest first. Those that are not
 * about a ticket are filed under Ignored, so they are read only once. Emails from anyone else
 * (such as Gmail's forwarding confirmation) are left untouched.
 */
export async function pollMail(options: MailOptions): Promise<MailResult> {
	const log = options.log ?? console.log;
	const client = new ImapFlow({
		host: options.host,
		port: options.port ?? 993,
		secure: options.secure ?? true,
		auth: { user: options.user, pass: options.password },
		logger: false,
		connectionTimeout: 20_000,
		greetingTimeout: 20_000,
		socketTimeout: 30_000,
	});
	// Pending calls also reject; without a listener the event would crash the process.
	client.on("error", () => {});
	const timer = setTimeout(() => client.close(), POLL_TIMEOUT_MS);
	try {
		await client.connect();
		const existing = new Set((await client.list()).map((folder) => folder.path));
		for (const folder of Object.values(Folder)) {
			if (!existing.has(folder)) await client.mailboxCreate(folder);
		}

		const result: MailResult = { unclear: 0, changed: 0, unlinked: 0 };
		const lock = await client.getMailboxLock("INBOX");
		try {
			const uids = await client.search({ all: true }, { uid: true });
			if (!uids) throw new Error("the mail server rejected the search");
			for (const uid of uids) {
				const meta = await client.fetchOne(
					String(uid),
					{ envelope: true, size: true },
					{ uid: true },
				);
				if (!meta) continue;
				const subject = meta.envelope?.subject ?? "";
				const from = meta.envelope?.from?.[0]?.address ?? "";
				const allowed = isAmc(from) || options.isLinked(from);
				if (!allowed && !isOrderSubject(subject)) continue;
				let folder: Folder = Folder.Processed;
				if (!allowed) {
					log("Ignored an order email that is not from AMC or a linked address.");
					folder = Folder.Ignored;
				} else {
					try {
						if ((meta.size ?? 0) > MAX_BYTES) throw new Error("the email is too large");
						const source = await fetchSource(client, uid);
						const messageId = meta.envelope?.messageId ?? "";
						const kind = await handleMessage(source, { from, subject, messageId }, options);
						if (kind === "change") result.changed++;
						if (kind === "unlinked") result.unlinked++;
						if (kind === "other") {
							folder = Folder.Ignored;
							log("Filed an email that is not about a ticket.");
						} else {
							log(
								kind === "change" ? "Applied a refund or change email." : "Saved an order email.",
							);
						}
					} catch (error) {
						if (!client.usable) throw error; // Connection trouble is not a bad email.
						log(`An AMC email needs a look: ${(error as Error).message}`);
						result.unclear++;
						folder = Folder.Failed;
					}
				}
				if (!(await client.messageMove(String(uid), folder, { uid: true }))) {
					throw new Error(`an email could not be moved to ${folder}`);
				}
			}
		} finally {
			lock.release();
		}
		await client.logout();
		return result;
	} finally {
		clearTimeout(timer);
		client.close();
	}
}

async function fetchSource(client: ImapFlow, uid: number): Promise<Uint8Array> {
	const message = await client.fetchOne(String(uid), { source: true }, { uid: true });
	const source = message ? message.source : undefined;
	if (!source) throw new Error("the email could not be downloaded");
	return source;
}
