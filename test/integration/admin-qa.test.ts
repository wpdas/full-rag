import { randomUUID } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { QdrantClient } from "@qdrant/js-client-rest";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { VectorStore } from "../../src/services/vector-store.js";
import type { AuthorizedTenant } from "../../src/utils/tenant.js";
import { FakeEmbeddingProvider, makePdf } from "../helpers/fixtures.js";

/**
 * QA of the panel's data routes over real sockets: what admin.test.ts does not cover. It compares
 * the answers with those of /v1, attacks the isolation, the chunk pages, the lock and the logs.
 */

const KEYS = {
	a: "qa-fake-key-tenant-a-0001",
	b: "qa-fake-key-tenant-b-0002",
	star: "qa-fake-key-star-00000003",
};
const ADMIN_KEY = "qa-fake-admin-key-of-the-panel-0001";
const url = process.env.QDRANT_URL ?? "http://localhost:6333";
const apiKey = process.env.QDRANT_API_KEY;
const collections: string[] = [];
const qdrant = new QdrantClient({ url, ...(apiKey && { apiKey }), checkCompatibility: false });
const apps: FastifyInstance[] = [];

const newStore = async () => {
	const collection = `test_${randomUUID()}`;
	collections.push(collection);
	const store = new VectorStore({
		url,
		apiKey,
		collection,
		embeddingModel: "fake",
		dimensions: 256,
	});
	await store.ensureCollection();
	return { store, collection };
};

interface Server {
	app: FastifyInstance;
	port: number;
	cookie: string;
}

const config = (extra: Record<string, string> = {}) =>
	loadConfig({
		API_KEYS: `${KEYS.a}:qa-a|qa-a,${KEYS.b}:qa-b|qa-a|qa-empty,${KEYS.star}:*`,
		EMBEDDING_BASE_URL: "http://unused.test",
		LOG_LEVEL: "silent",
		CHUNK_MAX_CHARS: "100",
		CHUNK_OVERLAP_CHARS: "20",
		MAX_UPLOAD_MB: "0.1",
		RATE_LIMIT_PER_MINUTE: "0",
		ENABLE_ADMIN: "true",
		ADMIN_KEY,
		...extra,
	});

interface Answer {
	status: number;
	// biome-ignore lint/suspicious/noExplicitAny: the bodies of many routes
	body: any;
	headers: http.IncomingHttpHeaders;
	raw: string;
}

/** One request on a real socket, with full control of the headers. */
async function send(...args: Parameters<typeof sendOnce>): Promise<Answer> {
	// A body over the limit is refused while it is still being sent: the server answers and closes,
	// and this client may see EPIPE or a reset before it reads the answer. Try again then.
	for (let attempt = 1; ; attempt++) {
		try {
			return await sendOnce(...args);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (attempt === 20 || (code !== "EPIPE" && code !== "ECONNRESET")) throw error;
		}
	}
}

function sendOnce(
	port: number,
	method: string,
	path: string,
	headers: Record<string, string>,
	payload?: Buffer,
): Promise<Answer> {
	return new Promise((resolve, reject) => {
		const request = http.request(
			{
				host: "127.0.0.1",
				port,
				method,
				path,
				agent: false,
				headers: {
					...headers,
					...(payload && { "content-length": String(payload.length) }),
				},
			},
			(response) => {
				let raw = "";
				response.setEncoding("utf8");
				response.on("data", (chunk) => {
					raw += chunk;
				});
				response.on("end", () => {
					let body: unknown = null;
					try {
						body = raw ? JSON.parse(raw) : null;
					} catch {
						body = raw;
					}
					resolve({ status: response.statusCode ?? 0, body, headers: response.headers, raw });
				});
			},
		);
		request.on("error", reject);
		request.end(payload);
	});
}

async function encode(
	body: object | FormData | string | undefined,
): Promise<{ headers: Record<string, string>; payload: Buffer | undefined }> {
	if (body === undefined) return { headers: {}, payload: undefined };
	if (typeof body === "string") {
		return { headers: { "content-type": "application/json" }, payload: Buffer.from(body) };
	}
	if (body instanceof FormData) {
		const request = new Response(body);
		return {
			headers: { "content-type": request.headers.get("content-type") ?? "" },
			payload: Buffer.from(await request.arrayBuffer()),
		};
	}
	return {
		headers: { "content-type": "application/json" },
		payload: Buffer.from(JSON.stringify(body)),
	};
}

async function start(
	store: VectorStore,
	embeddings: FakeEmbeddingProvider,
	extra: Record<string, string> = {},
): Promise<Server> {
	const app = await buildApp({ config: config(extra), store, embeddings });
	apps.push(app);
	await app.listen({ host: "127.0.0.1", port: 0 });
	const { port } = app.server.address() as AddressInfo;
	const { headers, payload } = await encode({ key: ADMIN_KEY });
	const login = await send(
		port,
		"POST",
		"/admin/api/session",
		{ ...headers, origin: `http://127.0.0.1:${port}` },
		payload,
	);
	expect(login.status).toBe(204);
	const cookie = (login.headers["set-cookie"]?.[0] ?? "").split(";")[0] ?? "";
	return { app, port, cookie };
}

