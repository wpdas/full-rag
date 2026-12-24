import { describe, expect, it } from "vitest";
import { SIGN_OUT_FAILED_MESSAGE, signOutOutcome } from "../../admin/src/lib/sign-out.js";

describe("signOutOutcome", () => {
	it("ends at the login on the success of the request", () => {
		expect(signOutOutcome(undefined)).toBe("signed_out");
	});

	it("ends at the login on a 401: the session was already gone", () => {
		expect(signOutOutcome({ status: 401, code: "unauthorized", message: "no" })).toBe("signed_out");
	});

	it("leaves the operator signed in on any other failure", () => {
		expect(signOutOutcome({ status: 500, code: "x", message: "boom" })).toBe("still_signed_in");
		expect(signOutOutcome({ status: 0, code: "network_error", message: "x" })).toBe(
			"still_signed_in",
		);
		expect(signOutOutcome(new Error("boom"))).toBe("still_signed_in");
	});

	it("names the failure in the words the frame shows", () => {
		expect(SIGN_OUT_FAILED_MESSAGE).toBe("You are still signed in. Sign out failed, try again.");
	});
});
