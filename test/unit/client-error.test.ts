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