/** A call to the panel with the session and a same-origin Origin. */
async function panel(server: Server, method: string, path: string, body?: object | string) {
	const { headers, payload } = await encode(body);
	return send(
		server.port,
		method,
		`/admin/api${path}`,
		{ ...headers, cookie: server.cookie, origin: `http://127.0.0.1:${server.port}` },
		payload,
	);
}

async function v1(server: Server, method: string, path: string, body?: object | string) {
	const { headers, payload } = await encode(body);
	return send(server.port, method, `/v1${path}`, { ...headers, "x-api-key": KEYS.star }, payload);
}

const embeddings = new FakeEmbeddingProvider();
let server: Server;
let store: VectorStore;
let collection: string;

beforeAll(async () => {
	({ store, collection } = await newStore());
	server = await start(store, embeddings);
});
beforeEach(() => {
	embeddings.failing = false;
});
afterAll(async () => {
	for (const app of apps) {
		app.server.closeAllConnections();
		await app.close();
	}
	for (const name of collections) await qdrant.deleteCollection(name);
});

const create = async (tenant_id: string, content: string) => {
	const answer = await panel(server, "POST", "/documents", { tenant_id, content });
	expect(answer.status).toBe(201);
	return answer.body;
};

/** Every point of one tenant, in a stable order: to prove a tenant was not touched. */
const snapshot = async (tenant: string) => {
	const { points } = await qdrant.scroll(collection, {
		filter: { must: [{ key: "tenant_id", match: { value: tenant } }] },
		limit: 1000,
		with_payload: true,
		with_vector: true,
	});
	return points
		.map((p) => JSON.stringify([p.id, p.payload, p.vector]))
		.sort()
		.join("\n");
};

const revisionsOf = async (tenant: string, docId: string) => {
	const { points } = await qdrant.scroll(collection, {
		filter: {
			must: [
				{ key: "tenant_id", match: { value: tenant } },
				{ key: "doc_id", match: { value: docId } },
			],
		},
		limit: 1000,
		with_payload: true,
	});
	return {
		revisions: new Set(points.map((p) => p.payload?.revision)),
		points: points.length,
		declared: Number(points[0]?.payload?.chunk_count ?? 0),
	};
};

const fileForm = (
	fields: Record<string, string>,
	...files: [field: string, data: string | Buffer, name: string, type: string][]
) => {
	const form = new FormData();
	for (const [field, data, name, type] of files) {
		const bytes = typeof data === "string" ? data : new Uint8Array(data);
		form.append(field, new Blob([bytes], { type }), name);
	}
	for (const [key, value] of Object.entries(fields)) form.append(key, value);
	return form;
};

describe("qa: access", () => {
	const id = randomUUID();
	const routes: [string, string, object?][] = [
		["GET", "/tenants"],
		["GET", "/documents?tenant_id=qa-a"],
		["GET", `/documents/${id}/chunks?tenant_id=qa-a`],
		["POST", "/documents", { tenant_id: "qa-a", content: "x" }],
		["PUT", `/documents/${id}`, { tenant_id: "qa-a", content: "x" }],
		["DELETE", `/documents/${id}?tenant_id=qa-a`],
		["POST", "/search", { tenant_id: "qa-a", query: "x" }],
	];

	it("opens no route with an API key, a made up cookie or a foreign origin", async () => {
		await create("qa-a", "Documento que existe antes das tentativas.");
		const before = await snapshot("qa-a");
		const calls = embeddings.calls;
		const same = `http://127.0.0.1:${server.port}`;
		for (const [method, path, body] of routes) {
			const { headers, payload } = await encode(body);
			const target = `/admin/api${path}`;
			const where = `${method} ${path}`;
			const attempts: Record<string, string>[] = [];
			for (const key of Object.values(KEYS)) {
				attempts.push({ "x-api-key": key });
				attempts.push({ authorization: `Bearer ${key}` });
				attempts.push({ cookie: `full_rag_admin=${key}` });
			}
			attempts.push({ cookie: `full_rag_admin=${ADMIN_KEY}` }, {});
			for (const attempt of attempts) {
				const answer = await send(
					server.port,
					method,
					target,
					{ ...headers, ...attempt, origin: same },
					payload,
				);
				expect(answer.status, `${where} ${Object.keys(attempt)}`).toBe(401);
				expect(answer.headers["cache-control"], where).toBe("no-store");
			}
			if (method === "GET") {
				const head = await send(server.port, "HEAD", target, {});
				expect(head.status, `HEAD ${path}`).toBe(401);
				continue;
			}
			// With a valid session, a bad Origin is still 403.
			const bad: Record<string, string>[] = [
				{},
				{ origin: "null" },
				{ origin: "http://evil.test" },
				{ origin: `http://localhost:${server.port}` },
				{ origin: same, "sec-fetch-site": "same-site" },
				{ origin: same, "sec-fetch-site": "cross-site" },
			];
			for (const origin of bad) {
				const answer = await send(
					server.port,
					method,
					target,
					{ ...headers, ...origin, cookie: server.cookie },
					payload,
				);
				expect(answer.status, `${where} ${JSON.stringify(origin)}`).toBe(403);
				expect(answer.body.error.code).toBe("origin_not_allowed");
			}
		}
		// An upload without a session is refused too.
		const upload = await encode(
			fileForm({ tenant_id: "qa-a" }, ["file", "intruso", "i.txt", "text/plain"]),
		);
		const answer = await send(
			server.port,
			"POST",
			"/admin/api/documents",
			{ ...upload.headers, origin: same, "x-api-key": KEYS.star },
			upload.payload,
		);
		expect(answer.status).toBe(401);
		expect(embeddings.calls).toBe(calls);
		expect(await snapshot("qa-a")).toBe(before);
	});

	it("refuses an API key at login and a logged out cookie afterwards", async () => {
		const origin = `http://127.0.0.1:${server.port}`;
		for (const key of Object.values(KEYS)) {
			const { headers, payload } = await encode({ key });
			const answer = await send(
				server.port,
				"POST",
				"/admin/api/session",
				{ ...headers, origin },
				payload,
			);
			expect(answer.status).toBe(401);
		}
		const other = await start(store, embeddings);
		expect((await panel(other, "DELETE", "/session")).status).toBe(204);
		expect((await panel(other, "GET", "/tenants")).status).toBe(401);
		// A planted cookie ahead of the valid one does not break the session.
		const planted = { ...server, cookie: `full_rag_admin=planted; ${server.cookie}` };
		expect((await panel(planted, "GET", "/tenants")).status).toBe(200);
		// The session opens nothing on /v1.
		const answer = await send(server.port, "GET", "/v1/documents?tenant_id=qa-a", {
			cookie: server.cookie,
		});
		expect(answer.status).toBe(401);
	});
});

