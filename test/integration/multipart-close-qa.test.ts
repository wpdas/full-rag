import type { AddressInfo } from "node:net";
import net from "node:net";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import type { VectorStore } from "../../src/services/vector-store.js";
import { FakeEmbeddingProvider } from "../helpers/fixtures.js";

// Task 14 (#14), QA round 2: on /v1 and on the panel, a refused or abandoned upload must leave
// nothing behind that keeps app.close() waiting. No Qdrant is used.

const KEY = "fake-key-cccccccc-0001";
const ADMIN_KEY = "fake-admin-key-cccccccc-0001";
const MB = 1024 * 1024;
const B = "qaclose";
const DOC = "00000000-0000-4000-8000-000000000000";

const embeddings = new FakeEmbeddingProvider();
let inserts = 0;
const apps: FastifyInstance[] = [];
const sockets: net.Socket[] = [];
afterEach(async () => {
	for (const socket of sockets.splice(0)) socket.destroy();
	for (const app of apps.splice(0)) app.server.closeAllConnections();
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(test: () => boolean | Promise<boolean>, what: string, ms = 6000) {
	const end = Date.now() + ms;
	while (!(await test())) {
		if (Date.now() > end) throw new Error(`timed out: ${what}`);
		await sleep(10);
	}
}

async function start() {
	const app = await buildApp({
		config: loadConfig({
			API_KEYS: `${KEY}:tenant-c`,
			EMBEDDING_BASE_URL: "http://unused.test",
			LOG_LEVEL: "silent",
			MAX_UPLOAD_MB: "1",
			RATE_LIMIT_PER_MINUTE: "0",
			ENABLE_ADMIN: "true",
			ADMIN_KEY,
		}),
		store: {
			insertChunks: async () => {
				inserts++;
			},
		} as unknown as VectorStore,
		embeddings,
	});
	apps.push(app);
	await app.listen({ port: 0, host: "127.0.0.1" });
	const port = (app.server.address() as AddressInfo).port;
	const origin = `http://127.0.0.1:${port}`;
	const login = await fetch(`${origin}/admin/api/session`, {
		method: "POST",
		headers: { origin, "content-type": "application/json", connection: "close" },
		body: JSON.stringify({ key: ADMIN_KEY }),
	});
	const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0];
	const auth = {
		"/v1": `x-api-key: ${KEY}\r\n`,
		"/admin/api": `Cookie: ${cookie}\r\nOrigin: ${origin}\r\n`,
	};
	return { app, port, auth };
}

type Part = [name: string, size: number, filename?: string];
function multipart(parts: Part[]): Buffer {
	return Buffer.concat([
		...parts.flatMap(([name, size, filename]) => [
			Buffer.from(
				`--${B}\r\nContent-Disposition: form-data; name="${name}"` +
					`${filename ? `; filename="${filename}"` : ""}\r\n\r\n`,
			),
			Buffer.alloc(size, "x"),
			Buffer.from("\r\n"),
		]),
		Buffer.from(`--${B}--\r\n`),
	]);
}

type Base = "/v1" | "/admin/api";
type Method = "POST" | "PUT";

async function open(
	base: Base,
	method: Method,
	body: Buffer,
	contentType = `multipart/form-data; boundary=${B}`,
) {
	const server = await start();
	const socket = net.connect(server.port, "127.0.0.1");
	sockets.push(socket);
	const state = { received: "", flushed: false };
	socket.setEncoding("utf8");
	socket.on("data", (data) => {
		state.received += data;
	});
	socket.on("error", () => {});
	const path = method === "PUT" ? `${base}/documents/${DOC}` : `${base}/documents`;
	socket.write(
		`${method} ${path} HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\n${server.auth[base]}` +
			`Content-Type: ${contentType}\r\nContent-Length: ${body.length}\r\n\r\n`,
	);
	return { ...server, socket, state };
}

async function closes(app: FastifyInstance) {
	let done = false;
	void app.close().then(() => {
		done = true;
	});
	await until(() => done, "app.close() did not return", 4000);
}

const huge: Part = ["content", 5 * MB];
const big = (name = "file"): Part => [name, 5 * MB, "b.txt"];

describe.each<Base>(["/v1", "/admin/api"])("refused uploads on %s", (base) => {
	it.each<[string, number, Part[]]>([
		["cut field, then a valid file", 413, [huge, ["file", MB - 1, "a.txt"]]],
		["cut field, then a large file", 413, [huge, big()]],
		["file in a wrong field, then a large part", 400, [["other", MB - 1, "a.txt"], huge]],
		// In the next two the plugin raises its own limit (a second file, or a file too large) after
		// the hook noted the wrong field; the refusal wins over the plugin's error, 400 validation_error.
		["file in a wrong field, then a large file", 400, [["other", 100, "a.txt"], big()]],
		["large file in a wrong field", 400, [big("other"), huge]],
		["file over the limit, then a large field", 413, [big(), huge]],
		["file over the limit, then a large file", 413, [big(), big()]],
		[
			"too many fields, then a large file",
			413,
			[...Array.from({ length: 11 }, (_, i): Part => [`f${i}`, 1]), big()],
		],
		["two files", 413, [["file", 100, "a.txt"], big()]],
	])(
		"reads to the end and closes: %s",
		async (_case, status, parts) => {
			for (const method of ["POST", "PUT"] as const) {
				embeddings.calls = 0;
				inserts = 0;
				const body = multipart(parts);
				const { app, socket, state } = await open(base, method, body);
				socket.write(body, () => {
					state.flushed = true;
				});
				await until(() => state.received.includes("\r\n\r\n{"), `${method}: no answer`);
				await until(() => state.flushed, `${method}: the body is not read`);
				expect(Number(state.received.slice(9, 12)), method).toBe(status);
				socket.write("GET /health HTTP/1.1\r\nHost: qa\r\n\r\n");
				await until(() => state.received.includes('"status":"ok"'), `${method}: stuck`);
				expect([embeddings.calls, inserts]).toEqual([0, 0]);
				// The client keeps its end open: close() must not depend on it.
				await closes(app);
			}
		},
		30_000,
	);

	it.each<[string, Part[], number]>([
		["inside a cut field", [huge, big()], 2 * MB],
		["inside a file dropped after a refusal", [huge, big()], 7 * MB],
		["inside a file in a wrong field", [big("other"), huge], 2 * MB],
		["inside a valid file", [["file", MB - 1, "a.txt"]], MB / 2],
		["inside a file over the limit", [big(), huge], 3 * MB],
	])(
		"lets the client give up %s",
		async (_case, parts, sent) => {
			for (const method of ["POST", "PUT"] as const) {
				embeddings.calls = 0;
				inserts = 0;
				const body = multipart(parts);
				const { app, socket } = await open(base, method, body);
				await new Promise((resolve) => socket.write(body.subarray(0, sent), resolve));
				await sleep(100);
				socket.destroy();
				const connections = () =>
					new Promise<number>((resolve) => app.server.getConnections((_e, n) => resolve(n)));
				await until(async () => (await connections()) === 0, `${method}: connection kept`);
				await closes(app);
				expect([embeddings.calls, inserts]).toEqual([0, 0]);
			}
		},
		30_000,
	);
});

// A form that cannot be read at all is a mistake of the caller, not a 500: 400 with a fixed
// message. The body must still be read to its end, or the connection and app.close() stick.
describe.each<Base>(["/v1", "/admin/api"])("forms that cannot be read on %s", (base) => {
	it("answers 400 to a body without a boundary, several MB long", async () => {
		for (const method of ["POST", "PUT"] as const) {
			embeddings.calls = 0;
			inserts = 0;
			const body = multipart([huge]);
			const { app, socket, state } = await open(base, method, body, "multipart/form-data");
			socket.write(body, () => {
				state.flushed = true;
			});
			await until(() => state.received.includes("\r\n\r\n{"), `${method}: no answer`);
			await until(() => state.flushed, `${method}: the body is not read`);
			expect(Number(state.received.slice(9, 12)), method).toBe(400);
			expect(state.received, method).toContain("The form could not be read.");
			socket.write("GET /health HTTP/1.1\r\nHost: qa\r\n\r\n");
			await until(() => state.received.includes('"status":"ok"'), `${method}: stuck`);
			expect([embeddings.calls, inserts]).toEqual([0, 0]);
			// The client keeps its end open: close() must not depend on it.
			await closes(app);
		}
	}, 30_000);

	it("answers 400 to a body that ends without the final boundary", async () => {
		for (const method of ["POST", "PUT"] as const) {
			embeddings.calls = 0;
			inserts = 0;
			const whole = multipart([huge]);
			const body = whole.subarray(0, whole.length - Buffer.byteLength(`--${B}--\r\n`));
			const { app, socket, state } = await open(base, method, body);
			socket.write(body, () => {
				state.flushed = true;
			});
			await until(() => state.received.includes("\r\n\r\n{"), `${method}: no answer`);
			await until(() => state.flushed, `${method}: the body is not read`);
			expect(Number(state.received.slice(9, 12)), method).toBe(400);
			expect(state.received, method).toContain("The form could not be read.");
			socket.write("GET /health HTTP/1.1\r\nHost: qa\r\n\r\n");
			await until(() => state.received.includes('"status":"ok"'), `${method}: stuck`);
			expect([embeddings.calls, inserts]).toEqual([0, 0]);
			// The client keeps its end open: close() must not depend on it.
			await closes(app);
		}
	}, 30_000);
});
