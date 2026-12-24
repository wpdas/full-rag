import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import type { VectorStore } from "../../src/services/vector-store.js";
import { FakeEmbeddingProvider } from "../helpers/fixtures.js";

const KEYS = { a: "fake-key-aaaaaaaa-0001", star: "fake-key-ssssssss-0003" };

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

/** The upload of this file must reach the end: the store accepts every write. */
function stubStore(): VectorStore {
	return {
		insertChunks: async () => {},
		isReady: async () => true,
	} as unknown as VectorStore;
}

describe("trace logs of uploads", () => {
	it("keeps the headers of a multipart upload out of the logs", async () => {
		let logs = "";
		vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
			logs += String(chunk);
			return true;
		});
		const app = await buildApp({
			config: loadConfig(env),
			store: stubStore(),
			embeddings: new FakeEmbeddingProvider(),
		});
		apps.push(app);

		const form = new FormData();
		form.append(
			"file",
			new Blob(["O limite do cartão é 100."], { type: "text/plain" }),
			"limite.txt",
		);
		form.append("tenant_id", "tenant-a");
		const request = new Response(form);
		const response = await app.inject({
			method: "POST",
			url: "/v1/documents",
			headers: {
				"x-api-key": KEYS.a,
				"content-type": request.headers.get("content-type") ?? "",
			},
			payload: Buffer.from(await request.arrayBuffer()),
		});
		expect(response.statusCode).toBe(201);

		// The line that carries the headers must be there, or the checks below prove nothing.
		// The log of the answer comes after the response, so wait for it before reading.
		await vi.waitFor(() => {
			expect(logs).toContain("Providing options to busboy");
			expect(logs).toContain("request completed");
		});

		// No 8 characters in a row of any key: the headers were redacted, not merely moved.
		for (const secret of [KEYS.a, KEYS.star]) {
			for (let at = 0; at + 8 <= secret.length; at++) {
				expect(logs).not.toContain(secret.slice(at, at + 8));
			}
		}
	});
});