describe("qa: tenants", () => {
	it("follows adds, replaces and deletes, and lists nothing for a '*' only config", async () => {
		const own = await newStore();
		const local = await start(own.store, embeddings);
		const counts = async () => (await panel(local, "GET", "/tenants")).body.tenants;
		const expected = (a: number, b: number) => [
			{ tenant_id: "qa-a", document_count: a },
			{ tenant_id: "qa-b", document_count: b },
			{ tenant_id: "qa-empty", document_count: 0 },
		];
		expect(await counts()).toEqual(expected(0, 0));
		const long = "Texto comprido para render muitos chunks de um documento. ".repeat(10);
		const one = await panel(local, "POST", "/documents", { tenant_id: "qa-a", content: long });
		await panel(local, "POST", "/documents", { tenant_id: "qa-a", content: "dois" });
		await panel(local, "POST", "/documents", { tenant_id: "qa-b", content: "três" });
		expect(await counts()).toEqual(expected(2, 1));
		await panel(local, "PUT", `/documents/${one.body.doc_id}`, {
			tenant_id: "qa-a",
			content: "curto",
		});
		expect(await counts()).toEqual(expected(2, 1));
		await panel(local, "DELETE", `/documents/${one.body.doc_id}?tenant_id=qa-a`);
		expect(await counts()).toEqual(expected(1, 1));

		const star = await start(own.store, embeddings, { API_KEYS: `${KEYS.star}:*` });
		expect((await panel(star, "GET", "/tenants")).body).toEqual({ tenants: [] });
		const opened = await panel(star, "GET", "/documents?tenant_id=qa-a");
		expect(opened.body.documents).toHaveLength(1);
	});
});

