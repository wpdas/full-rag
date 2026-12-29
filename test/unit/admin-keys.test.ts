import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { hashKey, KeyStore } from "../../src/services/key-store.js";
import type { VectorStore } from "../../src/services/vector-store.js";
import { FakeEmbeddingProvider } from "../helpers/fixtures.js";

const ENV_KEY_ONE = "env-key-one-000000000001";
const ENV_KEY_TWO = "env-key-two-000000000002";
const ADMIN_KEY = "admin-panel-key-0123456789abcdef";
const HOST = "admin.test";
const env = {
	// Two entries on purpose: the panel names them by their position, as `fullrag keys list` does.
	API_KEYS: `${ENV_KEY_ONE}:tenant-env-a|tenant-env-b,${ENV_KEY_TWO}:*:read`,
	EMBEDDING_BASE_URL: "http://unused.test",
	LOG_LEVEL: "silent",
	ENABLE_ADMIN: "true",
	ADMIN_KEY,
	// Distinct from the defaults, so the limits route proves it reads the configuration.
	MAX_UPLOAD_MB: "7",
	RATE_LIMIT_PER_MINUTE: "42",
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let dir: string;
const file = () => join(dir, "keys.json");

const apps: FastifyInstance[] = [];
beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "fullrag-admin-keys-"));
});
afterEach(async () => {
	for (const app of apps.splice(0)) await app.close();
	await rm(dir, { recursive: true, force: true });
});

/** A store with the methods the routes of these tests call; the two new routes call none. */
function stubStore(): VectorStore {
	return {
		listDocuments: async () => ({ documents: [], nextCursor: null }),
		search: async () => [],
		insertChunks: async () => {},
		countDocuments: async () => 0,
		isReady: async () => true,
	} as unknown as VectorStore;
}

async function build(keysStore?: KeyStore) {
	const app = await buildApp({
		config: loadConfig(env),
		store: stubStore(),
		embeddings: new FakeEmbeddingProvider(),
		...(keysStore && { keysStore }),
	});
	apps.push(app);
	return app;
}

/** Signs in and returns the session cookie, as a browser page would. */
async function login(app: FastifyInstance): Promise<string> {
	const answer = await app.inject({
		method: "POST",
		url: "/admin/api/session",
		headers: { host: HOST, origin: `http://${HOST}` },
		payload: { key: ADMIN_KEY },
	});
	expect(answer.statusCode).toBe(204);
	const setCookie = answer.headers["set-cookie"];
	const raw = Array.isArray(setCookie) ? (setCookie[0] ?? "") : (setCookie ?? "");
	const token = /full_rag_admin=([A-Za-z0-9_-]{43})/.exec(raw)?.[1];
	expect(token).toBeDefined();
	return `full_rag_admin=${token}`;
}

const get = (app: FastifyInstance, path: string, cookie?: string) =>
	app.inject({
		method: "GET",
		url: path,
		headers: { host: HOST, origin: `http://${HOST}`, ...(cookie && { cookie }) },
	});

/** Asserts that no 8 characters in a row of `secret` are in `text`. */
function expectNoPartOf(secret: string, text: string) {
	expect(secret.length).toBeGreaterThanOrEqual(8); // or the loop below proves nothing
	for (let at = 0; at + 8 <= secret.length; at++) {
		expect(text, `${secret.slice(at, at + 8)}`).not.toContain(secret.slice(at, at + 8));
	}
}

