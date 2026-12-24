import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import type { VectorStore } from "../../src/services/vector-store.js";
import { FakeEmbeddingProvider } from "../helpers/fixtures.js";

const KEYS = { a: "fake-key-aaaaaaaa-0001", star: "fake-key-ssssssss-0003" };
const ADMIN_KEY = "fake-admin-key-zzzzzzzz-0001";
const HOST = "admin.test";
/** A document text whose every 8 characters in a row is distinctive enough to look for. */
const TEXT = "Zebra secreto do teste de logs 7351.";

const env = {
	API_KEYS: `${KEYS.a}:tenant-a,${KEYS.star}:*`,
	EMBEDDING_BASE_URL: "http://unused.test",
	LOG_LEVEL: "trace",
	CHUNK_MAX_CHARS: "100",
	CHUNK_OVERLAP_CHARS: "20",
};

const apps: FastifyInstance[] = [];
afterEach(async () => {
	for (const app of apps.splice(0)) await app.close();
	vi.restoreAllMocks();
});

/** The uploads of this file must reach the end: the store accepts every write. */
function stubStore(): VectorStore {
	return {
		insertChunks: async () => {},
		isReady: async () => true,
	} as unknown as VectorStore;
}

/** Captures what the logger writes, so the tests can ask what the logs do not contain. */
function captureLogs(): () => string {
	let logs = "";
	vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
		logs += String(chunk);
		return true;
	});
	return () => logs;
}

/** Asserts that no 8 characters in a row of `secret` are in `logs`. */
function expectNoPartOf(secret: string, logs: string, where: string) {
	expect(secret.length).toBeGreaterThanOrEqual(8); // or the loop below proves nothing
	for (let at = 0; at + 8 <= secret.length; at++) {
		expect(logs, `${where}: ${secret.slice(at, at + 8)}`).not.toContain(secret.slice(at, at + 8));
	}
}

function uploadForm(text: string, name: string): FormData {
	const form = new FormData();
	form.append("file", new Blob([text], { type: "text/plain" }), name);
	form.append("tenant_id", "tenant-a");
	return form;
}

describe("trace logs of uploads", () => {
	it("keeps the key, a cookie and the text of a /v1 upload out of the logs", async () => {
		const logs = captureLogs();
		const app = await buildApp({
			config: loadConfig(env),
			store: stubStore(),
			embeddings: new FakeEmbeddingProvider(),
		});
		apps.push(app);

		const form = uploadForm(TEXT, "limite.txt");
		const request = new Response(form);
		const cookie = "full_rag_admin=fake-token-para-o-teste-de-logs";
		const response = await app.inject({
			method: "POST",
			url: "/v1/documents",
			headers: {
				"x-api-key": KEYS.a,
				cookie,
				"content-type": request.headers.get("content-type") ?? "",
			},
			payload: Buffer.from(await request.arrayBuffer()),
		});
		expect(response.statusCode).toBe(201);

		// The line that carries the headers must be there, or the checks below prove nothing.
		// The log of the answer comes after the response, so wait for it before reading.
		await vi.waitFor(() => {
			expect(logs()).toContain("Providing options to busboy");
			expect(logs()).toContain("request completed");
		});

		// The headers were redacted, not merely moved: no part of the key, of the cookie value
		// or of the document text is in the logs.
		for (const secret of [KEYS.a, KEYS.star, cookie.split("=")[1] ?? "", TEXT]) {
			expectNoPartOf(secret, logs(), "the /v1 upload logs");
		}
	});

	it("keeps the key, the session cookie and the text of a panel upload out of the logs", async () => {
		const logs = captureLogs();
		const app = await buildApp({
			config: loadConfig({ ...env, ENABLE_ADMIN: "true", ADMIN_KEY }),
			store: stubStore(),
			embeddings: new FakeEmbeddingProvider(),
		});
		apps.push(app);

		// Sign in: the panel answers the session cookie that the upload then carries.
		const login = await app.inject({
			method: "POST",
			url: "/admin/api/session",
			headers: { host: HOST, origin: `http://${HOST}` },
			payload: { key: ADMIN_KEY },
		});
		expect(login.statusCode).toBe(204);
		const setCookie = login.headers["set-cookie"];
		const token = /full_rag_admin=([A-Za-z0-9_-]{43})/.exec(
			Array.isArray(setCookie) ? (setCookie[0] ?? "") : (setCookie ?? ""),
		)?.[1];
		expect(token).toHaveLength(43);

		const form = uploadForm(TEXT, "segredo.txt");
		const request = new Response(form);
		const upload = await app.inject({
			method: "POST",
			url: "/admin/api/documents",
			headers: {
				host: HOST,
				origin: `http://${HOST}`,
				cookie: `full_rag_admin=${token}`,
				"x-api-key": KEYS.a,
				"content-type": request.headers.get("content-type") ?? "",
			},
			payload: Buffer.from(await request.arrayBuffer()),
		});
		expect(upload.statusCode).toBe(201);

		// Both requests completed, so every line that could carry a secret was written.
		await vi.waitFor(() => {
			expect(logs()).toContain("Providing options to busboy");
			expect(logs().match(/request completed/g)).toHaveLength(2);
		});

		for (const secret of [ADMIN_KEY, KEYS.a, KEYS.star, token ?? "", TEXT]) {
			expectNoPartOf(secret, logs(), "the panel upload logs");
		}
	});
});
