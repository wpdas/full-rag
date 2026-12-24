import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { QdrantClient } from "@qdrant/js-client-rest";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { VectorStore } from "../../src/services/vector-store.js";
import { FakeEmbeddingProvider } from "../helpers/fixtures.js";

// Hostile documents within the upload limit: a wide one that must be indexed, and the ones a
// parser may not survive. Each goes through the whole API, by file and by URL.
const PARAGRAPH = "<p>ok</p>";
const documents: Record<string, Buffer> = {
	"paragraphs-100k": Buffer.from(PARAGRAPH.repeat(100_000)),
	"nested-divs-50k": Buffer.from(`<div>${"<div>".repeat(50_000)}x${"</div>".repeat(50_000)}</div>`),
	"attributes-50k": Buffer.from(
		`<main><div${Array.from({ length: 50_000 }, (_, i) => ` a${i}="1"`).join("")}>conteúdo</div></main>`,
	),
	"paragraphs-500k": Buffer.from(PARAGRAPH.repeat(500_000)),
};

const KEY = "key-of-hostile-tests-0001";
const TENANT = "hostile";
const url = process.env.QDRANT_URL ?? "http://localhost:6333";
const apiKey = process.env.QDRANT_API_KEY;
const collection = `test_${randomUUID()}`;
const embeddings = new FakeEmbeddingProvider();
let app: FastifyInstance;
let server: Server;
let base = "";

beforeAll(async () => {
	server = createServer((request, response) => {
		const data = documents[request.url?.slice(1) ?? ""];
		if (!data) {
			response.writeHead(404).end();
			return;
		}
		response.writeHead(200, { "content-type": "text/html" }).end(data);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

	const store = new VectorStore({
		url,
		apiKey,
		collection,
		embeddingModel: "fake",
		dimensions: 256,
	});
	await store.ensureCollection();
	const config = loadConfig({
		API_KEYS: `${KEY}:${TENANT}`,
		EMBEDDING_BASE_URL: "http://unused.test",
		LOG_LEVEL: "silent",
		// The hostile documents below are up to 4 MB; the service must refuse or index them,
		// never answer 413 before the parser had its bounded chance.
		MAX_UPLOAD_MB: "16",
		URL_ALLOW_PRIVATE_HOSTS: "true",
	});
	app = await buildApp({ config, store, embeddings });
});

afterAll(async () => {
	await app?.close();
	await new Promise<void>((resolve) => server?.close(() => resolve()));
	await new QdrantClient({
		url,
		...(apiKey && { apiKey }),
		checkCompatibility: false,
	}).deleteCollection(collection);
});

type Method = "GET" | "POST";
async function call(method: Method, path: string, body?: object | FormData) {
	const request = body instanceof FormData ? new Response(body) : null;
	const response = await app.inject({
		method,
		url: path,
		headers: {
			"x-api-key": KEY,
			...(request && { "content-type": request.headers.get("content-type") ?? "" }),
		},
		...(body && { payload: request ? Buffer.from(await request.arrayBuffer()) : (body as object) }),
	});
	return { status: response.statusCode, body: response.json() };
}

/** Uploads a document as a file, or sends its URL; both go through the same extractor. */
async function index(name: string, by: "file" | "url") {
	if (by === "file") {
		const body = new FormData();
		body.append(
			"file",
			new Blob([documents[name] as Buffer], { type: "text/html" }),
			`${name}.html`,
		);
		body.append("tenant_id", TENANT);
		return call("POST", "/v1/documents", body);
	}
	return call("POST", "/v1/documents", { tenant_id: TENANT, url: `${base}/${name}` });
}

const isRefusal = (body: { error?: { code?: string } }) =>
	body.error?.code === "document_too_complex";

describe("hostile HTML, by file", () => {
	it("indexes 100,000 paragraphs well before the time limit", async () => {
		const started = performance.now();
		const response = await index("paragraphs-100k", "file");
		expect(performance.now() - started).toBeLessThan(8_000); // about 1 s alone; 15 s before the fix
		expect(response.status).toBe(201);
		expect(response.body.chunk_count).toBeGreaterThan(0);
	}, 20_000);

	it.each(["nested-divs-50k", "attributes-50k", "paragraphs-500k"])(
		"indexes or refuses %s with 422 in under 15 s",
		async (name) => {
			const started = performance.now();
			const response = await index(name, "file");
			expect(performance.now() - started).toBeLessThan(15_000);
			if (response.status !== 201) expect(response.status).toBe(422);
			if (response.status === 422) expect(isRefusal(response.body)).toBe(true);
		},
		20_000,
	);
});

describe("hostile HTML, by URL", () => {
	it("indexes 100,000 paragraphs well before the time limit", async () => {
		const started = performance.now();
		const response = await index("paragraphs-100k", "url");
		expect(performance.now() - started).toBeLessThan(8_000); // about 1 s alone; 15 s before the fix
		expect(response.status).toBe(201);
		expect(response.body.chunk_count).toBeGreaterThan(0);
	}, 20_000);

	it.each(["nested-divs-50k", "attributes-50k", "paragraphs-500k"])(
		"indexes or refuses %s with 422 in under 15 s",
		async (name) => {
			const started = performance.now();
			const response = await index(name, "url");
			expect(performance.now() - started).toBeLessThan(15_000);
			if (response.status !== 201) expect(response.status).toBe(422);
			if (response.status === 422) expect(isRefusal(response.body)).toBe(true);
		},
		20_000,
	);
});

describe("the service keeps answering", () => {
	it("answers /health in under 500 ms while the worst document is extracted", async () => {
		// The document that keeps a worker busy the longest. The questions are asked from before
		// the upload, so the measurement covers the pause the document work causes from the first
		// moment, not only the pauses between questions.
		const started = performance.now();
		const pending = index("nested-divs-50k", "file");
		let done = false;
		pending.then(
			() => {
				done = true;
			},
			() => {
				done = true;
			},
		);
		let worstHealth = 0;
		let checks = 0;
		while (!done) {
			const healthStarted = performance.now();
			const response = await call("GET", "/health");
			worstHealth = Math.max(worstHealth, performance.now() - healthStarted);
			checks++;
			expect(response.status).toBe(200);
			expect(performance.now() - started).toBeLessThan(30_000);
			// A pause between questions: the point is that the service answers while the
			// document parses, not that it answers faster than everything else.
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
		const upload = await pending;
		expect([201, 422]).toContain(upload.status);
		expect(checks).toBeGreaterThan(1);
		expect(worstHealth).toBeLessThan(500);
	}, 45_000);
});
