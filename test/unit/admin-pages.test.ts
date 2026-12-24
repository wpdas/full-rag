import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { defaultPanelDir } from "../../src/routes/admin-pages.js";
import type { VectorStore } from "../../src/services/vector-store.js";
import { FakeEmbeddingProvider } from "../helpers/fixtures.js";

const KEYS = {
	a: "fake-key-aaaaaaaa-0001",
	b: "fake-key-bbbbbbbb-0002",
};
const ADMIN_KEY = "fake-admin-key-zzzzzzzz-0001";
const HOST = "admin.test";

const env = {
	API_KEYS: `${KEYS.a}:tenant-a,${KEYS.b}:tenant-b`,
	EMBEDDING_BASE_URL: "http://unused.test",
	LOG_LEVEL: "silent",
	CHUNK_MAX_CHARS: "100",
	CHUNK_OVERLAP_CHARS: "20",
};
const adminOn = { ENABLE_ADMIN: "true", ADMIN_KEY };

/** The exact policy the spec asks for, written out here so a change in the code fails the test. */
const CSP =
	"default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";

const INDEX =
	'<!doctype html><html lang="en"><head><title>Full RAG admin</title></head><body></body></html>';
const SCRIPT = 'console.log("the panel");\n';
const STYLES = "body{margin:0}\n";

/** A store with the methods these tests reach: nothing under /admin/api reads real data. */
function stubStore(): VectorStore {
	return {
		listDocuments: async () => ({ documents: [], nextCursor: null }),
		search: async () => [],
		countDocuments: async () => 3,
		isReady: async () => true,
	} as unknown as VectorStore;
}

const apps: FastifyInstance[] = [];
const tempDirs: string[] = [];
afterEach(async () => {
	for (const app of apps.splice(0)) await app.close();
	for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
	vi.restoreAllMocks();
});

async function makeTempDir(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "full-rag-panel-"));
	tempDirs.push(dir);
	return dir;
}

/** A built panel of its own: the index and two assets, the shape `pnpm build` leaves. */
async function makePanel(): Promise<string> {
	const dir = await makeTempDir();
	await mkdir(join(dir, "assets"), { recursive: true });
	await writeFile(join(dir, "index.html"), INDEX);
	await writeFile(join(dir, "assets", "index-abc123.js"), SCRIPT);
	await writeFile(join(dir, "assets", "index-abc123.css"), STYLES);
	return dir;
}

async function build(panelDir: string | undefined, extra: Record<string, string> = {}) {
	const config = loadConfig({ ...env, ...extra });
	const app = await buildApp({
		config,
		store: stubStore(),
		embeddings: new FakeEmbeddingProvider(),
		...(panelDir === undefined ? {} : { panelDir }),
	});
	apps.push(app);
	return app;
}

/** The headers every answer of the panel carries, errors included. */
function expectSecurityHeaders(response: { headers: Record<string, unknown> }) {
	expect(response.headers["content-security-policy"]).toBe(CSP);
	expect(response.headers["x-content-type-options"]).toBe("nosniff");
	expect(response.headers["referrer-policy"]).toBe("same-origin");
	expect(response.headers["x-frame-options"]).toBe("DENY");
}