describe("qa: isolation", () => {
	it("returns and changes nothing of B, whatever A sends", async () => {
		const secrets = [];
		for (let i = 0; i < 4; i++) secrets.push(await create("iso-b", `Segredo de B número ${i}.`));
		for (let i = 0; i < 4; i++) await create("iso-a", `Coisa de A número ${i}.`);
		const before = await snapshot("iso-b");
		const leaks = (answer: Answer, where: string) => {
			expect(answer.raw, where).not.toContain("Segredo de B");
			expect(answer.raw, where).not.toContain("iso-b");
		};

		// Every cursor made for B, and every doc_id of B used as a cursor, on the list of A.
		const cursors: string[] = secrets.map((s) => s.doc_id);
		let cursor: string | null = null;
		do {
			const page: Answer = await panel(
				server,
				"GET",
				`/documents?tenant_id=iso-b&limit=1${cursor ? `&cursor=${cursor}` : ""}`,
			);
			cursor = page.body.next_cursor;
			if (cursor) cursors.push(cursor);
		} while (cursor);
		expect(cursors.length).toBe(7);
		for (const c of cursors) {
			const page = await panel(server, "GET", `/documents?tenant_id=iso-a&limit=100&cursor=${c}`);
			expect(page.status).toBe(200);
			leaks(page, `cursor ${c}`);
		}

		const target = secrets[0].doc_id;
		for (const from of [0, 1]) {
			const chunks = await panel(
				server,
				"GET",
				`/documents/${target}/chunks?tenant_id=iso-a&from=${from}`,
			);
			expect(chunks.status).toBe(404);
			expect(chunks.body.error.code).toBe("document_not_found");
			leaks(chunks, "chunks");
		}
		const put = await panel(server, "PUT", `/documents/${target}`, {
			tenant_id: "iso-a",
			content: "sobrescrito",
		});
		expect(put.status).toBe(404);
		const upload = await encode(
			fileForm({ tenant_id: "iso-a" }, ["file", "sobrescrito", "s.txt", "text/plain"]),
		);
		const putFile = await send(
			server.port,
			"PUT",
			`/admin/api/documents/${target}`,
			{ ...upload.headers, cookie: server.cookie, origin: `http://127.0.0.1:${server.port}` },
			upload.payload,
		);
		expect(putFile.status).toBe(404);
		expect((await panel(server, "DELETE", `/documents/${target}?tenant_id=iso-a`)).status).toBe(
			404,
		);
		const found = await panel(server, "POST", "/search", {
			tenant_id: "iso-a",
			query: "Segredo de B número 0.",
			top_k: 50,
			score_threshold: -1,
		});
		expect(found.body.results).toHaveLength(4);
		leaks(found, "search");

		// tenant_id twice, or only in the wrong place.
		const refused: [string, string, object?][] = [
			["GET", "/documents?tenant_id=iso-a&tenant_id=iso-b"],
			["GET", `/documents/${target}/chunks?tenant_id=iso-a&tenant_id=iso-b`],
			["DELETE", `/documents/${target}?tenant_id=iso-a&tenant_id=iso-b`],
			["DELETE", `/documents/${target}`, { tenant_id: "iso-b" }],
			["POST", "/documents?tenant_id=iso-b", { content: "x" }],
			["PUT", `/documents/${target}?tenant_id=iso-b`, { content: "x" }],
			["POST", "/search?tenant_id=iso-b", { query: "x" }],
			["POST", "/search", { tenant_id: ["iso-a", "iso-b"], query: "x" }],
			["POST", "/documents", { tenant_id: ["iso-a", "iso-b"], content: "x" }],
		];
		for (const [method, path, body] of refused) {
			const answer = await panel(server, method, path, body);
			expect(answer.status, `${method} ${path} ${JSON.stringify(body)}`).toBe(400);
			leaks(answer, path);
		}
		expect(await snapshot("iso-b")).toBe(before);

		// In the body and in the query: only the schema's place counts, the other is ignored.
		const written = await panel(server, "POST", "/documents?tenant_id=iso-b", {
			tenant_id: "iso-a",
			content: "vai para A",
		});
		expect(written.body.tenant_id).toBe("iso-a");
		const searched = await panel(server, "POST", "/search?tenant_id=iso-b", {
			tenant_id: "iso-a",
			query: "Segredo de B número 0.",
			score_threshold: -1,
		});
		leaks(searched, "search with a query tenant");
		const removed = await panel(server, "DELETE", `/documents/${target}?tenant_id=iso-a`, {
			tenant_id: "iso-b",
		});
		expect(removed.status).toBe(404);
		expect(await snapshot("iso-b")).toBe(before);
	});
});

