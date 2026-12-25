import type { AddressInfo } from "node:net";
import net from "node:net";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import type { VectorStore } from "../../src/services/vector-store.js";
import { FakeEmbeddingProvider } from "../helpers/fixtures.js";

// Task 14 (#14), QA: `inject` hands the whole body over in one buffer and has no socket, so it
// cannot show a request that stops being read. These tests talk to a listening server.

const KEY = "fake-key-uuuuuuuu-0001";
const MB = 1024 * 1024;
const BOUNDARY = "qaboundary";

const embeddings = new FakeEmbeddingProvider();
let inserts = 0;
let app: FastifyInstance;
let port: number;

beforeAll(async () => {
	app = await buildApp({
		config: loadConfig({
			API_KEYS: `${KEY}:tenant-u`,
			EMBEDDING_BASE_URL: "http://unused.test",
			LOG_LEVEL: "silent",
			MAX_UPLOAD_MB: "1",
			RATE_LIMIT_PER_MINUTE: "0",
		}),
		store: {
			insertChunks: async () => {
				inserts++;
			},
		} as unknown as VectorStore,
		embeddings,
	});
	await app.listen({ port: 0, host: "127.0.0.1" });
	port = (app.server.address() as AddressInfo).port;
});
afterAll(async () => {
	app.server.closeAllConnections();
	await app.close();
});

/** A part: its name, its size in bytes and, for a file, its file name. */
type Part = { name: string; size: number; filename?: string; type?: string; value?: string };

const head = (part: Part) =>
	Buffer.from(
		`--${BOUNDARY}\r\nContent-Disposition: form-data; name="${part.name}"` +
			`${part.filename ? `; filename="${part.filename}"` : ""}\r\n` +
			`${part.type ? `Content-Type: ${part.type}\r\n` : ""}\r\n`,
	);
const CLOSE = Buffer.from(`--${BOUNDARY}--\r\n`);
const CHUNK = Buffer.alloc(64 * 1024, "x");

/** The body as chunks, without ever holding all of it: the same buffer is sent over and over. */
function* body(parts: Part[]) {
	for (const part of parts) {
		yield head(part);
		if (part.value !== undefined) {
			yield Buffer.from(`${part.value}\r\n`);
			continue;
		}
		for (let left = part.size; left > 0; left -= CHUNK.length) {
			yield left >= CHUNK.length ? CHUNK : CHUNK.subarray(0, left);
		}
		yield Buffer.from("\r\n");
	}
	yield CLOSE;
}

const lengthOf = (parts: Part[]) =>
	parts.reduce((sum, part) => sum + head(part).length + part.size + 2, CLOSE.length);

function within<T>(promise: Promise<T>, what: string, ms = 8000): Promise<T> {
	let timer: NodeJS.Timeout;
	return Promise.race([
		promise,
		new Promise<T>((_, reject) => {
			timer = setTimeout(() => reject(new Error(`timed out: ${what}`)), ms);
		}),
	]).finally(() => clearTimeout(timer));
}

/**
 * Sends one upload on its own connection, chunk by chunk and respecting backpressure, and goes on
 * sending after the answer arrives. Then asks for /health on the same connection: that is answered
 * only when the server read the first body to its end.
 */
async function upload(parts: Part[], options: { delayMs?: number; sample?: () => void } = {}) {
	const socket = net.connect(port, "127.0.0.1");
	let received = "";
	socket.setEncoding("utf8");
	socket.on("data", (data) => {
		received += data;
	});
	socket.on("error", () => {});
	const until = async (test: () => boolean) => {
		while (!test()) {
			if (socket.destroyed) throw new Error(`connection closed: ${received.slice(0, 200)}`);
			await new Promise((resolve) => setTimeout(resolve, 5));
		}
	};
	const write = async (data: Buffer | string) => {
		if (!socket.write(data)) await new Promise((resolve) => socket.once("drain", resolve));
	};

	try {
		await write(
			`POST /v1/documents HTTP/1.1\r\nHost: qa\r\nx-api-key: ${KEY}\r\n` +
				`Content-Type: multipart/form-data; boundary=${BOUNDARY}\r\n` +
				`Content-Length: ${lengthOf(parts)}\r\n\r\n`,
		);
		await within(
			(async () => {
				for (const chunk of body(parts)) {
					await write(chunk);
					options.sample?.();
					if (options.delayMs) await new Promise((r) => setTimeout(r, options.delayMs));
				}
			})(),
			"the server stopped reading the body",
		);
		await within(
			until(() => received.includes("\r\n\r\n{")),
			"no answer",
		);
		const status = Number(received.slice(9, 12));
		const answer = received;
		await write("GET /health HTTP/1.1\r\nHost: qa\r\n\r\n");
		await within(
			until(() => received.includes('"status":"ok"')),
			"the connection is stuck",
		);
		return { status, answer };
	} finally {
		socket.destroy();
	}
}

