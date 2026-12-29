import { randomUUID } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { QdrantClient } from "@qdrant/js-client-rest";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { hashKey } from "../../src/services/key-store.js";
import { VectorStore, type VectorStoreOptions } from "../../src/services/vector-store.js";
import type { AuthorizedTenant } from "../../src/utils/tenant.js";
import { FakeEmbeddingProvider, makePdf } from "../helpers/fixtures.js";

const KEYS = {
	a: "key-of-tenant-a-0001",
	b: "key-of-tenant-b-0002",
	star: "key-of-the-admin-003",
};
const ADMIN_KEY = "the-admin-key-of-the-panel-0001";
const HOST = "admin.test";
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
let store: VectorStore;
let app: FastifyInstance;
/** The session cookie of one sign-in, shared by every call of this file. */
let cookie: string;

/** A local page for the URL ingestion: safeFetch needs URL_ALLOW_PRIVATE_HOSTS for it. */
let pageServer: http.Server;
let pageUrl: string;

beforeAll(async () => {
	store = new VectorStore(storeOptions);
	await store.ensureCollection();
	const config = loadConfig({
		// tenant-a is named twice on purpose: the panel lists it once. The order is not the
		// alphabetical one: the panel sorts the names.
		API_KEYS: `${KEYS.b}:tenant-a|tenant-mid,${KEYS.a}:tenant-a,${KEYS.star}:*`,
		EMBEDDING_BASE_URL: "http://unused.test",
		LOG_LEVEL: "silent",
		CHUNK_MAX_CHARS: "100",
		CHUNK_OVERLAP_CHARS: "20",
		MAX_UPLOAD_MB: "0.1",
		URL_ALLOW_PRIVATE_HOSTS: "true",
		ENABLE_ADMIN: "true",
		ADMIN_KEY,
	});
	app = await buildApp({ config, store, embeddings });

	pageServer = http.createServer((_request, response) => {
		response.setHeader("content-type", "text/plain; charset=utf-8");
		response.end("Conteúdo trazido pela URL de teste.");
	});
	await new Promise<void>((resolve) => pageServer.listen(0, "127.0.0.1", resolve));
	pageUrl = `http://127.0.0.1:${(pageServer.address() as AddressInfo).port}/pagina`;

	const login = await app.inject({
		method: "POST",
		url: "/admin/api/session",
		headers: { host: HOST, origin: `http://${HOST}` },
		payload: { key: ADMIN_KEY },
	});
	expect(login.statusCode).toBe(204);
	const setCookie = login.headers["set-cookie"];
	const raw = Array.isArray(setCookie) ? (setCookie[0] ?? "") : (setCookie ?? "");
	const token = /full_rag_admin=([A-Za-z0-9_-]{43})/.exec(raw)?.[1];
	expect(token).toBeDefined();
	cookie = `full_rag_admin=${token}`;
});

afterAll(async () => {
	await app?.close();
	await new Promise<void>((resolve, reject) =>
		pageServer?.close((error) => (error ? reject(error) : resolve())),
	);
	await qdrant.deleteCollection(collection);
});

type Method = "GET" | "POST" | "PUT" | "DELETE";
/** A call to the panel: the origin hook needs host and origin to match, every call has the session. */
async function admin(
	method: Method,
	path: string,
	options: { body?: object; form?: FormData } = {},
) {
	const request = options.form ? new Response(options.form) : null;
	const response = await app.inject({
		method,
		url: path,
		headers: {
			host: HOST,
			origin: `http://${HOST}`,
			cookie,
			...(request && { "content-type": request.headers.get("content-type") ?? "" }),
		},
		payload: options.body ?? (request ? Buffer.from(await request.arrayBuffer()) : undefined),
	});
	return { status: response.statusCode, body: response.json(), raw: response.body };
}

