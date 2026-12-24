import { describe, expect, it } from "vitest";
import { formatCount, formatScore, formatUtcTimestamp } from "../../admin/src/lib/format.js";

describe("formatUtcTimestamp", () => {
	it("reads an instant of the API as YYYY-MM-DD HH:mm in UTC", () => {
		expect(formatUtcTimestamp("2026-12-22T14:03:45.123Z")).toBe("2026-12-22 14:03");
	});

	it("pads the month, the day, the hour and the minute", () => {
		expect(formatUtcTimestamp("2026-01-05T09:05:00.000Z")).toBe("2026-01-05 09:05");
	});

	it("reads both sides of the day", () => {
		expect(formatUtcTimestamp("2026-12-22T00:00:59.000Z")).toBe("2026-12-22 00:00");
		expect(formatUtcTimestamp("2026-12-22T23:59:00.000Z")).toBe("2026-12-22 23:59");
	});

	it("shows a value that is not an instant as it came, never as Invalid Date", () => {
		expect(formatUtcTimestamp("not a date")).toBe("not a date");
		expect(formatUtcTimestamp("")).toBe("");
	});
});

describe("formatScore", () => {
	it("reads a score with three decimals", () => {
		expect(formatScore(0.78)).toBe("0.780");
		expect(formatScore(0.5)).toBe("0.500");
		expect(formatScore(1)).toBe("1.000");
		expect(formatScore(0)).toBe("0.000");
	});
});

describe("formatCount", () => {
	it("is singular at exactly one, the count the panel showed as wrong", () => {
		expect(formatCount(1, "chunk")).toBe("1 chunk");
		expect(formatCount(1, "document")).toBe("1 document");
	});

	it("is plural on both sides of one: zero and two", () => {
		expect(formatCount(0, "document")).toBe("0 documents");
		expect(formatCount(2, "chunk")).toBe("2 chunks");
		expect(formatCount(50, "document")).toBe("50 documents");
	});
});
