import { expect, test } from "vitest";
import { bookingEmail, emailKey, isAmc } from "../src/email.ts";

const AMC = "noreply@email.amctheatres.com";
const linked =
	(...addresses: string[]) =>
	(address: string) =>
		addresses.map(emailKey).includes(emailKey(address));

test("Gmail ignores dots; everyone ignores capitals and +tags", () => {
	for (const same of ["jo.do@gmail.com", " JoDo@Gmail.com", "j.o.d.o+amc@googlemail.com"]) {
		expect(emailKey(same)).toBe("jodo@gmail.com");
	}
	expect(emailKey("Jo.Do+amc@example.com")).toBe("jo.do@example.com");
});

test("knows AMC's own addresses", () => {
	expect(isAmc(AMC)).toBe(true);
	expect(isAmc("x@notamctheatres.com")).toBe(false);
	expect(isAmc("x@amctheatres.com.evil.test")).toBe(false);
});

test("a filter's email belongs to the recipient, a hand-forwarded one to the sender", () => {
	const to = ["Jo.Do@gmail.com"];
	expect(bookingEmail({ from: AMC, to }, linked())).toBe("jodo@gmail.com");
	expect(bookingEmail({ from: "sam@example.com", to: ["bot@gmail.com"] }, linked())).toBe(
		"sam@example.com",
	);
	expect(bookingEmail({ from: AMC, to: [] }, linked())).toBeNull();
});

test("falls back to the mailbox that forwarded it, if only that one is linked", () => {
	const email = {
		from: AMC,
		to: ["old@example.com"],
		forwardedFor: "jo.do@gmail.com bot@gmail.com",
	};
	expect(bookingEmail(email, linked("jodo@gmail.com"))).toBe("jodo@gmail.com");
	expect(bookingEmail(email, linked("jodo@gmail.com", "old@example.com"))).toBe("old@example.com");
	expect(bookingEmail(email, linked())).toBe("old@example.com");
});