const create = async (tenant_id: string, content: string) =>
	(await admin("POST", "/admin/api/documents", { body: { tenant_id, content } })).body;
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
const form = (data: string | Uint8Array<ArrayBuffer>, name: string, type: string) => {
	const body = new FormData();
	body.append("file", new Blob([data], { type }), name);
	body.append("tenant_id", "docs-t");
	return body;
};

describe("tenants", () => {
	it("lists the named tenants, sorted and without repeats, with the right count", async () => {
		await create("tenant-a", "Primeiro documento do tenant A.");
		await create("tenant-a", "Segundo documento do tenant A.");
		// A tenant no key names: the panel opens it by name, but does not list it.
		await create("tenant-unnamed", "Documento de um tenant sem nome.");

		const { body } = await admin("GET", "/admin/api/tenants");
		expect(body.tenants).toEqual([
			{ tenant_id: "tenant-a", document_count: 2 },
			{ tenant_id: "tenant-mid", document_count: 0 },
		]);
		const ids = body.tenants.map((t: { tenant_id: string }) => t.tenant_id);
		expect(new Set(ids).size).toBe(ids.length);
		expect(ids).toEqual([...ids].sort());

		const opened = await admin("GET", "/admin/api/documents?tenant_id=tenant-unnamed");
		expect(opened.body.documents).toHaveLength(1);
	});
});

describe("isolation", () => {
	it("never shows or changes the documents of another tenant", async () => {
		const secret = await create("tenant-a", "O limite secreto do cartão é 5000.");
		const other = await create("tenant-mid", "O limite do cartão é 100.");

		const listed = await admin("GET", "/admin/api/documents?tenant_id=tenant-a");
		expect(
			listed.body.documents.every((d: { tenant_id: string }) => d.tenant_id === "tenant-a"),
		).toBe(true);
		expect(listed.body.documents.map((d: { doc_id: string }) => d.doc_id)).toContain(secret.doc_id);
		expect(listed.body.documents.map((d: { doc_id: string }) => d.doc_id)).not.toContain(
			other.doc_id,
		);

		// The doc_id of tenant-mid, asked as tenant-a: 404 everywhere, and B stays intact.
		const chunks = await admin(
			"GET",
			`/admin/api/documents/${other.doc_id}/chunks?tenant_id=tenant-a`,
		);
		expect(chunks.status).toBe(404);
		const replaced = await admin("PUT", `/admin/api/documents/${other.doc_id}`, {
			body: { tenant_id: "tenant-a", content: "trocado" },
		});
		expect(replaced.status).toBe(404);
		const deleted = await admin(
			"DELETE",
			`/admin/api/documents/${other.doc_id}?tenant_id=tenant-a`,
		);
		expect(deleted.status).toBe(404);
		expect(await pointsOf("tenant-mid", other.doc_id)).toBe(1);

		const found = await admin("POST", "/admin/api/search", {
			body: { tenant_id: "tenant-a", query: "O limite secreto do cartão é 5000." },
		});
		expect(found.body.results.map((r: { text: string }) => r.text)).not.toContain(
			"O limite do cartão é 100.",
		);
		const intact = await admin("POST", "/admin/api/search", {
			body: { tenant_id: "tenant-mid", query: "O limite do cartão é 100." },
		});
		expect(intact.body.results.map((r: { text: string }) => r.text)).toContain(
			"O limite do cartão é 100.",
		);
	});
});