const tenant: Part = { name: "tenant_id", value: "tenant-u", size: "tenant-u".length };
// Small enough not to starve the other test files that run in parallel.
const huge: Part = { name: "content", size: 5 * MB };
const file = (size: number): Part => ({
	name: "file",
	size,
	filename: "a.txt",
	type: "text/plain",
});

describe("form fields over the limit, on a real socket", () => {
	it.each<[string, Part[]]>([
		["alone", [tenant, huge]],
		["before a small valid file", [huge, file(100), tenant]],
		["before a valid file near the limit", [huge, file(MB - 1), tenant]],
		["before a file much over the limit", [huge, file(20 * MB), tenant]],
		["after a valid file near the limit", [file(MB - 1), tenant, huge]],
		["before other large fields", [huge, { name: "title", size: 5 * MB }, tenant]],
		["one byte over, before a valid file", [{ name: "content", size: MB + 1 }, file(MB - 1)]],
	])(
		"ends the request with the field %s",
		async (_case, parts) => {
			embeddings.calls = 0;
			inserts = 0;
			const result = await upload(parts);
			expect(result.status).toBe(413);
			expect(result.answer).toContain("payload_too_large");
			expect(result.answer).not.toContain("xxxxxxxx");
			expect([embeddings.calls, inserts]).toEqual([0, 0]);
		},
		30_000,
	);

	it("ends a body that arrives slowly", async () => {
		const result = await upload([{ name: "content", size: 3 * MB }, tenant], { delayMs: 20 });
		expect(result.status).toBe(413);
	}, 30_000);

	it("does not keep the bytes after the cut in memory", async () => {
		const used = () => {
			const { heapUsed, arrayBuffers } = process.memoryUsage();
			return heapUsed + arrayBuffers;
		};
		const before = used();
		let peak = before;
		const sample = () => {
			peak = Math.max(peak, used());
		};
		const result = await upload([{ name: "content", size: 200 * MB }, tenant], { sample });
		expect(result.status).toBe(413);
		// Far under the 200 MB sent; the slack is for garbage not yet collected.
		expect(peak - before).toBeLessThan(100 * MB);
	}, 60_000);

	it("goes on answering after many refused uploads at once", async () => {
		const results = await Promise.all(
			Array.from({ length: 10 }, () => upload([huge, file(100), tenant])),
		);
		expect(results.map((r) => r.status)).toEqual(Array(10).fill(413));
		expect((await upload([tenant, { name: "content", size: 100 }])).status).toBe(201);
	}, 60_000);
});

describe("a refusal in the middle of the body", () => {
	it("ends a file in a wrong field followed by a large field", async () => {
		embeddings.calls = 0;
		inserts = 0;
		// The file is under the limit, so only the wrong field refuses it: the file
		// itself and the large field after it must both be read, or the socket sticks.
		const result = await upload([
			{ name: "notfile", size: MB - 1, filename: "a.txt", type: "text/plain" },
			huge,
		]);
		expect(result.status).toBe(400);
		expect(result.answer).toContain("validation_error");
		expect([embeddings.calls, inserts]).toEqual([0, 0]);
	}, 30_000);

	it("ends a file over the limit followed by a large part", async () => {
		embeddings.calls = 0;
		inserts = 0;
		// The plugin raises the file limit itself, out of toBuffer, before the hook
		// decides anything: the error goes on as it is, and the body after the file
		// must still be read, or the socket sticks.
		const result = await upload([file(2 * MB), huge]);
		expect(result.status).toBe(413);
		expect(result.answer).toContain("payload_too_large");
		expect([embeddings.calls, inserts]).toEqual([0, 0]);
	}, 30_000);
});

describe("form fields that carry a content type", () => {
	it("answers 413 to a text/plain field over the limit", async () => {
		embeddings.calls = 0;
		inserts = 0;
		const result = await upload([
			tenant,
			{ name: "content", size: MB + 1, type: "text/plain; charset=utf-8" },
		]);
		expect(result.status).toBe(413);
		expect(result.answer).toContain("payload_too_large");
		expect([embeddings.calls, inserts]).toEqual([0, 0]);
	}, 30_000);

	it("refuses a JSON-typed field over the limit and stores nothing", async () => {
		embeddings.calls = 0;
		inserts = 0;
		const result = await upload([
			tenant,
			{ name: "content", size: MB + 1, type: "application/json" },
		]);
		// The multipart plugin refuses the field itself, before the hook sees it: it
		// does not say whether the value was cut or malformed. Refused either way,
		// and nothing is stored.
		expect(result.status).toBeGreaterThanOrEqual(400);
		expect(result.status).toBeLessThan(500);
		expect(result.answer).not.toContain("xxxxxxxx");
		expect([embeddings.calls, inserts]).toEqual([0, 0]);
	}, 30_000);
});
