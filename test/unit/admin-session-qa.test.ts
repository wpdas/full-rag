import { spawnSync } from "node:child_process";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { authorizeAdminTenant } from "../../src/middlewares/auth.js";
import type { VectorStore } from "../../src/services/vector-store.js";
import { FakeEmbeddingProvider } from "../helpers/fixtures.js";

const KEYS = { a: "fake-key-aaaaaaaa-0001", star: "fake-key-ssssssss-0003" };
const ADMIN_KEY = "fake-admin-key-zzzzzzzz-0001";
const COOKIE = "full_rag_admin";
const HOST = "admin.test";
const ROOT = fileURLToPath(new URL("../..", import.meta.url));

const env = {
	API_KEYS: `${KEYS.a}:tenant-a,${KEYS.star}:*`,
	EMBEDDING_BASE_URL: "http://unused.test",
	LOG_LEVEL: "silent",
};
const adminOn = { ENABLE_ADMIN: "true", ADMIN_KEY };

const apps: FastifyInstance[] = [];
afterEach(async () => {
	for (const app of apps.splice(0)) {
		app.server.closeAllConnections();
		await app.close();
	}
	vi.restoreAllMocks();
	vi.useRealTimers();
});

interface Answer {
	status: number;
	headers: http.IncomingHttpHeaders;
	body: string;
}

interface Options {
	/** `null` sends no Origin. */
	origin?: string | null;
	host?: string;
	cookie?: string;
	headers?: Record<string, string>;
	body?: string;
	chunked?: boolean;
}

async function start(extra: Record<string, string> = adminOn) {
	const store = {
		listDocuments: async () => ({ documents: [], nextCursor: null }),
		isReady: async () => true,
	} as unknown as VectorStore;
	const app = await buildApp({
		config: loadConfig({ ...env, ...extra }),
		store,
		embeddings: new FakeEmbeddingProvider(),
	});
	apps.push(app);
	await app.listen({ host: "127.0.0.1", port: 0 });
	const { port } = app.server.address() as AddressInfo;

	const send = (method: string, path: string, options: Options = {}): Promise<Answer> =>
		new Promise((resolve, reject) => {
			const host = options.host ?? HOST;
			const headers: Record<string, string> = { host, ...options.headers };
			const origin = options.origin === undefined ? `http://${host}` : options.origin;
			if (origin !== null) headers.origin = origin;
			if (options.cookie !== undefined) headers.cookie = options.cookie;
			if (options.body !== undefined) {
				headers["content-type"] ??= "application/json";
				if (options.chunked) headers["transfer-encoding"] = "chunked";
				else headers["content-length"] = String(Buffer.byteLength(options.body));
			}
			const request = http.request(
				{ host: "127.0.0.1", port, method, path, headers, agent: false },
				(response) => {
					let body = "";
					response.setEncoding("utf8");
					response.on("data", (chunk: string) => {
						body += chunk;
					});
					response.on("end", () =>
						resolve({ status: response.statusCode ?? 0, headers: response.headers, body }),
					);
				},
			);
			request.on("error", reject);
			request.end(options.body);
		});

	const login = (options: Options = {}, key = ADMIN_KEY) =>
		send("POST", "/admin/api/session", { body: JSON.stringify({ key }), ...options });
	const get = (cookie?: string) => send("GET", "/admin/api/session", { cookie, origin: null });
	const tokenOf = (answer: Answer) => {
		const match = /^full_rag_admin=([A-Za-z0-9_-]{43});/.exec(
			answer.headers["set-cookie"]?.[0] ?? "",
		);
		expect(match).not.toBeNull();
		return match?.[1] ?? "";
	};
	return { app, port, send, login, get, tokenOf };
}