describe("chunks", () => {
	it("comes in order, in pages without gaps or repeats", async () => {
		const { doc_id, chunk_count } = await create(
			"chunks-t",
			"Frase de tamanho médio para paginar os chunks do painel. ".repeat(8),
		);
		expect(chunk_count).toBeGreaterThan(2);

		const paged: { chunk_index: number; text: string }[] = [];
		let from: number | null = 0;
		do {
			const { body } = await admin(
				"GET",
				`/admin/api/documents/${doc_id}/chunks?tenant_id=chunks-t&from=${from ?? 0}&limit=1`,
			);
			paged.push(...body.chunks);
			from = body.next_from;
		} while (from !== null);

		const whole = await admin(
			"GET",
			`/admin/api/documents/${doc_id}/chunks?tenant_id=chunks-t&limit=100`,
		);
		expect(paged.map((c) => c.text)).toEqual(
			whole.body.chunks.map((c: { text: string }) => c.text),
		);
		const indexes = paged.map((c) => c.chunk_index);
		expect(indexes).toEqual(indexes.map((_, i) => i));

		// Beyond the end: an empty page, and no next.
		const beyond = await admin(
			"GET",
			`/admin/api/documents/${doc_id}/chunks?tenant_id=chunks-t&from=${chunk_count + 5}`,
		);
		expect(beyond.body.chunks).toEqual([]);
		expect(beyond.body.next_from).toBeNull();
	});

	it("shows only the newest revision while two exist", async () => {
		// Two revisions of the same document, written straight to the store: the route must
		// show only the newest. The brand is compile-time only; the test takes the service's
		// place, as the spec asks.
		const tenant = "revisions-t" as AuthorizedTenant;
		const doc_id = randomUUID();
		const [oldVector, newVector] = await embeddings.embedDocuments([
			"A versão antiga do documento.",
			"A versão nova do documento.",
		]);
		const base = { doc_id, title: "Revisões", source: "inline" };
		await store.insertChunks(
			tenant,
			{
				...base,
				revision: "rev-antiga",
				created_at: "2026-01-01T00:00:00.000Z",
				updated_at: "2026-01-01T00:00:00.000Z",
			},
			[{ text: "A versão antiga do documento.", vector: oldVector ?? [] }],
		);
		await store.insertChunks(
			tenant,
			{
				...base,
				revision: "rev-nova",
				created_at: "2026-01-01T00:00:00.000Z",
				updated_at: "2026-06-01T00:00:00.000Z",
			},
			[{ text: "A versão nova do documento.", vector: newVector ?? [] }],
		);

		const { body } = await admin(
			"GET",
			`/admin/api/documents/${doc_id}/chunks?tenant_id=revisions-t`,
		);
		expect(body.document.revision).toBe("rev-nova");
		expect(body.chunks).toEqual([{ chunk_index: 0, text: "A versão nova do documento." }]);
	});

	it("shows the newest of two revisions across many documents, whichever was written first", async () => {
		const tenant = "newest-t" as AuthorizedTenant;
		for (let i = 0; i < 10; i++) {
			const doc_id = randomUUID();
			const base = {
				doc_id,
				title: "t",
				source: "inline",
				created_at: "2026-01-01T00:00:00.000Z",
			};
			// Three chunks each, so the answer proves which revision the chunks came from.
			const older = ["a", "b", "c"].map((s) => `velho ${s} do documento ${i}`);
			const newer = ["x", "y", "z"].map((s) => `novo ${s} do documento ${i}`);
			const oldVectors = await embeddings.embedDocuments(older);
			const newVectors = await embeddings.embedDocuments(newer);
			const write = (revision: string, updated_at: string, texts: string[], vectors: number[][]) =>
				store.insertChunks(
					tenant,
					{ ...base, revision, updated_at },
					texts.map((text, index) => ({ text, vector: vectors[index] ?? [] })),
				);
			// Half the documents get the newest revision first: the write order must not
			// decide which one the panel shows, the updated_at must.
			if (i % 2 === 0) {
				await write(`new-${i}`, "2026-06-01T00:00:00.000Z", newer, newVectors);
				await write(`old-${i}`, "2026-01-01T00:00:00.000Z", older, oldVectors);
			} else {
				await write(`old-${i}`, "2026-01-01T00:00:00.000Z", older, oldVectors);
				await write(`new-${i}`, "2026-06-01T00:00:00.000Z", newer, newVectors);
			}

			const { body } = await admin(
				"GET",
				`/admin/api/documents/${doc_id}/chunks?tenant_id=newest-t`,
			);
			expect(body.document.revision, `document ${i}`).toBe(`new-${i}`);
			expect(body.chunks, `document ${i}`).toEqual(
				newer.map((text, chunk_index) => ({ chunk_index, text })),
			);
		}
	});
});

