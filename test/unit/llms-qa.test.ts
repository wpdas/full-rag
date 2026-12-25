import type { FastifyInstance, InjectOptions } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import type { VectorStore } from "../../src/services/vector-store.js";
import { FakeEmbeddingProvider } from "../helpers/fixtures.js";

// QA of task 11 (#11).

const KEY = "qa-secret-key-tenant-a-0001";
const env = {
	API_KEYS: `${KEY}:my-app`,
	EMBEDDING_BASE_URL: "http://private-embed.internal:9999/v1",
	LOG_LEVEL: "silent",
};

function memoryStore(): VectorStore {
	const docs: Record<string, unknown>[] = [];
	return {
		insertChunks: async (tenant: string, doc: object, chunks: unknown[]) => {
			docs.push({ ...doc, tenant_id: tenant, chunk_count: chunks.length });
		},
		findRevisions: async (_t: string, id: string) => docs.filter((d) => d.doc_id === id),
		deleteRevisions: async () => {},
		listDocuments: async () => ({ documents: docs, nextCursor: null }),
		search: async () => [],
		isReady: async () => true,
	} as unknown as VectorStore;
}

const build = (overrides: Record<string, string> = {}) =>
	buildApp({
		config: loadConfig({ ...env, ...overrides }),
		store: memoryStore(),
		embeddings: new FakeEmbeddingProvider(),
	});

let app: FastifyInstance;
let guide: string;
beforeAll(async () => {
	app = await build();
	await app.ready();
	guide = (await app.inject({ method: "GET", url: "/llms.txt" })).body;
});
afterAll(async () => {
	await app.close();
});

// --- Criteria 3, 5 and 7 -------------------------------------------------------------------------

describe("served text", () => {
	it("runs the limits it states", async () => {
		const tuned = await build({ RATE_LIMIT_PER_MINUTE: "2", MAX_UPLOAD_MB: "0.5" });
		try {
			const body = (await tuned.inject({ method: "GET", url: "/llms.txt" })).body;
			expect(body).toContain("2 requests per minute");
			expect(body).toContain("over 0.5 MB");
			const post = (content: string) =>
				tuned.inject({
					method: "POST",
					url: "/v1/documents",
					headers: { "x-api-key": KEY },
					payload: { tenant_id: "my-app", content },
				});
			expect((await post("x".repeat(600_000))).statusCode).toBe(413);
			await post("a");
			expect((await post("a")).statusCode).toBe(429);
		} finally {
			await tuned.close();
		}
	});

	it("does not depend on request headers", async () => {
		const odd = await app.inject({
			method: "GET",
			url: "/llms.txt?tenant_id=leak-query",
			headers: {
				host: "evil.example",
				"x-forwarded-host": "forwarded.example",
				"x-forwarded-proto": "leak-proto",
				"x-api-key": "leak-header-key",
			},
		});
		expect(odd.body).toBe(guide);
	});

	it("holds no configured secret or address", () => {
		for (const value of [KEY, "private-embed", "9999", "6333", "localhost", "127.0.0.1"]) {
			expect(guide).not.toContain(value);
		}
	});

	it("is served for every method when the docs are off, while /docs stays off", async () => {
		const off = await build({ ENABLE_API_DOCS: "false" });
		try {
			for (const method of ["GET", "HEAD"] as const) {
				expect((await off.inject({ method, url: "/llms.txt" })).statusCode).toBe(200);
			}
			expect((await off.inject({ method: "GET", url: "/llms.txt" })).body).toBe(guide);
			expect((await off.inject({ method: "GET", url: "/docs" })).statusCode).toBe(404);
			expect((await off.inject({ method: "GET", url: "/docs/json" })).statusCode).toBe(404);
		} finally {
			await off.close();
		}
	});
});

// --- Accuracy of the guide against the running code ----------------------------------------------

const call = (options: InjectOptions) =>
	app.inject({ ...options, headers: { "x-api-key": KEY, ...options.headers } });
const index = (payload: object) => call({ method: "POST", url: "/v1/documents", payload });

/** The first JSON block after `marker`. */
const example = (marker: string) => {
	const rest = guide.slice(guide.indexOf(marker));
	return JSON.parse(/```json\n([\s\S]*?)```/.exec(rest)?.[1] ?? "");
};

describe("guide accuracy", () => {
	it("the indexing example request gives the example answer", async () => {
		const answer = (await index(example("Request:"))).json();
		const shown = example("Answer, `201`");
		expect(answer.title).toBe(shown.title);
		expect(answer.source).toBe(shown.source);
		expect(answer.chunk_count).toBe(shown.chunk_count);
	});

	it("names the title of a `content` document sent without one", async () => {
		const answer = (await index({ tenant_id: "my-app", content: "text" })).json();
		expect(guide).toContain(answer.title);
	});

	it("states the limit of tenant_id", async () => {
		const response = await index({ tenant_id: "a".repeat(65), content: "text" });
		expect(response.statusCode).toBe(400);
		expect(guide).toMatch(/\b64\b/);
	});

	it("says that doc_id and cursor must be UUIDs", async () => {
		const response = await call({
			method: "DELETE",
			url: "/v1/documents/unknown?tenant_id=my-app",
		});
		expect(response.statusCode).toBe(400);
		expect(guide).toMatch(/uuid/i);
	});

	it("says which file types are accepted", async () => {
		const response = await call({
			method: "POST",
			url: "/v1/documents",
			headers: { "content-type": "multipart/form-data; boundary=b" },
			payload:
				'--b\r\ncontent-disposition: form-data; name="tenant_id"\r\n\r\nmy-app\r\n' +
				'--b\r\ncontent-disposition: form-data; name="file"; filename="a.docx"\r\n' +
				"content-type: application/msword\r\n\r\nx\r\n--b--\r\n",
		});
		expect(response.statusCode).toBe(415);
		expect(guide).toMatch(/PDF/);
	});

	it("behaves as the guide says on the rest", async () => {
		const both = await index({ tenant_id: "my-app", content: "a", url: "https://example.com" });
		expect(both.statusCode).toBe(400);
		expect((await index({ tenant_id: "my-app" })).statusCode).toBe(400);
		const unknown = await index({ tenant_id: "my-app", content: "a", project: "x" });
		expect(unknown.statusCode).toBe(400);
		expect((await index({ tenant_id: "other", content: "a" })).statusCode).toBe(403);
		expect((await app.inject({ method: "GET", url: "/v1/documents" })).statusCode).toBe(401);
		const put = await call({
			method: "PUT",
			url: "/v1/documents/0b9f4c1e-5a57-4a3e-9a0e-3f0f5d1c2b7a",
			payload: { tenant_id: "my-app", content: "a" },
		});
		expect(put.statusCode).toBe(404);
	});
});