describe("admin panel sessions (QA, over a socket)", () => {
	it("sets one cookie with exactly this text, and Secure only for an https Origin", async () => {
		const { login, tokenOf } = await start();
		for (const [origin, secure] of [
			[`http://${HOST}`, ""],
			[`https://${HOST}`, "; Secure"],
		] as const) {
			const answer = await login({ origin });
			expect(answer.status).toBe(204);
			expect(answer.body).toBe("");
			expect(answer.headers["set-cookie"]).toEqual([
				`full_rag_admin=${tokenOf(answer)}; Path=/admin; HttpOnly; SameSite=Strict; Max-Age=28800${secure}`,
			]);
		}
	});

	it("clears the cookie with Secure at an https logout", async () => {
		const { login, send, tokenOf } = await start();
		const cookie = `${COOKIE}=${tokenOf(await login())}`;
		const out = await send("DELETE", "/admin/api/session", {
			cookie,
			origin: `https://${HOST}`,
		});
		expect(out.status).toBe(204);
		expect(out.headers["set-cookie"]).toEqual([
			"full_rag_admin=; Path=/admin; HttpOnly; SameSite=Strict; Max-Age=0; Secure",
		]);
	});

	it("picks the panel cookies by their exact name among others, and survives broken values", async () => {
		const { login, get, tokenOf } = await start();
		const token = tokenOf(await login());
		const good = `${COOKIE}=${token}`;
		const accepted = [
			good,
			`a=1; ${good}; b=2`,
			`a=1;${good}`,
			`a=1;   ${good}   ;b=2`,
			`${COOKIE} = ${token}`,
			`x${good}x; ${good}`,
			`x${COOKIE}=bad; ${COOKIE}_old=bad; ${good}`,
			`broken; =; ;;; ${good}`,
			`${good}; ${COOKIE}=bad`,
			// A sibling subdomain can plant a cookie of the same name for the parent domain:
			// the session is valid when any of them is, in whichever order they arrive.
			`${COOKIE}=bad; ${good}`,
			`${COOKIE}=; ${good}`,
		];
		const refused = [
			`x${good}`,
			`${COOKIE}_old=${token}`,
			`full_rag_admi=${token}`,
			`FULL_RAG_ADMIN=${token}`,
			`other=${good}`,
			COOKIE,
			`${COOKIE}=`,
			`${COOKIE}="${token}"`,
			`${COOKIE}=${token}x`,
			`${COOKIE}=${token.slice(1)}`,
			`${COOKIE}=%zz%00`,
			`${COOKIE}=${"a".repeat(8000)}`,
			// Only planted cookies: none of them is a session.
			`${COOKIE}=bad`,
			`${COOKIE}=;`,
		];
		for (const cookie of accepted) expect((await get(cookie)).status, cookie).toBe(204);
		for (const cookie of refused) expect((await get(cookie)).status, cookie).toBe(401);
	});

	it.each<[string, string | null, string, number]>([
		["plain http", "http://admin.test", "admin.test", 204],
		["https behind a proxy, original Host", "https://admin.test", "admin.test", 204],
		["default port written in the Origin", "https://admin.test:443", "admin.test", 204],
		["default http port in the Origin", "http://admin.test:80", "admin.test", 204],
		["upper case Origin", "HTTPS://ADMIN.TEST", "admin.test", 204],
		["same port", "http://admin.test:3333", "admin.test:3333", 204],
		["IPv6", "http://[::1]:3333", "[::1]:3333", 204],
		["IPv6 without port", "https://[2001:db8::1]", "[2001:db8::1]", 204],
		["IPv6 other port", "http://[::1]:3334", "[::1]:3333", 403],
		["IPv6 other address", "http://[::2]:3333", "[::1]:3333", 403],
		["default port written in Host only", "https://admin.test", "admin.test:443", 403],
		["upper case Host", "http://admin.test", "ADMIN.TEST", 403],
		["no Origin", null, "admin.test", 403],
		["empty Origin", "", "admin.test", 403],
		["null", "null", "admin.test", 403],
		["a bare host", "admin.test", "admin.test", 403],
		["another host", "http://evil.test", "admin.test", 403],
		["host as a prefix", "http://admin.test.evil.test", "admin.test", 403],
		["host in the userinfo", "http://admin.test@evil.test", "admin.test", 403],
		["another port", "http://admin.test:9999", "admin.test", 403],
		["missing port", "http://admin.test", "admin.test:3333", 403],
		["two Origins", "http://admin.test, http://evil.test", "admin.test", 403],
	])("Origin: %s", async (_name, origin, host, status) => {
		const { login } = await start();
		const answer = await login({ origin, host });
		expect(answer.status).toBe(status);
		expect(answer.headers["set-cookie"] !== undefined).toBe(status === 204);
		expect(answer.headers["cache-control"]).toBe("no-store");
		if (status === 403) expect(JSON.parse(answer.body).error.code).toBe("origin_not_allowed");
	});

	it.each([
		["none"],
		[""],
		["Same-Origin"],
		["same-origin, same-origin"],
		["same-origin, cross-site"],
	])("refuses sec-fetch-site %j", async (value) => {
		const { login } = await start();
		const answer = await login({ headers: { "sec-fetch-site": value } });
		expect(answer.status).toBe(403);
		expect(answer.headers["set-cookie"]).toBeUndefined();
	});

	it("asks for a session on HEAD and has no OPTIONS, PUT or PATCH", async () => {
		const { login, send, get, tokenOf } = await start();
		const cookie = `${COOKIE}=${tokenOf(await login())}`;
		const path = "/admin/api/session";
		expect((await send("HEAD", path, { origin: null })).status).toBe(401);
		expect((await send("HEAD", path, { origin: null, cookie })).status).toBe(204);
		for (const method of ["OPTIONS", "PUT", "PATCH"]) {
			for (const origin of [null, "http://evil.test", `http://${HOST}`]) {
				const answer = await send(method, path, { origin, cookie });
				expect(answer.status, `${method} ${origin}`).toBe(404);
				expect(answer.headers["set-cookie"]).toBeUndefined();
				expect(answer.headers["access-control-allow-origin"]).toBeUndefined();
			}
		}
		expect((await get(cookie)).status).toBe(204);
	});

	it("checks the Origin on every spelling of the path that reaches the route", async () => {
		const { login, send, tokenOf } = await start();
		const cookie = `${COOKIE}=${tokenOf(await login())}`;
		for (const path of [
			"/admin/api/session?x=1",
			"/admin/api/sessio%6E",
			"/admin/api/session/",
			"//admin/api/session",
			"/Admin/api/session",
		]) {
			const answer = await send("DELETE", path, { cookie, origin: "http://evil.test" });
			expect([403, 404], path).toContain(answer.status);
		}
		expect((await send("GET", "/admin/api/session", { cookie, origin: null })).status).toBe(204);
	});

	it("answers DELETE without a session 401, and without an Origin 403", async () => {
		const { send } = await start();
		expect((await send("DELETE", "/admin/api/session")).status).toBe(401);
		expect((await send("DELETE", "/admin/api/session", { origin: null })).status).toBe(403);
	});

	it("limits the login body to 4096 bytes, with a length or chunked", async () => {
		const { send } = await start();
		const pad = (size: number) => JSON.stringify({ key: ADMIN_KEY }).padEnd(size, " ");
		for (const chunked of [false, true]) {
			const post = (body: string) => send("POST", "/admin/api/session", { body, chunked });
			expect((await post(pad(4096))).status).toBe(204);
			const over = await post(pad(4097));
			expect(over.status).toBe(413);
			expect(JSON.parse(over.body).error.code).toBe("payload_too_large");
			expect(over.headers["set-cookie"]).toBeUndefined();
			expect(over.headers["cache-control"]).toBe("no-store");
		}
	});

	it("refuses empty, non-JSON and wrongly typed bodies without a 500 or a counted failure", async () => {
		const { send, login } = await start();
		const bodies: [string | undefined, string, number][] = [
			[undefined, "application/json", 400],
			["", "application/json", 400],
			["{", "application/json", 400],
			["null", "application/json", 400],
			["[]", "application/json", 400],
			['{"key":1}', "application/json", 400],
			['{"key":""}', "application/json", 400],
			['{"key":"x","__proto__":{}}', "application/json", 400],
			[`key=${ADMIN_KEY}`, "application/x-www-form-urlencoded", 415],
			[JSON.stringify({ key: ADMIN_KEY }), "text/plain", 400],
			["--x--\r\n", "multipart/form-data; boundary=x", 400],
		];
		for (let round = 0; round < 2; round++) {
			for (const [body, type, status] of bodies) {
				const answer = await send("POST", "/admin/api/session", {
					body,
					headers: { "content-type": type },
				});
				expect(answer.status, `${type} ${body}`).toBe(status);
				expect(answer.headers["set-cookie"]).toBeUndefined();
			}
		}
		expect((await login()).status).toBe(204);
	});

	it("slides the failure window: each failure leaves 60 s after it happened", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const { login } = await start();
		const wrong = () => login({}, "wrong");
		expect((await wrong()).status).toBe(401); // t = 0
		vi.advanceTimersByTime(30_000);
		for (let i = 0; i < 9; i++) expect((await wrong()).status).toBe(401); // t = 30 s
		vi.advanceTimersByTime(29_999);
		const last = await login();
		expect(last.status).toBe(429);
		expect(last.headers["retry-after"]).toBe("1");
		expect(last.headers["cache-control"]).toBe("no-store");
		vi.advanceTimersByTime(1); // t = 60 s: only the first one left
		expect((await login()).status).toBe(204);
		expect((await wrong()).status).toBe(401);
		const again = await login();
		expect(again.status).toBe(429);
		expect(again.headers["retry-after"]).toBe("30");
	});

	it("does not let refused attempts keep the window closed", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const { login } = await start();
		for (let i = 0; i < 10; i++) await login({}, "wrong");
		for (let i = 0; i < 30; i++) {
			vi.advanceTimersByTime(1000);
			expect((await login({}, "wrong")).status).toBe(429);
		}
		vi.advanceTimersByTime(30_000);
		expect((await login()).status).toBe(204);
	});

	it("lets exactly 10 of 40 parallel wrong keys be compared", async () => {
		const { login } = await start();
		const answers = await Promise.all(Array.from({ length: 40 }, () => login({}, "wrong")));
		expect(answers.filter((a) => a.status === 401)).toHaveLength(10);
		expect(answers.filter((a) => a.status === 429)).toHaveLength(30);
	});

	it("keeps several sessions apart and ends only the one that logs out", async () => {
		const { login, get, send, tokenOf } = await start();
		const first = `${COOKIE}=${tokenOf(await login())}`;
		const second = `${COOKIE}=${tokenOf(await login())}`;
		expect(first).not.toBe(second);
		await send("DELETE", "/admin/api/session", { cookie: first });
		expect((await get(first)).status).toBe(401);
		expect((await get(second)).status).toBe(204);
		// A session of one process means nothing to another.
		const other = await start();
		expect((await other.get(second)).status).toBe(401);
	});

	it("answers 404 to every method while the panel is off, whatever is sent", async () => {
		const { send } = await start({});
		for (const method of ["POST", "GET", "DELETE", "HEAD", "OPTIONS"]) {
			for (const path of ["/admin/api/session", "/admin/api", "/admin"]) {
				const answer = await send(method, path, {
					origin: null,
					cookie: `${COOKIE}=x`,
					body: method === "POST" ? JSON.stringify({ key: ADMIN_KEY }) : undefined,
				});
				expect(answer.status, `${method} ${path}`).toBe(404);
				expect(answer.headers["set-cookie"]).toBeUndefined();
			}
		}
	});

	it("leaves /v1 and /health without the panel headers or its Origin check", async () => {
		for (const extra of [{}, adminOn]) {
			const { send } = await start(extra);
			const list = await send("GET", "/v1/documents?tenant_id=tenant-a", {
				origin: "http://evil.test",
				headers: { "x-api-key": KEYS.a },
			});
			expect(list.status).toBe(200);
			expect(list.headers["cache-control"]).toBeUndefined();
			const remove = await send("DELETE", "/v1/documents/not-a-uuid?tenant_id=tenant-a", {
				origin: null,
				headers: { "x-api-key": KEYS.a },
			});
			expect(remove.status).toBe(400);
			const health = await send("GET", "/health", { origin: null });
			expect(health.status).toBe(200);
			expect(health.headers["cache-control"]).toBeUndefined();
		}
	});

	it("forbids caching every answer of the panel, the successful ones included", async () => {
		const { login, get, send, tokenOf } = await start();
		const inOk = await login();
		const cookie = `${COOKIE}=${tokenOf(inOk)}`;
		const answers = [
			inOk,
			await login({}, "wrong"),
			await get(cookie),
			await get(),
			await send("DELETE", "/admin/api/session", { cookie }),
		];
		expect(answers.map((a) => a.status)).toEqual([204, 401, 204, 401, 204]);
		for (const answer of answers) expect(answer.headers["cache-control"]).toBe("no-store");
	});

	it("authorizes a tenant only for a request marked with an admin session", () => {
		const request = (adminSession: unknown) =>
			({ adminSession, tenantGrant: "*" }) as unknown as FastifyRequest;
		expect(authorizeAdminTenant(request(true), "tenant-a")).toBe("tenant-a");
		for (const value of [false, undefined, null, "true", 1]) {
			expect(() => authorizeAdminTenant(request(value), "tenant-a")).toThrow(
				"Sign in to the admin panel.",
			);
		}
	});

	it.each([
		["the key as the whole body", ADMIN_KEY, "application/json"],
		["the key unquoted", `{"key":${ADMIN_KEY}}`, "application/json"],
		["the JSON cut short", `{"key":"${ADMIN_KEY}`, "application/json"],
		["a trailing comma", `{"key":"${ADMIN_KEY}",}`, "application/json"],
		["a form body", `key=${ADMIN_KEY}`, "application/x-www-form-urlencoded"],
		["a text body", ADMIN_KEY, "text/plain"],
		// Not covered here: the key sent as a field NAME is echoed by the strict-object message.
		["an extra field", `{"key":"x","other":"${ADMIN_KEY}"}`, "application/json"],
		["a body over the limit", `{"key":"${ADMIN_KEY}"}`.padEnd(5000, " "), "application/json"],
		["the key as content type", "{}", ADMIN_KEY],
	])("does not echo the key or log it: %s", async (_name, body, type) => {
		let logs = "";
		vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
			logs += String(chunk);
			return true;
		});
		const { send } = await start({ ...adminOn, LOG_LEVEL: "trace" });
		const answer = await send("POST", "/admin/api/session", {
			body,
			headers: { "content-type": type },
		});
		await vi.waitFor(() => expect(logs).toContain("request completed"));
		vi.restoreAllMocks();

		expect(answer.status).toBeGreaterThanOrEqual(400);
		expect(answer.status).toBeLessThan(500);
		for (let at = 0; at + 8 <= ADMIN_KEY.length; at++) {
			expect(logs).not.toContain(ADMIN_KEY.slice(at, at + 8));
			expect(answer.body).not.toContain(ADMIN_KEY.slice(at, at + 8));
		}
	});

	it.each<[string, string | undefined, string]>([
		["missing", undefined, "is required"],
		["empty", "", "is required"],
		["short", "fake-admin-short-000000", "at least 24"],
		["an API key", "fake-api-key-long-enough-0009", "must differ"],
	])("does not boot the server when ADMIN_KEY is %s", (_name, key, reason) => {
		// The real entry point, with no .env file: it stops before reaching Qdrant.
		const result = spawnSync(process.execPath, ["--import", "tsx", "src/server.ts"], {
			cwd: ROOT,
			env: {
				PATH: process.env.PATH,
				...env,
				API_KEYS: `${KEYS.a}:tenant-a,fake-api-key-long-enough-0009:*`,
				ENABLE_ADMIN: "true",
				...(key === undefined ? {} : { ADMIN_KEY: key }),
			},
			encoding: "utf8",
			timeout: 15_000,
		});
		expect(result.status).toBe(1);
		expect(result.stderr).toContain("ADMIN_KEY");
		expect(result.stderr).toContain(reason);
		if (key) expect(`${result.stdout}${result.stderr}`).not.toContain(key);
	});
});
