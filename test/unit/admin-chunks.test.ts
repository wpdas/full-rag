import { describe, expect, it } from "vitest";
import { isShortPage, revisionChanged } from "../../admin/src/lib/chunks.js";

describe("isShortPage", () => {
	it("calls a full page that has more after it whole", () => {
		// 20 of a limit of 20, and the document holds more: not short.
		expect(isShortPage(20, 20, 100, 0)).toBe(false);
	});

	it("calls a page short one chunk under the limit while there is more", () => {
		// Both sides of the limit: 20 is whole, 19 is short.
		expect(isShortPage(20, 20, 100, 0)).toBe(false);
		expect(isShortPage(19, 20, 100, 0)).toBe(true);
	});

	it("calls the last page short too, when it holds less than the remainder", () => {
		// 25 chunks, read from 20 with a limit of 20: the last page should hold the 5 that remain.
		// Both sides of that: 5 is the whole remainder, 4 is short — chunks went missing under way.
		expect(isShortPage(5, 20, 25, 20)).toBe(false);
		expect(isShortPage(4, 20, 25, 20)).toBe(true);
	});

	it("calls a last page whole when the document holds less than the limit", () => {
		// 8 chunks of a limit of 20, read from 0: the one page holds the whole document.
		expect(isShortPage(8, 20, 8, 0)).toBe(false);
		expect(isShortPage(7, 20, 8, 0)).toBe(true);
	});

	it("calls an empty page short when the answer says there is more", () => {
		expect(isShortPage(0, 20, 100, 0)).toBe(true);
	});
});

describe("revisionChanged", () => {
	it("takes the first page as the revision, and never restarts on it", () => {
		expect(revisionChanged(null, "r1")).toBe(false);
	});

	it("does not restart while the revision is the one the chunks belong to", () => {
		expect(revisionChanged("r1", "r1")).toBe(false);
	});

	it("restarts when a later page carries another revision", () => {
		expect(revisionChanged("r1", "r2")).toBe(true);
	});
});
