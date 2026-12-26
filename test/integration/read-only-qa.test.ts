import { randomUUID } from "node:crypto";
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import { QdrantClient } from "@qdrant/js-client-rest";
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { VectorStore } from "../../src/services/vector-store.js";
import { FakeEmbeddingProvider } from "../helpers/fixtures.js";

// Task 12 (#12), QA: a read-only key must change nothing, however the write is spelled, and its
// refusal over a real socket must leave no more behind than a 401 does.

const KEYS = {
	writer: "qa-writer-key-000000001",
	ro: "qa-reader-key-000000002",
	star: "qa-reader-star-key-0003",
	panel: "qa-reader-only-named-04",
};
const ADMIN_KEY = "qa-admin-key-of-the-panel-0001";
const url = process.env.QDRANT_URL ?? "http://localhost:6333";
const apiKey = process.env.QDRANT_API_KEY;
const collection = `test_${randomUUID()}`;
const qdrant = new QdrantClient({ url, ...(apiKey && { apiKey }), checkCompatibility: false });
const embeddings = new FakeEmbeddingProvider();
const store = new VectorStore({
	url,
	apiKey,
	collection,
	embeddingModel: "fake",
	dimensions: 256,
});

let app: FastifyInstance;
let port: number;
let docId: string;
let pageServer: http.Server;
let pageUrl: string;
let pageHits = 0;

const config = (overrides: Record<string, string> = {}) =>
	loadConfig({
		API_KEYS: `${KEYS.writer}:qa-a,${KEYS.ro}:qa-a:read,${KEYS.star}:*:read,${KEYS.panel}:qa-ro-only:read`,
		EMBEDDING_BASE_URL: "http://unused.test",
		LOG_LEVEL: "silent",
		MAX_UPLOAD_MB: "1",
		RATE_LIMIT_PER_MINUTE: "0",
		URL_ALLOW_PRIVATE_HOSTS: "true",
		ENABLE_ADMIN: "true",
		ADMIN_KEY,
		...overrides,
	});

async function listen(target: FastifyInstance): Promise<number> {
	await target.listen({ port: 0, host: "127.0.0.1" });
	return (target.server.address() as AddressInfo).port;
}

/** One request with the path written on the wire as given: nothing normalises it. */
function send(method: string, path: string, headers: Record<string, string>, body?: Buffer) {
	return new Promise<{ status: number; body: string }>((resolve, reject) => {
		const request = http.request(
			{
				host: "127.0.0.1",
				port,
				method,
				path,
				agent: false,
				headers: {
					...headers,
					...(body && { "content-length": String(body.length) }),
				},
			},
			(response) => {
				let text = "";
				response.setEncoding("utf8");
				response.on("data", (chunk) => {
					text += chunk;
				});
				response.on("end", () => resolve({ status: response.statusCode ?? 0, body: text }));
			},
		);
		request.on("error", reject);
		request.end(body);
	});
}

/** Every point the tenants of this file own: Qdrant refuses a count without a tenant filter. */
const points = async () => {
	const match = { any: ["qa-a", "qa-ro-only", "qa-other"] };
	const filter = { must: [{ key: "tenant_id", match }] };
	return (await qdrant.count(collection, { filter, exact: true })).count;
};

beforeAll(async () => {
	await store.ensureCollection();
	app = await buildApp({ config: config(), store, embeddings });
	port = await listen(app);
	pageServer = http.createServer((_request, response) => {
		pageHits++;
		response.setHeader("content-type", "text/plain; charset=utf-8");
		response.end("Texto da página de teste.");
	});
	await new Promise<void>((resolve) => pageServer.listen(0, "127.0.0.1", resolve));
	pageUrl = `http://127.0.0.1:${(pageServer.address() as AddressInfo).port}/p`;
	const created = await send(
		"POST",
		"/v1/documents",
		{ "x-api-key": KEYS.writer, "content-type": "application/json" },
		Buffer.from(JSON.stringify({ tenant_id: "qa-a", content: "Documento original." })),
	);
	expect(created.status).toBe(201);
	docId = JSON.parse(created.body).doc_id;
});

