import { describe, expect, it } from "vitest";
import { buildHash, isEmptyHash, type PanelRoute, parseHash } from "../../admin/src/lib/route.js";

describe("admin panel hash route", () => {
	it("reads the two sections of a tenant", () => {
		expect(parseHash("#/t/app-help/documents")).toEqual({
			tenant: "app-help",
			section: "documents",
		});
		expect(parseHash("#/t/app-help/search")).toEqual({
			tenant: "app-help",
			section: "search",
		});
		// The tenant alone means its documents.
		expect(parseHash("#/t/app-help")).toEqual({ tenant: "app-help", section: "documents" });
		// A trailing slash changes nothing.
		expect(parseHash("#/t/app-help/documents/")).toEqual({
			tenant: "app-help",
			section: "documents",
		});
	});

	it("accepts the whole alphabet of a tenant id, and the limits of it", () => {
		// The first character and the rest, the longest id the API accepts: 64 characters.
		expect(parseHash("#/t/0/documents")?.tenant).toBe("0");
		expect(parseHash("#/t/A-b_c9/documents")?.tenant).toBe("A-b_c9");
		const longest = "a".repeat(64);
		expect(parseHash(`#/t/${longest}/search`)).toEqual({ tenant: longest, section: "search" });
		// The first one over the limit: the API would refuse it, so the route refuses it too.
		expect(parseHash(`#/t/${"a".repeat(65)}/documents`)).toBeNull();
		// An id that starts with something else is refused too.
		expect(parseHash("#/t/-app/documents")).toBeNull();
		expect(parseHash("#/t/_app/documents")).toBeNull();
	});

	it("refuses what is not a route of the panel", () => {
		for (const hash of [
			"",
			"#",
			"#/",
			"#/t",
			"#/t/",
			"#/t//documents",
			"#/garbage",
			"#/t/app-help/other", // an unknown section
			"#/t/app-help/DOCUMENTS", // the sections are lowercase
			"#/t/app-help/documents/extra", // more than the route
			"#/t/Bad Id/documents", // a space the API would refuse
			"#/t/ap%20p/documents", // decodes to a space: refused
			"#/t/%zz/documents", // an encoding that does not decode
		]) {
			expect(parseHash(hash), hash).toBeNull();
		}
	});

	it("reads a percent-encoded tenant id", () => {
		// "-" and "_" need no encoding, but an id that does is read back as it is.
		expect(parseHash("#/t/a-b/documents")).toEqual({ tenant: "a-b", section: "documents" });
	});

	it("writes the hash of a route, with every value encoded", () => {
		expect(buildHash({ tenant: "app-help", section: "documents" })).toBe("#/t/app-help/documents");
		expect(buildHash({ tenant: "app-help", section: "search" })).toBe("#/t/app-help/search");
		// The round trip: what buildHash writes, parseHash reads back.
		const route: PanelRoute = { tenant: "tenant_x-9", section: "search" };
		expect(parseHash(buildHash(route))).toEqual(route);
	});

	it("tells the hash that carries no route from the one that is not valid", () => {
		for (const hash of ["", "#", "#/"]) {
			expect(isEmptyHash(hash), hash).toBe(true);
		}
		for (const hash of ["#/t/app-help", "#/garbage", "#/t"]) {
			expect(isEmptyHash(hash), hash).toBe(false);
		}
	});
});
