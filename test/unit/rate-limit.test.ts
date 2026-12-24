import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import type { VectorStore } from "../../src/services/vector-store.js";
import { FakeEmbeddingProvider } from "../helpers/fixtures.js";

const KEYS = { a: "key-of-tenant-a-0001", b: "key-of-tenant-b-0002" };
const env = {
	API_KEYS: `${KEYS.a}:tenant-a,${KEYS.b}:tenant-b`,
	EMBEDDING_BASE_URL: "http://unused.test",
	LOG_LEVEL: "silent",
	CHUNK_MAX_CHARS: "100",
	CHUNK_OVERLAP_CHARS: "20",
};

/** A store with the three methods the routes of this test call, counting each call. */
function stubStore(search: { calls: number }): VectorStore {
	return {
		listDocuments: async () => ({ documents: [], nextCursor: null }),
		search: async () => {
			search.calls++;
			return [];
		},
		isReady: async () => true,
	} as unknown as VectorStore;
}

async function build(rateLimit?: string) {
	const config = loadConfig({
		...env,
		...(rateLimit !== undefined && { RATE_LIMIT_PER_MINUTE: rateLimit }),
	});
	const embeddings = new FakeEmbeddingProvider();
	const store = { calls: 0 };
	const app = await buildApp({ config, store: stubStore(store), embeddings });
	return { app, embeddings, store };
}