afterAll(async () => {
	await app?.close();
	await new Promise((resolve) => pageServer?.close(resolve));
	await qdrant.deleteCollection(collection);
});

describe("a read-only key cannot write, however the request is spelled", () => {
	it("changes nothing over every method, path and body variant", async () => {
		const before = await points();
		const hits = pageHits;
		embeddings.calls = 0;

		const json = Buffer.from(
			JSON.stringify({ tenant_id: "qa-a", content: "Invasor.", query: "x" }),
		);
		const byUrl = Buffer.from(JSON.stringify({ tenant_id: "qa-a", url: pageUrl }));
		const form = new FormData();
		form.append("tenant_id", "qa-a");
		form.append("file", new Blob(["Invasor."], { type: "text/plain" }), "a.txt");
		const encoded = new Response(form);
		const multipart = Buffer.from(await encoded.arrayBuffer());
		const bodies: [Buffer, string | undefined][] = [
			[json, "application/json"],
			[byUrl, "application/json"],
			[multipart, encoded.headers.get("content-type") ?? ""],
			[Buffer.from("{broken"), "application/json"],
			[Buffer.from("broken"), "multipart/form-data"],
			[Buffer.from("tenant_id=qa-a&content=x"), "application/x-www-form-urlencoded"],
			[json, "text/plain"],
			[json, "not a content type"],
			[json, undefined],
		];
		const collectionPaths = [
			"/v1/documents",
			"/v1/documents/",
			"//v1/documents",
			"/v1//documents",
			"/V1/documents",
			"/v1/Documents",
			"/v1%2Fdocuments",
			"/v1/%64ocuments",
			"/%76%31/documents",
			"/v1/documents%2F",
			"/v1/documents;x=1",
			"/v1/documents?tenant_id=qa-a",
			"/v1/documents?_method=GET&access=write",
			"/v1/./documents",
			"/v1/x/../documents",
			`http://127.0.0.1:${port}/v1/documents`,
		];
		const itemPaths = [
			`/v1/documents/${docId}`,
			`/v1/documents/${docId}/`,
			`/v1//documents/${docId}`,
			`/v1/documents//${docId}`,
			`/v1/documents%2F${docId}`,
			`/v1/%64ocuments/${docId}`,
			`/v1/documents/${docId.toUpperCase()}`,
			`/V1/documents/${docId}`,
			`http://127.0.0.1:${port}/v1/documents/${docId}`,
		].map((path) => `${path}?tenant_id=qa-a`);
		const overrides = {
			"x-http-method-override": "GET",
			"x-method-override": "GET",
			"x-http-method": "GET",
		};

		const answers: string[] = [];
		const reached = new Set<string>();
		for (const key of [KEYS.ro, KEYS.star]) {
			for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
				for (const path of [...collectionPaths, ...itemPaths]) {
					for (const [body, type] of method === "DELETE" ? bodies.slice(0, 1) : bodies) {
						const ask = (who: string) =>
							send(
								method,
								path,
								{ "x-api-key": who, ...overrides, ...(type && { "content-type": type }) },
								body,
							);
						const response = await ask(key);
						// An unknown key tells whether the request reaches a /v1 route: there it gets
						// 401, and then the read-only key must get the refusal. Elsewhere there is no
						// such route, and the answer only has to be a client error.
						const routed = (await ask("qa-unknown-key-0000000")).status === 401;
						const fine = routed
							? response.status === 403 && response.body.includes('"read_only_key"')
							: response.status >= 400 && response.status < 500;
						if (routed) reached.add(`${method} ${path}`);
						if (!fine) {
							answers.push(`${method} ${path} ${type}: ${response.status} ${response.body}`);
						}
					}
				}
			}
		}
		expect(answers).toEqual([]);
		// The three write routes were among the requests, or the loop proved nothing.
		expect(reached).toContain("POST /v1/documents");
		expect(reached).toContain(`PUT /v1/documents/${docId}?tenant_id=qa-a`);
		expect(reached).toContain(`DELETE /v1/documents/${docId}?tenant_id=qa-a`);

		// A read method that names a write in a header is still only a read.
		for (const method of ["GET", "HEAD", "OPTIONS"]) {
			await send(method, `/v1/documents/${docId}?tenant_id=qa-a`, {
				"x-api-key": KEYS.ro,
				"x-http-method-override": "DELETE",
			});
		}

		expect(embeddings.calls).toBe(0);
		expect(pageHits).toBe(hits);
		expect(await points()).toBe(before);
		const listed = await send("GET", "/v1/documents?tenant_id=qa-a", { "x-api-key": KEYS.ro });
		expect(JSON.parse(listed.body).documents.map((d: { doc_id: string }) => d.doc_id)).toEqual([
			docId,
		]);
	}, 60_000);

	it("control: the same url is downloaded and indexed for a read-write key", async () => {
		const hits = pageHits;
		const response = await send(
			"POST",
			"/v1/documents",
			{ "x-api-key": KEYS.writer, "content-type": "application/json" },
			Buffer.from(JSON.stringify({ tenant_id: "qa-a", url: pageUrl })),
		);
		expect(response.status).toBe(201);
		expect(pageHits).toBe(hits + 1);
		const { doc_id } = JSON.parse(response.body);
		const put = await send(
			"PUT",
			`/v1/documents/${doc_id}`,
			{ "x-api-key": KEYS.writer, "content-type": "application/json" },
			Buffer.from(JSON.stringify({ tenant_id: "qa-a", content: "Trocado." })),
		);
		expect(put.status).toBe(200);
		const removed = await send("DELETE", `/v1/documents/${doc_id}?tenant_id=qa-a`, {
			"x-api-key": KEYS.writer,
		});
		expect(removed.status).toBe(200);
	});

	it("leaves the panel able to write to a tenant named only by a read-only key", async () => {
		const origin = `http://127.0.0.1:${port}`;
		const login = await fetch(`${origin}/admin/api/session`, {
			method: "POST",
			headers: { origin, "content-type": "application/json", connection: "close" },
			body: JSON.stringify({ key: ADMIN_KEY }),
		});
		const headers = {
			origin,
			cookie: (login.headers.get("set-cookie") ?? "").split(";")[0] ?? "",
			connection: "close",
		};
		const tenants = await fetch(`${origin}/admin/api/tenants`, { headers });
		expect(await tenants.text()).toContain("qa-ro-only");
		const created = await fetch(`${origin}/admin/api/documents`, {
			method: "POST",
			headers: { ...headers, "content-type": "application/json" },
			body: JSON.stringify({ tenant_id: "qa-ro-only", content: "Escrito pelo painel." }),
		});
		expect(created.status).toBe(201);
		const { doc_id } = (await created.json()) as { doc_id: string };
		const removed = await fetch(`${origin}/admin/api/documents/${doc_id}?tenant_id=qa-ro-only`, {
			method: "DELETE",
			headers,
		});
		expect(removed.status).toBe(200);
	});
});

