import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { FastifyInstance, InjectOptions } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import type { VectorStore } from "../../src/services/vector-store.js";
import { FakeEmbeddingProvider, makePdf } from "../helpers/fixtures.js";

// QA round 2 of task 11 (#11): the statements added to the guide against real behaviour.

const KEY = "qa-secret-key-tenant-a-0001";
const LIMIT = 524_288; // MAX_UPLOAD_MB=0.5

type Stored = Record<string, unknown> & { doc_id: string; revision: string };

function memoryStore(): VectorStore {
	let docs: Stored[] = [];
	return {
		insertChunks: async (tenant: string, doc: Stored, chunks: unknown[]) => {
			docs.push({ ...doc, tenant_id: tenant, chunk_count: chunks.length });
		},
		findRevisions: async (_t: string, id: string) => docs.filter((d) => d.doc_id === id),
		deleteRevisions: async (_t: string, id: string, revisions: string[]) => {
			docs = docs.filter((d) => d.doc_id !== id || !revisions.includes(d.revision));
		},
		listDocuments: async () => ({ documents: docs, nextCursor: null }),
		search: async () => [],
		isReady: async () => true,
	} as unknown as VectorStore;
}

const build = (overrides: Record<string, string>) =>
	buildApp({
		config: loadConfig({
			API_KEYS: `${KEY}:*`,
			EMBEDDING_BASE_URL: "http://unused.test",
			LOG_LEVEL: "silent",
			MAX_UPLOAD_MB: "0.5",
			RATE_LIMIT_PER_MINUTE: "0",
			...overrides,
		}),
		store: memoryStore(),
		embeddings: new FakeEmbeddingProvider(),
	});

let app: FastifyInstance;
let strict: FastifyInstance;
let web: Server;
let base: string;

beforeAll(async () => {
	web = createServer((request, response) => {
		if (request.url === "/big") {
			response.writeHead(200, { "content-type": "text/plain" }).end("a ".repeat(LIMIT));
			return;
		}
		response
			.writeHead(200, { "content-type": "text/html" })
			.end("<title>Page title</title><main><p>Page body.</p></main>");
	});
	await new Promise<void>((resolve) => web.listen(0, "127.0.0.1", resolve));
	base = `http://127.0.0.1:${(web.address() as AddressInfo).port}`;
	app = await build({ URL_ALLOW_PRIVATE_HOSTS: "true" });
	strict = await build({});
});
afterAll(async () => {
	await app.close();
	await strict.close();
	web.close();
});

const call = (options: InjectOptions, instance = app) =>
	instance.inject({ ...options, headers: { "x-api-key": KEY, ...options.headers } });
const post = (payload: object, instance = app) =>
	call(
		{ method: "POST", url: "/v1/documents", payload: { tenant_id: "my-app", ...payload } },
		instance,
	);
const put = (id: string, payload: object) =>
	call({ method: "PUT", url: `/v1/documents/${id}`, payload: { tenant_id: "my-app", ...payload } });

function multipart(filename: string, data: Buffer | string, fields: Record<string, string> = {}) {
	const head = Object.entries({ tenant_id: "my-app", ...fields })
		.map(([k, v]) => `--b\r\ncontent-disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`)
		.join("");
	return {
		headers: { "content-type": "multipart/form-data; boundary=b" },
		payload: Buffer.concat([
			Buffer.from(
				`${head}--b\r\ncontent-disposition: form-data; name="file"; filename="${filename}"\r\n` +
					"content-type: application/octet-stream\r\n\r\n",
			),
			Buffer.from(data),
			Buffer.from("\r\n--b--\r\n"),
		]),
	};
}
const upload = (
	filename: string,
	data: Buffer | string,
	method: "POST" | "PUT" = "POST",
	id = "",
) => call({ method, url: `/v1/documents${id && `/${id}`}`, ...multipart(filename, data) });

const original = { title: "Mine", source: "my-source", content: "first" };

describe("PUT with omitted title and source", () => {
	it("keeps them with content", async () => {
		const { doc_id } = (await post(original)).json();
		const answer = (await put(doc_id, { content: "second" })).json();
		expect(answer).toMatchObject({ doc_id, title: "Mine", source: "my-source" });
	});

	it("takes them from the page with url", async () => {
		const { doc_id } = (await post(original)).json();
		const answer = (await put(doc_id, { url: `${base}/page` })).json();
		expect(answer).toMatchObject({ doc_id, title: "Page title", source: `${base}/page` });
	});

	it("takes them from the file", async () => {
		const { doc_id } = (await post(original)).json();
		const answer = (await upload("new.txt", "second", "PUT", doc_id)).json();
		expect(answer).toMatchObject({ doc_id, title: "new.txt", source: "new.txt" });
	});
});

describe("413", () => {
	it("large JSON content, large file, large page", async () => {
		expect((await post({ content: "a".repeat(LIMIT) })).statusCode).toBe(413);
		expect((await upload("a.txt", "a".repeat(LIMIT + 1))).statusCode).toBe(413);
		expect((await post({ url: `${base}/big` })).statusCode).toBe(413);
	});
});

describe("ids and formats", () => {
	it("400 for a non-UUID, 404 for an unknown UUID", async () => {
		const unknown = "0b9f4c1e-5a57-4a3e-9a0e-3f0f5d1c2b7a";
		expect((await put("nope", { content: "a" })).statusCode).toBe(400);
		expect((await put(unknown, { content: "a" })).statusCode).toBe(404);
		const del = (id: string) =>
			call({ method: "DELETE", url: `/v1/documents/${id}?tenant_id=my-app` });
		expect((await del("nope")).statusCode).toBe(400);
		expect((await del(unknown)).statusCode).toBe(404);
		const list = await call({ url: "/v1/documents?tenant_id=my-app&cursor=nope" });
		expect(list.statusCode).toBe(400);
	});

	it("tenant_id", async () => {
		const tenant = async (tenant_id: string) =>
			(await post({ tenant_id, content: "a" })).statusCode;
		expect(await tenant("a".repeat(64))).toBe(201);
		expect(await tenant("a".repeat(65))).toBe(400);
		expect(await tenant("_a")).toBe(400);
		expect(await tenant("9_-")).toBe(201);
	});

	it("url answers 400 or 422", async () => {
		expect((await post({ url: "ftp://example.com" }, strict)).statusCode).toBe(400);
		expect((await post({ url: "http://u:p@example.com" }, strict)).statusCode).toBe(422);
		expect((await post({ url: "http://127.0.0.1/" }, strict)).statusCode).toBe(422);
	});

	it("accepts the listed file types", async () => {
		expect((await upload("a.pdf", makePdf(["hello"]))).statusCode).toBe(201);
		for (const name of ["a.txt", "a.md", "a.html"]) {
			expect((await upload(name, "<p>hello</p>")).statusCode).toBe(201);
		}
		expect((await upload("a.docx", "x")).statusCode).toBe(415);
	});

	it("refuses numbers sent as strings and a fractional top_k", async () => {
		for (const extra of [{ top_k: "5" }, { top_k: 2.5 }, { score_threshold: "0.5" }]) {
			const response = await call({
				method: "POST",
				url: "/v1/retrieve",
				payload: { tenant_id: "my-app", query: "q", ...extra },
			});
			expect(response.statusCode).toBe(400);
		}
	});

	it("observation: how characters are counted", async () => {
		const response = await post({ title: "\u{1F600}".repeat(300), content: "a" });
		// 300 characters, 600 UTF-16 units: within the limit of 500 if characters are counted.
		expect(response.statusCode).toBe(201);
	});
});
