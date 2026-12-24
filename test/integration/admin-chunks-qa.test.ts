import { randomUUID } from "node:crypto";
import { QdrantClient } from "@qdrant/js-client-rest";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { VectorStore } from "../../src/services/vector-store.js";
import { FakeEmbeddingProvider } from "../helpers/fixtures.js";

const KEY = "key-of-tenant-a-0001";
const ADMIN_KEY = "the-admin-key-of-the-panel-0001";
const HOST = "admin.test";
const url = process.env.QDRANT_URL ?? "http://localhost:6333";
const apiKey = process.env.QDRANT_API_KEY;
const collection = `test_${randomUUID()}`;
const qdrant = new QdrantClient({ url, ...(apiKey && { apiKey }), checkCompatibility: false });
const store = new VectorStore({
	url,
	apiKey,
	collection,
	embeddingModel: "fake",
	dimensions: 256,
});
const listChunks = store.listChunks.bind(store);
/** Runs once, between the read of the revision and the read of its chunks. */
let between: (() => PromiseLike<unknown>) | undefined;
let reads = 0;
store.listChunks = async (...args) => {
	reads++;
	const hook = between;
	between = undefined;
	await hook?.();
	return listChunks(...args);
};

let app: FastifyInstance;
let cookie: string;

beforeAll(async () => {
	await store.ensureCollection();
	app = await buildApp({
		config: loadConfig({
			API_KEYS: `${KEY}:tenant-a`,
			EMBEDDING_BASE_URL: "http://unused.test",
			LOG_LEVEL: "silent",
			CHUNK_MAX_CHARS: "100",
			CHUNK_OVERLAP_CHARS: "20",
			ENABLE_ADMIN: "true",
			ADMIN_KEY,
		}),
		store,
		embeddings: new FakeEmbeddingProvider(),
	});
	const login = await app.inject({
		method: "POST",
		url: "/admin/api/session",
		headers: { host: HOST, origin: `http://${HOST}` },
		payload: { key: ADMIN_KEY },
	});
	cookie = String(login.headers["set-cookie"]).split(";")[0] ?? "";
});

afterAll(async () => {
	await app?.close();
	await qdrant.deleteCollection(collection);
});

const text = (word: string, paragraphs: number) =>
	Array.from({ length: paragraphs }, (_, i) => `${word} paragraph ${i}. ${"x ".repeat(35)}`).join(
		"\n\n",
	);
const v1 = (method: "POST" | "PUT" | "DELETE", path: string, content?: string) =>
	app.inject({
		method,
		url: path,
		headers: { "x-api-key": KEY },
		...(content === undefined ? {} : { payload: { tenant_id: "tenant-a", content } }),
	});
const chunks = (docId: string, query = "") =>
	app.inject({
		method: "GET",
		url: `/admin/api/documents/${docId}/chunks?tenant_id=tenant-a${query}`,
		headers: { cookie },
	});

describe("a chunk page across a real concurrent update", () => {
	it("answers with the new revision, complete", async () => {
		const { doc_id } = (await v1("POST", "/v1/documents", text("old", 6))).json();
		between = () => v1("PUT", `/v1/documents/${doc_id}`, text("new", 4));
		reads = 0;
		const body = (await chunks(doc_id)).json();
		expect(reads).toBe(2);
		expect(body.chunks).toHaveLength(body.document.chunk_count);
		expect(body.chunks.every((c: { text: string }) => c.text.includes("new"))).toBe(true);
		expect(body.next_from).toBeNull();
	});

	it("answers an empty page, not an error, when the new revision ends before `from`", async () => {
		const { doc_id } = (await v1("POST", "/v1/documents", text("old", 6))).json();
		between = () => v1("PUT", `/v1/documents/${doc_id}`, text("new", 2));
		const answer = await chunks(doc_id, "&from=4&limit=2");
		expect(answer.statusCode).toBe(200);
		expect(answer.json().chunks).toEqual([]);
		expect(answer.json().next_from).toBeNull();
	});

	it("answers 404 when the document is deleted between the reads", async () => {
		const { doc_id } = (await v1("POST", "/v1/documents", text("old", 3))).json();
		between = () => v1("DELETE", `/v1/documents/${doc_id}?tenant_id=tenant-a`);
		const answer = await chunks(doc_id);
		expect(answer.statusCode).toBe(404);
		expect(answer.json().error.code).toBe("document_not_found");
	});

	it("reads once when `from` is past the end", async () => {
		const { doc_id } = (await v1("POST", "/v1/documents", text("old", 3))).json();
		reads = 0;
		expect((await chunks(doc_id, "&from=50")).json().chunks).toEqual([]);
		expect(reads).toBe(1);
	});
});