describe("order of the answers", () => {
	it("is 401, then 429, then read_only_key, then tenant_forbidden", async () => {
		const limited = await buildApp({
			config: config({ RATE_LIMIT_PER_MINUTE: "2" }),
			store,
			embeddings,
		});
		try {
			const code = async (method: "POST" | "GET", path: string, key: string) => {
				const response = await limited.inject({
					method,
					url: path,
					headers: { "x-api-key": key },
					...(method === "POST" && { payload: { tenant_id: "qa-other", content: "x" } }),
				});
				return `${response.statusCode} ${response.json().error.code}`;
			};
			expect(await code("POST", "/v1/documents", "unknown")).toBe("401 unauthorized");
			expect(await code("POST", "/v1/documents", KEYS.ro)).toBe("403 read_only_key");
			expect(await code("GET", "/v1/documents?tenant_id=qa-other", KEYS.ro)).toBe(
				"403 tenant_forbidden",
			);
			expect(await code("POST", "/v1/documents", KEYS.ro)).toBe("429 rate_limited");
			// The counter is per key: another read-only key still has its own budget.
			expect(await code("POST", "/v1/documents", KEYS.star)).toBe("403 read_only_key");
		} finally {
			await limited.close();
		}
	});
});

describe("a refused large body over a real socket", () => {
	const apps: FastifyInstance[] = [];
	const sockets: net.Socket[] = [];
	afterEach(() => {
		for (const socket of sockets.splice(0)) socket.destroy();
		for (const target of apps.splice(0)) target.server.closeAllConnections();
	});
	const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
	async function within(test: () => boolean, ms: number) {
		const end = Date.now() + ms;
		while (!test() && Date.now() < end) await sleep(10);
		return test();
	}

	type Scenario = "sent whole" | "stalled" | "chunked, unfinished" | "expect continue" | "given up";

	async function run(scenario: Scenario, key: string) {
		const target = await buildApp({ config: config(), store, embeddings });
		apps.push(target);
		const targetPort = await listen(target);
		const socket = net.connect(targetPort, "127.0.0.1");
		sockets.push(socket);
		let received = "";
		let closed = false;
		socket.setEncoding("utf8");
		socket.on("data", (data) => {
			received += data;
		});
		socket.on("error", () => {});
		socket.on("close", () => {
			closed = true;
		});
		const size = 5 * 1024 * 1024;
		const framing = {
			"sent whole": `Content-Length: ${size}`,
			stalled: `Content-Length: ${size}`,
			"chunked, unfinished": "Transfer-Encoding: chunked",
			"expect continue": `Content-Length: ${size}\r\nExpect: 100-continue`,
			"given up": `Content-Length: ${size}`,
		}[scenario];
		socket.write(
			`POST /v1/documents HTTP/1.1\r\nHost: qa\r\nx-api-key: ${key}\r\n` +
				`Content-Type: application/json\r\n${framing}\r\n\r\n`,
		);
		if (scenario === "sent whole") socket.write(Buffer.alloc(size, "x"));
		if (scenario === "stalled" || scenario === "given up") socket.write("x".repeat(10));
		if (scenario === "chunked, unfinished") socket.write("a\r\nxxxxxxxxxx\r\n");
		const answer = /HTTP\/1\.1 [45]\d\d[\s\S]*\r\n\r\n\{/;
		const answered = await within(() => answer.test(received), 3000);
		let reused: boolean | null = null;
		if (scenario === "sent whole") {
			socket.write("GET /health HTTP/1.1\r\nHost: qa\r\n\r\n");
			reused = await within(() => received.includes('"status":"ok"'), 3000);
		}
		if (scenario === "given up") socket.destroy();
		await sleep(50);
		const closedByServer = closed && scenario !== "given up";
		let done = false;
		void target.close().then(() => {
			done = true;
		});
		const appClosed = await within(() => done, 3000);
		return { answered, reused, closedByServer, appClosed };
	}

	it.each<Scenario>([
		"sent whole",
		"stalled",
		"chunked, unfinished",
		"expect continue",
		"given up",
	])(
		"leaves the same behind as a 401 does: %s",
		async (scenario) => {
			const refused = await run(scenario, KEYS.ro);
			const unknown = await run(scenario, "qa-unknown-key-0000000");
			expect(refused).toEqual(unknown);
			expect(refused.answered).toBe(true);
		},
		30_000,
	);
});
