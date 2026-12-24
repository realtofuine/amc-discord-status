import { ImapFlow } from "imapflow";
import PostalMime from "postal-mime";
import { type Action, CHANGE_WORDS, changeKind, decideChange, isChangeSubject } from "./changes.ts";
import { htmlToText, isAllowedSender, isOrderSubject, parseOrder, type Ticket } from "./parser.ts";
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
	forwarders: readonly string[];
	/** Must store the tickets before returning: the email is moved afterwards. */
	save: (tickets: Ticket[]) => void;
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
}

async function readBodies(source: Uint8Array): Promise<string[]> {
	const mail = await PostalMime.parse(source);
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
	return firstWorking(await readBodies(source), (body) => parseOrder(body, zone));
}

/** Stores what one email says, and returns what it was. Throws if that is not clear. */
export async function handleMessage(
	source: Uint8Array,
	subject: string,
	messageId: string,
	options: Pick<MailOptions, "zone" | "save" | "showings" | "applyChange" | "isChangeApplied">,
): Promise<"order" | "change"> {
	const bodies = await readBodies(source);
	if (!bodies.some((body) => changeKind(subject, body))) {
		options.save(firstWorking(bodies, (body) => parseOrder(body, options.zone)));
		return "order";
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
 * Handles AMC's order, refund and reschedule emails in the inbox, oldest first.
 * Anything else (such as Gmail's forwarding confirmation) is left untouched.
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

		const result: MailResult = { unclear: 0, changed: 0 };
		const lock = await client.getMailboxLock("INBOX");
		try {
			const uids = await client.search(
				{
					or: ["AMC Order Number", ...CHANGE_WORDS].map((subject) => ({ subject })),
				},
				{ uid: true },
			);
			if (!uids) throw new Error("the mail server rejected the search");
			for (const uid of uids) {
				const meta = await client.fetchOne(
					String(uid),
					{ envelope: true, size: true },
					{ uid: true },
				);
				if (!meta) continue;
				const subject = meta.envelope?.subject ?? "";
				const isOrder = isOrderSubject(subject);
				const allowed = isAllowedSender(
					meta.envelope?.from?.[0]?.address ?? "",
					options.forwarders,
				);
				if (!isOrder && !(allowed && isChangeSubject(subject))) continue;
				let folder: Folder = Folder.Processed;
				if (!allowed) {
					log("Ignored an order email from a sender that is not allowed.");
					folder = Folder.Ignored;
				} else {
					try {
						if ((meta.size ?? 0) > MAX_BYTES) throw new Error("the email is too large");
						const source = await fetchSource(client, uid);
						const messageId = meta.envelope?.messageId ?? "";
						const kind = await handleMessage(source, subject, messageId, options);
						if (kind === "change") result.changed++;
						log(kind === "change" ? "Applied a refund or change email." : "Saved an order email.");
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
