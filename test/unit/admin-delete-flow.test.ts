import { describe, expect, it } from "vitest";
import { closesOnCancel, navigatesAfterDelete } from "../../admin/src/lib/delete-flow.js";

describe("closesOnCancel", () => {
	it("closes on Esc or Keep it whenever no delete is in flight", () => {
		expect(closesOnCancel(false)).toBe(true);
	});

	it("does not close while the delete is in flight: the document is being removed", () => {
		expect(closesOnCancel(true)).toBe(false);
	});
});

describe("navigatesAfterDelete", () => {
	it("navigates while the page is still the one the delete was opened from", () => {
		expect(navigatesAfterDelete("#/t/t-a/documents", "#/t/t-a/documents")).toBe(true);
		expect(navigatesAfterDelete("#/t/t-a/d/doc", "#/t/t-a/d/doc")).toBe(true);
	});

	it("does not navigate a page that was left: the operator keeps where they are", () => {
		expect(navigatesAfterDelete("#/t/t-b/add", "#/t/t-a/d/doc")).toBe(false);
		expect(navigatesAfterDelete("#/t/t-a/search", "#/t/t-a/documents")).toBe(false);
	});
});