describe("qa: chunk pages", () => {
	const walk = async (tenant: string, docId: string, limit: number) => {
		const texts: string[] = [];
		const indexes: number[] = [];
		let from: number | null = 0;
		let document: { chunk_count: number; revision: string } | undefined;
		while (from !== null) {
			const page: Answer = await panel(
				server,
				"GET",
				`/documents/${docId}/chunks?tenant_id=${tenant}&from=${from}&limit=${limit}`,
			);
			expect(page.status).toBe(200);
			expect(page.body.chunks.length).toBeLessThanOrEqual(limit);
			document = page.body.document;
			for (const chunk of page.body.chunks) {
				texts.push(chunk.text);
				indexes.push(chunk.chunk_index);
			}
			from = page.body.next_from;
		}
		expect(indexes).toEqual([...Array(document?.chunk_count ?? 0).keys()]);
		return texts;
	};

	it("walks a document over 128 chunks with limits 1 and 100, and handles the edges", async () => {
		const content = Array.from(
			{ length: 400 },
			(_, i) => `Frase numerada ${i} do documento longo.`,
		).join(" ");
		const { doc_id, chunk_count } = await create("pages", content);
		expect(chunk_count).toBeGreaterThan(128);
		const byOne = await walk("pages", doc_id, 1);
		expect(await walk("pages", doc_id, 100)).toEqual(byOne);
		expect(byOne).toHaveLength(chunk_count);

		const get = (query: string) =>
			panel(server, "GET", `/documents/${doc_id}/chunks?tenant_id=pages${query}`);
		const byDefault = (await get("")).body;
		expect(byDefault.chunks).toHaveLength(20);
		expect(byDefault.next_from).toBe(20);

		const last = (await get(`&from=${chunk_count - 1}`)).body;
		expect(last.chunks.map((c: { chunk_index: number }) => c.chunk_index)).toEqual([
			chunk_count - 1,
		]);
		expect(last.next_from).toBeNull();
		const exact = (await get(`&from=${chunk_count - 100}&limit=100`)).body;
		expect(exact.chunks).toHaveLength(100);
		expect(exact.next_from).toBeNull();
		for (const from of [chunk_count, chunk_count + 1, 2 ** 31, 2 ** 53 - 1]) {
			const answer = await get(`&from=${from}&limit=100`);
			expect(answer.status, `from=${from}`).toBe(200);
			expect(answer.body.chunks).toEqual([]);
			expect(answer.body.next_from).toBeNull();
		}
		for (const query of [
			"&from=-1",
			"&from=1.5",
			"&from=abc",
			"&from=1&from=2",
			`&from=${2 ** 53}`,
			"&from=1e400",
			"&limit=0",
			"&limit=101",
			"&limit=-1",
			"&limit=",
		]) {
			const answer = await get(query);
			expect(answer.status, query).toBe(400);
			expect(answer.body.error.code, query).toBe("validation_error");
		}
	});

	it.each([
		["shrinks", 7, 3],
		["grows", 3, 7],
	])("shows only the newest of two revisions when the document %s", async (_n, older, newer) => {
		const tenant = "two-revisions" as AuthorizedTenant;
		const doc_id = randomUUID();
		const base = { doc_id, title: "t", source: "inline", created_at: "2026-01-01T00:00:00.000Z" };
		const chunks = async (prefix: string, n: number) => {
			const texts = Array.from({ length: n }, (_, i) => `${prefix} ${i}`);
			const vectors = await embeddings.embedDocuments(texts);
			return texts.map((text, i) => ({ text, vector: vectors[i] ?? [] }));
		};
		// The newer one is written first, so write order cannot be what picks it.
		await store.insertChunks(
			tenant,
			{ ...base, revision: "new", updated_at: "2026-06-01T00:00:00.000Z" },
			await chunks("novo", newer),
		);
		await store.insertChunks(
			tenant,
			{ ...base, revision: "old", updated_at: "2026-01-01T00:00:00.000Z" },
			await chunks("velho", older),
		);
		for (const limit of [1, 2, 100]) {
			const texts = await walk(tenant, doc_id, limit);
			expect(texts).toEqual(Array.from({ length: newer }, (_, i) => `novo ${i}`));
		}
		const beyond = await panel(
			server,
			"GET",
			`/documents/${doc_id}/chunks?tenant_id=${tenant}&from=${newer}`,
		);
		expect(beyond.body.chunks).toEqual([]);
	});
});

