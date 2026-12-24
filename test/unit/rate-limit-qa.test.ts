import http from "node:http";
import type { AddressInfo } from "node:net";
import type { FastifyInstance, InjectOptions } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import type { VectorStore } from "../../src/services/vector-store.js";
import { FakeEmbeddingProvider } from "../helpers/fixtures.js";

const KEYS = {
	a: "fake-key-aaaaaaaa-0001",
	b: "fake-key-bbbbbbbb-0002",
	star: "fake-key-ssssssss-0003",
};
const UNKNOWN = "fake-unknown-zzzzzzzz-9999";
const DOC = "00000000-0000-4000-8000-000000000000";

const apps: FastifyInstance[] = [];
afterEach(async () => {
	for (const app of apps.splice(0)) {
		app.server.closeAllConnections();
		await app.close();
	}
	vi.restoreAllMocks();
	vi.useRealTimers();
});

async function build(extra: Record<string, string> = {}) {
	const config = loadConfig({
		API_KEYS: `${KEYS.a}:tenant-a,${KEYS.b}:tenant-b,${KEYS.star}:*`,
		EMBEDDING_BASE_URL: "http://unused.test",
		LOG_LEVEL: "silent",
		RATE_LIMIT_PER_MINUTE: "2",
		...extra,
	});
	const used: string[] = [];
	const store = {
		listDocuments: async () => {
			used.push("list");
			return { documents: [], nextCursor: null };
		},
		search: async () => {
			used.push("search");
			return [];
		},
		isReady: async () => true,
	} as unknown as VectorStore;
	const embeddings = new FakeEmbeddingProvider();
	const app = await buildApp({ config, store, embeddings });
	apps.push(app);
	return { app, embeddings, used };
}

const list = (key?: string, tenant = "tenant-a"): InjectOptions => ({
	method: "GET",
	url: `/v1/documents?tenant_id=${tenant}`,
	headers: key === undefined ? {} : { "x-api-key": key },
});

const everyRoute = (key: string): InjectOptions[] => {
	const headers = { "x-api-key": key };
	const body = { tenant_id: "tenant-a", content: "text" };
	return [
		{ method: "POST", url: "/v1/documents", headers, payload: body },
		{ method: "PUT", url: `/v1/documents/${DOC}`, headers, payload: body },
		list(key),
		{ method: "DELETE", url: `/v1/documents/${DOC}?tenant_id=tenant-a`, headers },
		{
			method: "POST",
			url: "/v1/retrieve",
			headers,
			payload: { tenant_id: "tenant-a", query: "q" },
		},
		{ method: "HEAD", url: "/v1/documents?tenant_id=tenant-a", headers },
	];
};

async function listen(app: FastifyInstance): Promise<number> {
	await app.listen({ host: "127.0.0.1", port: 0 });
	return (app.server.address() as AddressInfo).port;
}

/** Announces a 10 MB body, sends only its first bytes and waits for an answer. */
function partialUpload(
	port: number,
	method: string,
	path: string,
	key: string,
	contentType: string,
): Promise<number | "no answer"> {
	return new Promise((resolve, reject) => {
		const request = http.request({
			host: "127.0.0.1",
			port,
			method,
			path,
			headers: {
				"x-api-key": key,
				"content-type": contentType,
				"content-length": String(10 * 1024 * 1024),
			},
		});
		const timer = setTimeout(() => {
			resolve("no answer");
			request.destroy();
		}, 500);
		request.on("response", (response) => {
			clearTimeout(timer);
			resolve(response.statusCode ?? 0);
			request.destroy();
		});
		request.on("error", (error) => {
			clearTimeout(timer);
			reject(error);
		});
		request.write('--x\r\ncontent-disposition: form-data; name="tenant_id"\r\n\r\n');
	});
}

