import { describe, expect, it } from "vitest";
import { passesCut, SEARCH_NO_CUT, searchSummary } from "../../admin/src/lib/search.js";

describe("passesCut", () => {
	it("takes the no-cut threshold the service is always asked with", () => {
		// The minimum of the API: nothing is below it, so every passage is returned.
		expect(SEARCH_NO_CUT).toBe(-1);
		expect(passesCut(0, SEARCH_NO_CUT)).toBe(true);
		expect(passesCut(-1, SEARCH_NO_CUT)).toBe(true);
	});

	it("returns a passage at or above the chosen threshold, and not one below it", () => {
		// Both sides of the limit: the score equal to the threshold passes, one below does not.
		expect(passesCut(0.5, 0.5)).toBe(true);
		expect(passesCut(0.51, 0.5)).toBe(true);
		expect(passesCut(0.49, 0.5)).toBe(false);
	});

	it("returns nothing above a threshold of one but a passage of one", () => {
		expect(passesCut(1, 1)).toBe(true);
		expect(passesCut(0.999, 1)).toBe(false);
	});
});

describe("searchSummary", () => {
	it("tells how many passages would be returned, in the words of the design", () => {
		expect(searchSummary(2, 5)).toBe(
			"2 of 5 passages would be returned to the application. The others are shown here only to help you choose the value.",
		);
	});

	it("reads the whole and the nothing", () => {
		expect(searchSummary(5, 5)).toBe(
			"5 of 5 passages would be returned to the application. The others are shown here only to help you choose the value.",
		);
		expect(searchSummary(0, 5)).toBe(
			"0 of 5 passages would be returned to the application. The others are shown here only to help you choose the value.",
		);
	});
});
