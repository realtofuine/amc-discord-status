import { DateTime } from "luxon";
import { toLines } from "./parser.ts";
import type { Showing } from "./schedule.ts";

/**
 * Refund, cancellation and reschedule emails.
 *
 * AMC's cancellation email lists each refunded ticket, so those are read directly. No real
 * reschedule email has been seen. For that and anything else, this looks for the numbers and
 * showtimes of tickets we already know, and gives up when the meaning is not clear.
 */

export type Kind = "cancel" | "move" | "unclear";
export type Action = { cancel: string[] } | { move: string; start: number };

const CANCEL = /\brefund|\bcancel/i;
const MOVE = /\breschedul|\bpostpone|\bexchang|showtime\b.*\bchang|\bchang.*\bshowtime/i;
// Ordinary order emails also mention refunds, so in the body only clear statements count.
const CANCEL_BODY =
	/\b(?:has|have|was|were|is|are) (?:now |been |successfully )*(?:refunded|cancell?ed)\b|\brefund (?:confirmation|total|amount)\b|\byour refund\b/i;
const MOVE_BODY =
	/\b(?:has|have|was|were) (?:now |been |successfully )*(?:rescheduled|postponed|exchanged)\b|\b(?:showtime|date|time) (?:has|was) (?:now |been )*(?:changed|updated|moved)\b|\bnew (?:showtime|date|time) ?:/i;
const REFUND_DETAILS = /^Ticket Refund Details$/i;
const REFUNDED = /^Confirmation\s*#?\s*:?\s*(\d{6,})?$/i;
const PARTIAL = /\bpartial/i;

export function isChangeSubject(subject: string): boolean {
	return CANCEL.test(subject) || MOVE.test(subject);
}

/** Undefined for an ordinary order. */
export function changeKind(subject: string, body: string): Kind | undefined {
	// Joined with spaces because a forwarded email can wrap in the middle of a sentence.
	const text = toLines(body).join(" ");
	const cancel = CANCEL.test(subject) || CANCEL_BODY.test(text);
	const move = MOVE.test(subject) || MOVE_BODY.test(text);
	if (!cancel && !move) return undefined;
	if ((cancel && move) || PARTIAL.test(`${subject}\n${text}`)) return "unclear";
	return cancel ? "cancel" : "move";
}

// Orders say "9:50 PM", cancellations "21:50".
const TIME = String.raw`\d{1,2}:\d{2}(?:\s*[ap]\.?m\b\.?)?`;
const DATE = String.raw`\d{1,2}/\d{1,2}/\d{4}|[a-z]{3,9}\.? \d{1,2}, \d{4}`;
const GAP = String.raw`\s*(?:,|at|on|-|–)?\s*(?:[a-z]+day,?\s*)?`;
const SHOWTIMES = new RegExp(`(${TIME})${GAP}(${DATE})|(${DATE})${GAP}(${TIME})`, "gi");

/** Every distinct showtime in the text, in Unix milliseconds. */
export function findShowtimes(text: string, zone: string): number[] {
	const found = new Set<number>();
	for (const [, time1, date1, date2, time2] of text.matchAll(SHOWTIMES)) {
		const time = (time1 ?? time2 ?? "").replace(/[\s.]/g, "").toUpperCase();
		const date = (date1 ?? date2 ?? "").replace(".", "");
		const clock = /M$/.test(time) ? "h:mma" : "H:mm";
		for (const format of ["M/d/yyyy", "LLLL d, yyyy", "LLL d, yyyy"]) {
			const at = DateTime.fromFormat(`${date} ${time}`, `${format} ${clock}`, {
				zone,
				locale: "en-US",
			});
			if (at.isValid) found.add(at.toMillis());
		}
	}
	return [...found];
}

/** Whether the email names a ticket or order that is already stored. */
export function namesKnownTicket(
	subject: string,
	body: string,
	showings: readonly Showing[],
): boolean {
	const numbers = new Set(`${subject}\n${toLines(body).join("\n")}`.match(/\d{6,}/g));
	return showings.some(
		(s) => numbers.has(s.confirmation) || (s.orderNumber !== null && numbers.has(s.orderNumber)),
	);
}

/** The tickets AMC's cancellation email says were refunded. */
export function refundedTickets(body: string): string[] {
	const lines = toLines(body);
	const start = lines.findIndex((line) => REFUND_DETAILS.test(line));
	if (start < 0) return [];
	return lines.slice(start).flatMap((line, index, all) => {
		const match = REFUNDED.exec(line);
		if (!match) return [];
		const number = match[1] ?? all[index + 1] ?? "";
		return /^\d{6,}$/.test(number) ? [number] : [];
	});
}

/** What to do about tickets, or undefined if that is not clear. */
export function decideChange(
	subject: string,
	body: string,
	zone: string,
	showings: readonly Showing[],
): Action | undefined {
	const kind = changeKind(subject, body);
	// Works for tickets that are not stored too: the booking may be read after its cancellation.
	const refunded = kind === "cancel" ? refundedTickets(body) : [];
	if (refunded.length > 0) return { cancel: refunded };

	const text = `${subject}\n${toLines(body).join("\n")}`;
	const numbers = new Set(text.match(/\d{6,}/g));
	const exact = showings.filter((s) => numbers.has(s.confirmation));
	const sameOrder = showings.filter((s) => s.orderNumber && numbers.has(s.orderNumber));
	// An order number alone does not say which of several tickets is meant.
	const matches = exact.length > 0 ? exact : sameOrder.length === 1 ? sameOrder : [];
	const [only] = matches;
	if (!only) return undefined;

	if (kind === "cancel") return { cancel: matches.map((s) => s.confirmation) };
	if (kind !== "move" || matches.length > 1) return undefined;
	const times = findShowtimes(text, zone).filter((time) => time !== only.start);
	const [start] = times;
	return times.length === 1 && start !== undefined ? { move: only.confirmation, start } : undefined;
}