describe("rate limit (QA)", () => {
	it("allows 300 requests per minute by default", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const { app } = await build({ RATE_LIMIT_PER_MINUTE: "" });
		for (let i = 0; i < 300; i++) expect((await app.inject(list(KEYS.a))).statusCode).toBe(200);
		expect((await app.inject(list(KEYS.a))).statusCode).toBe(429);
	});

	it.each(["-1", "1.5", "abc", "Infinity"])("stops the boot for %s", (value) => {
		expect(() =>
			loadConfig({
				API_KEYS: `${KEYS.a}:*`,
				EMBEDDING_BASE_URL: "http://unused.test",
				RATE_LIMIT_PER_MINUTE: value,
			}),
		).toThrow("RATE_LIMIT_PER_MINUTE");
	});

	it("gives retry-after in seconds, counting down, until the window ends", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const { app } = await build();
		for (let i = 0; i < 2; i++) await app.inject(list(KEYS.a));
		expect((await app.inject(list(KEYS.a))).headers["retry-after"]).toBe("60");
		vi.advanceTimersByTime(30_000);
		const half = await app.inject(list(KEYS.a));
		expect(half.headers["retry-after"]).toBe("30");
		expect(half.json().error.message).toBe("Too many requests. Try again in 30 seconds.");
		vi.advanceTimersByTime(29_999);
		expect((await app.inject(list(KEYS.a))).statusCode).toBe(429);
		vi.advanceTimersByTime(1);
		expect((await app.inject(list(KEYS.a))).statusCode).toBe(200);
	});

	it("counts every method and route toward one budget", async () => {
		for (const first of everyRoute(KEYS.a)) {
			const { app } = await build({ RATE_LIMIT_PER_MINUTE: "1" });
			expect((await app.inject(first)).statusCode).not.toBe(429);
			for (const next of everyRoute(KEYS.a)) {
				const response = await app.inject(next);
				expect(response.statusCode, `${next.method} after ${first.method}`).toBe(429);
			}
		}
	});

	it("touches neither the provider nor the store on a 429 of any route", async () => {
		const { app, embeddings, used } = await build({ RATE_LIMIT_PER_MINUTE: "1" });
		await app.inject(list(KEYS.a));
		used.length = 0;
		for (const request of everyRoute(KEYS.a)) {
			expect((await app.inject(request)).statusCode).toBe(429);
		}
		expect(used).toEqual([]);
		expect(embeddings.calls).toBe(0);
	});

	it("gives a `*` key one budget of its own, across tenants", async () => {
		const { app } = await build();
		expect((await app.inject(list(KEYS.star, "tenant-a"))).statusCode).toBe(200);
		expect((await app.inject(list(KEYS.star, "tenant-b"))).statusCode).toBe(200);
		expect((await app.inject(list(KEYS.star, "tenant-c"))).statusCode).toBe(429);
		expect((await app.inject(list(KEYS.a))).statusCode).toBe(200);
	});

	it("counts an empty key and a key sent twice as invalid", async () => {
		const { app } = await build();
		const port = await listen(app);
		const send = (key: string | string[]) =>
			new Promise<number>((resolve, reject) => {
				http
					.get(
						{
							host: "127.0.0.1",
							port,
							path: "/v1/documents?tenant_id=tenant-a",
							headers: { "x-api-key": key },
						},
						(response) => {
							response.resume();
							resolve(response.statusCode ?? 0);
						},
					)
					.on("error", reject);
			});
		expect(await send("")).toBe(401);
		expect(await send([KEYS.a, KEYS.a])).toBe(401);
		expect(await send([KEYS.a, KEYS.b])).toBe(429);
		expect(await send(UNKNOWN)).toBe(429);
		expect(await send(KEYS.a)).toBe(200);
		expect(await send(KEYS.a)).toBe(200);
	});

	it("answers 429 and 401 without waiting for a large body", async () => {
		const { app } = await build();
		const port = await listen(app);
		const multipart = "multipart/form-data; boundary=x";
		const post = (key: string, type = multipart) =>
			partialUpload(port, "POST", "/v1/documents", key, type);

		// Control: an accepted request waits for the body, so the probe can tell the difference.
		expect(await post(KEYS.a)).toBe("no answer");
		await app.inject(list(KEYS.a));

		expect(await post(KEYS.a)).toBe(429);
		expect(await post(KEYS.a, "application/json")).toBe(429);
		expect(await partialUpload(port, "PUT", `/v1/documents/${DOC}`, KEYS.a, multipart)).toBe(429);
		expect(await partialUpload(port, "POST", "/v1/retrieve", KEYS.a, "application/json")).toBe(429);
		expect(await post(UNKNOWN)).toBe(401);
		expect(await post(UNKNOWN)).toBe(401);
		expect(await post(UNKNOWN)).toBe(429);
	});

	it("writes no key, or part of one, to the trace logs or answers of a 401 and a 429", async () => {
		let logs = "";
		vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
			logs += String(chunk);
			return true;
		});
		const { app } = await build({ LOG_LEVEL: "trace" });
		const port = await listen(app);
		const sent = [KEYS.a, KEYS.a, KEYS.a, KEYS.b, KEYS.star, UNKNOWN, UNKNOWN, UNKNOWN];
		const answers: string[] = [];
		const statuses: number[] = [];
		for (const key of sent) {
			const response = await fetch(`http://127.0.0.1:${port}/v1/documents?tenant_id=tenant-a`, {
				headers: { "x-api-key": key },
			});
			statuses.push(response.status);
			const text = `${JSON.stringify([...response.headers])}\n${await response.text()}`;
			if (response.status === 401 || response.status === 429) answers.push(text);
		}
		// The log line of the last answer is written after the response is sent.
		await vi.waitFor(() => expect(logs.match(/request completed/g)).toHaveLength(sent.length));
		vi.restoreAllMocks();

		expect(statuses).toEqual([200, 200, 429, 403, 200, 401, 401, 429]);
		expect(logs).toContain('"statusCode":429');
		expect(logs).toContain('"statusCode":401');
		for (const key of [...Object.values(KEYS), UNKNOWN]) {
			// Any 8 characters in a row of a key.
			for (let start = 0; start + 8 <= key.length; start++) {
				const part = key.slice(start, start + 8);
				expect(logs).not.toContain(part);
				for (const answer of answers) expect(answer).not.toContain(part);
			}
		}
	});
});