describe("documents", () => {
	it("creates by content, URL and file, and replaces and deletes like /v1", async () => {
		const byContent = await create("docs-t", "Política de reembolso de despesas.");
		expect(byContent).toMatchObject({ tenant_id: "docs-t", chunk_count: 1 });

		const byUrl = await admin("POST", "/admin/api/documents", {
			body: { tenant_id: "docs-t", url: pageUrl },
		});
		expect(byUrl.status).toBe(201);
		expect(byUrl.body).toMatchObject({ source: pageUrl });
		expect(byUrl.body.chunk_count).toBe(1);

		const byFile = await admin("POST", "/admin/api/documents", {
			form: form("# Metas do ano", "metas.md", "text/markdown"),
		});
		expect(byFile.status).toBe(201);
		expect(byFile.body).toMatchObject({ title: "metas.md", source: "metas.md" });

		const pdf = await admin("POST", "/admin/api/documents", {
			form: form(new Uint8Array(makePdf(["Fatura de dezembro"])), "fatura.pdf", "application/pdf"),
		});
		expect(pdf.status).toBe(201);

		// The same codes as /v1 for invalid input, too large, unsupported and no text.
		expect((await admin("POST", "/admin/api/documents", { body: { content: "x" } })).status).toBe(
			400,
		);
		expect(
			(
				await admin("POST", "/admin/api/documents", {
					body: { tenant_id: "docs-t", content: "x", url: "https://example.com" },
				})
			).status,
		).toBe(400);
		expect(
			(
				await admin("POST", "/admin/api/documents", {
					body: { tenant_id: "docs-t", url: "ftp://example.com" },
				})
			).status,
		).toBe(400);
		expect(
			(
				await admin("POST", "/admin/api/documents", {
					form: form("x".repeat(200_000), "a.txt", "text/plain"),
				})
			).status,
		).toBe(413);
		expect(
			(
				await admin("POST", "/admin/api/documents", {
					form: form("x", "a.png", "image/png"),
				})
			).status,
		).toBe(415);
		expect(
			(
				await admin("POST", "/admin/api/documents", {
					form: form(new Uint8Array(makePdf([])), "scan.pdf", "application/pdf"),
				})
			).body.error.code,
		).toBe("no_text_found");

		// Replace: the id and the created_at stay, the old text goes.
		const replaced = await admin("PUT", `/admin/api/documents/${byContent.doc_id}`, {
			body: { tenant_id: "docs-t", content: "Novo prazo de estorno." },
		});
		expect(replaced.status).toBe(200);
		expect(replaced.body).toMatchObject({
			doc_id: byContent.doc_id,
			created_at: byContent.created_at,
			chunk_count: 1,
		});
		const gone = await admin("POST", "/admin/api/search", {
			body: { tenant_id: "docs-t", query: "Política de reembolso" },
		});
		expect(gone.body.results.map((r: { doc_id: string }) => r.doc_id)).not.toContain(
			byContent.doc_id,
		);
		expect(
			(
				await admin("PUT", `/admin/api/documents/${randomUUID()}`, {
					body: { tenant_id: "docs-t", content: "x" },
				})
			).status,
		).toBe(404);

		// Delete: gone, and gone twice is 404.
		const deleted = await admin(
			"DELETE",
			`/admin/api/documents/${byContent.doc_id}?tenant_id=docs-t`,
		);
		expect(deleted.body).toEqual({ doc_id: byContent.doc_id, deleted: true });
		expect(await pointsOf("docs-t", byContent.doc_id)).toBe(0);
		expect(
			(await admin("DELETE", `/admin/api/documents/${byContent.doc_id}?tenant_id=docs-t`)).status,
		).toBe(404);
	});
});

