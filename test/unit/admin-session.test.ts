import http from "node:http";
import type { AddressInfo } from "node:net";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { authorizeAdminTenant, authorizeTenant } from "../../src/middlewares/auth.js";
import type { VectorStore } from "../../src/services/vector-store.js";
import { AppError } from "../../src/utils/errors.js";
import { FakeEmbeddingProvider } from "../helpers/fixtures.js";

const KEYS = {
	a: "fake-key-aaaaaaaa-0001",
	b: "fake-key-bbbbbbbb-0002",
	star: "fake-key-ssssssss-0003",
};
const ADMIN_KEY = "fake-admin-key-zzzzzzzz-0001";
const WRONG_KEY = "not-the-admin-key-qqqqqqqq"; // no run of digits: the logs are full of them
const HOST = "admin.test";
const ORIGIN = `http://${HOST}`;
const COOKIE = "full_rag_admin";
const HOUR_MS = 60 * 60 * 1000;

const env = {
	API_KEYS: `${KEYS.a}:tenant-a,${KEYS.b}:tenant-b,${KEYS.star}:*`,
	EMBEDDING_BASE_URL: "http://unused.test",
	LOG_LEVEL: "silent",
	CHUNK_MAX_CHARS: "100",
	CHUNK_OVERLAP_CHARS: "20",
};
const adminOn = { ENABLE_ADMIN: "true", ADMIN_KEY };

/** A store with the methods the /v1 routes of these tests call. The panel routes never use it. */
function stubStore(): VectorStore {
	return {
		listDocuments: async () => ({ documents: [], nextCursor: null }),
		search: async () => [],
		isReady: async () => true,
	} as unknown as VectorStore;
}

const apps: FastifyInstance[] = [];
afterEach(async () => {
	for (const app of apps.splice(0)) await app.close();
	vi.restoreAllMocks();
	vi.useRealTimers();
});

async function build(extra: Record<string, string> = {}) {
	const config = loadConfig({ ...env, ...extra });
	const app = await buildApp({
		config,
		store: stubStore(),
		embeddings: new FakeEmbeddingProvider(),
	});
	apps.push(app);
	return app;
}

/** The headers of a request that a same-origin browser page would send. */
function headers(options: { origin?: string | null; cookie?: string; apiKey?: string } = {}) {
	const result: Record<string, string> = { host: HOST };
	const origin = options.origin === undefined ? ORIGIN : options.origin;
	if (origin !== null) result.origin = origin;
	if (options.cookie !== undefined) result.cookie = options.cookie;
	if (options.apiKey !== undefined) result["x-api-key"] = options.apiKey;
	return result;
}

const signIn = (app: FastifyInstance, key: string, origin?: string | null) =>
	app.inject({
		method: "POST",
		url: "/admin/api/session",
		headers: headers({ origin }),
		payload: { key },
	});

const session = (app: FastifyInstance, options: { cookie?: string; apiKey?: string } = {}) =>
	app.inject({ method: "GET", url: "/admin/api/session", headers: headers(options) });

const signOut = (app: FastifyInstance, cookie: string, origin?: string | null) =>
	app.inject({
		method: "DELETE",
		url: "/admin/api/session",
		headers: headers({ cookie, origin }),
	});

/** Checks the cookie of a login answer, attribute by attribute, and returns its token. */
function loginToken(statusCode: number, setCookie: unknown, secure = false): string {
	expect(statusCode).toBe(204);
	expect(typeof setCookie).toBe("string");
	const cookie = String(setCookie);
	// The name is asserted, not assumed: slicing by length alone would pass a wrong name.
	expect(cookie.startsWith(`${COOKIE}=`)).toBe(true);
	const parts = cookie.slice(`${COOKIE}=`.length).split("; ");
	const [token, ...attributes] = parts;
	// 32 random bytes in base64url: 43 characters, and nothing that could end the cookie.
	expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
	expect(attributes).toEqual([
		"Path=/admin",
		"HttpOnly",
		"SameSite=Strict",
		"Max-Age=28800",
		...(secure ? ["Secure"] : []),
	]);
	return token ?? "";
}

