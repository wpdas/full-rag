import { describe, expect, it } from "vitest";
import { closesOnCancel } from "../../admin/src/lib/delete-flow.js";

describe("closesOnCancel", () => {
	it("closes on Esc or Keep it whenever no delete is in flight", () => {
		expect(closesOnCancel(false)).toBe(true);
	});

	it("does not close while the delete is in flight: the document is being removed", () => {
		expect(closesOnCancel(true)).toBe(false);
	});
});