describe("admin panel pages", () => {
	it("gives the normal 404 to every /admin path while the panel is off", async () => {
		const app = await build(undefined, { ENABLE_ADMIN: "false" });
		for (const url of ["/admin", "/admin/", "/admin/assets/x.js", "/admin/nope"]) {
			const response = await app.inject({ method: "GET", url });
			expect(response.statusCode, url).toBe(404);
			expect(response.json()).toEqual({
				error: { code: "route_not_found", message: `GET ${url} does not exist.` },
			});
		}
	});

	it("serves the index at /admin and /admin/ with exactly the headers of the spec", async () => {
		const app = await build(await makePanel(), adminOn);
		for (const url of ["/admin", "/admin/"]) {
			const response = await app.inject({ method: "GET", url });
			expect(response.statusCode, url).toBe(200);
			expect(response.body).toBe(INDEX);
			expect(response.headers["content-type"]).toBe("text/html; charset=utf-8");
			expect(response.headers["cache-control"]).toBe("no-cache");
			expectSecurityHeaders(response);
		}
	});

	it("serves the assets with their type and their immutable cache", async () => {
		const app = await build(await makePanel(), adminOn);
		const js = await app.inject({ method: "GET", url: "/admin/assets/index-abc123.js" });
		expect(js.statusCode).toBe(200);
		expect(js.body).toBe(SCRIPT);
		expect(js.headers["content-type"]).toBe("text/javascript; charset=utf-8");
		expect(js.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
		expectSecurityHeaders(js);
		const css = await app.inject({ method: "GET", url: "/admin/assets/index-abc123.css" });
		expect(css.statusCode).toBe(200);
		expect(css.body).toBe(STYLES);
		expect(css.headers["content-type"]).toBe("text/css; charset=utf-8");
		expect(css.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
	});

	it("answers 404 to encoded paths and to names it does not know", async () => {
		const app = await build(await makePanel(), adminOn);
		const urls = [
			// The encoded traversal of the acceptance criteria: the Map holds names, not paths.
			"/admin/assets/..%2f..%2fpackage.json",
			"/admin/assets/nope.js",
			// The index is served only at /admin and /admin/.
			"/admin/assets/index.html",
			"/admin/nope",
			"/admin/assets/",
		];
		for (const url of urls) {
			const response = await app.inject({ method: "GET", url });
			expect(response.statusCode, url).toBe(404);
			expect(response.json()).toEqual({
				error: { code: "route_not_found", message: `GET ${url} does not exist.` },
			});
		}
		// The 404 of a name the asset route was asked about carries the headers of the panel;
		// a path with no route at all keeps the plain 404 of the service.
		expectSecurityHeaders(await app.inject({ method: "GET", url: "/admin/assets/nope.js" }));
	});

	it("answers HEAD like GET, without a body", async () => {
		const app = await build(await makePanel(), adminOn);
		const head = await app.inject({ method: "HEAD", url: "/admin" });
		expect(head.statusCode).toBe(200);
		expect(head.headers["content-type"]).toBe("text/html; charset=utf-8");
		expect(head.headers["cache-control"]).toBe("no-cache");
		expect(head.body).toBe("");
		const asset = await app.inject({ method: "HEAD", url: "/admin/assets/index-abc123.js" });
		expect(asset.statusCode).toBe(200);
		expect(asset.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
		expect(asset.body).toBe("");
	});

	it("leaves /admin/api alone: the unknown is the JSON 404, the data needs a session", async () => {
		const app = await build(await makePanel(), adminOn);
		const unknown = await app.inject({ method: "GET", url: "/admin/api/unknown" });
		expect(unknown.statusCode).toBe(404);
		expect(unknown.json()).toEqual({
			error: { code: "route_not_found", message: "GET /admin/api/unknown does not exist." },
		});
		// The headers of the pages are not on the answers of the API.
		expect(unknown.headers["content-security-policy"]).toBeUndefined();
		expect((await app.inject({ method: "GET", url: "/admin/api/tenants" })).statusCode).toBe(401);
		// A login still works next to the pages, and the session then reads the tenants.
		const login = await app.inject({
			method: "POST",
			url: "/admin/api/session",
			headers: { host: HOST, origin: `http://${HOST}` },
			payload: { key: ADMIN_KEY },
		});
		expect(login.statusCode).toBe(204);
		const setCookie = login.headers["set-cookie"];
		expect(typeof setCookie).toBe("string");
		const tenants = await app.inject({
			method: "GET",
			url: "/admin/api/tenants",
			headers: { cookie: String(setCookie) },
		});
		expect(tenants.statusCode).toBe(200);
		expect(tenants.json()).toEqual({
			tenants: [
				{ tenant_id: "tenant-a", document_count: 3 },
				{ tenant_id: "tenant-b", document_count: 3 },
			],
		});
	});

	it("starts without the folder, serves /v1, and answers 503 at /admin", async () => {
		const parent = await makeTempDir();
		const missing = join(parent, "not-built"); // never created: the folder is missing
		const app = await build(missing, adminOn);
		expect((await app.inject({ method: "GET", url: "/health" })).statusCode).toBe(200);
		expect(
			(
				await app.inject({
					method: "GET",
					url: "/v1/documents?tenant_id=tenant-a",
					headers: { "x-api-key": KEYS.a },
				})
			).statusCode,
		).toBe(200);
		for (const url of ["/admin", "/admin/", "/admin/assets/x.js"]) {
			const response = await app.inject({ method: "GET", url });
			expect(response.statusCode, url).toBe(503);
			expect(response.json()).toEqual({
				error: { code: "panel_not_built", message: "Run pnpm build." },
			});
			expectSecurityHeaders(response);
		}
	});

	it("warns at the start when the folder has no index.html", async () => {
		let logs = "";
		vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
			logs += String(chunk);
			return true;
		});
		const dir = await makeTempDir(); // empty: no index.html
		await build(dir, { ...adminOn, LOG_LEVEL: "warn" });
		// The warning names the folder and the fix, and never a key.
		expect(logs).toContain(dir);
		expect(logs).toContain("pnpm build");
		expect(logs).not.toContain(ADMIN_KEY);
	});

	it("starts and serves the rest when one file cannot be read", async () => {
		const dir = await makePanel();
		const locked = join(dir, "assets", "locked.js");
		await writeFile(locked, "locked\n");
		await chmod(locked, 0o000);
		let logs = "";
		vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
			logs += String(chunk);
			return true;
		});
		const app = await build(dir, { ...adminOn, LOG_LEVEL: "warn" });
		// The service is up and the readable files are served.
		expect((await app.inject({ method: "GET", url: "/admin" })).statusCode).toBe(200);
		expect(
			(await app.inject({ method: "GET", url: "/admin/assets/index-abc123.js" })).statusCode,
		).toBe(200);
		// The unreadable file was left out: the warning names it, and it answers 404.
		expect(logs).toContain(locked);
		expect((await app.inject({ method: "GET", url: "/admin/assets/locked.js" })).statusCode).toBe(
			404,
		);
	});

	it("answers 503 when the folder exists but holds no index.html", async () => {
		const dir = await makeTempDir();
		await mkdir(join(dir, "assets"));
		await writeFile(join(dir, "assets", "index-abc123.js"), SCRIPT);
		const app = await build(dir, adminOn);
		const response = await app.inject({ method: "GET", url: "/admin" });
		expect(response.statusCode).toBe(503);
		expect(response.json()).toEqual({
			error: { code: "panel_not_built", message: "Run pnpm build." },
		});
	});

	it("resolves the default folder from the code, not from the working directory", () => {
		// This test sits two levels below the repository too, like src/routes and dist/routes:
		// the same relative URL must give the repository's dist/admin-panel from both.
		expect(defaultPanelDir).toBe(fileURLToPath(new URL("../../dist/admin-panel", import.meta.url)));
	});

	it("keeps every /admin route out of the OpenAPI document", async () => {
		const app = await build(await makePanel(), adminOn);
		const openapi = (await app.inject({ method: "GET", url: "/docs/json" })).json();
		expect(Object.keys(openapi.paths).some((path) => path.startsWith("/admin"))).toBe(false);
		// Show the document is not empty, or the check above would pass on nothing.
		expect(Object.keys(openapi.paths).length).toBeGreaterThan(0);
	});

	it("reads the folder once at the start: a file written after is not served", async () => {
		const dir = await makeTempDir();
		await mkdir(join(dir, "assets"));
		await writeFile(join(dir, "index.html"), INDEX);
		await writeFile(join(dir, "assets", "early.js"), "early\n");
		const app = await build(dir, adminOn);
		// Written after the start: the Map was filled before, so the route does not know it.
		await writeFile(join(dir, "assets", "late.js"), "late\n");
		const early = await app.inject({ method: "GET", url: "/admin/assets/early.js" });
		expect(early.statusCode).toBe(200);
		expect(early.body).toBe("early\n");
		expect((await app.inject({ method: "GET", url: "/admin/assets/late.js" })).statusCode).toBe(
			404,
		);
	});
});