describe("qa: the same answers as /v1", () => {
	/** Same status and, once the ids and dates of a new document are removed, the same body. */
	const same = async (method: string, path: string, body?: object | string, label = "") => {
		const [first, second] = [
			await v1(server, method, path, body),
			await panel(server, method, path === "/retrieve" ? "/search" : path, body),
		];
		const where = `${method} ${path} ${label}`;
		const strip = (value: Answer["body"]) =>
			value?.doc_id && value.created_at
				? { ...value, doc_id: "-", created_at: "-", updated_at: "-" }
				: value;
		expect(second.status, `${where}: ${second.raw}`).toBe(first.status);
		expect(strip(second.body), where).toEqual(strip(first.body));
		return { status: first.status, code: first.body?.error?.code as string | undefined };
	};
	const t = "parity";

	it("for invalid bodies, two inputs, sizes, types and empty text", async () => {
		const id = randomUUID();
		const cases: [label: string, body: object | string | undefined, status: number][] = [
			["malformed JSON", "{", 400],
			["no body", undefined, 400],
			["array body", "[]", 400],
			["no tenant", { content: "x" }, 400],
			["no input", { tenant_id: t }, 400],
			["empty content", { tenant_id: t, content: "" }, 400],
			["unknown field", { tenant_id: t, content: "x", other: 1 }, 400],
			["long title", { tenant_id: t, content: "x", title: "a".repeat(501) }, 400],
			["content and url", { tenant_id: t, content: "x", url: "http://example.com" }, 400],
			["ftp url", { tenant_id: t, url: "ftp://example.com" }, 400],
			["private url", { tenant_id: t, url: "http://127.0.0.1:1/x" }, 422],
			["blank content", { tenant_id: t, content: "   \n  " }, 422],
			["JSON too large", { tenant_id: t, content: "a".repeat(200_000) }, 413],
			[
				"file and content",
				fileForm({ tenant_id: t, content: "x" }, ["file", "a", "a.txt", "text/plain"]),
				400,
			],
			[
				"file and url",
				fileForm({ tenant_id: t, url: "http://example.com" }, ["file", "a", "a.txt", "text/plain"]),
				400,
			],
			[
				"file in another field",
				fileForm({ tenant_id: t }, ["doc", "a", "a.txt", "text/plain"]),
				400,
			],
			[
				"two files",
				fileForm(
					{ tenant_id: t },
					["file", "a", "a.txt", "text/plain"],
					["file", "b", "b.txt", "text/plain"],
				),
				413,
			],
			[
				"file too large",
				fileForm({ tenant_id: t }, ["file", "a".repeat(200_000), "a.txt", "text/plain"]),
				413,
			],
			["unsupported", fileForm({ tenant_id: t }, ["file", "a", "a.png", "image/png"]), 415],
			["empty file", fileForm({ tenant_id: t }, ["file", "", "a.txt", "text/plain"]), 422],
			[
				"no text",
				fileForm({ tenant_id: t }, ["file", makePdf([]), "s.pdf", "application/pdf"]),
				422,
			],
			[
				"bad tenant in form",
				fileForm({ tenant_id: "a b" }, ["file", "a", "a.txt", "text/plain"]),
				400,
			],
			[
				"a good file",
				fileForm({ tenant_id: t }, ["file", "Texto bom.", "a.txt", "text/plain"]),
				201,
			],
		];
		const { doc_id } = await create(t, "Documento para substituir.");
		for (const [label, body, status] of cases) {
			const posted = await same("POST", "/documents", body, label);
			expect(posted.status, label).toBe(status);
			const missing = await same("PUT", `/documents/${id}`, body, label);
			expect(missing.status, `PUT unknown ${label}`).toBeGreaterThanOrEqual(400);
			if (status === 201) continue;
			const put = await same("PUT", `/documents/${doc_id}`, body, label);
			expect(put.status, `PUT ${label}`).toBe(status);
		}
		await same("PUT", "/documents/not-a-uuid", { tenant_id: t, content: "x" });
		await same("DELETE", `/documents/not-a-uuid?tenant_id=${t}`);
		await same("DELETE", `/documents/${id}?tenant_id=${t}`);
		await same("DELETE", `/documents/${id}`);
		await same("GET", `/documents?tenant_id=${t}&limit=0`);
		await same("GET", `/documents?tenant_id=${t}&limit=101`);
		await same("GET", `/documents?tenant_id=${t}&cursor=abc`);
		await same("GET", `/documents?tenant_id=${t}`);
		expect((await revisionsOf(t, doc_id)).revisions.size).toBe(1);
	});

	it("for the limits and defaults of search", async () => {
		for (let i = 0; i < 7; i++) await create("defaults", "tarifa de saque internacional");
		await create("defaults", "tarifa completamente outra coisa sem relação alguma");
		const q = { tenant_id: "defaults", query: "tarifa de saque internacional" };
		// Defaults: 5 results at most, and nothing under 0.5.
		const found = (await panel(server, "POST", "/search", q)).body.results;
		expect(found).toHaveLength(5);
		const all = (await panel(server, "POST", "/search", { ...q, top_k: 50 })).body.results;
		expect(all).toHaveLength(7);
		const open = await panel(server, "POST", "/search", {
			...q,
			top_k: 50,
			score_threshold: -1,
		});
		expect(open.body.results).toHaveLength(8);
		for (const [extra, status] of [
			[{ top_k: 1 }, 200],
			[{ top_k: 50 }, 200],
			[{ top_k: 0 }, 400],
			[{ top_k: 51 }, 400],
			[{ top_k: 1.5 }, 400],
			[{ top_k: "5" }, 400],
			[{ score_threshold: -1 }, 200],
			[{ score_threshold: 1 }, 200],
			[{ score_threshold: 1.01 }, 400],
			[{ score_threshold: -1.01 }, 400],
			[{ query: "" }, 400],
			[{ query: "   " }, 400],
			[{ query: "a".repeat(4000) }, 200],
			[{ query: "a".repeat(4001) }, 400],
			[{ tenant_id: "*" }, 400],
			[{ other: 1 }, 400],
		] as const) {
			// Equal texts tie in score, so only the status and the error are compared for hits.
			const body = { ...q, ...extra };
			const first = await v1(server, "POST", "/retrieve", body);
			const second = await panel(server, "POST", "/search", body);
			const label = JSON.stringify(extra).slice(0, 60);
			expect(second.status, label).toBe(status);
			expect(first.status, label).toBe(status);
			if (status === 400) expect(second.body, label).toEqual(first.body);
			else expect(second.body.results.length, label).toBe(first.body.results.length);
		}
	});

	it("when the provider is down (502), and keeps the old version", async () => {
		const { doc_id } = await create("down", "Versão que sobrevive.");
		const before = await snapshot("down");
		embeddings.failing = true;
		const results = [
			await same("POST", "/documents", { tenant_id: "down", content: "x" }),
			await same("PUT", `/documents/${doc_id}`, { tenant_id: "down", content: "x" }),
			await same("POST", "/retrieve", { tenant_id: "down", query: "x" }),
		];
		for (const result of results) {
			expect(result).toEqual({ status: 502, code: "embedding_provider_error" });
		}
		expect(await snapshot("down")).toBe(before);
	});

	it("when Qdrant is down (503)", async () => {
		const dead = new VectorStore({
			url: "http://127.0.0.1:1",
			collection: "none",
			embeddingModel: "fake",
			dimensions: 256,
		});
		const local = await start(dead, embeddings);
		const id = randomUUID();
		const calls: [string, string, object?][] = [
			["POST", "/documents", { tenant_id: "qa-a", content: "x" }],
			["PUT", `/documents/${id}`, { tenant_id: "qa-a", content: "x" }],
			["GET", "/documents?tenant_id=qa-a"],
			["DELETE", `/documents/${id}?tenant_id=qa-a`],
			["POST", "/retrieve", { tenant_id: "qa-a", query: "x" }],
		];
		for (const [method, path, body] of calls) {
			const first = await v1(local, method, path, body);
			const second = await panel(local, method, path === "/retrieve" ? "/search" : path, body);
			expect(first.status, path).toBe(503);
			expect(second.status, path).toBe(503);
			expect(second.body, path).toEqual(first.body);
		}
		for (const path of ["/tenants", `/documents/${id}/chunks?tenant_id=qa-a`]) {
			const answer = await panel(local, "GET", path);
			expect(answer.status, path).toBe(503);
			expect(answer.body.error.code).toBe("vector_store_unavailable");
		}
	});

	it("gives 400 for every shape of invalid tenant_id on every route", async () => {
		const id = randomUUID();
		for (const tenant of ["", "*", "a b", "a/b", "-a", "a".repeat(65)]) {
			const q = encodeURIComponent(tenant);
			const calls: [string, string, object?][] = [
				["GET", `/documents?tenant_id=${q}`],
				["GET", `/documents/${id}/chunks?tenant_id=${q}`],
				["DELETE", `/documents/${id}?tenant_id=${q}`],
				["POST", "/documents", { tenant_id: tenant, content: "x" }],
				["PUT", `/documents/${id}`, { tenant_id: tenant, content: "x" }],
				["POST", "/search", { tenant_id: tenant, query: "x" }],
			];
			for (const [method, path, body] of calls) {
				const answer = await panel(server, method, path, body);
				expect(answer.status, `${method} ${path}`).toBe(400);
				expect(answer.body.error.code).toBe("validation_error");
			}
		}
		const longest = await panel(server, "GET", `/documents?tenant_id=${"a".repeat(64)}`);
		expect(longest.status).toBe(200);
	});
});

