import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import type {
	ChunkPayload,
	DocumentSummary,
	VectorStore,
} from "../../src/services/vector-store.js";
import { FakeEmbeddingProvider } from "../helpers/fixtures.js";

const KEYS = {
	a: "fake-key-aaaaaaaa-0001",
	b: "fake-key-bbbbbbbb-0002",
	star: "fake-key-ssssssss-0003",
};
const ADMIN_KEY = "fake-admin-key-zzzzzzzz-0001";
const HOST = "admin.test";
const DOC_ID = "11111111-1111-4111-8111-111111111111";

const env = {
	API_KEYS: `${KEYS.a}:tenant-a,${KEYS.b}:tenant-b,${KEYS.star}:*`,
	EMBEDDING_BASE_URL: "http://unused.test",
	LOG_LEVEL: "silent",
	ENABLE_ADMIN: "true",
	ADMIN_KEY,
};

/** A store that counts every read: the panel's routes must not reach it without a session. */
function countingStore() {
	const calls: string[] = [];
	const store = {
		listDocuments: async () => {
			calls.push("listDocuments");
			return { documents: [], nextCursor: null };
		},
		search: async () => {
			calls.push("search");
			return [];
		},
		countDocuments: async () => {
			calls.push("countDocuments");
			return 0;
		},
		listChunks: async () => {
			calls.push("listChunks");
			return [];
		},
		findRevisions: async () => {
			calls.push("findRevisions");
			return [];
		},
		insertChunks: async () => {
			calls.push("insertChunks");
		},
		isReady: async () => true,
	};
	return { store: store as unknown as VectorStore, calls };
}

const apps: FastifyInstance[] = [];
afterEach(async () => {
	for (const app of apps.splice(0)) await app.close();
});

/** The headers of a request that a same-origin browser page would send. */
function headers(options: { origin?: string | null; cookie?: string; apiKey?: string } = {}) {
	const result: Record<string, string> = { host: HOST };
	const origin = options.origin === undefined ? `http://${HOST}` : options.origin;
	if (origin !== null) result.origin = origin;
	if (options.cookie !== undefined) result.cookie = options.cookie;
	if (options.apiKey !== undefined) result["x-api-key"] = options.apiKey;
	return result;
}

/** Signs in and returns the session cookie, as a browser page would. */
async function login(app: FastifyInstance): Promise<string> {
	const answer = await app.inject({
		method: "POST",
		url: "/admin/api/session",
		headers: headers(),
		payload: { key: ADMIN_KEY },
	});
	expect(answer.statusCode).toBe(204);
	const setCookie = answer.headers["set-cookie"];
	const raw = Array.isArray(setCookie) ? (setCookie[0] ?? "") : (setCookie ?? "");
	const token = /full_rag_admin=([A-Za-z0-9_-]{43})/.exec(raw)?.[1];
	expect(token).toBeDefined();
	return `full_rag_admin=${token}`;
}

/**
 * The routes of the real app, read from `printRoutes` instead of an `onRoute` hook: buildApp
 * registers every route before it returns, so a hook cannot be added in time. The tree prints
 * path fragments (find-my-way compresses them, so a word can be split across nodes); the full
 * path of a route is the concatenation of the fragments from the root down to it.
 */
function collectRoutes(app: FastifyInstance): { method: string; url: string }[] {
	const routes: { method: string; url: string }[] = [];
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
		if (methods !== undefined) {
			const url = fragments.join("");
			for (const method of methods.split(", ")) routes.push({ method, url });
		}
	}
	return routes;
}

describe("admin data routes", () => {
	it("collects every panel route and asks for a session on all but the login", async () => {
		const { store, calls } = countingStore();
		const embeddings = new FakeEmbeddingProvider();
		const app = await buildApp({ config: loadConfig(env), store, embeddings });
		apps.push(app);

		const panel = collectRoutes(app).filter(({ url }) => url.startsWith("/admin/api"));
		// The list must not be empty, or every check below would pass on nothing.
		expect(panel.length).toBeGreaterThan(0);
		const urls = new Set(panel.map(({ url }) => url));
		for (const path of [
			"/admin/api/session",
			"/admin/api/tenants",
			"/admin/api/documents",
			"/admin/api/documents/:doc_id",
			"/admin/api/documents/:doc_id/chunks",
			"/admin/api/search",
		]) {
			expect(urls.has(path), path).toBe(true);
		}

		for (const { method, url } of panel) {
			// Logging in is how one gets a session: the only route that answers without one.
			if (method === "POST" && url === "/admin/api/session") continue;
			const path = url.replaceAll(":doc_id", DOC_ID);
			const where = `${method} ${url}`;
			// Without a session: 401, with any API key the `*` one included.
			for (const options of [{}, { apiKey: KEYS.a }, { apiKey: KEYS.b }, { apiKey: KEYS.star }]) {
				const response = await app.inject({
					method,
					url: path,
					headers: headers(options),
				});
				expect(response.statusCode, `${where} ${JSON.stringify(options)}`).toBe(401);
				if (method !== "HEAD") {
					expect(response.json(), where).toEqual({
						error: { code: "unauthorized", message: "Sign in to the admin panel." },
					});
				}
			}
			// A state-changing request without a valid Origin is refused before the session.
			if (method !== "GET" && method !== "HEAD") {
				const refused = await app.inject({
					method,
					url: path,
					headers: headers({ origin: null }),
				});
				expect(refused.statusCode, `${where} without Origin`).toBe(403);
				expect(refused.json(), where).toEqual({
					error: {
						code: "origin_not_allowed",
						message: "Only requests from the same origin as the service are allowed.",
					},
				});
			}
		}
		// Nothing was read, written or embedded: every answer above came from the hooks.
		expect(calls).toEqual([]);
		expect(embeddings.calls).toBe(0);
	});
});

