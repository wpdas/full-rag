import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { QdrantClient } from "@qdrant/js-client-rest";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { runCli } from "../../src/cli/run.js";
import { loadConfig } from "../../src/config.js";
import { hashKey } from "../../src/services/key-store.js";
import { VectorStore, type VectorStoreOptions } from "../../src/services/vector-store.js";
import { cleanHarness, type Harness, harness } from "../helpers/cli-harness.js";
import { FakeEmbeddingProvider } from "../helpers/fixtures.js";

// Task #26: the keys of API_KEYS move into the file of hashes with `fullrag keys migrate`. The
// command runs here for real, against the keys of the environment of the test, and the app built
// after it has NO API_KEYS: the same key must answer with the same tenants and access, also
// with API_KEYS removed — and a read-only one stays read-only. Needs a running Qdrant.

const KEYS = {
	write: "key-of-tenant-mig-a-0001",
	read: "key-of-tenant-mig-b-0002",
};
const url = process.env.QDRANT_URL ?? "http://localhost:6333";
const apiKey = process.env.QDRANT_API_KEY;
const collection = `test_${randomUUID()}`;
const storeOptions: VectorStoreOptions = {
	url,
	apiKey,
	collection,
	embeddingModel: "fake",
	dimensions: 256,
};
const qdrant = new QdrantClient({ url, ...(apiKey && { apiKey }), checkCompatibility: false });
const embeddings = new FakeEmbeddingProvider();
const store = new VectorStore(storeOptions);
let app: FastifyInstance;
let h: Harness | undefined;

beforeAll(async () => {
	await store.ensureCollection();
	// The command itself does the migration: the running service's API_KEYS, moved with --yes.
	h = await harness({
		env: { API_KEYS: `${KEYS.write}:tenant-mig-a,${KEYS.read}:tenant-mig-b:read` },
	});
	const code = await runCli(["keys", "migrate", "--yes"], h.deps);
	expect(code).toBe(0);
	// The app after the migration: built WITHOUT API_KEYS — the migrated keys are the only ones.
	const config = loadConfig({
		EMBEDDING_BASE_URL: "http://unused.test",
		LOG_LEVEL: "silent",
		CHUNK_MAX_CHARS: "100",
		CHUNK_OVERLAP_CHARS: "20",
		MAX_UPLOAD_MB: "0.1",
	});
	app = await buildApp({ config, store, embeddings, keysStore: h.store });
});

afterAll(async () => {
	await app?.close();
	await qdrant.deleteCollection(collection);
	if (h !== undefined) await cleanHarness(h);
});

type Method = "GET" | "POST" | "PUT" | "DELETE";
async function call(method: Method, path: string, body?: object, key?: string) {
	const response = await app.inject({
		method,
		url: path,
		headers: { "x-api-key": key ?? "" },
		...(body && { payload: body }),
	});
	return { status: response.statusCode, body: response.json() };
}

describe("the migrated keys, with API_KEYS removed", () => {
	it("answer with the same value, the same tenants and the same access", async () => {
		// The write key of tenant-mig-a: it writes and searches its tenant.
		expect(
			(await call("GET", "/v1/documents?tenant_id=tenant-mig-a", undefined, KEYS.write)).status,
		).toBe(200);
		const created = await call(
			"POST",
			"/v1/documents",
			{ tenant_id: "tenant-mig-a", content: "O saque internacional custa R$ 25,00." },
			KEYS.write,
		);
		expect(created.status).toBe(201);
		const found = await call(
			"POST",
			"/v1/retrieve",
			{ tenant_id: "tenant-mig-a", query: "quanto custa sacar?", score_threshold: 0.1 },
			KEYS.write,
		);
		expect(found.status).toBe(200);
		expect(found.body.results.map((r: { text: string }) => r.text)).toContain(
			"O saque internacional custa R$ 25,00.",
		);
		// Another tenant: refused, as the key of API_KEYS refused it.
		expect(
			(await call("GET", "/v1/documents?tenant_id=tenant-mig-b", undefined, KEYS.write)).status,
		).toBe(403);
	});

	it("keep the read-only one read-only", async () => {
		// The read key of tenant-mig-b: it searches and lists its tenant.
		expect(
			(
				await call(
					"POST",
					"/v1/retrieve",
					{ tenant_id: "tenant-mig-b", query: "x", score_threshold: 0.1 },
					KEYS.read,
				)
			).status,
		).toBe(200);
		// Every write is refused with read_only_key, and another tenant is refused.
		const post = await call(
			"POST",
			"/v1/documents",
			{ tenant_id: "tenant-mig-b", content: "x" },
			KEYS.read,
		);
		expect(post).toMatchObject({ status: 403, body: { error: { code: "read_only_key" } } });
		expect(
			(await call("GET", "/v1/documents?tenant_id=tenant-mig-a", undefined, KEYS.read)).status,
		).toBe(403);
	});

	it("refuse a key that was never stored", async () => {
		expect(
			(await call("GET", "/v1/documents?tenant_id=tenant-mig-a", undefined, "wrong-key-000000"))
				.status,
		).toBe(401);
	});
});

describe("the migration itself", () => {
	it("stored the keys as hashes, under the suggested names, and nothing else", async () => {
		if (h === undefined) throw new Error("the harness was not built");
		const views = await h.store.list();
		expect(views.map((view) => [view.name, view.tenants, view.access])).toEqual([
			["tenant-mig-a-index", ["tenant-mig-a"], "write"],
			["tenant-mig-b-search", ["tenant-mig-b"], "read"],
		]);
		const records = await h.store.load();
		expect(records.find((r) => r.name === "tenant-mig-a-index")?.hash).toBe(hashKey(KEYS.write));
		expect(records.find((r) => r.name === "tenant-mig-b-search")?.hash).toBe(hashKey(KEYS.read));
		// The keys never appear: not in the file, not in the output of the command.
		const text = await readFile(join(h.dir, "keys.json"), "utf8");
		expect(text).not.toContain(KEYS.write);
		expect(text).not.toContain(KEYS.read);
		expect(h.stdout()).not.toContain(KEYS.write);
		expect(h.stdout()).not.toContain(KEYS.read);
		expect(h.stderr()).not.toContain(KEYS.write);
		expect(h.stderr()).not.toContain(KEYS.read);
	});
});
