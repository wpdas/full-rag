/**
 * The route of the panel, kept in the URL hash: `#/t/<tenant>/documents` or `#/t/<tenant>/search`.
 * The hash is the whole state of the page, so the panel keeps its place when it is served or
 * reloaded, and the history of the browser works. Pure module: no DOM, no React, tested with
 * vitest.
 */

export type Section = "documents" | "search";

export interface PanelRoute {
	tenant: string;
	section: Section;
}

/**
 * The same pattern as the API's one (TENANT_ID_PATTERN in src/utils/tenant.ts): a tenant id that
 * the API would refuse never becomes a route, and the page says so instead of showing an error of
 * an API it never asked.
 */
const TENANT_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

const isSection = (value: string): value is Section => value === "documents" || value === "search";

/**
 * Reads a route from a hash. `#/t/<tenant>` alone means the documents of the tenant. A hash that
 * does not carry a route, or that carries one the API would refuse, gives null.
 */
export function parseHash(hash: string): PanelRoute | null {
	const match = /^#\/t\/([^/]+)(?:\/([^/]+))?\/?$/.exec(hash);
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
	const section = match[2];
	if (section === undefined) return { tenant, section: "documents" };
	if (!isSection(section)) return null;
	return { tenant, section };
}

/** The hash of a route. Every value is encoded, as every value that goes into a URL. */
export function buildHash(route: PanelRoute): string {
	return `#/t/${encodeURIComponent(route.tenant)}/${route.section}`;
}

/** The hash that carries no route at all: "", "#" or "#/". The panel then opens its first tenant. */
export function isEmptyHash(hash: string): boolean {
	return hash === "" || hash === "#" || hash === "#/";
}
