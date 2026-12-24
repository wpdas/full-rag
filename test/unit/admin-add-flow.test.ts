import { describe, expect, it } from "vitest";
import { cancelMode, fileAfterKindChange } from "../../admin/src/lib/add-flow.js";

describe("fileAfterKindChange", () => {
	it("keeps the file while the kind stays file", () => {
		const file = new File(["x"], "a.txt");
		expect(fileAfterKindChange(file, "file")).toBe(file);
	});

	it("lets the file go when the kind moves away, so it is never sent unseen", () => {
		const file = new File(["x"], "a.txt");
		expect(fileAfterKindChange(file, "url")).toBeNull();
		expect(fileAfterKindChange(file, "text")).toBeNull();
	});

	it("keeps nothing when there is no file to begin with", () => {
		expect(fileAfterKindChange(null, "file")).toBeNull();
	});
});

describe("cancelMode", () => {
	it("is the link to leave while nothing is sent", () => {
		expect(cancelMode(false, false)).toBe("cancel");
		expect(cancelMode(false, true)).toBe("cancel");
	});

	it("is off for a single document while it is sent, the service finishing it anyway", () => {
		expect(cancelMode(true, false)).toBe("disabled");
	});

	it("becomes Stop after this one for a queue of URLs", () => {
		expect(cancelMode(true, true)).toBe("stop");
	});
});
