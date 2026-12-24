import { ImapFlow } from "imapflow";
import PostalMime from "postal-mime";
import { htmlToText, isAllowedSender, isOrderSubject, parseOrder, type Ticket } from "./parser.ts";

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
	log?: (message: string) => void;
}

export async function parseMessage(source: Uint8Array, zone: string): Promise<Ticket[]> {
	const mail = await PostalMime.parse(source);
	const bodies = [mail.text, mail.html ? htmlToText(mail.html) : undefined].filter(
		(body): body is string => Boolean(body?.trim()),
	);
	let problem: unknown = new Error("the email has no body");
	for (const body of bodies) {
		try {
			return parseOrder(body, zone);
		} catch (error) {
			problem = error;
		}
	}
	throw problem;
}

/**
 * Handles order emails in the inbox and returns how many could not be read.
 * Anything else (such as Gmail's forwarding confirmation) is left untouched.
 */
export async function pollMail(options: MailOptions): Promise<number> {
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

		let failed = 0;
		const lock = await client.getMailboxLock("INBOX");
		try {
			const uids = await client.search({ subject: "AMC Order Number" }, { uid: true });
			if (!uids) throw new Error("the mail server rejected the search");
			for (const uid of uids) {
				const meta = await client.fetchOne(
					String(uid),
					{ envelope: true, size: true },
					{ uid: true },
				);
				if (!meta || !isOrderSubject(meta.envelope?.subject ?? "")) continue;
				let folder: Folder;
				if (!isAllowedSender(meta.envelope?.from?.[0]?.address ?? "", options.forwarders)) {
					log("Ignored an order email from a sender that is not allowed.");
					folder = Folder.Ignored;
				} else {
					let tickets: Ticket[] | undefined;
					try {
						if ((meta.size ?? 0) > MAX_BYTES) throw new Error("the email is too large");
						const message = await fetchSource(client, uid);
						tickets = await parseMessage(message, options.zone);
					} catch (error) {
						if (!client.usable) throw error; // Connection trouble is not a bad email.
						log(`An order email could not be read: ${(error as Error).message}`);
					}
					if (tickets) options.save(tickets);
					else failed++;
					folder = tickets ? Folder.Processed : Folder.Failed;
					if (tickets) log(`Saved ${tickets.length} ticket(s) from an order email.`);
				}
				if (!(await client.messageMove(String(uid), folder, { uid: true }))) {
					throw new Error(`an email could not be moved to ${folder}`);
				}
			}
		} finally {
			lock.release();
		}
		await client.logout();
		return failed;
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
