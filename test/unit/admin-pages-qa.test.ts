import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { type IncomingHttpHeaders, request } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApiClient, isApiError } from "../../admin/src/lib/api.js";
import { parseHash } from "../../admin/src/lib/route.js";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import type { VectorStore } from "../../src/services/vector-store.js";
import { FakeEmbeddingProvider } from "../helpers/fixtures.js";

const KEY = "fake-key-aaaaaaaa-0001";
const ADMIN_KEY = "fake-admin-key-zzzzzzzz-0001";
const env = {
	API_KEYS: `${KEY}:tenant-a`,
	EMBEDDING_BASE_URL: "http://unused.test",
	LOG_LEVEL: "silent",
};
const PANEL_HEADERS = [
	"content-security-policy",
	"x-content-type-options",
	"referrer-policy",
	"x-frame-options",
];
const store = {
	listDocuments: async () => ({ documents: [], nextCursor: null }),
	countDocuments: async () => 0,
	isReady: async () => true,
} as unknown as VectorStore;

let dir: string;
let on: FastifyInstance;
let off: FastifyInstance;
let missing: FastifyInstance;

const build = (panelDir: string, admin: boolean) =>
	buildApp({
		config: loadConfig({
			...env,
			...(admin ? { ENABLE_ADMIN: "true", ADMIN_KEY } : { ENABLE_ADMIN: "false" }),
		}),
		store,
		embeddings: new FakeEmbeddingProvider(),
		panelDir,
	});

interface Raw {
	status: number;
	headers: IncomingHttpHeaders;
	body: string;
}

/** The path goes on the wire as written: inject would normalize the dot segments first. */
function raw(app: FastifyInstance, method: string, path: string, headers = {}): Promise<Raw> {
	const { port } = app.server.address() as AddressInfo;
	return new Promise((resolve, reject) => {
		const req = request({ host: "127.0.0.1", port, method, path, headers }, (res) => {
			let body = "";
			res.on("data", (part) => {
				body += part;
			});
			res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
		});
		req.on("error", reject);
		req.end();
	});
}

const names = (answer: Raw) =>
	Object.keys(answer.headers)
		.filter((name) => name !== "date" && name !== "connection" && name !== "keep-alive")
		.sort();

beforeAll(async () => {
	dir = await mkdtemp(join(tmpdir(), "full-rag-panel-qa-"));
	await mkdir(join(dir, "assets"));
	await writeFile(join(dir, "index.html"), "<!doctype html>");
	await writeFile(join(dir, "assets", "a.js"), "1\n");
	await writeFile(join(dir, "secret.txt"), "outside assets");
	[on, off, missing] = await Promise.all([
		build(dir, true),
		build(dir, false),
		build(join(dir, "nope"), true),
	]);
	for (const app of [on, off, missing]) await app.listen({ port: 0, host: "127.0.0.1" });
});

afterAll(async () => {
	for (const app of [on, off, missing]) await app.close();
	await rm(dir, { recursive: true, force: true });
});

describe("hostile names under /admin/assets/", () => {
	const paths = [
		"/admin/assets/..%2f..%2fpackage.json",
		"/admin/assets/..%252f..%252fpackage.json",
		"/admin/assets/%2e%2e%2fsecret.txt",
		"/admin/assets/..%2fsecret.txt",
		"/admin/assets/../secret.txt",
		"/admin/assets/../../package.json",
		"/admin/assets/.",
		"/admin/assets/..",
		"/admin/assets/%2e%2e",
		"/admin/assets/%2fetc%2fpasswd",
		"/admin/assets//etc/passwd",
		"/admin/assets/a.js%00",
		"/admin/assets/a.js/",
		"/admin/assets/A.JS",
		"/admin/assets/__proto__",
		"/admin/assets/constructor",
		`/admin/assets/${"a".repeat(90)}`,
		"/admin/secret.txt",
		"/admin/index.html",
		"/admin//",
		"/ADMIN",
	];
	it.each(paths)("answers the JSON 404 to %s", async (path) => {
		const answer = await raw(on, "GET", path);
		expect(answer.status).toBe(404);
		expect(JSON.parse(answer.body).error.code).toBe("route_not_found");
		expect(answer.body).not.toContain("outside assets");
	});

	it("answers 414, from Fastify's limit of a parameter, to very long names", async () => {
		for (const length of [101, 8000]) {
			const answer = await raw(on, "GET", `/admin/assets/${"a".repeat(length)}`);
			expect(answer.status, String(length)).toBe(414);
		}
	});

	it("answers 400, not a file,to a broken percent encoding", async () => {
		const answer = await raw(on, "GET", "/admin/assets/%zz");
		expect(answer.status).toBe(400);
	});
});

