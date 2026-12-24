import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { format } from "node:util";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { OpenAiCompatibleEmbeddingProvider } from "../../src/providers/embedding.js";
import type { VectorStore } from "../../src/services/vector-store.js";

const KEY = "fake-key-aaaaaaaa-0001";
const PROVIDER_KEY = "chave-sigilosa-do-provedor-0001";
const TEXT = "Zebra sigiloso 58123 do arquivo.";

const apps: FastifyInstance[] = [];
const servers: Server[] = [];
afterEach(async () => {
	for (const app of apps.splice(0)) await app.close();
	for (const server of servers.splice(0)) server.close();
	vi.restoreAllMocks();
});

async function listen(server: Server): Promise<number> {
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return (server.address() as AddressInfo).port;
}

/** Everything the process prints, at trace level, while /v1 adds and searches. */
async function run(port: number) {
	let logs = "";
	const capture = (chunk: unknown) => {
		logs += String(chunk);
		return true;
	};
	vi.spyOn(process.stdout, "write").mockImplementation(capture);
	vi.spyOn(process.stderr, "write").mockImplementation(capture);
	for (const method of ["log", "info", "warn", "error", "debug"] as const) {
		vi.spyOn(console, method).mockImplementation((...args) => {
			logs += format(...args);
		});
	}
	const app = await buildApp({
		config: loadConfig({
			API_KEYS: `${KEY}:tenant-a`,
			EMBEDDING_BASE_URL: "http://unused.test",
			LOG_LEVEL: "trace",
		}),
		store: { isReady: async () => true } as unknown as VectorStore,
		embeddings: new OpenAiCompatibleEmbeddingProvider({
			baseUrl: `http://127.0.0.1:${port}/v1`,
			apiKey: PROVIDER_KEY,
			model: "m",
			dimensions: 2,
			sendDimensions: false,
			batchSize: 2,
			timeoutMs: 5000,
			documentPrefix: "",
			queryPrefix: "",
		}),
	});
	apps.push(app);
	const statuses: number[] = [];
	for (const [url, payload] of [
		["/v1/documents", { tenant_id: "tenant-a", content: TEXT }],
		["/v1/retrieve", { tenant_id: "tenant-a", query: TEXT }],
	] as const) {
		const answer = await app.inject({
			method: "POST",
			url,
			headers: { "x-api-key": KEY },
			payload,
		});
		statuses.push(answer.statusCode);
		expect(answer.body).not.toContain("sigilos");
	}
	await vi.waitFor(() => expect(logs.match(/request completed/g)).toHaveLength(2));
	vi.restoreAllMocks();
	return { statuses, logs };
}

const echo = (status: number, type: string, body: (input: string) => string) =>
	createServer(async (req, res) => {
		let received = "";
		for await (const part of req) received += part;
		const { input } = JSON.parse(received) as { input: string[] };
		res
			.writeHead(status, { "content-type": type, "retry-after-ms": "1" })
			.end(body(`${input.join(" ")} ${req.headers.authorization}`));
	});

const json = (echoed: string) => JSON.stringify({ error: { message: echoed, code: echoed } });

describe("an embedding server that echoes the input, log at trace", () => {
	it.each([
		["400 in JSON", 400, "application/json", json],
		["400 in plain text", 400, "text/plain", (e: string) => e],
		["500 in JSON", 500, "application/json", json],
		["500 in plain text", 500, "text/plain", (e: string) => e],
		["200 with broken JSON", 200, "application/json", (e: string) => e],
		["200 in plain text", 200, "text/plain", (e: string) => e],
	])("keeps text and provider key out: %s", async (_name, status, type, body) => {
		const server = echo(status, type, body);
		servers.push(server);
		const { statuses, logs } = await run(await listen(server));
		expect(statuses).toEqual([502, 502]);
		if (status >= 400) expect(logs).toContain(`answered with status ${status}`);
		for (const secret of [TEXT, PROVIDER_KEY]) {
			for (let at = 0; at + 8 <= secret.length; at++) {
				expect(logs).not.toContain(secret.slice(at, at + 8));
			}
		}
	});

	it("keeps the text the server puts in the error code out of the log", async () => {
		// The SDK reads `code` from the body of the answer: a server that echoes the input
		// into it must leave no text behind, the way the `message` above must not.
		const server = echo(400, "application/json", (input) =>
			JSON.stringify({ error: { code: input } }),
		);
		servers.push(server);
		const { statuses, logs } = await run(await listen(server));
		expect(statuses).toEqual([502, 502]);
		expect(logs).toContain("answered with status 400");
		for (const secret of [TEXT, PROVIDER_KEY]) {
			for (let at = 0; at + 8 <= secret.length; at++) {
				expect(logs).not.toContain(secret.slice(at, at + 8));
			}
		}
	});

	it("says in the log why the server cannot be reached", async () => {
		const spare = createServer();
		const port = await listen(spare);
		await new Promise((resolve) => spare.close(resolve));
		const { statuses, logs } = await run(port);
		expect(statuses).toEqual([502, 502]);
		expect(logs).toContain("could not be reached");
		expect(logs).not.toContain(PROVIDER_KEY);
		expect(logs).not.toContain("sigilos");
		// fixes-b1, note to item 8: the network code is what tells the operator what is wrong.
		expect(logs).toContain("ECONNREFUSED");
	});
});
