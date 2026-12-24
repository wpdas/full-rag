// Through a real app and real workers: the line of 20, app.close() with running and waiting
// documents, a second app, and long runs sent as `content`.
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { QdrantClient } from "@qdrant/js-client-rest";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { VectorStore } from "../../src/services/vector-store.js";
import { FakeEmbeddingProvider } from "../helpers/fixtures.js";

const KEY = "key-of-line-tests-000001";
const TENANT = "line";
const url = process.env.QDRANT_URL ?? "http://localhost:6333";
const apiKey = process.env.QDRANT_API_KEY;
const collection = `test_${randomUUID()}`;
// Keeps a worker busy until the 10 s limit. The time grows with the square of the depth: 50,000 take
// about 6 s alone and may end just before the limit, so this one is twice as deep.
const SLOW = Buffer.from(`<div>${"<div>".repeat(100_000)}x${"</div>".repeat(100_000)}</div>`);
const apps: FastifyInstance[] = [];
let store: VectorStore;

async function build() {
	const config = loadConfig({
		API_KEYS: `${KEY}:${TENANT}`,
		EMBEDDING_BASE_URL: "http://unused.test",
		LOG_LEVEL: "silent",
		MAX_UPLOAD_MB: "16",
		RATE_LIMIT_PER_MINUTE: "0",
	});
	const app = await buildApp({ config, store, embeddings: new FakeEmbeddingProvider() });
	apps.push(app);
	return app;
}

beforeAll(async () => {
	store = new VectorStore({ url, apiKey, collection, embeddingModel: "fake", dimensions: 256 });
	await store.ensureCollection();
});

afterAll(async () => {
	await Promise.all(apps.map((app) => app.close()));
	await new QdrantClient({
		url,
		...(apiKey && { apiKey }),
		checkCompatibility: false,
	}).deleteCollection(collection);
}, 180_000);

function form(data: Buffer) {
	const body = new FormData();
	body.append("file", new Blob([data], { type: "text/html" }), "page.html");
	body.append("tenant_id", TENANT);
	return body;
}

type Answer = { status: number; code?: string | undefined; retryAfter?: string | null | undefined };

async function injectHtml(app: FastifyInstance, data: Buffer): Promise<Answer> {
	const request = new Response(form(data));
	const response = await app.inject({
		method: "POST",
		url: "/v1/documents",
		headers: { "x-api-key": KEY, "content-type": request.headers.get("content-type") ?? "" },
		payload: Buffer.from(await request.arrayBuffer()),
	});
	return {
		status: response.statusCode,
		code: response.json().error?.code,
		retryAfter: response.headers["retry-after"] as string | undefined,
	};
}

async function fetchHtml(base: string, data: Buffer): Promise<Answer> {
	const response = await fetch(`${base}/v1/documents`, {
		method: "POST",
		headers: { "x-api-key": KEY },
		body: form(data),
	});
	const json = (await response.json()) as { error?: { code?: string } };
	return {
		status: response.status,
		code: json.error?.code,
		retryAfter: response.headers.get("retry-after"),
	};
}

/** Fills the two workers and the line of 20 of `app`, then sends one more. */
async function fill(send: () => Promise<Answer>) {
	const settled: Answer[] = [];
	const all = Array.from({ length: 22 }, () =>
		send().then((answer) => {
			settled.push(answer);
			return answer;
		}),
	);
	await sleep(1_000);
	const over = await send();
	return { all, settled, over };
}

async function shutdownOf(app: FastifyInstance, send: () => Promise<Answer>) {
	const { all, settled, over } = await fill(send);
	expect(over).toEqual({ status: 503, code: "extractor_busy", retryAfter: "10" });
	const before = settled.length;
	const started = performance.now();
	await app.close();
	const closeMs = performance.now() - started;
	const answers = await Promise.all(all);
	const tally: Record<string, number> = {};
	for (const a of answers) {
		const key = `${a.status} ${a.code}`;
		tally[key] = (tally[key] ?? 0) + 1;
	}
	console.log("close took", Math.round(closeMs), "ms; before", before, "answers", tally);
	return { closeMs, tally };
}

describe("app.close() with documents running and waiting", () => {
	it("in process: refuses the line at once, a second app is not affected", async () => {
		const first = await build();
		const second = await build();
		const other = injectHtml(second, SLOW);
		const { closeMs, tally } = await shutdownOf(first, () => injectHtml(first, SLOW));
		expect(closeMs).toBeLessThan(5_000);
		expect(tally["503 extractor_busy"]).toBeGreaterThanOrEqual(18);
		// The document of the other app ends by its own limit, not by the close of the first.
		expect(await other).toMatchObject({ status: 422, code: "document_too_complex" });
		expect((await injectHtml(second, Buffer.from("<p>texto comum</p>"))).status).toBe(201);
	}, 180_000);

	it("listening server, as src/server.ts closes it: refuses the line", async () => {
		const app = await build();
		await app.listen({ host: "127.0.0.1", port: 0 });
		const address = app.server.address();
		const base = `http://127.0.0.1:${typeof address === "object" ? address?.port : 0}`;
		const { closeMs, tally } = await shutdownOf(app, () => fetchHtml(base, SLOW));
		expect(tally["503 extractor_busy"]).toBeGreaterThanOrEqual(18);
		expect(closeMs).toBeLessThan(15_000);
	}, 240_000);
});

describe("long runs through POST /v1/documents with content", () => {
	const units = [" ", "\t", "\n", "\r\n", "\u00a0", "\u2028", "!", ".", '."', "a", "\u0301"];

	it("answers each in under 5 s", async () => {
		const app = await build();
		const slow: string[] = [];
		for (const unit of units) {
			const content = `a\n${unit.repeat(Math.ceil(500_000 / unit.length))}x`;
			const started = performance.now();
			const response = await app.inject({
				method: "POST",
				url: "/v1/documents",
				headers: { "x-api-key": KEY },
				payload: { tenant_id: TENANT, content },
			});
			const elapsed = performance.now() - started;
			expect(response.statusCode, JSON.stringify(unit)).toBe(201);
			console.log("content", JSON.stringify(unit), Math.round(elapsed), "ms");
			if (elapsed > 5_000) slow.push(`${JSON.stringify(unit)} ${Math.round(elapsed)} ms`);
		}
		expect(slow).toEqual([]);
	}, 120_000);
});