describe("GET /admin/api/keys", () => {
	it("lists the env entries by their position and the stored keys, with no key or hash", async () => {
		const store = new KeyStore(file());
		const [index] = await store.create([
			{ name: "app-index", tenants: ["tenant-a"], access: "write" },
		]);
		const [search] = await store.create([
			{ name: "app-search", tenants: ["tenant-b"], access: "read" },
		]);
		if (index === undefined || search === undefined) throw new Error("the two keys were created");
		// One of the two is rotating: the new value exists, the old one still works.
		const rotated = await store.rotate("app-index");
		const app = await build(new KeyStore(file()));
		const cookie = await login(app);

		const response = await get(app, "/admin/api/keys", cookie);
		expect(response.statusCode).toBe(200);
		// No key, hash or part of them is in the body: the list below is there and not empty, so
		// the absence is proved against a real answer. First, so a leak names itself.
		const body = response.body;
		expectNoPartOf(ENV_KEY_ONE, body);
		expectNoPartOf(ENV_KEY_TWO, body);
		expectNoPartOf(index.key, body);
		expectNoPartOf(search.key, body);
		expectNoPartOf(rotated.key, body);
		for (const secret of [index.key, search.key, rotated.key]) {
			const hash = hashKey(secret);
			expect(body).not.toContain(hash);
			for (let at = 0; at + 16 <= hash.length; at++) {
				expect(body).not.toContain(hash.slice(at, at + 16));
			}
		}
		// The dates come from the store, the one place that writes them.
		const records = await store.list();
		const createdAt = (name: string) => records.find((record) => record.name === name)?.created_at;
		expect(response.json().keys).toEqual([
			{
				name: ".env entry 1",
				tenants: ["tenant-env-a", "tenant-env-b"],
				access: "write",
				origin: "env",
				rotating: false,
				created_at: null,
			},
			{
				name: ".env entry 2",
				tenants: "*",
				access: "read",
				origin: "env",
				rotating: false,
				created_at: null,
			},
			{
				name: "app-index",
				tenants: ["tenant-a"],
				access: "write",
				origin: "file",
				rotating: true,
				created_at: createdAt("app-index"),
			},
			{
				name: "app-search",
				tenants: ["tenant-b"],
				access: "read",
				origin: "file",
				rotating: false,
				created_at: createdAt("app-search"),
			},
		]);
	});

	it("shows a key created after the start without a restart", async () => {
		const other = new KeyStore(file());
		const app = await build(new KeyStore(file()));
		const cookie = await login(app);
		const names = async (): Promise<string[]> => {
			const response = await get(app, "/admin/api/keys", cookie);
			expect(response.statusCode).toBe(200);
			return response.json().keys.map((key: { name: string }) => key.name);
		};
		// The env entries are there, and no stored key yet.
		expect(await names()).toEqual([".env entry 1", ".env entry 2"]);
		// A key created by another instance on the same file shows within two seconds.
		await other.create([{ name: "late-key", tenants: ["tenant-late"], access: "read" }]);
		const started = Date.now();
		let listed: string[] = [];
		for (;;) {
			listed = await names();
			if (listed.includes("late-key") || Date.now() - started >= 2_000) break;
			await sleep(100);
		}
		expect(listed).toContain("late-key");
	}, 30_000);

	it("refuses without a session, and an x-api-key of /v1 opens nothing", async () => {
		const app = await build();
		for (const path of ["/admin/api/keys", "/admin/api/limits"]) {
			const where = `${path} without a session`;
			const anonymous = await get(app, path);
			expect(anonymous.statusCode, where).toBe(401);
			expect(anonymous.json(), where).toEqual({
				error: { code: "unauthorized", message: "Sign in to the admin panel." },
			});
			// The key of /v1 is not a session: the panel never opens for it.
			const withKey = await app.inject({
				method: "GET",
				url: path,
				headers: { host: HOST, "x-api-key": ENV_KEY_ONE },
			});
			expect(withKey.statusCode, `${path} with an API key`).toBe(401);
			expect(withKey.json(), `${path} with an API key`).toEqual({
				error: { code: "unauthorized", message: "Sign in to the admin panel." },
			});
		}
	});

	it("answers with cache-control no-store, as the other panel routes", async () => {
		const app = await build();
		const cookie = await login(app);
		const keys = await get(app, "/admin/api/keys", cookie);
		expect(keys.statusCode).toBe(200);
		expect(keys.headers["cache-control"]).toBe("no-store");
		const limits = await get(app, "/admin/api/limits", cookie);
		expect(limits.statusCode).toBe(200);
		expect(limits.headers["cache-control"]).toBe("no-store");
		// The refusal is not cached either.
		const refused = await get(app, "/admin/api/keys");
		expect(refused.statusCode).toBe(401);
		expect(refused.headers["cache-control"]).toBe("no-store");
	});
});

describe("GET /admin/api/limits", () => {
	it("names the two limits of the running configuration, and nothing else of it", async () => {
		const app = await build();
		const cookie = await login(app);
		const response = await get(app, "/admin/api/limits", cookie);
		expect(response.statusCode).toBe(200);
		// The values of the configuration above, not the defaults (20 and 300).
		expect(response.json()).toEqual({ max_upload_mb: 7, rate_limit_per_minute: 42 });
		expect(Object.keys(response.json()).sort()).toEqual(["max_upload_mb", "rate_limit_per_minute"]);
		// Nothing else of the configuration is in the body.
		expect(response.body).not.toContain(ADMIN_KEY);
		expect(response.body).not.toContain(ENV_KEY_ONE);
	});
});