describe("headers and methods", () => {
	it("gives the pages, assets, HEAD and 503 the exact set of headers", async () => {
		const set = ["cache-control", "content-length", "content-type", ...PANEL_HEADERS].sort();
		for (const method of ["GET", "HEAD"]) {
			for (const path of ["/admin", "/admin/", "/admin/assets/a.js", "/admin?x=1"]) {
				const answer = await raw(on, method, path);
				expect(answer.status, `${method} ${path}`).toBe(200);
				expect(names(answer), `${method} ${path}`).toEqual(set);
				if (method === "HEAD") expect(answer.body).toBe("");
			}
			const unbuilt = await raw(missing, method, "/admin");
			expect(unbuilt.status).toBe(503);
			expect(names(unbuilt)).toEqual(["content-length", "content-type", ...PANEL_HEADERS].sort());
		}
	});

	it("answers 404 to other methods on /admin", async () => {
		for (const method of ["POST", "PUT", "DELETE", "PATCH", "OPTIONS"]) {
			for (const path of ["/admin", "/admin/", "/admin/assets/a.js"]) {
				const answer = await raw(on, method, path);
				expect(answer.status, `${method} ${path}`).toBe(404);
			}
		}
	});

	it("adds no header to /admin/api and /v1", async () => {
		const plain = ["content-length", "content-type"];
		for (const app of [on, missing]) {
			const unknown = await raw(app, "GET", "/admin/api/unknown");
			expect(unknown.status).toBe(404);
			expect(names(unknown)).toEqual(plain);
			const data = await raw(app, "GET", "/admin/api/tenants");
			expect(data.status).toBe(401);
			expect(names(data)).toEqual(["cache-control", ...plain]);
			expect(data.headers["cache-control"]).toBe("no-store");
		}
		for (const [path, headers] of [
			["/v1/documents?tenant_id=tenant-a", { "x-api-key": KEY }],
			["/v1/documents?tenant_id=tenant-a", {}],
			["/v1/unknown", {}],
			["/health", {}],
		] as const) {
			const withPanel = await raw(on, "GET", path, headers);
			const without = await raw(off, "GET", path, headers);
			expect(withPanel.status, path).toBe(without.status);
			expect(names(withPanel), path).toEqual(names(without));
			for (const name of PANEL_HEADERS) expect(withPanel.headers[name]).toBeUndefined();
		}
	});
});

describe("panel code against hostile input", () => {
	it("reads no route from hostile hashes, and quickly", () => {
		for (const hash of [
			"#/t/__proto__",
			"#/t/%2e%2e",
			"#/t/..%2f..%2fadmin",
			"#/t/a%00",
			"#/t/a%0A",
			"#/t/a\n",
			"#/t/%ED%A0%80",
			"#/t/<script>alert(1)",
			"#/t/a?x=1",
			"#/t/a%2Fsearch",
			"javascript:alert(1)",
			`#/t/${"a/".repeat(100_000)}`,
			`#/t/${"%41".repeat(100_000)}`,
		]) {
			expect(parseHash(hash), hash.slice(0, 40)).toBeNull();
		}
	});

	it("calls the 401 callback once per call, without asking the service again", async () => {
		const fetch = vi.fn(async () => new Response("{}", { status: 401 }));
		vi.stubGlobal("fetch", fetch);
		const onUnauthorized = vi.fn();
		await createApiClient({ onUnauthorized })
			.listTenants()
			.catch(() => {});
		expect(fetch).toHaveBeenCalledTimes(1);
		expect(onUnauthorized).toHaveBeenCalledTimes(1);
		vi.unstubAllGlobals();
	});

	it("keeps the key out of the URL and of every error of the sign-in", async () => {
		for (const behavior of [
			async () => new Response("{}", { status: 401 }),
			async () => new Response("<html>", { status: 500 }),
			async () => {
				throw new TypeError(`could not send ${ADMIN_KEY}`);
			},
		]) {
			const fetch = vi.fn<typeof globalThis.fetch>(behavior);
			vi.stubGlobal("fetch", fetch);
			const error = await createApiClient()
				.signIn(ADMIN_KEY)
				.catch((caught: unknown) => caught);
			expect(isApiError(error)).toBe(true);
			expect(JSON.stringify(error)).not.toContain(ADMIN_KEY);
			expect(String(fetch.mock.calls[0]?.[0])).not.toContain(ADMIN_KEY);
			vi.unstubAllGlobals();
		}
	});
});

describe("redaction of headers in the log", () => {
	it("redacts a `headers` field at the top and one level below", async () => {
		let logs = "";
		const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
			logs += String(chunk);
			return true;
		});
		const app = await buildApp({
			config: loadConfig({ ...env, LOG_LEVEL: "info" }),
			store,
			embeddings: new FakeEmbeddingProvider(),
		});
		app.log.info({ headers: { "x-api-key": "top-secret-1" } }, "top");
		app.log.info({ options: { headers: { cookie: "top-secret-2" } } }, "below");
		await vi.waitFor(() => expect(logs).toContain("below"));
		spy.mockRestore();
		await app.close();
		expect(logs).not.toContain("top-secret");
	});
});