describe("rate limit", () => {
	let app: FastifyInstance;
	let embeddings: FakeEmbeddingProvider;
	let store: { calls: number };

	beforeEach(async () => {
		({ app, embeddings, store } = await build("2"));
	});
	afterEach(async () => {
		await app.close();
		vi.useRealTimers();
	});

	const get = (key: string, tenant = "tenant-a") =>
		app.inject({
			method: "GET",
			url: `/v1/documents?tenant_id=${tenant}`,
			headers: { "x-api-key": key },
		});

	it("lets N requests through and answers 429 on the N+1th, with retry-after in seconds", async () => {
		expect((await get(KEYS.a)).statusCode).toBe(200);
		expect((await get(KEYS.a)).statusCode).toBe(200);

		const blocked = await get(KEYS.a);
		expect(blocked.statusCode).toBe(429);
		expect(blocked.json()).toEqual({
			error: {
				code: "rate_limited",
				message: expect.stringMatching(/^Too many requests\. Try again in \d+ seconds\.$/),
			},
		});
		const retryAfter = Number(blocked.headers["retry-after"]);
		expect(Number.isInteger(retryAfter)).toBe(true);
		expect(retryAfter).toBeGreaterThan(0);
	});

	it("serves the key again once the window has passed", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		for (let i = 0; i < 2; i++) expect((await get(KEYS.a)).statusCode).toBe(200);
		expect((await get(KEYS.a)).statusCode).toBe(429);
		vi.advanceTimersByTime(59_000);
		expect((await get(KEYS.a)).statusCode).toBe(429);
		vi.advanceTimersByTime(1_000);
		expect((await get(KEYS.a)).statusCode).toBe(200);
	});

	it("does not let one key use up the budget of another from the same IP", async () => {
		for (let i = 0; i < 2; i++) await get(KEYS.a);
		expect((await get(KEYS.a)).statusCode).toBe(429);
		expect((await get(KEYS.b, "tenant-b")).statusCode).toBe(200);
	});

	it("counts 400 and 403 answers of a valid key toward its budget", async () => {
		const forbidden = await app.inject({
			method: "POST",
			url: "/v1/documents",
			headers: { "x-api-key": KEYS.a },
			payload: { tenant_id: "tenant-b", content: "x" },
		});
		expect(forbidden.statusCode).toBe(403);
		const badRequest = await app.inject({
			method: "POST",
			url: "/v1/retrieve",
			headers: { "x-api-key": KEYS.a },
			payload: { tenant_id: "tenant-a", query: "" },
		});
		expect(badRequest.statusCode).toBe(400);
		expect((await get(KEYS.a)).statusCode).toBe(429);
	});

	it("shares one counter between missing and unknown keys, and valid keys keep theirs", async () => {
		const missing = () => app.inject({ method: "GET", url: "/v1/documents?tenant_id=x" });
		expect((await get("not-a-known-key")).statusCode).toBe(401);
		expect((await missing()).statusCode).toBe(401);
		expect((await get("different-unknown-key")).statusCode).toBe(429);
		expect((await missing()).statusCode).toBe(429);
		// The two above shared the one `invalid` counter: random keys never create counters.
		expect((await get(KEYS.a)).statusCode).toBe(200);
		expect((await get(KEYS.a)).statusCode).toBe(200);
		expect((await get(KEYS.b, "tenant-b")).statusCode).toBe(200);
		expect((await get(KEYS.b, "tenant-b")).statusCode).toBe(200);
	});

	it("does not call the embedding provider or the store on a 429", async () => {
		embeddings.failing = false;
		const retrieve = () =>
			app.inject({
				method: "POST",
				url: "/v1/retrieve",
				headers: { "x-api-key": KEYS.a },
				payload: { tenant_id: "tenant-a", query: "anything" },
			});
		expect((await retrieve()).statusCode).toBe(200);
		expect((await retrieve()).statusCode).toBe(200);
		expect(embeddings.calls).toBe(2);
		expect(store.calls).toBe(2);
		embeddings.calls = 0;
		store.calls = 0;
		expect((await retrieve()).statusCode).toBe(429);
		expect(embeddings.calls).toBe(0);
		expect(store.calls).toBe(0);
	});

	it("never limits /health and /ready", async () => {
		for (let i = 0; i < 10; i++) {
			expect((await app.inject({ method: "GET", url: "/health" })).statusCode).toBe(200);
			expect((await app.inject({ method: "GET", url: "/ready" })).statusCode).toBe(200);
		}
	});

	it("hides the key in 429 and 401 answers: body and headers", async () => {
		for (let i = 0; i < 3; i++) await get(KEYS.a);
		const blocked = await get(KEYS.a);
		const unauthorized = await get("not-a-known-key");
		expect(blocked.statusCode).toBe(429);
		expect(unauthorized.statusCode).toBe(401);
		expect(unauthorized.body).not.toContain("not-a-known-key");
		expect(JSON.stringify(unauthorized.headers)).not.toContain("not-a-known-key");
		for (const response of [blocked, unauthorized]) {
			expect(response.body).not.toContain(KEYS.a);
			expect(response.body).not.toContain(KEYS.a.slice(0, 8));
			expect(JSON.stringify(response.headers)).not.toContain(KEYS.a);
			expect(JSON.stringify(response.headers)).not.toContain("key-of-tenant");
		}
	});

	it("documents 429 on every /v1 route", async () => {
		// The OpenAPI document is what callers read; every /v1 route must promise a 429.
		const openapi = (await app.inject({ method: "GET", url: "/docs/json" })).json();
		const paths = openapi.paths as Record<
			string,
			Record<string, { responses?: Record<string, unknown> }>
		>;
		const v1Paths = Object.entries(paths).filter(([path]) => path.startsWith("/v1/"));
		expect(v1Paths.length).toBeGreaterThan(0);
		for (const [, methods] of v1Paths) {
			for (const operation of Object.values(methods)) {
				expect(operation.responses).toHaveProperty("429");
			}
		}
	});

	it("turns the limit off with RATE_LIMIT_PER_MINUTE=0", async () => {
		const { app: unlimited, embeddings: unlimitedEmbeddings } = await build("0");
		try {
			const retrieve = () =>
				unlimited.inject({
					method: "POST",
					url: "/v1/retrieve",
					headers: { "x-api-key": KEYS.a },
					payload: { tenant_id: "tenant-a", query: "anything" },
				});
			for (let i = 0; i < 10; i++) {
				const response = await retrieve();
				expect(response.statusCode).toBe(200);
				expect(response.headers).not.toHaveProperty("x-ratelimit-limit");
			}
			expect(unlimitedEmbeddings.calls).toBe(10);
			expect(
				(
					await unlimited.inject({
						method: "GET",
						url: "/v1/documents?tenant_id=tenant-a",
					})
				).statusCode,
			).toBe(401);
			expect(
				(
					await unlimited.inject({
						method: "GET",
						url: "/v1/documents?tenant_id=tenant-a",
						headers: { "x-api-key": "not-a-known-key" },
					})
				).statusCode,
			).toBe(401);
		} finally {
			await unlimited.close();
		}
	});
});
