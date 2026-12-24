const API = "https://api.themoviedb.org/3";
/**
 * Discord crops images to a square. This public image service fits the whole poster into a
 * transparent one instead. It only ever sees the poster's public address.
 */
const squarePoster = (path: string) =>
	`https://wsrv.nl/?url=image.tmdb.org/t/p/w500${path}&w=512&h=512&fit=contain&cbg=transparent&output=png`;
const FORMAT =
	/\s*[-–:|([]*\s*\b(?:(?:the )?imax(?: 70mm| 3d| experience)?|dolby(?: cinema| 3d)?|reald 3d|laser at amc|prime at amc|3d|70mm|4dx|screenx|open caption(?:ed)?|opening night fan event|fan event|early access|sensory friendly(?: film)?)\b(?: at amc)?\s*[)\]]*\s*$/i;

/** Removes format suffixes such as "IMAX" for searching. The displayed title is unchanged. */
export function searchTitle(title: string): string {
	let current = title.trim();
	for (;;) {
		const next = current.replace(FORMAT, "").trim();
		if (!next || next === current) return current;
		current = next;
	}
}

export interface MovieInfo {
	/** Null if TMDB has no runtime yet. */
	runtimeMinutes: number | null;
	posterUrl: string | null;
}

interface Movie {
	id: number;
	title: string;
	original_title?: string;
	release_date?: string;
}

const normalize = (title: string) =>
	title
		.normalize("NFKD")
		.toLowerCase()
		.replace(/&/g, "and")
		.replace(/[^\p{L}\p{N}]+/gu, "");

/** Exact titles first, then titles containing each other; nearest release to the showtime wins. */
export function pickMovie(movies: readonly Movie[], title: string, start: number) {
	const wanted = normalize(title);
	const names = (m: Movie) => [m.title, m.original_title ?? ""].map(normalize).filter(Boolean);
	const exact = movies.filter((m) => names(m).includes(wanted));
	const similar = movies.filter((m) =>
		names(m).some((name) => name.length >= 4 && (name.includes(wanted) || wanted.includes(name))),
	);
	const distance = (m: Movie) => {
		const released = Date.parse(m.release_date ?? "");
		return Number.isNaN(released) ? Number.POSITIVE_INFINITY : Math.abs(released - start);
	};
	return [...(exact.length > 0 ? exact : similar)].sort((a, b) => {
		const [x, y] = [distance(a), distance(b)];
		return x === y ? 0 : x - y;
	})[0];
}

export class Tmdb {
	readonly #key: string;
	readonly #fetch: typeof fetch;

	constructor(key: string, fetcher: typeof fetch = fetch) {
		this.#key = key;
		this.#fetch = fetcher;
	}

	async #get(path: string, query: Record<string, string> = {}): Promise<unknown> {
		const url = new URL(`${API}${path}`);
		for (const [name, value] of Object.entries(query)) url.searchParams.set(name, value);
		// TMDB issues both a short API key and a longer "read access token".
		const isToken = this.#key.startsWith("eyJ");
		if (!isToken) url.searchParams.set("api_key", this.#key);
		let response: Response;
		try {
			response = await this.#fetch(url, {
				headers: isToken ? { Authorization: `Bearer ${this.#key}` } : {},
				signal: AbortSignal.timeout(20_000),
			});
		} catch {
			throw new Error("TMDB could not be reached"); // Never expose the URL: it holds the key.
		}
		if (!response.ok) throw new Error(`TMDB replied HTTP ${response.status}`);
		return response.json();
	}

	/** Null if there is no match. */
	async lookUp(title: string, start: number): Promise<MovieInfo | null> {
		const query = searchTitle(title);
		const found = (await this.#get("/search/movie", {
			query,
			region: "US",
		})) as {
			results?: Movie[];
		};
		const movie = pickMovie(found.results ?? [], query, start);
		if (!movie) return null;
		const details = (await this.#get(`/movie/${movie.id}`)) as {
			runtime?: number;
			poster_path?: string | null;
		};
		const poster = details.poster_path ?? "";
		return {
			runtimeMinutes: details.runtime && details.runtime > 0 ? details.runtime : null,
			posterUrl: /^\/[\w-]+\.\w+$/.test(poster) ? squarePoster(poster) : null,
		};
	}
}
