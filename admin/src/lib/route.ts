/**
 * The route of the panel, kept in the URL hash: the sections of a tenant
 * (`#/t/<tenant>/documents|search|add`), the pages of one document
 * (`#/t/<tenant>/d/<doc_id>` and `.../d/<doc_id>/replace`) and the pages without a tenant
 * (`#/keys` and the sections of the help, `#/help` and `#/help/<section>`). The hash is the whole
 * state of the page, so the panel keeps its place when it is served or reloaded, and the history of
 * the browser works. Pure module: no DOM, no React, tested with vitest.
 */

/**
 * The sections of the help, in the order of the tabs: the `id` is the one of the address
 * (`#/help` is the start, the others are `#/help/<id>`), the `label` the one the tab shows and the
 * `title` the one of the page, as the design's.
 */
export const HELP_SECTIONS = [
	{ id: "start", label: "Start here", title: "Help: start here" },
	{ id: "command", label: "The fullrag command", title: "Help: the fullrag command" },
	{ id: "application", label: "From an application", title: "Help: from an application" },
	{ id: "errors", label: "Errors", title: "Help: errors" },
] as const;

export type HelpSection = (typeof HELP_SECTIONS)[number]["id"];

export type PanelRoute =
	| { kind: "documents"; tenant: string }
	| { kind: "search"; tenant: string }
	| { kind: "add"; tenant: string }
	| { kind: "document"; tenant: string; docId: string }
	| { kind: "replace"; tenant: string; docId: string }
	| { kind: "keys" }
	| { kind: "help"; section: HelpSection };

/**
 * The same pattern as the API's one (TENANT_ID_PATTERN in src/utils/tenant.ts): a tenant id that
 * the API would refuse never becomes a route, and the page says so instead of showing an error of
 * an API it never asked.
 */
const TENANT_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

/** The shape of a `doc_id`: the API answers with `z.uuid()`, so anything else is refused here. */
const DOC_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The pages without a tenant: `#/keys` and the sections of the help. A hash that is not one of
 * these gives null, and the tenant routes are read below — `#/t/keys` is a tenant called keys, not
 * the keys page.
 */
const SERVICE_HASH = /^#\/(keys|help)(?:\/([^/]+))?\/?$/;

/**
 * The hash aims at the keys or at the help — `#/help/foo` and `#/keys/x` do, without being pages
 * of them. The panel asks this of the addresses it could not read, to say the page does not
 * exist, and not that an id of a tenant or of a document is not valid, which is not what these
 * addresses carry.
 */
export function isServiceAddress(hash: string): boolean {
	return /^#\/(keys|help)(?:\/|$)/.test(hash);
}

function parseServiceHash(hash: string): PanelRoute | null {
	const match = SERVICE_HASH.exec(hash);
	if (match === null) return null;
	const first = match[1];
	const second = match[2];
	if (first === "keys") return second === undefined ? { kind: "keys" } : null;
	if (first !== "help") return null;
	if (second === undefined) return { kind: "help", section: "start" };
	for (const entry of HELP_SECTIONS) {
		if (entry.id === second) return { kind: "help", section: entry.id };
	}
	return null;
}

const isSection = (value: string): value is "documents" | "search" | "add" =>
	value === "documents" || value === "search" || value === "add";

/**
 * Reads a route from a hash. `#/t/<tenant>` alone means the documents of the tenant. A hash that
 * does not carry a route, or that carries one the API would refuse, gives null.
 */
export function parseHash(hash: string): PanelRoute | null {
	const service = parseServiceHash(hash);
	if (service !== null) return service;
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
	if (route.kind === "keys") return "#/keys";
	if (route.kind === "help") {
		return route.section === "start" ? "#/help" : `#/help/${route.section}`;
	}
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

/**
 * The name of the page in the title of the tab and in the summary of the menu: the tenant of a
 * tenant route, and the page's own name — the design's one — for the pages without a tenant.
 */
export function routeName(route: PanelRoute): string {
	switch (route.kind) {
		case "keys":
			return "API keys";
		case "help": {
			const entry = HELP_SECTIONS.find((candidate) => candidate.id === route.section);
			return entry?.title ?? "Help";
		}
		default:
			return route.tenant;
	}
}

/**
 * The tenant of a route, or null for the pages without one: the menu marks no tenant link while
 * one of those is open.
 */
export function routeTenant(route: PanelRoute | null): string | null {
	return route !== null && "tenant" in route ? route.tenant : null;
}

/** The hash that carries no route at all: "", "#" or "#/". The panel then opens its first tenant. */
export function isEmptyHash(hash: string): boolean {
	return hash === "" || hash === "#" || hash === "#/";
}
