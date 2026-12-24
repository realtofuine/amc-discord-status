import { IANAZone } from "luxon";

/** Empty values in .env count as missing. */
export function optional(name: string): string | undefined {
	return process.env[name]?.trim() || undefined;
}

export function required<const Names extends readonly string[]>(
	...names: Names
): Record<Names[number], string> {
	const missing = names.filter((name) => !optional(name));
	if (missing.length > 0) {
		throw new Error(`Not set: ${missing.join(", ")}. Copy .env.example to .env and fill it in.`);
	}
	return Object.fromEntries(names.map((name) => [name, optional(name)])) as Record<
		Names[number],
		string
	>;
}

export function theatreZone(): string {
	const zone = optional("THEATRE_TZ") ?? "America/Chicago";
	if (!IANAZone.isValidZone(zone)) throw new Error(`THEATRE_TZ is not a time zone: ${zone}`);
	return zone;
}

/** Minutes after the listed showtime at which the status starts. */
export function startDelayMinutes(): number {
	const start = optional("STATUS_START") ?? "showtime";
	if (start === "showtime") return 0;
	if (start === "feature") return 30;
	throw new Error("STATUS_START must be showtime or feature");
}

export function allowedForwarders(): string[] {
	return (optional("ALLOWED_FORWARDERS") ?? "")
		.split(",")
		.map((address) => address.trim().toLowerCase())
		.filter(Boolean);
}