describe("qa: the lock shared with /v1", () => {
	const race = async (writers: Server[], tenant: string) => {
		const { doc_id } = await create(tenant, "Versão inicial.");
		for (let round = 0; round < 5; round++) {
			const answers = await Promise.all(
				Array.from({ length: 8 }, (_, i) => {
					const writer = writers[i % writers.length] as Server;
					const body = {
						tenant_id: tenant,
						content: `Rodada ${round}, versão ${i} do documento. `.repeat(i + 1),
					};
					const call = i % 2 ? v1 : panel;
					return call(writer, "PUT", `/documents/${doc_id}`, body);
				}),
			);
			expect(answers.map((a) => a.status)).toEqual(Array(8).fill(200));
		}
		return { doc_id, ...(await revisionsOf(tenant, doc_id)) };
	};

	it("leaves exactly one revision after parallel updates through /v1 and the panel", async () => {
		const result = await race([server], "race");
		expect(result.revisions.size).toBe(1);
		expect(result.points).toBe(result.declared);

		// A delete racing with updates: nothing is left behind.
		const answers = await Promise.all([
			v1(server, "PUT", `/documents/${result.doc_id}`, { tenant_id: "race", content: "x" }),
			panel(server, "DELETE", `/documents/${result.doc_id}?tenant_id=race`),
			panel(server, "PUT", `/documents/${result.doc_id}`, { tenant_id: "race", content: "y" }),
		]);
		expect(answers[1]?.status).toBe(200);
		expect((await revisionsOf("race", result.doc_id)).points).toBe(0);
	});

	it("control: two instances, without a shared lock, do leave several revisions", async () => {
		// Proves the race above is able to fail: the same calls, split over two services.
		const other = await start(store, embeddings);
		let most = 0;
		for (let attempt = 0; attempt < 5; attempt++) {
			const { doc_id } = await create("race-control", "Versão inicial.");
			const body = { tenant_id: "race-control", content: "Outra versão." };
			await Promise.all([
				panel(server, "PUT", `/documents/${doc_id}`, body),
				v1(other, "PUT", `/documents/${doc_id}`, body),
			]);
			most = Math.max(most, (await revisionsOf("race-control", doc_id)).revisions.size);
		}
		expect(most).toBeGreaterThan(1);
	});
});

