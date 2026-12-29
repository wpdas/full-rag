import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { QdrantClient } from "@qdrant/js-client-rest";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { KeyStore } from "../../src/services/key-store.js";
import { VectorStore, type VectorStoreOptions } from "../../src/services/vector-store.js";
import { FakeEmbeddingProvider, makePdf } from "../helpers/fixtures.js";

const KEYS = {
	a: "key-of-tenant-a-0001",
	b: "key-of-tenant-b-0002",
	admin: "key-of-the-admin-003",
	ro: "key-of-tenant-ro-0004",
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

beforeAll(async () => {
	await store.ensureCollection();
	const config = loadConfig({
		API_KEYS: `${KEYS.a}:tenant-a,${KEYS.b}:tenant-b,${KEYS.admin}:*,${KEYS.ro}:tenant-a:read`,
		EMBEDDING_BASE_URL: "http://unused.test",
		LOG_LEVEL: "silent",
		CHUNK_MAX_CHARS: "100",
		CHUNK_OVERLAP_CHARS: "20",
		MAX_UPLOAD_MB: "0.1",
	});
	app = await buildApp({ config, store, embeddings });
});
afterAll(async () => {
	await app?.close();
	await qdrant.deleteCollection(collection);
});
beforeEach(() => {
	embeddings.failing = false;
	embeddings.calls = 0;
});

type Method = "GET" | "POST" | "PUT" | "DELETE";
async function call(method: Method, path: string, body?: object | FormData, key = KEYS.admin) {
	const request = body instanceof FormData ? new Response(body) : null;
	const response = await app.inject({
		method,
		url: path,
		headers: {
			"x-api-key": key,
			...(request && { "content-type": request.headers.get("content-type") ?? "" }),
		},
		...(body && { payload: request ? Buffer.from(await request.arrayBuffer()) : (body as object) }),
	});
	return { status: response.statusCode, body: response.json() };
}
const create = async (tenant_id: string, content: string, extra = {}) =>
	(await call("POST", "/v1/documents", { tenant_id, content, ...extra })).body;
const search = async (tenant_id: string, query: string, key?: string) =>
	(await call("POST", "/v1/retrieve", { tenant_id, query, score_threshold: 0.1 }, key)).body
		.results;
const pointsOf = async (tenant: string, docId: string) =>
	(
		await qdrant.count(collection, {
			filter: {
				must: [
					{ key: "tenant_id", match: { value: tenant } },
					{ key: "doc_id", match: { value: docId } },
				],
			},
			exact: true,
		})
	).count;

describe("access", () => {
	it("requires a known key, but not for the health checks", async () => {
		expect((await call("GET", "/v1/documents?tenant_id=x", undefined, "wrong")).status).toBe(401);
		expect((await call("GET", "/health", undefined, "")).status).toBe(200);
		expect((await call("GET", "/ready", undefined, "")).body).toEqual({ status: "ready" });
	});

	it("keeps a key within its tenant on every route", async () => {
		const id = randomUUID();
		const body = { tenant_id: "tenant-b", content: "x", query: "x" };
		const { query, content, tenant_id } = body;
		for (const response of [
			await call("GET", "/v1/documents?tenant_id=tenant-b", undefined, KEYS.a),
			await call("DELETE", `/v1/documents/${id}?tenant_id=tenant-b`, undefined, KEYS.a),
			await call("POST", "/v1/documents", { tenant_id, content }, KEYS.a),
			await call("PUT", `/v1/documents/${id}`, { tenant_id, content }, KEYS.a),
			await call("POST", "/v1/retrieve", { tenant_id, query }, KEYS.a),
		]) {
			expect(response).toMatchObject({
				status: 403,
				body: { error: { code: "tenant_forbidden" } },
			});
		}
		expect(embeddings.calls).toBe(0);
	});
});

describe("isolation", () => {
	it("never shows or changes documents of another tenant", async () => {
		const secret = await create("tenant-a", "O limite secreto do cartão é 5000.");
		await create("tenant-b", "O limite do cartão é 100.");

		const found = await search("tenant-b", "limite secreto cartão", KEYS.b);
		expect(found.map((r: { text: string }) => r.text)).toEqual(["O limite do cartão é 100."]);

		const path = `/v1/documents/${secret.doc_id}`;
		expect((await call("DELETE", `${path}?tenant_id=tenant-b`)).status).toBe(404);
		expect((await call("PUT", path, { tenant_id: "tenant-b", content: "x" })).status).toBe(404);
		expect(await pointsOf("tenant-a", secret.doc_id)).toBe(1);
	});

	it("is also enforced by Qdrant itself", async () => {
		await expect(qdrant.scroll(collection, { limit: 1 })).rejects.toThrow();
	});
});

describe("stored keys", () => {
	// A file of hashes of its own, kept in a temporary folder: the app below reads the keys
	// from it, and nothing here touches the `data/` folder or the keys of the environment.
	let dir: string;
	let keyStore: KeyStore;
	let storedApp: FastifyInstance;
	let writeKey = "";
	let readKey = "";

	beforeAll(async () => {
		dir = await mkdtemp(join(tmpdir(), "fullrag-api-keys-"));
		keyStore = new KeyStore(join(dir, "keys.json"));
		const created = await keyStore.create([
			{ name: "stored-write", tenants: ["tenant-a"], access: "write" },
			{ name: "stored-read", tenants: ["tenant-b"], access: "read" },
		]);
		const write = created[0];
		const read = created[1];
		if (write === undefined || read === undefined) throw new Error("the two keys were created");
		writeKey = write.key;
		readKey = read.key;
		// No API_KEYS: the only keys of this app are the stored ones.
		const config = loadConfig({
			EMBEDDING_BASE_URL: "http://unused.test",
			LOG_LEVEL: "silent",
			CHUNK_MAX_CHARS: "100",
			CHUNK_OVERLAP_CHARS: "20",
			MAX_UPLOAD_MB: "0.1",
		});
		storedApp = await buildApp({ config, store, embeddings, keysStore: keyStore });
	});
	afterAll(async () => {
		await storedApp?.close();
		await rm(dir, { recursive: true, force: true });
	});

	const callStored = async (method: Method, path: string, body?: object, key = writeKey) => {
		const response = await storedApp.inject({
			method,
			url: path,
			headers: { "x-api-key": key },
			...(body !== undefined && { payload: body }),
		});
		return { status: response.statusCode, body: response.json() };
	};

	it("keeps a stored key within its tenant on every route", async () => {
		// A document of tenant-b, made with the admin key of the app above: the two apps share
		// the collection, so the stored key can meet it.
		const secret = await create("tenant-b", "O limite secreto do cartão é 5000.");
		const id = secret.doc_id;
		// The stored write key is of tenant-a: search, list, add, replace and delete in
		// tenant-b are refused, as for a key of the environment.
		for (const response of [
			await callStored("GET", "/v1/documents?tenant_id=tenant-b"),
			await callStored("DELETE", `/v1/documents/${id}?tenant_id=tenant-b`),
			await callStored("POST", "/v1/documents", { tenant_id: "tenant-b", content: "x" }),
			await callStored("PUT", `/v1/documents/${id}`, { tenant_id: "tenant-b", content: "x" }),
			await callStored("POST", "/v1/retrieve", { tenant_id: "tenant-b", query: "x" }),
		]) {
			expect(response).toMatchObject({
				status: 403,
				body: { error: { code: "tenant_forbidden" } },
			});
		}
		// It works on its own tenant: the refusals above are the access check, not a missing key.
		expect((await callStored("GET", "/v1/documents?tenant_id=tenant-a")).status).toBe(200);
		expect(
			(await callStored("POST", "/v1/retrieve", { tenant_id: "tenant-a", query: "x" })).status,
		).toBe(200);

		// The stored read key reads tenant-b and cannot write to it.
		expect(
			(await callStored("POST", "/v1/retrieve", { tenant_id: "tenant-b", query: "x" }, readKey))
				.status,
		).toBe(200);
		expect(
			(await callStored("POST", "/v1/documents", { tenant_id: "tenant-b", content: "x" }, readKey))
				.status,
		).toBe(403);
	});
});

describe("documents", () => {
	it("goes through the whole life of a document", async () => {
		const tenant = "life";
		const created = await create(tenant, "Tarifa de saque internacional. ".repeat(20), {
			title: "Tarifas",
			source: "manual",
		});
		expect(created).toMatchObject({ title: "Tarifas", source: "manual", tenant_id: tenant });
		expect(created.chunk_count).toBeGreaterThan(3);
		expect(await pointsOf(tenant, created.doc_id)).toBe(created.chunk_count);

		const [hit] = await search(tenant, "tarifa saque");
		expect(Object.keys(hit).sort()).toEqual(
			["chunk_index", "doc_id", "score", "source", "text", "title"].sort(),
		);

		const path = `/v1/documents/${created.doc_id}`;
		const updated = await call("PUT", path, {
			tenant_id: tenant,
			content: "Novo prazo de estorno.",
		});
		expect(updated.status).toBe(200);
		expect(updated.body).toMatchObject({
			doc_id: created.doc_id,
			title: "Tarifas",
			created_at: created.created_at,
			chunk_count: 1,
		});
		expect(await search(tenant, "tarifa saque")).toEqual([]);
		expect(await search(tenant, "prazo estorno")).toHaveLength(1);

		expect((await call("DELETE", `${path}?tenant_id=${tenant}`)).status).toBe(200);
		expect(await pointsOf(tenant, created.doc_id)).toBe(0);
		expect((await call("DELETE", `${path}?tenant_id=${tenant}`)).status).toBe(404);
	});

	it("keeps the previous version when the embedding fails", async () => {
		const { doc_id } = await create("failing", "Versão original.");
		embeddings.failing = true;
		const body = { tenant_id: "failing", content: "Outra coisa." };
		expect((await call("PUT", `/v1/documents/${doc_id}`, body)).status).toBe(502);
		embeddings.failing = false;
		expect(await search("failing", "versão original")).toHaveLength(1);
	});

	it("leaves one version after simultaneous updates", async () => {
		const { doc_id } = await create("racing", "Início.");
		const answers = await Promise.all(
			Array.from({ length: 8 }, (_, i) =>
				call("PUT", `/v1/documents/${doc_id}`, { tenant_id: "racing", content: `Versão ${i}.` }),
			),
		);
		expect(answers.map(({ status }) => status)).toEqual(Array(8).fill(200));
		expect(await pointsOf("racing", doc_id)).toBe(1);
	});

	it("lists each document once, in pages", async () => {
		const long = "Uma frase qualquer para ocupar espaço. ".repeat(10);
		const ids = [];
		for (let i = 0; i < 5; i++) ids.push((await create("paged", long)).doc_id);

		const seen: string[] = [];
		let cursor: string | null = null;
		do {
			const query: string = cursor ? `&cursor=${cursor}` : "";
			const { body } = await call("GET", `/v1/documents?tenant_id=paged&limit=2${query}`);
			seen.push(...body.documents.map((d: { doc_id: string }) => d.doc_id));
			cursor = body.next_cursor;
		} while (cursor);
		expect(seen.sort()).toEqual(ids.sort());
	});
});

describe("uploads", () => {
	const form = (data: string | Uint8Array<ArrayBuffer>, name: string, type: string) => {
		const body = new FormData();
		// The file goes first on purpose: the order of the parts must not matter.
		body.append("file", new Blob([data], { type }), name);
		body.append("tenant_id", "uploads");
		return body;
	};

	it("indexes a PDF and a Markdown file", async () => {
		const pdf = new Uint8Array(makePdf(["Fatura de dezembro"]));
		const first = await call("POST", "/v1/documents", form(pdf, "fatura.pdf", "application/pdf"));
		expect(first).toMatchObject({
			status: 201,
			body: { title: "fatura.pdf", source: "fatura.pdf" },
		});
		const md = form("# Metas", "metas.md", "application/octet-stream");
		expect((await call("POST", "/v1/documents", md)).status).toBe(201);
		expect(await search("uploads", "fatura dezembro")).toHaveLength(1);
	});

	it.each([
		["a PDF without text", new Uint8Array(makePdf([])), "scan.pdf", 422, "no_text_found"],
		["an unknown type", "x", "a.png", 415, "unsupported_media_type"],
		["a large file", "x".repeat(200_000), "a.txt", 413, "payload_too_large"],
	])("refuses %s", async (_name, data, name, status, code) => {
		const response = await call("POST", "/v1/documents", form(data, name, ""));
		expect(response).toMatchObject({ status, body: { error: { code } } });
	});
});

describe("form fields over the limit", () => {
	// MAX_UPLOAD_MB is 0.1 in this file: every part is limited to this many bytes.
	const LIMIT = Math.floor(0.1 * 1024 * 1024);

	const fields = (entries: Array<[string, string]>) => {
		const body = new FormData();
		for (const [name, value] of entries) body.append(name, value);
		return body;
	};

	it("refuses every field over the limit on POST, and stores nothing", async () => {
		// content is the bug itself: without the fix busboy cuts the value, the cut
		// text is indexed and the answer is 201. The others give 400 at the
		// validation without the fix; the cut text must never go on, so all give 413.
		const huge = "x".repeat(LIMIT + 1);
		for (const name of ["content", "tenant_id", "title", "source", "url"]) {
			const entries: Array<[string, string]> =
				name === "tenant_id"
					? [["tenant_id", huge]]
					: [
							["tenant_id", "limits-post"],
							[name, huge],
						];
			const response = await call("POST", "/v1/documents", fields(entries));
			expect(response, name).toMatchObject({
				status: 413,
				body: { error: { code: "payload_too_large" } },
			});
		}
		// Nothing was embedded or stored for the refused fields.
		expect(embeddings.calls).toBe(0);
		expect((await call("GET", "/v1/documents?tenant_id=limits-post")).body.documents).toEqual([]);
	});

	it("keeps the previous version when a PUT field is cut", async () => {
		const { doc_id } = await create("limits-put", "Texto antigo do documento.");
		expect(await pointsOf("limits-put", doc_id)).toBe(1);

		const response = await call(
			"PUT",
			`/v1/documents/${doc_id}`,
			fields([
				["tenant_id", "limits-put"],
				["content", "novo texto ".repeat(LIMIT)],
			]),
		);
		expect(response).toMatchObject({
			status: 413,
			body: { error: { code: "payload_too_large" } },
		});

		// The old version stays: its text is still found and it has its one revision.
		const found = await search("limits-put", "texto antigo documento");
		expect(found.map((r: { doc_id: string }) => r.doc_id)).toEqual([doc_id]);
		expect(await pointsOf("limits-put", doc_id)).toBe(1);
	});

	it("answers 413 without hanging, with the cut field before or after the other parts", async () => {
		// A body much larger than the limit: busboy cuts the field and discards the
		// rest, so the request ends and the answer goes out. The order of the parts
		// must not decide the outcome.
		const huge = "x".repeat(LIMIT * 5);
		const file = () => new Blob(["x".repeat(100)], { type: "text/plain" });

		const first = new FormData();
		first.append("content", huge);
		first.append("file", file(), "a.txt");
		first.append("tenant_id", "limits-order");
		expect((await call("POST", "/v1/documents", first)).status).toBe(413);

		const last = new FormData();
		last.append("file", file(), "a.txt");
		last.append("tenant_id", "limits-order");
		last.append("content", huge);
		expect((await call("POST", "/v1/documents", last)).status).toBe(413);

		// The service still answers after the errors.
		expect((await call("GET", "/health")).status).toBe(200);
		expect((await create("limits-order", "Depois do erro.")).chunk_count).toBe(1);
	});
});

describe("validation", () => {
	it.each([
		[{ content: "x" }],
		[{ tenant_id: "v" }],
		[{ tenant_id: "v", content: "x", url: "https://example.com" }],
		[{ tenant_id: "bad tenant", content: "x" }],
		[{ tenant_id: "v", url: "ftp://example.com" }],
		[{ tenant_id: "v", content: "x", unknown: 1 }],
	])("refuses %j", async (body) => {
		const response = await call("POST", "/v1/documents", body);
		expect(response).toMatchObject({ status: 400, body: { error: { code: "validation_error" } } });
	});
	it("refuses private URLs", async () => {
		const body = { tenant_id: "v", url: "http://localhost:6333/collections" };
		expect((await call("POST", "/v1/documents", body)).body.error.code).toBe("url_not_allowed");
	});
	it("serves the OpenAPI document", async () => {
		const { body } = await call("GET", "/docs/json");
		expect(Object.keys(body.paths)).toContain("/v1/retrieve");
	});
});

describe("collection", () => {
	it("accepts its own settings again and refuses another model or size", async () => {
		await new VectorStore(storeOptions).ensureCollection();
		await expect(
			new VectorStore({ ...storeOptions, dimensions: 768 }).ensureCollection(),
		).rejects.toThrow("768 dimensions");
		await expect(
			new VectorStore({ ...storeOptions, embeddingModel: "other" }).ensureCollection(),
		).rejects.toThrow("cannot be compared");
	});
});

describe("read-only keys", () => {
	it("lets it search and list its tenant", async () => {
		const created = await create("tenant-a", "O saldo do cartão é 100.");
		const found = await search("tenant-a", "saldo cartão", KEYS.ro);
		expect(found.map((r: { text: string }) => r.text)).toContain("O saldo do cartão é 100.");
		const listed = await call("GET", "/v1/documents?tenant_id=tenant-a", undefined, KEYS.ro);
		expect(listed.status).toBe(200);
		expect(listed.body.documents.map((d: { doc_id: string }) => d.doc_id)).toContain(
			created.doc_id,
		);
	});

	it("refuses every write before reading the body, and changes nothing", async () => {
		const secret = await create("tenant-a", "Documento que a chave somente-leitura não altera.");
		expect(await pointsOf("tenant-a", secret.doc_id)).toBe(1);
		embeddings.calls = 0;

		const post = await call(
			"POST",
			"/v1/documents",
			{ tenant_id: "tenant-a", content: "Outro documento." },
			KEYS.ro,
		);
		expect(post).toMatchObject({ status: 403, body: { error: { code: "read_only_key" } } });
		const put = await call(
			"PUT",
			`/v1/documents/${secret.doc_id}`,
			{ tenant_id: "tenant-a", content: "Conteúdo novo." },
			KEYS.ro,
		);
		expect(put).toMatchObject({ status: 403, body: { error: { code: "read_only_key" } } });
		const del = await call(
			"DELETE",
			`/v1/documents/${secret.doc_id}?tenant_id=tenant-a`,
			undefined,
			KEYS.ro,
		);
		expect(del).toMatchObject({ status: 403, body: { error: { code: "read_only_key" } } });
		// A `url` would be fetched if the body were read: the refusal comes first.
		const byUrl = await call(
			"POST",
			"/v1/documents",
			{ tenant_id: "tenant-a", url: "http://127.0.0.1:9/x" },
			KEYS.ro,
		);
		expect(byUrl).toMatchObject({ status: 403, body: { error: { code: "read_only_key" } } });
		// Before the body is read: broken JSON and a field over the limit still give the refusal.
		const broken = await app.inject({
			method: "POST",
			url: "/v1/documents",
			headers: { "x-api-key": KEYS.ro, "content-type": "application/json" },
			payload: "{não é json",
		});
		expect(broken.statusCode).toBe(403);
		expect(broken.json().error.code).toBe("read_only_key");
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
		expect(multipart.json().error.code).toBe("read_only_key");

		// Nothing happened: no embedding, no download, no write; the document is untouched.
		expect(embeddings.calls).toBe(0);
		expect(await pointsOf("tenant-a", secret.doc_id)).toBe(1);
		const found = await search("tenant-a", "documento somente-leitura", KEYS.ro);
		expect(found.map((r: { doc_id: string }) => r.doc_id)).toContain(secret.doc_id);
	});

	it("still cannot reach another tenant", async () => {
		await create("tenant-b", "Segredo do tenant-b que a chave somente-leitura não pode ver.");
		// Reading another tenant: the tenant check answers, as always.
		const found = await call(
			"POST",
			"/v1/retrieve",
			{ tenant_id: "tenant-b", query: "segredo tenant-b" },
			KEYS.ro,
		);
		expect(found).toMatchObject({ status: 403, body: { error: { code: "tenant_forbidden" } } });
		const listed = await call("GET", "/v1/documents?tenant_id=tenant-b", undefined, KEYS.ro);
		expect(listed).toMatchObject({ status: 403, body: { error: { code: "tenant_forbidden" } } });
		// Writing to any tenant, read or not: the access check answers first.
		const post = await call(
			"POST",
			"/v1/documents",
			{ tenant_id: "tenant-b", content: "x" },
			KEYS.ro,
		);
		expect(post).toMatchObject({ status: 403, body: { error: { code: "read_only_key" } } });
		// The secret stays the tenant-b's: an admin key still finds it, so the refusals above
		// are the access check at work, not the document missing.
		const adminFound = await search("tenant-b", "segredo tenant-b");
		expect(adminFound.map((r: { text: string }) => r.text)).toContain(
			"Segredo do tenant-b que a chave somente-leitura não pode ver.",
		);
	});
});
