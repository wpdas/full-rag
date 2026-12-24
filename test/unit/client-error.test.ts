import type { AddressInfo } from "node:net";
import net from "node:net";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import type { VectorStore } from "../../src/services/vector-store.js";
import { FakeEmbeddingProvider } from "../helpers/fixtures.js";

const KEYS = { a: "fake-key-aaaaaaaa-0001", star: "fake-key-ssssssss-0003" };
const SECRET = KEYS.a; // the key travels in the x-api-key header of the malformed request
const apps: FastifyInstance[] = [];
afterEach(async () => {
	for (const app of apps.splice(0)) {
		app.server.closeAllConnections();
		await app.close();
	}
	vi.restoreAllMocks();
});

async function build(): Promise<{ app: FastifyInstance; port: number }> {
	const config = loadConfig({
		API_KEYS: `${KEYS.a}:tenant-a,${KEYS.star}:*`,
		EMBEDDING_BASE_URL: "http://unused.test",
		LOG_LEVEL: "trace",
	});
	const store = { isReady: async () => true } as unknown as VectorStore;
	const app = await buildApp({ config, store, embeddings: new FakeEmbeddingProvider() });
	apps.push(app);
	await app.listen({ host: "127.0.0.1", port: 0 });
	const { port } = app.server.address() as AddressInfo;
	return { app, port };
}

/** Writes raw bytes to the server and returns everything the connection answers before it closes. */
function exchange(port: number, request: string): Promise<string> {
	return new Promise((resolve, reject) => {
		const socket = net.connect({ host: "127.0.0.1", port });
		let raw = "";
		socket.setEncoding("utf8");
		socket.on("connect", () => socket.write(request));
		socket.on("data", (chunk: string) => {
			raw += chunk;
		});
		socket.on("close", () => resolve(raw));
		socket.on("error", reject);
	});
}

describe("malformed requests (client errors)", () => {
	const COOKIE_SECRET = "fake-cookie-token-000000000";
	const headers = `x-api-key: ${SECRET}\r\nCookie: full_rag_admin=${COOKIE_SECRET}\r\n`;

	it.each<[string, number, string]>([
		["oversized headers", 431, `GET / HTTP/1.1\r\n${headers}x-big: ${"a".repeat(20_000)}\r\n\r\n`],
		[
			"a broken chunk in the body",
			400,
			`POST /v1/retrieve HTTP/1.1\r\nHost: a\r\n${headers}Content-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\nzz ${SECRET}\r\n`,
		],
		[
			"a broken second request on the same connection",
			400,
			`GET /health HTTP/1.1\r\nHost: a\r\n\r\nGET / HTTP/1.1\r\n${headers}no-colon\r\n\r\n`,
		],
	])("keeps the secrets out of the log: %s", async (_name, status, request) => {
		let logs = "";
		vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
			logs += String(chunk);
			return true;
		});
		const { port } = await build();

		const answer = await exchange(port, request);
		const health = await fetch(`http://127.0.0.1:${port}/health`);
		await vi.waitFor(() => expect(logs).toMatch(/"msg":"client (error|header_overflow)"/));
		vi.restoreAllMocks();

		expect(answer).toContain(`HTTP/1.1 ${status} `);
		expect(health.status).toBe(200); // still serving
		expect(logs).not.toContain("rawPacket");
		for (const secret of [SECRET, COOKIE_SECRET]) {
			expect(logs).not.toContain(secret);
			expect(logs).not.toContain([...Buffer.from(secret)].join(","));
		}
	});

	it("does nothing on a reset or destroyed socket, and answers a timeout with 408", async () => {
		const { app } = await build();
		const emit = (code: string, destroyed: boolean) => {
			const socket = { destroyed, writable: true, write: vi.fn(), destroy: vi.fn(), on: vi.fn() };
			app.server.emit("clientError", Object.assign(new Error("fake"), { code }), socket);
			return socket;
		};

		for (const socket of [emit("ECONNRESET", false), emit("HPE_INVALID_METHOD", true)]) {
			expect(socket.write).not.toHaveBeenCalled();
			expect(socket.destroy).not.toHaveBeenCalled();
		}
		const timedOut = emit("ERR_HTTP_REQUEST_TIMEOUT", false);
		expect(timedOut.write.mock.calls[0]?.[0]).toMatch(/^HTTP\/1\.1 408 Request Timeout\r\n/);
		expect(timedOut.destroy).toHaveBeenCalledOnce();
	});

	it("answers 400 and logs the error, never the raw bytes of the request", async () => {
		let logs = "";
		vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
			logs += String(chunk);
			return true;
		});
		const { port } = await build();

		// A request line and headers a client would send, then a header line with no colon: the
		// parser gives up, and Node hands the bytes it had already read to the client error.
		const malformed =
			`GET /v1/documents?tenant_id=tenant-a HTTP/1.1\r\n` +
			`Host: 127.0.0.1:${port}\r\n` +
			`x-api-key: ${SECRET}\r\n` +
			`this-line-has-no-colon\r\n` +
			`\r\n`;

		const answer = await exchange(port, malformed);

		// The connection is answered with a 400, like the default handler.
		expect(answer.split(" ")[1]).toBe("400");
		// The log carries the client error ...
		await vi.waitFor(() => expect(logs).toContain("client error"));
		// ... and the request is not empty ...
		expect(logs).toContain('"level"');
		vi.restoreAllMocks();

		// ... but none of the request's bytes reach it: no rawPacket, no key, as text or as codes.
		expect(logs).not.toContain("rawPacket");
		for (let at = 0; at + 8 <= SECRET.length; at++) {
			expect(logs).not.toContain(SECRET.slice(at, at + 8));
		}
		const codes = [...SECRET].map((char) => char.charCodeAt(0)).join(",");
		expect(logs).not.toContain(codes);
	});
});
