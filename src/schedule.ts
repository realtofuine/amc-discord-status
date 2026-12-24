export interface Showing {
	confirmation: string;
	orderNumber: string | null;
	title: string;
	/** Listed showtime, Unix milliseconds. */
	start: number;
	runtimeMinutes: number | null;
	runtimeCheckedAt: number | null;
	posterUrl: string | null;
	/** The booking's address in the form emailKey gives, or null if unknown. */
	email: string | null;
	/** The Discord account linked to that address, if any. */
	account: string | null;
	cancelled: boolean;
}

const MINUTE = 60_000;
const TRAILERS_MINUTES = 30;
const FALLBACK_RUNTIME_MINUTES = 150;

export function endOf(showing: Pick<Showing, "start" | "runtimeMinutes">): number {
	const runtime = showing.runtimeMinutes || FALLBACK_RUNTIME_MINUTES;
	return showing.start + (TRAILERS_MINUTES + runtime) * MINUTE;
}

/** The showing whose status should be up now. If several overlap, the latest start wins. */
export function activeShowing(
	showings: readonly Showing[],
	now: number,
	startDelayMinutes = 0,
): Showing | undefined {
	return showings
		.filter((s) => !s.cancelled && s.start + startDelayMinutes * MINUTE <= now && now < endOf(s))
		.sort((a, b) => b.start - a.start || a.confirmation.localeCompare(b.confirmation))[0];
}
