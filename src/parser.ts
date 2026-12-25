import { decodeHTML } from "entities";
import { DateTime } from "luxon";

export interface Ticket {
	confirmation: string;
	/** Refund emails may name only the order. */
	orderNumber: string | null;
	title: string;
	/** Listed showtime, Unix milliseconds. */
	start: number;
}

const CONFIRMATION = /^Ticket Confirmation\s*#?\s*:?\s*(\d{6,})?$/i;
const SHOWTIME = /^(\d{1,2}:\d{2}\s*[AP]M)\s+(\d{1,2}\/\d{1,2}\/\d{4})$/i;
/** Gmail writes a picture's alt text like this in plain text, such as the rating after a title. */
const IMAGE_LABEL = /\[image:[^\]]*\]/gi;
const INVISIBLE = /\u00ad|\u034f|[\u200b-\u200f]|\u2060|\ufeff/g;

export function isOrderSubject(subject: string): boolean {
	return /\bAMC\b.*\bOrder Number\b/i.test(subject);
}

/** Whether an email holds a ticket, whatever its subject says. */
export function hasTicket(text: string): boolean {
	const lines = toLines(text);
	return lines.some((line) => CONFIRMATION.test(line)) && lines.some((line) => SHOWTIME.test(line));
}

export function htmlToText(html: string): string {
	return html
		.replace(/<(style|script|head)\b[\s\S]*?<\/\1\s*>/gi, "\n")
		.replace(/<\/?(?:p|div|br|tr|td|th|table|h[1-6]|li)\b[^>]*>/gi, "\n")
		.replace(/<[^>]*>/g, "");
}

export function toLines(text: string): string[] {
	return decodeHTML(text)
		.replace(/<?https?:\/\/[^\s>]+>?/g, "")
		.replace(IMAGE_LABEL, "")
		.replace(INVISIBLE, "")
		.split(/\r?\n/)
		.map(
			(line) =>
				line
					.replace(/^[\s>]+/, "") // Quoting added by a manual forward.
					.replace(/\s+/g, " ")
					.trim()
					.replace(/^\*(.+)\*$/, "$1"), // Bold, as Gmail writes it in plain text.
		)
		.filter(Boolean);
}

/**
 * Reads every ticket in an order. Throws rather than guess, so a layout change is reported
 * instead of silently missing a movie. Error messages never quote the email.
 */
export function parseOrder(text: string, zone: string): Ticket[] {
	const lines = toLines(text);
	const starts = lines.flatMap((line, index) => (CONFIRMATION.test(line) ? [index] : []));
	if (starts.length === 0) throw new Error("no ticket confirmation number found");

	const orderLine = lines.findIndex((line) => /^Order Number\s*:?/i.test(line));
	const orderNumber =
		`${lines[orderLine] ?? ""} ${lines[orderLine + 1] ?? ""}`.match(/\d{6,}/)?.[0] ?? null;

	const tickets = starts.map((start, i) => {
		const block = lines.slice(start, starts[i + 1]);
		const inline = CONFIRMATION.exec(block[0] ?? "")?.[1];
		const confirmation = inline ?? block[1] ?? "";
		if (!/^\d{6,}$/.test(confirmation)) throw new Error("confirmation number is not a number");

		const showtimes = block.filter((line) => SHOWTIME.test(line));
		if (showtimes.length !== 1) {
			throw new Error(`expected one showtime per ticket, found ${showtimes.length}`);
		}
		const showtime = showtimes[0] ?? "";
		const title = block.slice(inline ? 1 : 2, block.indexOf(showtime))[0];
		if (!title) throw new Error("no title found");

		const [, time = "", date = ""] = SHOWTIME.exec(showtime) ?? [];
		const at = DateTime.fromFormat(
			`${date} ${time.replace(/\s+/g, "").toUpperCase()}`,
			"M/d/yyyy h:mma",
			{ zone, locale: "en-US" },
		);
		if (!at.isValid) throw new Error("showtime is not a valid date");
		return { confirmation, orderNumber, title, start: at.toMillis() };
	});

	const outside = lines.slice(0, starts[0]).some((line) => SHOWTIME.test(line));
	if (outside) throw new Error("found a showtime outside a ticket");
	return tickets;
}
