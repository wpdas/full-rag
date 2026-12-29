import { describe, expect, it } from "vitest";
import {
	buildHash,
	isEmptyHash,
	isServiceAddress,
	type PanelRoute,
	parseHash,
	routeName,
	routeTenant,
} from "../../admin/src/lib/route.js";

const DOC = "3f0c2a9e-51d7-4b7e-9a35-0c6b7f1f2d10";

describe("admin panel hash route", () => {
	it("reads the sections of a tenant", () => {
		expect(parseHash("#/t/app-help/documents")).toEqual({ kind: "documents", tenant: "app-help" });
		expect(parseHash("#/t/app-help/search")).toEqual({ kind: "search", tenant: "app-help" });
		expect(parseHash("#/t/app-help/add")).toEqual({ kind: "add", tenant: "app-help" });
		// The tenant alone means its documents.
		expect(parseHash("#/t/app-help")).toEqual({ kind: "documents", tenant: "app-help" });
		// A trailing slash changes nothing.
		expect(parseHash("#/t/app-help/documents/")).toEqual({
			kind: "documents",
			tenant: "app-help",
		});
	});

	it("reads the page of one document and its replace", () => {
		expect(parseHash(`#/t/app-help/d/${DOC}`)).toEqual({
			kind: "document",
			tenant: "app-help",
			docId: DOC,
		});
		expect(parseHash(`#/t/app-help/d/${DOC}/replace`)).toEqual({
			kind: "replace",
			tenant: "app-help",
			docId: DOC,
		});
		expect(parseHash(`#/t/app-help/d/${DOC}/replace/`)).toEqual({
			kind: "replace",
			tenant: "app-help",
			docId: DOC,
		});
	});

	it("accepts the whole alphabet of a tenant id, and the limits of it", () => {
		// The first character and the rest, the longest id the API accepts: 64 characters.
		expect(routeTenant(parseHash("#/t/0/documents"))).toBe("0");
		expect(routeTenant(parseHash("#/t/A-b_c9/documents"))).toBe("A-b_c9");
		const longest = "a".repeat(64);
		expect(parseHash(`#/t/${longest}/search`)).toEqual({ kind: "search", tenant: longest });
		// The first one over the limit: the API would refuse it, so the route refuses it too.
		expect(parseHash(`#/t/${"a".repeat(65)}/documents`)).toBeNull();
		// An id that starts with something else is refused too.
		expect(parseHash("#/t/-app/documents")).toBeNull();
		expect(parseHash("#/t/_app/documents")).toBeNull();
	});

	it("refuses a doc_id the API would refuse", () => {
		// The API answers with z.uuid(): only the 8-4-4-4-12 hex shape is a document route.
		for (const docId of [
			"",
			"not-a-uuid",
			DOC.slice(0, 8), // too short
			`${DOC.slice(0, 8)}-${DOC.slice(9, 23)}`, // a dash too few
			`${DOC}x`, // a character too many
			`z${DOC.slice(1)}`, // not hex
		]) {
			expect(parseHash(`#/t/app-help/d/${docId}`), docId).toBeNull();
		}
		// Uppercase hex is the same uuid, so it is read too.
		expect(parseHash(`#/t/app-help/d/${DOC.toUpperCase()}`)).toEqual({
			kind: "document",
			tenant: "app-help",
			docId: DOC.toUpperCase(),
		});
		// "replace" is lowercase only.
		expect(parseHash(`#/t/app-help/d/${DOC}/REPLACE`)).toBeNull();
		// A document route with more after it is not a route.
		expect(parseHash(`#/t/app-help/d/${DOC}/extra`)).toBeNull();
		expect(parseHash(`#/t/app-help/d/${DOC}/replace/extra`)).toBeNull();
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
			"#/t/app-help/search/extra",
			"#/t/app-help/d", // a document route without its id
			`#/t/app-help/documents/${DOC}`, // a doc id is only under /d/
			"#/t/Bad Id/documents", // a space the API would refuse
			"#/t/ap%20p/documents", // decodes to a space: refused
			"#/t/%zz/documents", // an encoding that does not decode
			"#/t/app-help/d/%zz", // a doc id that does not decode
		]) {
			expect(parseHash(hash), hash).toBeNull();
		}
	});

	it("writes the hash of a route, with every value encoded", () => {
		expect(buildHash({ kind: "documents", tenant: "app-help" })).toBe("#/t/app-help/documents");
		expect(buildHash({ kind: "search", tenant: "app-help" })).toBe("#/t/app-help/search");
		expect(buildHash({ kind: "add", tenant: "app-help" })).toBe("#/t/app-help/add");
		expect(buildHash({ kind: "document", tenant: "app-help", docId: DOC })).toBe(
			`#/t/app-help/d/${DOC}`,
		);
		expect(buildHash({ kind: "replace", tenant: "app-help", docId: DOC })).toBe(
			`#/t/app-help/d/${DOC}/replace`,
		);
		// The round trip: what buildHash writes, parseHash reads back, for every kind.
		const routes: PanelRoute[] = [
			{ kind: "documents", tenant: "tenant_x-9" },
			{ kind: "search", tenant: "tenant_x-9" },
			{ kind: "add", tenant: "tenant_x-9" },
			{ kind: "document", tenant: "tenant_x-9", docId: DOC },
			{ kind: "replace", tenant: "tenant_x-9", docId: DOC },
		];
		for (const route of routes) {
			expect(parseHash(buildHash(route)), route.kind).toEqual(route);
		}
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

describe("the routes without a tenant", () => {
	it("reads the keys page and the sections of the help", () => {
		expect(parseHash("#/keys")).toEqual({ kind: "keys" });
		// A trailing slash changes nothing, as in the tenant routes.
		expect(parseHash("#/keys/")).toEqual({ kind: "keys" });
		expect(parseHash("#/help")).toEqual({ kind: "help", section: "start" });
		expect(parseHash("#/help/")).toEqual({ kind: "help", section: "start" });
		expect(parseHash("#/help/command")).toEqual({ kind: "help", section: "command" });
		expect(parseHash("#/help/application")).toEqual({ kind: "help", section: "application" });
		expect(parseHash("#/help/errors")).toEqual({ kind: "help", section: "errors" });
	});

	it("refuses what is not one of those pages", () => {
		for (const hash of [
			"#/keys/extra", // more than the route
			"#/keys/keys",
			"#/help/keys", // a section that does not exist
			"#/help/Start", // the sections are lowercase
			"#/helpx",
			"#/key",
			"#/helpp",
			"#/t/keys/extra/extra/extra", // the tenant routes keep their own shape
		]) {
			expect(parseHash(hash), hash).toBeNull();
		}
	});

	it("tells the addresses of the service that are not pages from the others", () => {
		// These aim at the keys or the help but are not pages of them: the panel says the page
		// does not exist, and not that an id of a tenant or of a document is not valid.
		for (const hash of [
			"#/help/foo",
			"#/keys/x",
			"#/help/keys",
			"#/keys/extra",
			"#/help/",
			"#/keys/",
		]) {
			expect(isServiceAddress(hash), hash).toBe(true);
		}
		for (const hash of ["#/x", "#/t/keys", "#/helpx", "#/key", "", "#", "#/t/app-help"]) {
			expect(isServiceAddress(hash), hash).toBe(false);
		}
	});

	it("opens a tenant called keys or help at its own address", () => {
		// The service pages and the tenants with those names do not mix: `#/t/keys` is a tenant.
		expect(parseHash("#/t/keys")).toEqual({ kind: "documents", tenant: "keys" });
		expect(parseHash("#/t/help")).toEqual({ kind: "documents", tenant: "help" });
		expect(parseHash("#/t/keys/search")).toEqual({ kind: "search", tenant: "keys" });
		expect(parseHash("#/t/help/documents")).toEqual({ kind: "documents", tenant: "help" });
	});

	it("writes the hash of those pages, and reads it back", () => {
		expect(buildHash({ kind: "keys" })).toBe("#/keys");
		expect(buildHash({ kind: "help", section: "start" })).toBe("#/help");
		expect(buildHash({ kind: "help", section: "command" })).toBe("#/help/command");
		expect(buildHash({ kind: "help", section: "application" })).toBe("#/help/application");
		expect(buildHash({ kind: "help", section: "errors" })).toBe("#/help/errors");
		const routes: PanelRoute[] = [
			{ kind: "keys" },
			{ kind: "help", section: "start" },
			{ kind: "help", section: "command" },
			{ kind: "help", section: "application" },
			{ kind: "help", section: "errors" },
		];
		for (const route of routes) {
			expect(parseHash(buildHash(route)), route.kind).toEqual(route);
		}
	});

	it("names the page for the title and the menu summary, and tells the tenant of none", () => {
		expect(routeName({ kind: "keys" })).toBe("API keys");
		expect(routeName({ kind: "help", section: "start" })).toBe("Help: start here");
		expect(routeName({ kind: "help", section: "command" })).toBe("Help: the fullrag command");
		expect(routeName({ kind: "help", section: "application" })).toBe("Help: from an application");
		expect(routeName({ kind: "help", section: "errors" })).toBe("Help: errors");
		expect(routeName({ kind: "documents", tenant: "app-help" })).toBe("app-help");
		// The pages without a tenant have no tenant for the menu to mark.
		expect(routeTenant({ kind: "keys" })).toBeNull();
		expect(routeTenant({ kind: "help", section: "errors" })).toBeNull();
		expect(routeTenant(null)).toBeNull();
		expect(routeTenant({ kind: "documents", tenant: "app-help" })).toBe("app-help");
		expect(routeTenant(parseHash("#/t/keys/search"))).toBe("keys");
	});
});