describe("form fields over the limit", () => {
	// MAX_UPLOAD_MB is 0.1 in this file: every part is limited to this many bytes.
	const LIMIT = Math.floor(0.1 * 1024 * 1024);

	it("refuses every field over the limit on POST, and stores nothing", async () => {
		// As on /v1: the cut text must never go on, so every field gives 413, not the
		// 400 the validation would give to a cut value.
		const huge = "x".repeat(LIMIT + 1);
		for (const name of ["content", "tenant_id", "title", "source", "url"]) {
			const form = new FormData();
			if (name !== "tenant_id") form.append("tenant_id", "panel-post");
			form.append(name, huge);
			const response = await admin("POST", "/admin/api/documents", { form });
			expect(response, name).toMatchObject({
				status: 413,
				body: { error: { code: "payload_too_large" } },
			});
		}
		expect(
			(await admin("GET", "/admin/api/documents?tenant_id=panel-post")).body.documents,
		).toEqual([]);
	});

	it("keeps the previous version, with its text and revision, when a PUT field is cut", async () => {
		const { doc_id } = await create("panel-put", "Texto antigo do painel.");
		const before = await admin("GET", `/admin/api/documents/${doc_id}/chunks?tenant_id=panel-put`);
		expect(before.status).toBe(200);

		const form = new FormData();
		form.append("tenant_id", "panel-put");
		form.append("content", "novo texto ".repeat(LIMIT));
		const replaced = await admin("PUT", `/admin/api/documents/${doc_id}`, { form });
		expect(replaced).toMatchObject({
			status: 413,
			body: { error: { code: "payload_too_large" } },
		});

		// The old version stays: the same revision and chunks, and its text found.
		const after = await admin("GET", `/admin/api/documents/${doc_id}/chunks?tenant_id=panel-put`);
		expect(after.body.document.revision).toBe(before.body.document.revision);
		expect(after.body.chunks).toEqual(before.body.chunks);
		const found = await admin("POST", "/admin/api/search", {
			body: { tenant_id: "panel-put", query: "texto antigo painel" },
		});
		expect(found.body.results.map((r: { doc_id: string }) => r.doc_id)).toEqual([doc_id]);
	});
});

describe("search", () => {
	it("has the limits and defaults of /v1/retrieve and returns the score", async () => {
		await create("search-t", "Tarifa de saque internacional. ".repeat(12));

		const hit = await admin("POST", "/admin/api/search", {
			body: { tenant_id: "search-t", query: "tarifa de saque internacional" },
		});
		expect(hit.status).toBe(200);
		expect(hit.body.results.length).toBeGreaterThan(0);
		expect(Object.keys(hit.body.results[0]).sort()).toEqual(
			["chunk_index", "doc_id", "score", "source", "text", "title"].sort(),
		);
		expect(typeof hit.body.results[0].score).toBe("number");

		const one = await admin("POST", "/admin/api/search", {
			body: { tenant_id: "search-t", query: "tarifa de saque", top_k: 1 },
		});
		expect(one.body.results).toHaveLength(1);

		for (const body of [
			{ tenant_id: "search-t", query: "x", top_k: 0 },
			{ tenant_id: "search-t", query: "x", top_k: 51 },
			{ tenant_id: "search-t", query: "x", score_threshold: 1.5 },
			{ tenant_id: "search-t", query: "x", score_threshold: -2 },
		]) {
			expect((await admin("POST", "/admin/api/search", { body })).status).toBe(400);
		}
	});
});