/** Logs in and returns the cookie to send back. */
async function logIn(app: FastifyInstance, key = ADMIN_KEY, secure = false): Promise<string> {
	const response = await signIn(app, key);
	const token = loginToken(response.statusCode, response.headers["set-cookie"], secure);
	return `${COOKIE}=${token}`;
}

describe("admin panel sessions", () => {
	it("answers 404 route_not_found on every /admin/api path while the panel is off", async () => {
		const offCases: Record<string, string>[] = [
			{}, // the default: ENABLE_ADMIN is false
			{ ENABLE_ADMIN: "false" },
			{ ENABLE_ADMIN: "false", ADMIN_KEY: "short" }, // not checked at all when off
		];
		for (const extra of offCases) {
			const app = await build(extra);
			for (const method of ["POST", "GET", "DELETE"] as const) {
				const response = await app.inject({
					method,
					url: "/admin/api/session",
					headers: headers(),
				});
				expect(response.statusCode).toBe(404);
				expect(response.json()).toEqual({
					error: {
						code: "route_not_found",
						message: `${method} /admin/api/session does not exist.`,
					},
				});
			}
		}
	});

	it("exchanges the right key for a session cookie with exactly the attributes of the spec", async () => {
		const app = await build(adminOn);
		const response = await signIn(app, ADMIN_KEY);
		expect(loginToken(response.statusCode, response.headers["set-cookie"])).toMatch(
			/^[A-Za-z0-9_-]{43}$/,
		);
	});

	it("adds Secure to the cookie only when the Origin is https", async () => {
		const app = await build(adminOn);
		const secure = await signIn(app, ADMIN_KEY, `https://${HOST}`);
		loginToken(secure.statusCode, secure.headers["set-cookie"], true);
		const plain = await signIn(app, ADMIN_KEY);
		loginToken(plain.statusCode, plain.headers["set-cookie"], false);
	});

	it("serves GET /session with the cookie of a login, and 401 without it or with a made-up one", async () => {
		const app = await build(adminOn);
		const cookie = await logIn(app);
		expect((await session(app, { cookie })).statusCode).toBe(204);
		// The panel cookie is found even when another one comes first.
		expect((await session(app, { cookie: `other=1; ${cookie}` })).statusCode).toBe(204);
		expect((await session(app)).statusCode).toBe(401);
		expect((await session(app, { cookie: `${COOKIE}=made-up-token` })).statusCode).toBe(401);
		expect((await session(app, { cookie: "other=1" })).statusCode).toBe(401);
	});

	it("forgets the session at logout: the same cookie gives 401 after it", async () => {
		const app = await build(adminOn);
		const cookie = await logIn(app);
		const out = await signOut(app, cookie);
		expect(out.statusCode).toBe(204);
		expect(out.headers["set-cookie"]).toBe(
			`${COOKIE}=; Path=/admin; HttpOnly; SameSite=Strict; Max-Age=0`,
		);
		expect((await session(app, { cookie })).statusCode).toBe(401);
	});

	it("sets no Domain attribute at login or at logout, whatever the values", async () => {
		const app = await build(adminOn);
		const loggedIn = await signIn(app, ADMIN_KEY, `https://${HOST}`);
		const token = loginToken(loggedIn.statusCode, loggedIn.headers["set-cookie"], true);
		const loggedOut = await signOut(app, `${COOKIE}=${token}`, `https://${HOST}`);
		expect(loggedOut.statusCode).toBe(204);
		// Host-only on purpose: with a Domain attribute the browser would send the session to
		// every subdomain. No spelling of it may appear, in any case.
		for (const header of [loggedIn.headers["set-cookie"], loggedOut.headers["set-cookie"]]) {
			expect(typeof header).toBe("string"); // not empty, or the check below proves nothing
			expect(String(header).toLowerCase()).not.toContain("domain");
		}
	});

	it("takes the session from any cookie of the name, and logout ends every one of them", async () => {
		const app = await build(adminOn);
		const cookie = await logIn(app);
		// A sibling subdomain plants a cookie with our name for the parent domain: the browser
		// sends both, in an order we do not control.
		const planted = `${COOKIE}=planted-by-a-sibling-subdomain`;
		expect((await session(app, { cookie: `${planted}; ${cookie}` })).statusCode).toBe(204);
		expect((await session(app, { cookie: `${cookie}; ${planted}` })).statusCode).toBe(204);
		// Only the planted one never becomes a session.
		expect((await session(app, { cookie: planted })).statusCode).toBe(401);
		// A logout with both ends the valid session too.
		expect((await signOut(app, `${planted}; ${cookie}`)).statusCode).toBe(204);
		expect((await session(app, { cookie })).statusCode).toBe(401);
		// Two real sessions sent together: the logout ends both, not only the first.
		const second = await logIn(app);
		const third = await logIn(app);
		expect(third).not.toBe(second);
		expect((await signOut(app, `${second}; ${third}`)).statusCode).toBe(204);
		expect((await session(app, { cookie: second })).statusCode).toBe(401);
		expect((await session(app, { cookie: third })).statusCode).toBe(401);
	});

	it("expires the session 8 hours after the login, fixed and not extended by use", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const app = await build(adminOn);
		const cookie = await logIn(app);
		vi.advanceTimersByTime(7 * HOUR_MS + 59 * 60 * 1000); // 7 h 59 min
		expect((await session(app, { cookie })).statusCode).toBe(204);
		vi.advanceTimersByTime(60 * 1000); // the use above did not extend it
		expect((await session(app, { cookie })).statusCode).toBe(401);
	});

	it("refuses every API key, the `*` one included, as a login key", async () => {
		const app = await build(adminOn);
		for (const key of [KEYS.a, KEYS.b, KEYS.star, "*"]) {
			const response = await signIn(app, key);
			expect(response.statusCode).toBe(401);
			expect(response.json()).toEqual({
				error: { code: "unauthorized", message: "The admin key is not valid." },
			});
		}
	});

	it("refuses an API key as x-api-key on the panel routes", async () => {
		const app = await build(adminOn);
		for (const key of [KEYS.a, KEYS.star, "*"]) {
			expect((await session(app, { apiKey: key })).statusCode).toBe(401);
		}
	});

	it("gives an admin cookie no access to /v1", async () => {
		const app = await build(adminOn);
		const cookie = await logIn(app);
		expect(
			(
				await app.inject({
					method: "GET",
					url: "/v1/documents?tenant_id=tenant-a",
					headers: { cookie },
				})
			).statusCode,
		).toBe(401);
		// The cookie changes nothing about the grant of an API key either.
		expect(
			(
				await app.inject({
					method: "GET",
					url: "/v1/documents?tenant_id=tenant-a",
					headers: { cookie, "x-api-key": KEYS.b },
				})
			).statusCode,
		).toBe(403);
	});

	it("refuses a state-changing request from another origin and changes nothing", async () => {
		const app = await build(adminOn);
		const foreign: (string | null)[] = [
			null, // no Origin at all
			"http://evil.test", // another host
			`http://${HOST}:9999`, // another port
			"null", // a browser sends this for opaque origins
			"not-a-url",
		];
		for (const origin of foreign) {
			const post = await signIn(app, ADMIN_KEY, origin);
			expect(post.statusCode).toBe(403);
			expect(post.json()).toEqual({
				error: {
					code: "origin_not_allowed",
					message: "Only requests from the same origin as the service are allowed.",
				},
			});
			expect(post.headers["set-cookie"]).toBeUndefined(); // no session was created
		}
		const cookie = await logIn(app);
		for (const origin of foreign) {
			expect((await signOut(app, cookie, origin)).statusCode).toBe(403);
		}
		expect((await session(app, { cookie })).statusCode).toBe(204); // the session is still there
	});

	it("refuses the Origin of a sibling subdomain or of the parent domain, session kept", async () => {
		const app = await build(adminOn);
		// The panel runs on a subdomain of example.com, next to other apps on the same domain.
		const host = "panel.example.com";
		const loggedIn = await app.inject({
			method: "POST",
			url: "/admin/api/session",
			headers: { host, origin: `http://${host}` },
			payload: { key: ADMIN_KEY },
		});
		const cookie = `${COOKIE}=${loginToken(loggedIn.statusCode, loggedIn.headers["set-cookie"])}`;
		// SameSite does not stop a sibling page: subdomains of one domain are the same site.
		// The Origin check is what refuses them, even with a valid cookie.
		for (const origin of ["http://other.example.com", "http://example.com"]) {
			const refused = await app.inject({
				method: "DELETE",
				url: "/admin/api/session",
				headers: { host, origin, cookie },
			});
			expect(refused.statusCode, origin).toBe(403);
		}
		// The session is still alive for the panel's own host.
		const alive = await app.inject({
			method: "GET",
			url: "/admin/api/session",
			headers: { host, cookie },
		});
		expect(alive.statusCode).toBe(204);
	});

	it("refuses a state-changing request whose sec-fetch-site is not same-origin", async () => {
		const app = await build(adminOn);
		const post = (secFetchSite?: string) =>
			app.inject({
				method: "POST",
				url: "/admin/api/session",
				headers: {
					...headers(),
					...(secFetchSite === undefined ? {} : { "sec-fetch-site": secFetchSite }),
				},
				payload: { key: ADMIN_KEY },
			});
		// Absence stays allowed: browsers do not send it over plain http.
		expect((await post()).statusCode).toBe(204);
		// A true same-origin request is allowed.
		expect((await post("same-origin")).statusCode).toBe(204);
		// Anything else is refused, and no session is created.
		for (const site of ["same-site", "cross-site"]) {
			const answer = await post(site);
			expect(answer.statusCode).toBe(403);
			expect(answer.headers["set-cookie"]).toBeUndefined();
		}
	});

	it("answers the panel with cache-control no-store on a 204, a 401 and a 403", async () => {
		const app = await build(adminOn);
		const ok = await signIn(app, ADMIN_KEY); // 204
		expect(ok.statusCode).toBe(204);
		expect(ok.headers["cache-control"]).toBe("no-store");
		const unauthorised = await session(app); // 401, no cookie
		expect(unauthorised.statusCode).toBe(401);
		expect(unauthorised.headers["cache-control"]).toBe("no-store");
		const forbidden = await signIn(app, ADMIN_KEY, "http://evil.test"); // 403, foreign origin
		expect(forbidden.statusCode).toBe(403);
		expect(forbidden.headers["cache-control"]).toBe("no-store");
	});

	it("answers 429 with retry-after after 10 wrong keys, even with the right one", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const app = await build(adminOn);
		for (let i = 0; i < 10; i++) {
			expect((await signIn(app, WRONG_KEY)).statusCode).toBe(401);
		}
		const blocked = await signIn(app, ADMIN_KEY); // the right key: the window is still closed
		expect(blocked.statusCode).toBe(429);
		expect(blocked.headers["retry-after"]).toBe("60");
		expect(blocked.json()).toEqual({
			error: {
				code: "rate_limited",
				message: "Too many login attempts. Try again in 60 seconds.",
			},
		});
		vi.advanceTimersByTime(30_000);
		expect((await signIn(app, ADMIN_KEY)).headers["retry-after"]).toBe("30");
		vi.advanceTimersByTime(29_999);
		expect((await signIn(app, ADMIN_KEY)).statusCode).toBe(429); // 59 s 999 ms: still refused
		vi.advanceTimersByTime(1);
		expect((await signIn(app, ADMIN_KEY)).statusCode).toBe(204); // the window passed: served
	});

	it("does not count successful logins as failures", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const app = await build(adminOn);
		expect((await signIn(app, ADMIN_KEY)).statusCode).toBe(204);
		expect((await signIn(app, ADMIN_KEY)).statusCode).toBe(204);
		// Had the two successes counted, the 9th wrong key would already be blocked.
		for (let i = 0; i < 10; i++) {
			expect((await signIn(app, WRONG_KEY)).statusCode).toBe(401);
		}
		expect((await signIn(app, ADMIN_KEY)).statusCode).toBe(429);
	});

	it("does not end existing sessions when logins fail", async () => {
		const app = await build(adminOn);
		const cookie = await logIn(app);
		for (let i = 0; i < 10; i++) {
			expect((await signIn(app, WRONG_KEY)).statusCode).toBe(401);
		}
		expect((await session(app, { cookie })).statusCode).toBe(204);
	});

	it("validates the login body strictly", async () => {
		const app = await build(adminOn);
		const post = (payload: object) =>
			app.inject({
				method: "POST",
				url: "/admin/api/session",
				headers: headers(),
				payload,
			});
		expect((await post({ key: "k".repeat(500) })).statusCode).toBe(401); // the limit includes 500
		expect((await post({ key: "k".repeat(501) })).statusCode).toBe(400);
		expect((await post({})).statusCode).toBe(400);
		expect((await post({ key: "k", extra: "x" })).statusCode).toBe(400);
	});

	it("leaves /v1 untouched with the panel on and off", async () => {
		for (const extra of [{}, adminOn]) {
			const app = await build(extra);
			const list = (key?: string) =>
				app.inject({
					method: "GET",
					url: "/v1/documents?tenant_id=tenant-a",
					headers: key === undefined ? {} : { "x-api-key": key },
				});
			expect((await list(KEYS.a)).statusCode).toBe(200);
			expect((await list(KEYS.star)).statusCode).toBe(200); // the `*` key reaches every tenant
			expect((await list()).statusCode).toBe(401);
			expect((await list("unknown-key-xxxxxxxxxxxxxxxx")).statusCode).toBe(401);
			expect(
				(
					await app.inject({
						method: "POST",
						url: "/v1/retrieve",
						headers: { "x-api-key": KEYS.a },
						payload: { tenant_id: "tenant-a", query: "anything" },
					})
				).statusCode,
			).toBe(200);
			expect((await app.inject({ method: "GET", url: "/health" })).statusCode).toBe(200);
		}
	});

	it("keeps the panel routes out of the OpenAPI document", async () => {
		const app = await build(adminOn);
		const openapi = (await app.inject({ method: "GET", url: "/docs/json" })).json();
		expect(Object.keys(openapi.paths).some((path) => path.startsWith("/admin/"))).toBe(false);
		// Show the document is not empty, or the check above would pass on nothing.
		expect(Object.keys(openapi.paths).length).toBeGreaterThan(0);
	});

	it("writes no key, token or part of one to the trace logs or the error bodies", async () => {
		let logs = "";
		vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
			logs += String(chunk);
			return true;
		});
		const app = await build({ ...adminOn, LOG_LEVEL: "trace" });
		await app.listen({ host: "127.0.0.1", port: 0 });
		const { port } = app.server.address() as AddressInfo;

		interface Answer {
			status: number;
			headers: string;
			body: string;
		}
		const statuses: number[] = [];
		const errorBodies: string[] = [];
		const track = async (answer: Promise<Answer>): Promise<Answer> => {
			const result = await answer;
			statuses.push(result.status);
			if (result.status >= 400) errorBodies.push(`${result.headers}\n${result.body}`);
			return result;
		};
		const send = (
			method: string,
			path: string,
			options: { body?: unknown; cookie?: string; origin?: string } = {},
		): Promise<Answer> =>
			new Promise((resolve, reject) => {
				const requestHeaders: Record<string, string> = {
					origin: options.origin ?? `http://127.0.0.1:${port}`,
				};
				if (options.cookie !== undefined) requestHeaders.cookie = options.cookie;
				if (options.body !== undefined) {
					requestHeaders["content-type"] = "application/json";
				}
				const request = http.request(
					{ host: "127.0.0.1", port, method, path, headers: requestHeaders },
					(response) => {
						let body = "";
						response.setEncoding("utf8");
						response.on("data", (chunk: string) => {
							body += chunk;
						});
						response.on("end", () =>
							resolve({
								status: response.statusCode ?? 0,
								headers: JSON.stringify(response.headers),
								body,
							}),
						);
					},
				);
				request.on("error", reject);
				if (options.body !== undefined) request.write(JSON.stringify(options.body));
				request.end();
			});

		const login = { body: { key: ADMIN_KEY } };
		const wrong = { body: { key: WRONG_KEY } };
		await track(send("POST", "/admin/api/session", wrong)); // failure 1
		await track(send("POST", "/admin/api/session", { body: { key: KEYS.a } })); // failure 2
		await track(send("POST", "/admin/api/session", { ...login, origin: "http://evil.test" })); // 403: the key never reaches the login
		await track(send("GET", "/admin/api/session"));
		const good = await track(send("POST", "/admin/api/session", login));
		const token = /full_rag_admin=([A-Za-z0-9_-]{43})/.exec(good.headers)?.[1] ?? "";
		expect(token).toHaveLength(43);
		const cookie = `${COOKIE}=${token}`;
		await track(send("GET", "/admin/api/session", { cookie }));
		await track(send("DELETE", "/admin/api/session", { cookie }));
		for (let i = 0; i < 8; i++) await track(send("POST", "/admin/api/session", wrong)); // 3..10
		await track(send("POST", "/admin/api/session", login)); // the window is closed
		await track(send("GET", "/v1/documents?tenant_id=tenant-a"));
		// The log line of the last answer is written after the response is sent.
		await vi.waitFor(() => expect(logs.match(/request completed/g)).toHaveLength(17));
		vi.restoreAllMocks();

		expect(statuses).toEqual([
			401, 401, 403, 401, 204, 204, 204, 401, 401, 401, 401, 401, 401, 401, 401, 429, 401,
		]);
		// Show the output is not empty before asking what it does not contain.
		expect(logs).toContain('"statusCode":401');
		expect(logs).toContain('"statusCode":403');
		expect(logs).toContain('"statusCode":429');
		const secrets = [ADMIN_KEY, KEYS.a, KEYS.b, KEYS.star, WRONG_KEY, token];
		for (const secret of secrets) {
			// Any 8 characters in a row of the secret.
			for (let start = 0; start + 8 <= secret.length; start++) {
				const part = secret.slice(start, start + 8);
				expect(logs).not.toContain(part);
				for (const body of errorBodies) expect(body).not.toContain(part);
			}
		}
	});
});

describe("tenant authorization", () => {
	const asRequest = (adminSession: unknown) =>
		({ adminSession, tenantGrant: null }) as unknown as FastifyRequest;

	it("authorizeAdminTenant admits only a request marked with an admin session", () => {
		expect(authorizeAdminTenant(asRequest(true), "tenant-a")).toBe("tenant-a");
		for (const value of [false, undefined, null, "true", 1]) {
			let thrown: unknown;
			try {
				authorizeAdminTenant(asRequest(value), "tenant-a");
			} catch (error) {
				thrown = error;
			}
			expect(thrown).toBeInstanceOf(AppError);
			expect((thrown as AppError).statusCode).toBe(401);
		}
	});

	it("authorizeTenant still refuses a request that has only an admin session", () => {
		let thrown: unknown;
		try {
			authorizeTenant(asRequest(true), "tenant-a");
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBeInstanceOf(AppError);
		expect((thrown as AppError).statusCode).toBe(403);
	});
});
