import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { createAccessDeclarationHook } from "../../src/middlewares/auth.js";
import type { VectorStore } from "../../src/services/vector-store.js";
import { FakeEmbeddingProvider } from "../helpers/fixtures.js";

const KEYS = {
	a: "key-of-tenant-a-0001", // write, tenant-a
	b: "key-of-tenant-b-0002", // write, tenant-b
	ro: "key-of-tenant-ro-0003", // read, tenant-a
};
const DOC = "00000000-0000-4000-8000-000000000000";
const env = {
	API_KEYS: `${KEYS.a}:tenant-a,${KEYS.b}:tenant-b,${KEYS.ro}:tenant-a:read`,
	EMBEDDING_BASE_URL: "http://unused.test",
	LOG_LEVEL: "silent",
	CHUNK_MAX_CHARS: "100",
	CHUNK_OVERLAP_CHARS: "20",
	MAX_UPLOAD_MB: "0.1",
};
const REFUSAL = {
	error: {
		code: "read_only_key",
		message: "This API key may only read: it cannot add, replace or delete.",
	},
};

async function build(overrides: Record<string, string> = {}) {
	const config = loadConfig({ ...env, ...overrides });
	// Every call the routes make to the store is counted: a refused write must never reach it.
	const used: string[] = [];
	const store = {
		listDocuments: async () => {
			used.push("listDocuments");
			return { documents: [], nextCursor: null };
		},
		search: async () => {
			used.push("search");
			return [];
		},
		isReady: async () => true,
		insertChunks: async () => {
			used.push("insertChunks");
		},
		findRevisions: async () => [],
		deleteRevisions: async () => {
			used.push("deleteRevisions");
		},
	} as unknown as VectorStore;
	const embeddings = new FakeEmbeddingProvider();
	const app = await buildApp({ config, store, embeddings });
	return { app, embeddings, used };
}

