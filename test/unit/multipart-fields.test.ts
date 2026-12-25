import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { readMultipart } from "../../src/routes/multipart.js";
import type { VectorStore } from "../../src/services/vector-store.js";
import { FakeEmbeddingProvider } from "../helpers/fixtures.js";

// Task 14 (#14): a multipart field over the upload limit must be refused with 413,
// not cut, indexed and answered with 201. These tests pin readMultipart at the limit
// with the real wiring of the service and a small limit: MAX_UPLOAD_MB 0.001 is
// floor(0.001 * 1024 * 1024) = 1048 bytes for every part. The store is a stub, so no
// Qdrant is needed; the integration tests cover /v1 and the panel end to end.

const KEY = "fake-key-uuuuuuuu-0001";
const TENANT = "tenant-u";
const LIMIT = Math.floor(0.001 * 1024 * 1024);

const env = {
	API_KEYS: `${KEY}:${TENANT}`,
	EMBEDDING_BASE_URL: "http://unused.test",
	LOG_LEVEL: "silent",
	CHUNK_MAX_CHARS: "100",
	CHUNK_OVERLAP_CHARS: "20",
	MAX_UPLOAD_MB: "0.001",
	RATE_LIMIT_PER_MINUTE: "0",
};

const embeddings = new FakeEmbeddingProvider();
/** How much the stub store was written: the tests ask what never reached the store. */
const writes = { inserts: 0 };

/** The uploads of these tests must reach the end when they should: the store accepts every write. */
function stubStore(): VectorStore {
	return {
		insertChunks: async () => {
			writes.inserts++;
		},
		isReady: async () => true,
	} as unknown as VectorStore;
}

/** Apps built by a single test: closed after it, the shared one only at the end. */
const apps: FastifyInstance[] = [];
let app: FastifyInstance;

beforeAll(async () => {
	app = await buildApp({ config: loadConfig(env), store: stubStore(), embeddings });
});
afterAll(async () => {
	await app?.close();
});
afterEach(async () => {
	for (const instance of apps.splice(0)) await instance.close();
	vi.restoreAllMocks();
});
beforeEach(() => {
	embeddings.calls = 0;
	writes.inserts = 0;
});

async function call(method: "GET" | "POST" | "PUT", url: string, form?: FormData, instance = app) {
	const request = form ? new Response(form) : null;
	const response = await instance.inject({
		method,
		url,
		headers: {
			"x-api-key": KEY,
			...(request && { "content-type": request.headers.get("content-type") ?? "" }),
		},
		payload: request ? Buffer.from(await request.arrayBuffer()) : undefined,
	});
	return { status: response.statusCode, body: response.json(), raw: response.body };
}

/** A multipart body from string fields, in the order given. */
function fields(entries: Array<[string, string]>): FormData {
	const form = new FormData();
	for (const [name, value] of entries) form.append(name, value);
	return form;
}

