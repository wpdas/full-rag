import { describe, expect, it } from "vitest";
import { isShortPage, revisionChanged } from "../../admin/src/lib/chunks.js";

describe("isShortPage", () => {
	it("calls a full page that has more after it whole", () => {
		// 20 of a limit of 20, and the answer says there is more: not short.
		expect(isShortPage(20, 20, 20)).toBe(false);
	});

	it("calls a page short one chunk under the limit while there is more", () => {
		// Both sides of the limit: 20 is whole, 19 is short.
		expect(isShortPage(20, 20, 20)).toBe(false);
		expect(isShortPage(19, 20, 20)).toBe(true);
	});

	it("does not call the last page short, however few chunks it holds", () => {
		// nextFrom null is the end: a short last page is the end, not an update under way.
		expect(isShortPage(5, null, 20)).toBe(false);
		expect(isShortPage(0, null, 20)).toBe(false);
		expect(isShortPage(20, null, 20)).toBe(false);
	});

	it("calls an empty page short when the answer says there is more", () => {
		expect(isShortPage(0, 20, 20)).toBe(true);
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