describe("read-only keys", () => {
	let app: FastifyInstance;
	let embeddings: FakeEmbeddingProvider;
	let used: string[];

	beforeEach(async () => {
		({ app, embeddings, used } = await build());
	});
	afterEach(async () => {
		await app.close();
	});

	const call = (
		method: "GET" | "POST" | "PUT" | "DELETE",
		url: string,
		payload?: object,
		key = KEYS.ro,
	) =>
		app.inject({
			method,
			url,
			headers: { "x-api-key": key },
			...(payload !== undefined && { payload }),
		});

	it("lets it search and list its tenants", async () => {
		const listed = await call("GET", "/v1/documents?tenant_id=tenant-a");
		expect(listed.statusCode).toBe(200);
		expect(listed.json()).toEqual({ documents: [], next_cursor: null });
		const found = await call("POST", "/v1/retrieve", { tenant_id: "tenant-a", query: "q" });
		expect(found.statusCode).toBe(200);
		expect(found.json()).toEqual({ results: [] });
	});

	it("refuses every write with 403 read_only_key, before reading the body", async () => {
		const post = await call("POST", "/v1/documents", { tenant_id: "tenant-a", content: "x" });
		expect(post.statusCode).toBe(403);
		expect(post.json()).toEqual(REFUSAL);
		// The body is never read: what would fail parsing still gets the refusal.
		const broken = await app.inject({
			method: "POST",
			url: "/v1/documents",
			headers: { "x-api-key": KEYS.ro, "content-type": "application/json" },
			payload: "{not json",
		});
		expect(broken.statusCode).toBe(403);
		expect(broken.json()).toEqual(REFUSAL);
		// Multipart alike: a field over the limit gives 413 only if the body is read.
		const form = new FormData();
		form.append("tenant_id", "tenant-a");
		form.append("content", "x".repeat(Math.floor(0.1 * 1024 * 1024) + 1));
		const request = new Response(form);
		const multipart = await app.inject({
			method: "POST",
			url: "/v1/documents",
			headers: {
				"x-api-key": KEYS.ro,
				"content-type": request.headers.get("content-type") ?? "",
			},
			payload: Buffer.from(await request.arrayBuffer()),
		});
		expect(multipart.statusCode).toBe(403);
		expect(multipart.json()).toEqual(REFUSAL);
		// PUT and DELETE, even with a path that would fail validation if it were read.
		const put = await call("PUT", `/v1/documents/${DOC}`, { tenant_id: "tenant-a", content: "x" });
		expect(put.statusCode).toBe(403);
		expect(put.json()).toEqual(REFUSAL);
		const badPath = await call("PUT", "/v1/documents/not-a-uuid", {
			tenant_id: "tenant-a",
			content: "x",
		});
		expect(badPath.statusCode).toBe(403);
		expect(badPath.json()).toEqual(REFUSAL);
		const del = await call("DELETE", `/v1/documents/${DOC}?tenant_id=tenant-a`);
		expect(del.statusCode).toBe(403);
		expect(del.json()).toEqual(REFUSAL);
		// A `url` that safeFetch would refuse gives the refusal too: the fetch never starts.
		const byUrl = await call("POST", "/v1/documents", {
			tenant_id: "tenant-a",
			url: "http://127.0.0.1:9/x",
		});
		expect(byUrl.statusCode).toBe(403);
		expect(byUrl.json()).toEqual(REFUSAL);
		// Nothing happened: no embedding, no download, no write.
		expect(embeddings.calls).toBe(0);
		expect(used).toEqual([]);
	});

	it("still answers tenant_forbidden when it reads another tenant", async () => {
		// The tenant check still answers for the reads it may attempt.
		const found = await call("POST", "/v1/retrieve", { tenant_id: "tenant-b", query: "q" });
		expect(found.statusCode).toBe(403);
		expect(found.json().error.code).toBe("tenant_forbidden");
		const listed = await call("GET", "/v1/documents?tenant_id=tenant-b");
		expect(listed.statusCode).toBe(403);
		expect(listed.json().error.code).toBe("tenant_forbidden");
		// Writing to any tenant, read or not: the access check answers first.
		const post = await call("POST", "/v1/documents", { tenant_id: "tenant-b", content: "x" });
		expect(post.statusCode).toBe(403);
		expect(post.json()).toEqual(REFUSAL);
	});

	it("serves the HEAD route that Fastify adds for a GET, with its declaration", async () => {
		// GET /v1/documents declares "read", and the HEAD route inherits it. If the declaration
		// were lost, the app would not start at all and this request would fail.
		const head = await app.inject({
			method: "HEAD",
			url: "/v1/documents?tenant_id=tenant-a",
			headers: { "x-api-key": KEYS.ro },
		});
		expect(head.statusCode).toBe(200);
	});

	it("still answers 401 to an unknown key on a write route", async () => {
		// The require hook runs before the access check: an unknown key never gets the refusal.
		const response = await call(
			"POST",
			"/v1/documents",
			{ tenant_id: "tenant-a", content: "x" },
			"unknown-key-000000000",
		);
		expect(response.statusCode).toBe(401);
		expect(response.json().error.code).toBe("unauthorized");
	});

	it("counts a refused call toward the rate limit of the key", async () => {
		const { app: limited } = await build({ RATE_LIMIT_PER_MINUTE: "2" });
		try {
			const post = () =>
				limited.inject({
					method: "POST",
					url: "/v1/documents",
					headers: { "x-api-key": KEYS.ro },
					payload: { tenant_id: "tenant-a", content: "x" },
				});
			// The two refusals are the whole budget of the key: even a read is now 429.
			expect((await post()).statusCode).toBe(403);
			expect((await post()).statusCode).toBe(403);
			const read = await limited.inject({
				method: "GET",
				url: "/v1/documents?tenant_id=tenant-a",
				headers: { "x-api-key": KEYS.ro },
			});
			expect(read.statusCode).toBe(429);
		} finally {
			await limited.close();
		}
	});

	it("still refuses writes with the rate limit off", async () => {
		const { app: unlimited } = await build({ RATE_LIMIT_PER_MINUTE: "0" });
		try {
			const response = await unlimited.inject({
				method: "POST",
				url: "/v1/documents",
				headers: { "x-api-key": KEYS.ro },
				payload: { tenant_id: "tenant-a", content: "x" },
			});
			expect(response.statusCode).toBe(403);
			expect(response.json()).toEqual(REFUSAL);
		} finally {
			await unlimited.close();
		}
	});
});

