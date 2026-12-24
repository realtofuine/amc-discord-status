import { expect, test } from "vitest";
import { pickMovie, searchTitle, Tmdb } from "../src/tmdb.ts";

const now = Date.parse("2030-03-05");

test("strips format suffixes but not titles", () => {
	expect(searchTitle("Example Movie - IMAX 3D")).toBe("Example Movie");
	expect(searchTitle("Example Movie (Dolby Cinema at AMC)")).toBe("Example Movie");
	expect(searchTitle("Example Movie")).toBe("Example Movie");
	expect(searchTitle("IMAX")).toBe("IMAX");
});

test("prefers the exact title, then the release nearest the showtime", () => {
	const movies = [
		{ id: 1, title: "Dune", release_date: "1984-12-14" },
		{ id: 2, title: "Dune", release_date: "2030-03-01" },
		{ id: 3, title: "Dune: Behind the Scenes", release_date: "2030-03-05" },
		{ id: 4, title: "Dune" },
	];
	expect(pickMovie(movies, "DUNE", now)?.id).toBe(2);
	expect(pickMovie(movies, "Something Else", now)).toBeUndefined();
	expect(pickMovie([movies[0] as never], "Dune 40th Anniversary", now)?.id).toBe(1);
});

test("looks up runtime and poster, treating 0 as unknown, and never exposes the key", async () => {
	const replies: unknown[] = [
		{ results: [{ id: 7, title: "Dune" }] },
		{ runtime: 120, poster_path: "/abc-1.jpg" },
		{ results: [{ id: 7, title: "Dune" }] },
		{ runtime: 0, poster_path: "//evil.test/x" },
		{ results: [] },
	];
	const tmdb = new Tmdb("KEY", async () => Response.json(replies.shift()));
	expect(await tmdb.lookUp("Dune", now)).toEqual({
		runtimeMinutes: 120,
		posterUrl:
			"https://wsrv.nl/?url=image.tmdb.org/t/p/w500/abc-1.jpg&w=512&h=512&fit=contain&cbg=transparent&output=png",
	});
	expect(await tmdb.lookUp("Dune", now)).toEqual({ runtimeMinutes: null, posterUrl: null });
	expect(await tmdb.lookUp("Dune", now)).toBeNull();
	const broken = new Tmdb("KEY", async (url) => {
		throw new Error(String(url));
	});
	await expect(broken.lookUp("Dune", now)).rejects.toThrow(/^(?!.*KEY).+$/);
});
