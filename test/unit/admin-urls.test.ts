import { describe, expect, it } from "vitest";
import { parseUrls } from "../../admin/src/lib/urls.js";

describe("parseUrls", () => {
	it("reads one URL per line, in order", () => {
		expect(
			parseUrls(
				"https://example.com/help/start\nhttps://example.com/help/invoices\nhttp://a.com/faq",
			),
		).toEqual({
			valid: [
				"https://example.com/help/start",
				"https://example.com/help/invoices",
				"http://a.com/faq",
			],
			invalid: [],
		});
	});

	it("ignores the blanks, around and between the lines", () => {
		expect(parseUrls("\n\nhttps://a.com\n   \n\t\nhttps://b.com\n")).toEqual({
			valid: ["https://a.com", "https://b.com"],
			invalid: [],
		});
	});

	it("trims each line before reading it", () => {
		expect(parseUrls("  https://a.com  ")).toEqual({ valid: ["https://a.com"], invalid: [] });
	});

	it("ignores a repeat, keeping the first place", () => {
		expect(parseUrls("https://a.com\nhttps://b.com\nhttps://a.com")).toEqual({
			valid: ["https://a.com", "https://b.com"],
			invalid: [],
		});
	});

	it("takes only http and https, and keeps the rest as the lines to show", () => {
		// ftp, a script, a bare host and a protocol-relative address are not pages the service fetches.
		expect(parseUrls("ftp://a.com\njavascript:alert(1)\nexample.com\n//a.com")).toEqual({
			valid: [],
			invalid: ["ftp://a.com", "javascript:alert(1)", "example.com", "//a.com"],
		});
	});

	it("keeps the valid and the invalid apart, each in its order", () => {
		expect(parseUrls("https://a.com\nbad line\nhttps://b.com\nalso bad\nhttps://a.com")).toEqual({
			valid: ["https://a.com", "https://b.com"],
			invalid: ["bad line", "also bad"],
		});
	});

	it("shows a repeated invalid line once", () => {
		expect(parseUrls("bad\nbad\nworse\nbad")).toEqual({ valid: [], invalid: ["bad", "worse"] });
	});

	it("reads an empty field as nothing", () => {
		expect(parseUrls("")).toEqual({ valid: [], invalid: [] });
		expect(parseUrls("  \n  ")).toEqual({ valid: [], invalid: [] });
	});

	it("keeps the line as it was typed, protocol and all", () => {
		// The service fetches what the operator typed; the panel does not rewrite the address.
		expect(parseUrls("HTTPS://A.COM/Path?x=1#y")).toEqual({
			valid: ["HTTPS://A.COM/Path?x=1#y"],
			invalid: [],
		});
	});
});