const summary = (revision: string, chunk_count: number): DocumentSummary => ({
	tenant_id: "tenant-a",
	doc_id: DOC_ID,
	revision,
	title: "T",
	source: "inline",
	chunk_count,
	created_at: "2026-01-01T00:00:00.000Z",
	updated_at: "2026-01-01T00:00:00.000Z",
});

const chunkPage = (revision: string, count: number): ChunkPayload[] =>
	Array.from({ length: count }, (_, i) => ({
		tenant_id: "tenant-a",
		doc_id: DOC_ID,
		revision,
		title: "T",
		source: "inline",
		chunk_index: i,
		chunk_count: count,
		text: `${revision} ${i}`,
		created_at: "2026-01-01T00:00:00.000Z",
		updated_at: "2026-01-01T00:00:00.000Z",
	}));

/**
 * A store whose `findRevisions` and `listChunks` answer from a script, one entry per call; the
 * last entry repeats. The counts say how many reads the route made.
 */
function scriptedStore(revisions: DocumentSummary[][], pages: ChunkPayload[][]) {
	let reads = 0;
	let pagesRead = 0;
	const store = {
		findRevisions: async () => revisions[Math.min(reads++, revisions.length - 1)] ?? [],
		listChunks: async () => pages[Math.min(pagesRead++, pages.length - 1)] ?? [],
		insertChunks: async () => {},
		isReady: async () => true,
	} as unknown as VectorStore;
	return { store, counts: () => ({ revisions: reads, pages: pagesRead }) };
}

describe("the chunks page across an update", () => {
	const ask = async (store: VectorStore) => {
		const app = await buildApp({
			config: loadConfig(env),
			store,
			embeddings: new FakeEmbeddingProvider(),
		});
		apps.push(app);
		const session = await login(app);
		return app.inject({
			method: "GET",
			url: `/admin/api/documents/${DOC_ID}/chunks?tenant_id=tenant-a&from=0&limit=5`,
			headers: headers({ cookie: session }),
		});
	};

	it("answers with the new revision, complete, when it replaces the one read first", async () => {
		// The first read sees the old revision with a short page; the update left a new,
		// complete one, so the second read answers with it.
		const { store, counts } = scriptedStore(
			[[summary("rev-old", 5)], [summary("rev-new", 5)]],
			[chunkPage("rev-old", 2), chunkPage("rev-new", 5)],
		);
		const response = await ask(store);
		expect(response.statusCode).toBe(200);
		expect(response.json().document.revision).toBe("rev-new");
		expect(response.json().chunks).toHaveLength(5);
		expect(counts().revisions).toBe(2);
		expect(counts().pages).toBe(2);
	});

	it("returns a short page after exactly two tries when it is still short", async () => {
		const { store, counts } = scriptedStore([[summary("rev", 10)]], [chunkPage("rev", 3)]);
		const response = await ask(store);
		expect(response.statusCode).toBe(200);
		expect(response.json().chunks).toHaveLength(3);
		expect(counts().revisions).toBe(2);
		expect(counts().pages).toBe(2);
	});
});

describe("the lock shared with /v1", () => {
	it("orders a panel write after a /v1 write of the same document", async () => {
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let signalStarted!: () => void;
		const started = new Promise<void>((resolve) => {
			signalStarted = resolve;
		});
		const events: string[] = [];
		let inserts = 0;
		const store = {
			findRevisions: async () => [summary("rev", 1)],
			deleteRevisions: async () => {},
			insertChunks: async () => {
				inserts++;
				events.push(`start-${inserts}`);
				// The first write stops here, holding the lock, until the test releases it.
				if (inserts === 1) {
					signalStarted();
					await gate;
				}
				events.push(`end-${inserts}`);
			},
			isReady: async () => true,
		} as unknown as VectorStore;
		const app = await buildApp({
			config: loadConfig(env),
			store,
			embeddings: new FakeEmbeddingProvider(),
		});
		apps.push(app);
		const session = await login(app);

		const v1 = app.inject({
			method: "PUT",
			url: `/v1/documents/${DOC_ID}`,
			headers: { "x-api-key": KEYS.a },
			payload: { tenant_id: "tenant-a", content: "escrita pela API" },
		});
		await started; // the /v1 write is inside insertChunks, holding the lock
		const panel = app.inject({
			method: "PUT",
			url: `/admin/api/documents/${DOC_ID}`,
			headers: headers({ cookie: session }),
			payload: { tenant_id: "tenant-a", content: "escrita pelo painel" },
		});
		// The panel gets its chance: with the lock shared with /v1 it waits, so a second
		// insert cannot start. Were the panel wired with its own IngestionService, its own
		// lock would let it write at once and `inserts` would be 2 here.
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(inserts).toBe(1);
		release();
		expect((await v1).statusCode).toBe(200);
		expect((await panel).statusCode).toBe(200);
		expect(events).toEqual(["start-1", "end-1", "start-2", "end-2"]);
	});
});
