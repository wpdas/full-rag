import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { OpenAiCompatibleEmbeddingProvider } from "../../src/providers/embedding.js";
import type { VectorStore } from "../../src/services/vector-store.js";
import { AppError } from "../../src/utils/errors.js";

interface RequestBody {
	input: string[];
	encoding_format: string;
	dimensions?: number;
}
interface AnswerResult {
	status?: number;
	data?: unknown;
	/** Sent as the whole body instead of `{ data }`: for servers that answer in their own way. */
	raw?: unknown;
}
type Answer = (body: RequestBody, headers: IncomingHttpHeaders) => AnswerResult;

let server: Server;
let answer: Answer;
let requests: RequestBody[];

beforeEach(async () => {
	requests = [];
	server = createServer(async (req, res) => {
		let raw = "";
		for await (const part of req) raw += part;
		const body = JSON.parse(raw) as RequestBody;
		requests.push(body);
		const { status = 200, data, raw: rawBody } = answer(body, req.headers);
		const payload = rawBody === undefined ? { data } : rawBody;
		res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(payload));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
});

const apps: FastifyInstance[] = [];
afterEach(async () => {
	for (const app of apps.splice(0)) await app.close();
	vi.restoreAllMocks();
	await server.close();
});

const provider = () =>
	new OpenAiCompatibleEmbeddingProvider({
		baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
		apiKey: "x",
		model: "m",
		dimensions: 2,
		sendDimensions: false,
		batchSize: 2,
		timeoutMs: 5000,
		documentPrefix: "doc: ",
		queryPrefix: "query: ",
	});
const vectorOf = (text: string) => [text.length, 1];

it("sends batches with the prefix and restores the order by index", async () => {
	answer = ({ input }) => ({
		data: input.map((text, index) => ({ index, embedding: vectorOf(text) })).reverse(),
	});
	expect(await provider().embedDocuments(["a", "bb", "ccc"])).toEqual([
		[6, 1],
		[7, 1],
		[8, 1],
	]);
	expect(requests.map(({ input }) => input)).toEqual([["doc: a", "doc: bb"], ["doc: ccc"]]);
	expect(requests[0]).toMatchObject({ encoding_format: "float" });
	expect(requests[0]).not.toHaveProperty("dimensions");
	expect(await provider().embedQuery("a")).toEqual([8, 1]);
});

it("refuses vectors of another size and missing vectors", async () => {
	answer = () => ({ data: [{ index: 0, embedding: [1, 2, 3] }] });
	await expect(provider().embedQuery("a")).rejects.toMatchObject({
		code: "embedding_provider_mismatch",
		message: expect.stringContaining("3 dimensions"),
	});
	answer = () => ({ data: [{ index: 1, embedding: [1, 2] }] });
	await expect(provider().embedDocuments(["a", "b"])).rejects.toMatchObject({
		code: "embedding_provider_mismatch",
	});
});

it("reports a provider error as 502", async () => {
	answer = () => ({ status: 400 });
	await expect(provider().embedQuery("a")).rejects.toMatchObject({
		statusCode: 502,
		code: "embedding_provider_error",
	});
});

it("does not repeat a malformed vector in the error", async () => {
	// A server that answers `"embedding": {"length": "text"}` must not put that text in the
	// message: the message goes to the caller and to the log. Only an array has a size the
	// error can repeat; anything else gets the generic message.
	answer = () => ({ data: [{ index: 0, embedding: { length: "sigiloso-do-vetor" } }] });
	await expect(provider().embedQuery("a")).rejects.toMatchObject({
		statusCode: 502,
		code: "embedding_provider_mismatch",
		message: "The embedding provider returned a different number of vectors than requested.",
	});
});

describe("errors of the provider, in the logs of the API", () => {
	const KEY = "fake-key-aaaaaaaa-0001";
	/** The uploads and queries of these tests never reach the store: the provider fails first. */
	const stubStore = {
		insertChunks: async () => {},
		isReady: async () => true,
	} as unknown as VectorStore;

	it("keeps the text echoed by the server, and the key of the provider, out of the logs", async () => {
		// Every 8 characters in a row of this text is distinctive enough to look for: the
		// logs carry stack traces, and a common word could be in one of them.
		const text = "Zebra sigiloso 58123 do arquivo.";
		const providerKey = "chave-sigilosa-do-provedor-0001";
		// The server rejects the input and echoes it, with the headers it received, in the
		// body of the error: the SDK puts that body in its message, and pino appends the
		// message of every error in the cause chain to the error it logs.
		answer = (body, headers) => ({
			status: 400,
			raw: {
				error: {
					message: `rejected input: ${body.input.join(" ")} (authorization: ${headers.authorization})`,
				},
			},
		});

		let logs = "";
		vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
			logs += String(chunk);
			return true;
		});
		const app = await buildApp({
			config: loadConfig({
				API_KEYS: `${KEY}:tenant-a`,
				EMBEDDING_BASE_URL: "http://unused.test",
				LOG_LEVEL: "error",
				CHUNK_MAX_CHARS: "100",
				CHUNK_OVERLAP_CHARS: "20",
			}),
			store: stubStore,
			embeddings: new OpenAiCompatibleEmbeddingProvider({
				baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
				apiKey: providerKey,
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

		const posted = await app.inject({
			method: "POST",
			url: "/v1/documents",
			headers: { "x-api-key": KEY },
			payload: { tenant_id: "tenant-a", content: text },
		});
		expect(posted.statusCode).toBe(502);
		expect(posted.json().error.code).toBe("embedding_provider_error");

		const found = await app.inject({
			method: "POST",
			url: "/v1/retrieve",
			headers: { "x-api-key": KEY },
			payload: { tenant_id: "tenant-a", query: text },
		});
		expect(found.statusCode).toBe(502);

		// The error line with the status is in the log; the text and the key are not.
		await vi.waitFor(() => {
			expect(logs).toContain("answered with status 400");
		});
		for (const secret of [text, providerKey]) {
			expect(secret.length).toBeGreaterThanOrEqual(8);
			for (let at = 0; at + 8 <= secret.length; at++) {
				expect(logs, secret.slice(at, at + 8)).not.toContain(secret.slice(at, at + 8));
			}
		}
	});

	it("keeps a malformed vector out of the logs", async () => {
		// The size of the vector only goes into the message when the vector is an array. A
		// server that answers `"embedding": {"length": "<text>"}` must leave that text out
		// of the 502 body and of the log, the way an echoed input stays out above.
		const leak = "Vetor malformado 99887766 do servidor.";
		answer = () => ({ data: [{ index: 0, embedding: { length: leak } }] });

		let logs = "";
		vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
			logs += String(chunk);
			return true;
		});
		const app = await buildApp({
			config: loadConfig({
				API_KEYS: `${KEY}:tenant-a`,
				EMBEDDING_BASE_URL: "http://unused.test",
				LOG_LEVEL: "error",
				CHUNK_MAX_CHARS: "100",
				CHUNK_OVERLAP_CHARS: "20",
			}),
			store: stubStore,
			embeddings: new OpenAiCompatibleEmbeddingProvider({
				baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
				apiKey: "x",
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

		const posted = await app.inject({
			method: "POST",
			url: "/v1/documents",
			headers: { "x-api-key": KEY },
			payload: { tenant_id: "tenant-a", content: "um texto qualquer." },
		});
		expect(posted.statusCode).toBe(502);
		expect(posted.json().error.code).toBe("embedding_provider_mismatch");

		// The log carries the generic message; every 8 characters of the text the server
		// put in the vector must be absent from it and from the body.
		await vi.waitFor(() => {
			expect(logs).toContain("different number of vectors");
		});
		expect(posted.body).not.toContain(leak);
		for (let at = 0; at + 8 <= leak.length; at++) {
			const window = leak.slice(at, at + 8);
			expect(logs, window).not.toContain(window);
		}
	});

	it("keeps the network code when the server cannot be reached", async () => {
		// A port nothing listens on: open it and close it again, so connecting is refused.
		const spare = createServer();
		await new Promise<void>((resolve) => spare.listen(0, "127.0.0.1", resolve));
		const sparePort = (spare.address() as AddressInfo).port;
		await new Promise<void>((resolve) => spare.close(() => resolve()));

		// Nothing listens on this port: connection refused, after the retries of the SDK.
		const unreachable = new OpenAiCompatibleEmbeddingProvider({
			baseUrl: `http://127.0.0.1:${sparePort}/v1`,
			apiKey: "x",
			model: "m",
			dimensions: 2,
			sendDimensions: false,
			batchSize: 2,
			timeoutMs: 5000,
			documentPrefix: "doc: ",
			queryPrefix: "query: ",
		});
		const error: unknown = await unreachable.embedQuery("a").catch((error) => error);
		expect(error).toBeInstanceOf(AppError);
		expect(error).toMatchObject({
			statusCode: 502,
			code: "embedding_provider_error",
			message: "The embedding provider could not be reached.",
		});
		// Without a status there is nothing of the provider: the network code is what
		// tells the operator what is wrong. The cause is an Error whose message holds only
		// the class name and the network code, so pino logs it and nothing else.
		const cause = (error as AppError).cause;
		expect(cause).toBeInstanceOf(Error);
		expect((cause as Error).message).toBe("APIConnectionError ECONNREFUSED");
		expect((cause as Error).stack).toContain("Error: APIConnectionError ECONNREFUSED");
	});
});