describe("form fields over the limit", () => {
	it("accepts a field up to the limit and refuses the first byte over it", async () => {
		// Both sides of the limit: the last value accepted and the first one refused.
		// The installed @fastify/busboy cuts a value only when its size goes OVER the
		// limit, so a value of exactly LIMIT arrives with valueTruncated false and is
		// indexed; LIMIT + 1 arrives cut and must be refused, not indexed.
		for (const size of [LIMIT - 1, LIMIT]) {
			const response = await call(
				"POST",
				"/v1/documents",
				fields([
					["tenant_id", TENANT],
					["content", "x".repeat(size)],
				]),
			);
			expect(response.status, `size ${size}`).toBe(201);
		}
		expect(writes.inserts).toBe(2);
		const callsBefore = embeddings.calls;

		const over = await call(
			"POST",
			"/v1/documents",
			fields([
				["tenant_id", TENANT],
				["content", "x".repeat(LIMIT + 1)],
			]),
		);
		expect(over).toMatchObject({ status: 413, body: { error: { code: "payload_too_large" } } });
		// The cut text never went on: nothing was embedded or stored for it.
		expect(embeddings.calls).toBe(callsBefore);
		expect(writes.inserts).toBe(2);
	});

	it("counts bytes, not characters", async () => {
		// "ç" is 2 bytes in UTF-8: LIMIT of them are twice the limit in bytes, so
		// over even though their count is at the limit.
		const chars = await call(
			"POST",
			"/v1/documents",
			fields([
				["tenant_id", TENANT],
				["content", "ç".repeat(LIMIT)],
			]),
		);
		expect(chars.status).toBe(413);

		// Exactly the limit in bytes, closed by a multi-byte character: through.
		const exact = `${"a".repeat(LIMIT - 2)}ç`;
		const bytes = await call(
			"POST",
			"/v1/documents",
			fields([
				["tenant_id", TENANT],
				["content", exact],
			]),
		);
		expect(bytes.status).toBe(201);
	});

	it("refuses a part flagged with a cut field name, which the installed busboy never sets", async () => {
		// The installed busboy can cut a name with its 80 KB header limit, but it
		// hardcodes fieldnameTruncated false, so the flag cannot arrive over HTTP: a
		// fake part is the only way to prove the hook refuses it. A cut name must not
		// go on under its shortened name.
		const part = {
			type: "field",
			fieldname: "tenant_id",
			value: "x",
			mimetype: "text/plain",
			encoding: "7bit",
			fieldnameTruncated: true,
			valueTruncated: false,
			fields: {},
		};
		const request = {
			isMultipart: () => true,
			parts: async function* () {
				yield part;
			},
		};
		const run = readMultipart as unknown as (request: object) => Promise<void>;
		await expect(run(request)).rejects.toMatchObject({
			statusCode: 413,
			code: "payload_too_large",
		});
	});

	it("answers 413 with the cut field before or after the other parts, and goes on answering", async () => {
		// The order of the parts must not decide the outcome. `inject` has no socket,
		// so it cannot show a stuck request: the socket tests in
		// test/integration/multipart-socket-qa.test.ts prove the body is read to its
		// end after a refusal.
		const huge = "x".repeat(LIMIT * 5);
		const file = () => new Blob(["x".repeat(10)], { type: "text/plain" });

		const first = new FormData();
		first.append("content", huge);
		first.append("file", file(), "a.txt");
		first.append("tenant_id", TENANT);
		expect((await call("POST", "/v1/documents", first)).status).toBe(413);

		const last = new FormData();
		last.append("file", file(), "a.txt");
		last.append("tenant_id", TENANT);
		last.append("content", huge);
		expect((await call("POST", "/v1/documents", last)).status).toBe(413);

		// The service still answers after the errors.
		expect((await call("GET", "/health")).status).toBe(200);
		expect(
			(
				await call(
					"POST",
					"/v1/documents",
					fields([
						["tenant_id", TENANT],
						["content", "Depois."],
					]),
				)
			).status,
		).toBe(201);
	});

	it("keeps the text of the cut field out of the answer and the logs", async () => {
		// No 8 characters in a row of it appear in a URL or a log line of the service,
		// or the checks below would fail on the service's own words, not on a leak.
		const secret = "Zebra secreto do teste 7351.";
		expect(secret.length).toBeGreaterThanOrEqual(8); // or the checks below prove nothing
		let logs = "";
		vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
			logs += String(chunk);
			return true;
		});
		const traced = await buildApp({
			config: loadConfig({ ...env, LOG_LEVEL: "trace" }),
			store: stubStore(),
			embeddings: new FakeEmbeddingProvider(),
		});
		apps.push(traced);

		const value = secret.repeat(Math.ceil((LIMIT * 2) / secret.length));
		const response = await call(
			"POST",
			"/v1/documents",
			fields([
				["tenant_id", TENANT],
				["content", value],
			]),
			traced,
		);
		expect(response.status).toBe(413);
		expect(response.body.error.code).toBe("payload_too_large");

		// The logs are there before their absence is checked.
		await vi.waitFor(() => {
			expect(logs).toContain("Providing options to busboy");
			expect(logs).toContain("request completed");
		});
		// No 8 characters in a row of the cut text appear in the answer or the logs.
		for (const [where, text] of [
			["the answer", response.raw],
			["the logs", logs],
		] as const) {
			for (let at = 0; at + 8 <= secret.length; at++) {
				expect(text, `${where}: ${secret.slice(at, at + 8)}`).not.toContain(
					secret.slice(at, at + 8),
				);
			}
		}
	});
});