describe("route declarations", () => {
	/**
	 * The /v1 routes of the service, written by hand: the route as the router of the real app
	 * prints it ("METHOD /path", a param as `:doc_id`), the url to call it at, and the access
	 * the route must declare. A route declared with another access fails the probe below; a
	 * route missing here or added to the code fails the set comparison.
	 */
	type DeclaredRoute = {
		method: "GET" | "POST" | "PUT" | "DELETE" | "HEAD";
		route: string;
		url: string;
		access: "read" | "write";
		payload?: object;
	};
	const ROUTES: DeclaredRoute[] = [
		{
			method: "GET",
			route: "GET /v1/documents",
			url: "/v1/documents?tenant_id=tenant-a",
			access: "read",
		},
		{
			method: "POST",
			route: "POST /v1/documents",
			url: "/v1/documents",
			access: "write",
			payload: { tenant_id: "tenant-a", content: "x" },
		},
		{
			method: "PUT",
			route: "PUT /v1/documents/:doc_id",
			url: `/v1/documents/${DOC}`,
			access: "write",
			payload: { tenant_id: "tenant-a", content: "x" },
		},
		{
			method: "DELETE",
			route: "DELETE /v1/documents/:doc_id",
			url: `/v1/documents/${DOC}?tenant_id=tenant-a`,
			access: "write",
		},
		{
			method: "POST",
			route: "POST /v1/retrieve",
			url: "/v1/retrieve",
			access: "read",
			payload: { tenant_id: "tenant-a", query: "q" },
		},
		// The HEAD route Fastify generates for the GET above, with the declaration it inherits
		// from it. Written here like the others, or a generated route would go unchecked.
		{
			method: "HEAD",
			route: "HEAD /v1/documents",
			url: "/v1/documents?tenant_id=tenant-a",
			access: "read",
		},
	];

	let app: FastifyInstance;
	let embeddings: FakeEmbeddingProvider;
	let used: string[];

	beforeEach(async () => {
		({ app, embeddings, used } = await build());
	});
	afterEach(async () => {
		await app.close();
	});

	it("declares the access of every registered route, against the list written here", async () => {
		await app.ready();
		// The set: every route of the router of the real app is in the list, and the list holds
		// no route gone. The routes are read from the router, not from the OpenAPI document, so
		// a route hidden with `schema.hide` fails the comparison too: it is in the router.
		expect(routerRoutes(app)).toEqual(ROUTES.map(({ route }) => route).sort());
		// The write routes refuse the read-only key, and nothing happens.
		for (const route of ROUTES) {
			if (route.access !== "write") continue;
			const response = await app.inject({
				method: route.method,
				url: route.url,
				headers: { "x-api-key": KEYS.ro },
				...(route.payload !== undefined && { payload: route.payload }),
			});
			expect(response.statusCode, `${route.route} must refuse`).toBe(403);
			expect(response.json(), `${route.route} refuses read_only_key`).toEqual(REFUSAL);
		}
		expect(used).toEqual([]);
		expect(embeddings.calls).toBe(0);
		// The read routes serve it, the HEAD route with the declaration it inherits from its GET.
		for (const route of ROUTES) {
			if (route.access !== "read") continue;
			const response = await app.inject({
				method: route.method,
				url: route.url,
				headers: { "x-api-key": KEYS.ro },
				...(route.payload !== undefined && { payload: route.payload }),
			});
			expect(response.statusCode, `${route.route} must serve`).toBe(200);
		}
	});

	it("refuses to register a /v1 route without a declaration", async () => {
		const instance = Fastify();
		instance.addHook("onRoute", createAccessDeclarationHook());
		const handler = async () => ({ ok: true });
		// A declared route registers; the HEAD route that Fastify adds for the GET passes the
		// hook too, with the declaration it inherits.
		instance.get("/declared", { config: { access: "read" } }, handler);
		expect(instance.hasRoute({ method: "HEAD", url: "/declared" })).toBe(true);
		// An undeclared one stops the registration: the service would not start with it.
		expect(() => instance.post("/undeclared", handler)).toThrow(/access/);
		expect(() => instance.put("/also-undeclared", handler)).toThrow(/access/);
		await instance.ready();
		await instance.close();
	});
});

/**
 * Every /v1 route of the real app, as "METHOD /path" with a param as `:doc_id`, read from the
 * router (`printRoutes`) and not from the OpenAPI document: a route hidden with `schema.hide`
 * is out of the document and in the router, and this list must hold it. The tree prints path
 * fragments (find-my-way compresses them, so a word can be split across nodes); the full path
 * of a route is the concatenation of the fragments from the root down to it, as the collector
 * of test/unit/admin-data.test.ts does.
 */
function routerRoutes(app: FastifyInstance): string[] {
	const routes: string[] = [];
	const fragments: string[] = [];
	for (const line of app.printRoutes().split("\n")) {
		const connector = line.search(/[├└]── /);
		if (connector === -1) continue;
		const depth = connector / 4;
		const content = line.slice(connector + 4);
		// A fragment that holds routes prints them as " (GET, HEAD)"; the rest is the path.
		const annotation = / \(([A-Z][A-Z, ]*)\)/.exec(content);
		fragments.length = depth;
		fragments[depth] = annotation === null ? content : content.slice(0, annotation.index);
		const methods = annotation?.[1];
		if (methods === undefined) continue;
		const url = fragments.join("");
		if (!url.startsWith("/v1/")) continue;
		for (const method of methods.split(", ")) routes.push(`${method} ${url}`);
	}
	return routes.sort();
}