describe("qa: escaping, /docs/json and the strict collection", () => {
	it("returns markup unchanged in text, title and source", async () => {
		const text = "<img src=x onerror=alert(1)>";
		const made = await panel(server, "POST", "/documents", {
			tenant_id: "xss",
			content: text,
			title: text,
			source: text,
		});
		const answers = [
			await panel(server, "GET", "/documents?tenant_id=xss"),
			await panel(server, "GET", `/documents/${made.body.doc_id}/chunks?tenant_id=xss`),
			await panel(server, "POST", "/search", { tenant_id: "xss", query: text }),
		];
		for (const answer of answers) {
			expect(answer.headers["content-type"]).toContain("application/json");
			expect(answer.raw).toContain(JSON.stringify(text));
		}
		expect(answers[0]?.body.documents[0].title).toBe(text);
		expect(answers[2]?.body.results[0].source).toBe(text);
	});

	it("has the same OpenAPI document with the panel on and off", async () => {
		const off = await start(store, embeddings).then(async () => {
			const app = await buildApp({
				config: config({ ENABLE_ADMIN: "false" }),
				store,
				embeddings,
			});
			apps.push(app);
			return (await app.inject("/docs/json")).json();
		});
		const on = (await send(server.port, "GET", "/docs/json", {})).body;
		expect(on).toEqual(off);
		expect(JSON.stringify(on)).not.toContain("/admin");
		await expect(qdrant.scroll(collection, { limit: 1 })).rejects.toThrow();
		await expect(qdrant.count(collection, { exact: true })).rejects.toThrow();
	});
});

describe("qa: trace logs", () => {
	it("hold no key, cookie, admin key or document text, for JSON bodies and uploads", async () => {
		let logs = "";
		const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
			logs += String(chunk);
			return true;
		});
		let token = "";
		try {
			const own = await newStore();
			const local = await start(own.store, embeddings, { LOG_LEVEL: "trace" });
			token = local.cookie.split("=")[1] ?? "";
			const tenant_id = "logs";
			const content = "Xilofone sigiloso 90871 do documento.";
			const json = { tenant_id, content };
			const form = () => fileForm({ tenant_id }, ["file", content, "x.txt", "text/plain"]);
			const origin = `http://127.0.0.1:${local.port}`;
			// Every header that could carry a secret, on every request.
			const everywhere = {
				cookie: local.cookie,
				origin,
				"x-api-key": KEYS.star,
				authorization: `Bearer ${KEYS.a}`,
			};
			const call = async (method: string, path: string, body?: object | string) => {
				const { headers, payload } = await encode(body);
				return send(local.port, method, path, { ...headers, ...everywhere }, payload);
			};
			for (const prefix of ["/v1", "/admin/api"]) {
				const made = await call("POST", `${prefix}/documents`, json);
				expect(made.status).toBe(201);
				const path = `${prefix}/documents/${made.body.doc_id}`;
				await call("POST", `${prefix}/documents`, form());
				await call("PUT", path, json);
				await call("PUT", path, form());
				await call("POST", `${prefix}/${prefix === "/v1" ? "retrieve" : "search"}`, {
					tenant_id,
					query: content,
				});
				// Errors: validation, malformed JSON, 413, 415 and provider down.
				await call("POST", `${prefix}/documents`, { tenant_id, content, other: content });
				await call("POST", `${prefix}/documents`, `{"content":"${content}"`);
				await call("POST", `${prefix}/documents`, {
					tenant_id,
					content: content.repeat(5000),
				});
				await call(
					"POST",
					`${prefix}/documents`,
					fileForm({ tenant_id }, ["file", content, "x.png", "image/png"]),
				);
				embeddings.failing = true;
				expect((await call("POST", `${prefix}/documents`, json)).status).toBe(502);
				expect((await call("POST", `${prefix}/documents`, form())).status).toBe(502);
				embeddings.failing = false;
				await call("DELETE", `${path}?tenant_id=${tenant_id}`);
			}
			await call("GET", "/admin/api/tenants");
			await call("POST", "/admin/api/session", { key: ADMIN_KEY });
			await call("POST", "/admin/api/session", { key: ADMIN_KEY, extra: ADMIN_KEY });
			await call("POST", "/admin/api/session", `{"key":"${ADMIN_KEY}"`);
			await call("DELETE", "/admin/api/session");
			await vi.waitFor(() => expect(logs).toContain("Providing options to busboy"));
			await new Promise((resolve) => setTimeout(resolve, 200));
		} finally {
			spy.mockRestore();
		}
		expect(logs.match(/request completed/g)?.length).toBeGreaterThan(25);
		for (const secret of [KEYS.a, KEYS.star, ADMIN_KEY, token, "Xilofone sigiloso 90871"]) {
			expect(secret.length).toBeGreaterThan(8);
			for (let at = 0; at + 8 <= secret.length; at += 4) {
				expect(logs.includes(secret.slice(at, at + 8)), secret.slice(at, at + 8)).toBe(false);
			}
		}
	});
});
