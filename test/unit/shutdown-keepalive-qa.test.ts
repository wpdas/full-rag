// A listening server and clients that keep their connections: while it runs, an idle connection
// is kept as long as before; on close() the running documents finish, the waiting ones are refused,
// the close does not wait for idle connections and no worker is left.
import { Agent, request } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import type { VectorStore } from "../../src/services/vector-store.js";
import { FakeEmbeddingProvider } from "../helpers/fixtures.js";

const workers = vi.hoisted(() => ({ started: 0, exited: 0 }));
vi.mock("node:worker_threads", async (importOriginal) => {
	const real = await importOriginal<typeof import("node:worker_threads")>();
	class CountedWorker extends real.Worker {
		constructor(...args: ConstructorParameters<typeof real.Worker>) {
			super(...args);
			workers.started += 1;
			this.once("exit", () => {
				workers.exited += 1;
			});
		}
	}
	return { ...real, Worker: CountedWorker };
});

const KEY = "key-of-keepalive-0000001";
// Busy for some seconds, until the stack overflows or the time limit.
const SLOW = `<div>${"<div>".repeat(30_000)}x${"</div>".repeat(30_000)}</div>`;

async function listen() {
	const config = loadConfig({
		API_KEYS: `${KEY}:keep`,
		EMBEDDING_BASE_URL: "http://unused.test",
		LOG_LEVEL: "silent",
		RATE_LIMIT_PER_MINUTE: "0",
	});
	const store = { insertChunks: async () => {} } as unknown as VectorStore;
	const app = await buildApp({ config, store, embeddings: new FakeEmbeddingProvider() });
	await app.listen({ host: "127.0.0.1", port: 0 });
	return { app, port: (app.server.address() as AddressInfo).port };
}

function send(port: number, agent: Agent, html?: string) {
	const boundary = "qa-boundary";
	const body =
		html === undefined
			? undefined
			: `--${boundary}\r\nContent-Disposition: form-data; name="tenant_id"\r\n\r\nkeep\r\n` +
				`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="p.html"\r\n` +
				`Content-Type: text/html\r\n\r\n${html}\r\n--${boundary}--\r\n`;
	return new Promise<{ status: number; reused: boolean; at: number }>((resolve, reject) => {
		const req = request(
			{
				host: "127.0.0.1",
				port,
				agent,
				method: body ? "POST" : "GET",
				path: body ? "/v1/documents" : "/nothing",
				headers: body
					? { "x-api-key": KEY, "content-type": `multipart/form-data; boundary=${boundary}` }
					: {},
			},
			(res) => {
				res.resume();
				res.on("end", () =>
					resolve({
						status: res.statusCode ?? 0,
						reused: req.reusedSocket,
						at: performance.now(),
					}),
				);
			},
		);
		req.on("error", reject);
		req.end(body);
	});
}

describe("keep-alive clients of a listening server", () => {
	it("keeps an idle connection while running", async () => {
		const { app, port } = await listen();
		const agent = new Agent({ keepAlive: true, maxSockets: 1 });
		expect(app.server.keepAliveTimeout).toBe(72_000);
		await send(port, agent);
		await sleep(3_500);
		expect((await send(port, agent)).reused).toBe(true);
		// The connection is still idle and open: close() must not wait for it.
		const started = performance.now();
		await app.close();
		expect(performance.now() - started).toBeLessThan(2_000);
		agent.destroy();
	}, 30_000);

	it("closes soon after the running documents, refusing the waiting ones", async () => {
		const { app, port } = await listen();
		const agent = new Agent({ keepAlive: true });
		const all = Array.from({ length: 8 }, () => send(port, agent, SLOW));
		await sleep(500);
		await app.close();
		const closed = performance.now();
		const answers = await Promise.all(all);
		const statuses = answers.map((a) => a.status).sort();
		expect(statuses.filter((s) => s === 503)).toHaveLength(6);
		expect(statuses.filter((s) => s === 422 || s === 201)).toHaveLength(2);
		// Node keeps an answered connection for its keep-alive time: it must be short here.
		expect(closed - Math.max(...answers.map((a) => a.at))).toBeLessThan(3_000);
		expect(workers.started).toBe(2);
		expect(workers.exited).toBe(2);
		agent.destroy();
	}, 60_000);
});
