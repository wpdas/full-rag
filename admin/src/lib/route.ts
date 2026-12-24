/**
 * The route of the panel, kept in the URL hash: the sections of a tenant
 * (`#/t/<tenant>/documents|search|add`) and the pages of one document
 * (`#/t/<tenant>/d/<doc_id>` and `.../d/<doc_id>/replace`). The hash is the whole state of the
 * page, so the panel keeps its place when it is served or reloaded, and the history of the browser
 * works. Pure module: no DOM, no React, tested with vitest.
 */

export type PanelRoute =
	| { kind: "documents"; tenant: string }
	| { kind: "search"; tenant: string }
	| { kind: "add"; tenant: string }
	| { kind: "document"; tenant: string; docId: string }
	| { kind: "replace"; tenant: string; docId: string };

/**
 * The same pattern as the API's one (TENANT_ID_PATTERN in src/utils/tenant.ts): a tenant id that
 * the API would refuse never becomes a route, and the page says so instead of showing an error of
 * an API it never asked.
 */
const TENANT_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

/** The shape of a `doc_id`: the API answers with `z.uuid()`, so anything else is refused here. */
const DOC_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const isSection = (value: string): value is "documents" | "search" | "add" =>
	value === "documents" || value === "search" || value === "add";

/**
 * Reads a route from a hash. `#/t/<tenant>` alone means the documents of the tenant. A hash that
 * does not carry a route, or that carries one the API would refuse, gives null.
 */
export function parseHash(hash: string): PanelRoute | null {
	const match = /^#\/t\/([^/]+)(?:\/([^/]+))?(?:\/([^/]+))?(?:\/([^/]+))?\/?$/.exec(hash);
	if (match === null) return null;
	const encodedTenant = match[1];
	if (encodedTenant === undefined) return null;
	let tenant: string;
	try {
		tenant = decodeURIComponent(encodedTenant);
	} catch {
		return null; // a percent-encoding that does not decode
	}
	if (!TENANT_ID_PATTERN.test(tenant)) return null;

	const [first, second, third] = [match[2], match[3], match[4]];
	if (first === undefined) return { kind: "documents", tenant };
	if (second === undefined) {
		// One segment: a section of the tenant, or nothing valid.
		return isSection(first) ? { kind: first, tenant } : null;
	}
	// Two or three segments: only `d/<doc_id>` and `d/<doc_id>/replace` exist.
	if (first !== "d") return null;
	let docId: string;
	try {
		docId = decodeURIComponent(second);
	} catch {
		return null;
	}
	if (!DOC_ID_PATTERN.test(docId)) return null;
	if (third === undefined) return { kind: "document", tenant, docId };
	if (third === "replace") return { kind: "replace", tenant, docId };
	return null;
}

/** The hash of a route. Every value is encoded, as every value that goes into a URL. */
export function buildHash(route: PanelRoute): string {
	const base = `#/t/${encodeURIComponent(route.tenant)}`;
	switch (route.kind) {
		case "documents":
			return `${base}/documents`;
		case "search":
			return `${base}/search`;
		case "add":
			return `${base}/add`;
		case "document":
			return `${base}/d/${encodeURIComponent(route.docId)}`;
		case "replace":
			return `${base}/d/${encodeURIComponent(route.docId)}/replace`;
	}
}

/** The hash that carries no route at all: "", "#" or "#/". The panel then opens its first tenant. */
export function isEmptyHash(hash: string): boolean {
	return hash === "" || hash === "#" || hash === "#/";
}
