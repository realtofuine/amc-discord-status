/**
 * One spelling per mailbox: ignores capitals and anything after a "+", and for Gmail also dots,
 * so jo.do+amc@gmail.com and jodo@gmail.com are the same person.
 */
export function emailKey(address: string): string {
	const lower = address.trim().toLowerCase();
	const at = lower.lastIndexOf("@");
	if (at < 1) return lower;
	const domain = lower.slice(at + 1).replace(/^googlemail\.com$/, "gmail.com");
	const [name = ""] = lower.slice(0, at).split("+");
	return `${domain === "gmail.com" ? name.replaceAll(".", "") : name}@${domain}`;
}

export function isEmail(text: string): boolean {
	return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text);
}

export function isAmc(address: string): boolean {
	return /@(?:[a-z0-9-]+\.)*amctheatres\.com$/.test(address.trim().toLowerCase());
}

export interface Headers {
	from: string;
	to: readonly string[];
	/** Gmail adds this when a filter forwards: the old mailbox, then the new one. */
	forwardedFor?: string | undefined;
}

/**
 * The booking's email address. A filter keeps AMC as the sender and the original recipient; an
 * email forwarded by hand comes from the person instead. Prefers an address that is linked.
 */
export function bookingEmail(
	{ from, to, forwardedFor }: Headers,
	isLinked: (address: string) => boolean,
): string | null {
	const candidates = isAmc(from)
		? [...to, forwardedFor?.trim().split(/[\s,]+/)[0] ?? ""].filter(isEmail)
		: [from];
	const found = candidates.find(isLinked) ?? candidates[0];
	return found ? emailKey(found) : null;
}
