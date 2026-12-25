import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { QdrantClient } from "@qdrant/js-client-rest";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { VectorStore } from "../../src/services/vector-store.js";
import { FakeEmbeddingProvider } from "../helpers/fixtures.js";

// Task 14 (#14), QA: the limit on a listening server, /v1 and panel, with what is stored read back.

const KEY = "fake-key-qqqqqqqq-0001";
const ADMIN_KEY = "fake-admin-key-qqqqqqqq-0001";
const LIMIT = Math.floor(0.01 * 1024 * 1024);
const url = process.env.QDRANT_URL ?? "http://localhost:6333";
const apiKey = process.env.QDRANT_API_KEY;
const collection = `test_${randomUUID()}`;
const qdrant = new QdrantClient({ url, ...(apiKey && { apiKey }), checkCompatibility: false });
const embeddings = new FakeEmbeddingProvider();
let app: FastifyInstance;
let origin: string;
let cookie: string;
let logs = "";

beforeAll(async () => {
	vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
		logs += String(chunk);
		return true;
	});
	const store = new VectorStore({
		url,
		apiKey,
		collection,
		embeddingModel: "fake",
		dimensions: 256,
	});
	await store.ensureCollection();
	const config = loadConfig({
		API_KEYS: `${KEY}:*`,
		EMBEDDING_BASE_URL: "http://unused.test",
		LOG_LEVEL: "trace",
		MAX_UPLOAD_MB: "0.01",
		RATE_LIMIT_PER_MINUTE: "0",
		ENABLE_ADMIN: "true",
		ADMIN_KEY,
	});
	app = await buildApp({ config, store, embeddings });
	origin = await app.listen({ port: 0, host: "127.0.0.1" });
	origin = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
	const login = await fetch(`${origin}/admin/api/session`, {
		method: "POST",
		headers: { origin, "content-type": "application/json" },
		body: JSON.stringify({ key: ADMIN_KEY }),
	});
	expect(login.status).toBe(204);
	cookie = (login.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
});
afterAll(async () => {
	app?.server.closeAllConnections();
	await app?.close();
	await qdrant.deleteCollection(collection);
	vi.restoreAllMocks();
});

function form(tenant: string, content: string): FormData {
	const body = new FormData();
	body.append("tenant_id", tenant);
	body.append("content", content);
	return body;
}

async function send(base: string, method: string, path: string, body?: FormData) {
	const headers: Record<string, string> =
		base === "/v1" ? { "x-api-key": KEY } : { cookie, origin };
	const response = await fetch(`${origin}${base}${path}`, {
		method,
		headers,
		...(body && { body }),
		signal: AbortSignal.timeout(8000),
	});
	const raw = await response.text();
	return { status: response.status, body: JSON.parse(raw), raw };
}

/** The revision and chunks of a document, as the panel reads them. */
const stored = async (tenant: string, docId: string) =>
	(await send("/admin/api", "GET", `/documents/${docId}/chunks?tenant_id=${tenant}`)).body;

describe.each(["/v1", "/admin/api"])("form fields over the limit on %s", (base) => {
	const mine = `qa-a${base.length}`;
	const other = `qa-b${base.length}`;

	it("takes exactly the limit in bytes and refuses one more, on POST and PUT", async () => {
		const exact = `${"a".repeat(LIMIT - 4)}🙂`;
		expect(Buffer.byteLength(exact)).toBe(LIMIT);
		const created = await send(base, "POST", "/documents", form(mine, exact));
		expect(created.status).toBe(201);
		const path = `/documents/${created.body.doc_id}`;
		expect((await send(base, "PUT", path, form(mine, exact))).status).toBe(200);
		for (const over of [`a${exact}`, "ç".repeat(LIMIT / 2 + 1), "€".repeat(LIMIT)]) {
			expect((await send(base, "POST", "/documents", form(mine, over))).status).toBe(413);
			expect((await send(base, "PUT", path, form(mine, over))).status).toBe(413);
		}
	});

	it("keeps the text and revision of both tenants on a refused PUT", async () => {
		const secret = "Girassol confidencial do documento antigo 9182.";
		const a = (await send(base, "POST", "/documents", form(mine, secret))).body.doc_id;
		const b = (await send(base, "POST", "/documents", form(other, "Texto do outro."))).body.doc_id;
		const before = [await stored(mine, a), await stored(other, b)];
		const calls = embeddings.calls;
		logs = "";

		const fresh = "Novidade sigilosa 5534. ".repeat(LIMIT / 4);
		for (const [tenant, id] of [
			[mine, a],
			[other, b],
			[other, a],
		]) {
			const response = await send(base, "PUT", `/documents/${id}`, form(tenant ?? "", fresh));
			expect(response.status).toBe(413);
			expect(response.body.error.code).toBe("payload_too_large");
			expect(response.raw).not.toContain("sigilosa");
		}
		expect(embeddings.calls).toBe(calls);
		expect([await stored(mine, a), await stored(other, b)]).toEqual(before);
		await vi.waitFor(() => expect(logs).toContain("request completed"));
		expect(logs).not.toContain("sigilosa");
		expect(logs).not.toContain("confidencial");
	});
});