describe("escaping", () => {
	it("returns a dangerous text unchanged, as JSON", async () => {
		const text = "<img src=x onerror=alert(1)>";
		const { doc_id } = await create("escaping-t", text);

		const chunks = await admin("GET", `/admin/api/documents/${doc_id}/chunks?tenant_id=escaping-t`);
		expect(chunks.body.chunks[0].text).toBe(text);
		expect(chunks.raw).toContain(text);
		expect(chunks.raw).not.toContain("\\u003c");

		const found = await admin("POST", "/admin/api/search", {
			body: { tenant_id: "escaping-t", query: text },
		});
		expect(found.body.results[0].text).toBe(text);
	});
});

describe("coexistence", () => {
	it("keeps the strict collection, /v1 as before, and the panel out of the OpenAPI document", async () => {
		await expect(qdrant.scroll(collection, { limit: 1 })).rejects.toThrow();

		const v1 = await app.inject({
			method: "GET",
			url: "/v1/documents?tenant_id=tenant-a",
			headers: { "x-api-key": KEYS.a },
		});
		expect(v1.statusCode).toBe(200);

		const openapi = (await app.inject({ method: "GET", url: "/docs/json" })).json();
		expect(Object.keys(openapi.paths).some((path: string) => path.startsWith("/admin/"))).toBe(
			false,
		);
		expect(Object.keys(openapi.paths)).toContain("/v1/documents");
	});
});

describe("validation", () => {
	it("gives 400 for an invalid tenant_id", async () => {
		const cases: { method: Method; path: string; body?: object }[] = [
			{ method: "GET", path: "/admin/api/documents?tenant_id=bad%20tenant" },
			{
				method: "GET",
				path: `/admin/api/documents/${randomUUID()}/chunks?tenant_id=bad%20tenant`,
			},
			{ method: "DELETE", path: `/admin/api/documents/${randomUUID()}?tenant_id=bad%20tenant` },
			{
				method: "POST",
				path: "/admin/api/documents",
				body: { tenant_id: "bad tenant", content: "x" },
			},
			{ method: "POST", path: "/admin/api/search", body: { tenant_id: "bad tenant", query: "x" } },
		];
		for (const { method, path, body } of cases) {
			const response = await admin(method, path, body ? { body } : {});
			expect(response.status, `${method} ${path}`).toBe(400);
			expect(response.body.error.code, `${method} ${path}`).toBe("validation_error");
		}
	});
});

describe("the keys and the limits of the service", () => {
	it("refuses without a session and with an x-api-key of /v1, and lists no key", async () => {
		// The two routes are about the service, not about one tenant: the session is all they
		// ask for, and the key of /v1 is not a session.
		for (const path of ["/admin/api/keys", "/admin/api/limits"]) {
			const anonymous = await app.inject({
				method: "GET",
				url: path,
				headers: { host: HOST, origin: `http://${HOST}` },
			});
			expect(anonymous.statusCode, `${path} without a session`).toBe(401);
			expect(anonymous.json(), `${path} without a session`).toEqual({
				error: { code: "unauthorized", message: "Sign in to the admin panel." },
			});
			const withKey = await app.inject({
				method: "GET",
				url: path,
				headers: { host: HOST, origin: `http://${HOST}`, "x-api-key": KEYS.a },
			});
			expect(withKey.statusCode, `${path} with an API key`).toBe(401);
			expect(withKey.json(), `${path} with an API key`).toEqual({
				error: { code: "unauthorized", message: "Sign in to the admin panel." },
			});
		}
		// The list itself, with a session: the entries of API_KEYS by their position, and no key
		// and no hash of them in the body. The output is there first — the names of the entries —
		// so the absence is proved against a real answer.
		const listed = await admin("GET", "/admin/api/keys");
		expect(listed.status).toBe(200);
		expect(listed.raw).toContain(".env entry 1");
		expect(listed.raw).toContain(".env entry 3");
		for (const secret of [KEYS.a, KEYS.b, KEYS.star]) {
			expect(listed.raw, secret).not.toContain(secret);
			const hash = hashKey(secret);
			expect(listed.raw, hash).not.toContain(hash);
		}
	});
});
