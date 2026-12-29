import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { hashKey, KeyStore } from "../../src/services/key-store.js";
import type { VectorStore } from "../../src/services/vector-store.js";
import { FakeEmbeddingProvider } from "../helpers/fixtures.js";

const ENV_KEY = "key-of-the-env-00000";
const ADMIN_KEY = "admin-panel-key-0123456789abcdef";
const env = {
	API_KEYS: `${ENV_KEY}:tenant-env`,
	EMBEDDING_BASE_URL: "http://unused.test",
	LOG_LEVEL: "silent",
	CHUNK_MAX_CHARS: "100",
	CHUNK_OVERLAP_CHARS: "20",
	MAX_UPLOAD_MB: "0.1",
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let dir: string;
const file = () => join(dir, "keys.json");

const apps: FastifyInstance[] = [];
beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "fullrag-stored-"));
});
afterEach(async () => {
	for (const app of apps.splice(0)) await app.close();
	await rm(dir, { recursive: true, force: true });
	vi.restoreAllMocks();
});

/** A store with the methods the routes of these tests call. */
function stubStore(): VectorStore {
	return {
		listDocuments: async () => ({ documents: [], nextCursor: null }),
		search: async () => [],
		insertChunks: async () => {},
		countDocuments: async () => 0,
		isReady: async () => true,
	} as unknown as VectorStore;
}

async function build(overrides: Record<string, string> = {}, keysStore?: KeyStore) {
	const config = loadConfig({ ...env, ...overrides });
	const app = await buildApp({
		config,
		store: stubStore(),
		embeddings: new FakeEmbeddingProvider(),
		...(keysStore && { keysStore }),
	});
	apps.push(app);
	return app;
}

const get = (app: FastifyInstance, key: string, tenant: string) =>
	app.inject({
		method: "GET",
		url: `/v1/documents?tenant_id=${tenant}`,
		headers: { "x-api-key": key },
	});

const post = (app: FastifyInstance, key: string, url: string, payload: object) =>
	app.inject({ method: "POST", url, headers: { "x-api-key": key }, payload });

/** Asks until the key gets `wanted`, or the deadline passes; true if it got it in time. */
async function until(
	app: FastifyInstance,
	key: string,
	tenant: string,
	wanted: number,
	deadlineMs: number,
): Promise<boolean> {
	const started = Date.now();
	for (;;) {
		const response = await get(app, key, tenant);
		if (response.statusCode === wanted) return true;
		if (Date.now() - started >= deadlineMs) return false;
		await sleep(100);
	}
}

/** Captures what the logger writes, so the tests can ask what the logs do or do not hold. */
function captureLogs(): () => string {
	let logs = "";
	vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
		logs += String(chunk);
		return true;
	});
	return () => logs;
}

const countOf = (text: string, needle: string) => text.split(needle).length - 1;

/** Asserts that no 8 characters in a row of `secret` are in `logs`. */
function expectNoPartOf(secret: string, logs: string) {
	expect(secret.length).toBeGreaterThanOrEqual(8); // or the loop below proves nothing
	for (let at = 0; at + 8 <= secret.length; at++) {
		expect(logs, `${secret.slice(at, at + 8)}`).not.toContain(secret.slice(at, at + 8));
	}
}

/** Signs in and returns the session cookie, as a browser page would. */
async function login(app: FastifyInstance): Promise<string> {
	const answer = await app.inject({
		method: "POST",
		url: "/admin/api/session",
		headers: { host: "admin.test", origin: "http://admin.test" },
		payload: { key: ADMIN_KEY },
	});
	expect(answer.statusCode).toBe(204);
	const setCookie = answer.headers["set-cookie"];
	const raw = Array.isArray(setCookie) ? (setCookie[0] ?? "") : (setCookie ?? "");
	const token = /full_rag_admin=([A-Za-z0-9_-]{43})/.exec(raw)?.[1];
	expect(token).toBeDefined();
	return `full_rag_admin=${token}`;
}

describe("stored keys on /v1", () => {
	it("serves a stored write key and a stored read key, with tenant isolation", async () => {
		const store = new KeyStore(file());
		const [write, read] = await store.create([
			{ name: "index", tenants: ["tenant-a"], access: "write" },
			{ name: "search", tenants: ["tenant-a", "tenant-b"], access: "read" },
		]);
		if (write === undefined || read === undefined) throw new Error("the two keys were created");
		const app = await build({}, store);

		// The write key reads and writes its tenant, and an env key still works unchanged.
		expect((await get(app, write.key, "tenant-a")).statusCode).toBe(200);
		expect(
			(await post(app, write.key, "/v1/documents", { tenant_id: "tenant-a", content: "x" }))
				.statusCode,
		).toBe(201);
		expect((await get(app, ENV_KEY, "tenant-env")).statusCode).toBe(200);

		// It cannot reach another tenant: the tenant check answers, as always.
		const listed = await get(app, write.key, "tenant-b");
		expect(listed.statusCode).toBe(403);
		expect(listed.json().error.code).toBe("tenant_forbidden");
		const found = await post(app, write.key, "/v1/retrieve", { tenant_id: "tenant-b", query: "q" });
		expect(found.statusCode).toBe(403);
		expect(found.json().error.code).toBe("tenant_forbidden");

		// The read key reads both of its tenants and cannot write to either.
		expect((await get(app, read.key, "tenant-b")).statusCode).toBe(200);
		const refusal = await post(app, read.key, "/v1/documents", {
			tenant_id: "tenant-a",
			content: "x",
		});
		expect(refusal.statusCode).toBe(403);
		expect(refusal.json().error.code).toBe("read_only_key");

		// An unknown key still gets the usual 401.
		expect((await get(app, "unknown-key-0000000", "tenant-a")).statusCode).toBe(401);
	});

	it("limits a stored key like an env key, and the two values of a rotation share the counter", async () => {
		const store = new KeyStore(file());
		const [created] = await store.create([{ name: "app", tenants: ["tenant-a"], access: "write" }]);
		if (created === undefined) throw new Error("the key was created");
		const rotated = await store.rotate("app");
		// The app is built after: the file already holds the rotation.
		const app = await build({ RATE_LIMIT_PER_MINUTE: "2" }, store);

		// The new value spends the budget...
		expect((await get(app, rotated.key, "tenant-a")).statusCode).toBe(200);
		// ...and the old one, which still works, shares the same counter.
		expect((await get(app, created.key, "tenant-a")).statusCode).toBe(200);
		expect((await get(app, rotated.key, "tenant-a")).statusCode).toBe(429);
	});

	it("counts only the env keys when the app has no key store", async () => {
		const store = new KeyStore(file());
		const [created] = await store.create([{ name: "app", tenants: ["tenant-a"], access: "write" }]);
		if (created === undefined) throw new Error("the key was created");
		const app = await build();
		expect((await get(app, created.key, "tenant-a")).statusCode).toBe(401);
		expect((await get(app, ENV_KEY, "tenant-env")).statusCode).toBe(200);
	});
});

describe("changes of the file", () => {
	it("takes creates, rotations and revocations of another instance within two seconds", async () => {
		const other = new KeyStore(file());
		const [first] = await other.create([{ name: "first", tenants: ["tenant-a"], access: "write" }]);
		if (first === undefined) throw new Error("the key was created");
		const app = await build({ RATE_LIMIT_PER_MINUTE: "0" }, new KeyStore(file()));

		// One request establishes the clock of the cache: after it, the file is checked at most
		// once per second, and the change below has to wait for one of those checks.
		expect((await get(app, first.key, "tenant-a")).statusCode).toBe(200);

		// A key created by another instance on the same file takes effect within two seconds.
		const [second] = await other.create([
			{ name: "second", tenants: ["tenant-a"], access: "write" },
		]);
		if (second === undefined) throw new Error("the key was created");
		expect(await until(app, second.key, "tenant-a", 200, 2_000)).toBe(true);

		// A rotation: both values work while it is pending. The new one first, or the old one
		// would pass before the refresh ever ran.
		const rotated = await other.rotate("first");
		expect(await until(app, rotated.key, "tenant-a", 200, 2_000)).toBe(true);
		expect(await until(app, first.key, "tenant-a", 200, 2_000)).toBe(true);

		// The rotation finished: the old value gets the usual 401, the new one stays.
		await other.finishRotation("first");
		expect(await until(app, first.key, "tenant-a", 401, 2_000)).toBe(true);
		expect(await until(app, rotated.key, "tenant-a", 200, 2_000)).toBe(true);

		// A revocation: the key stops working.
		await other.revoke("second");
		expect(await until(app, second.key, "tenant-a", 401, 2_000)).toBe(true);
	}, 30_000);

	it("stops the boot for an invalid keys file", async () => {
		await writeFile(file(), '{"version":1,"keys":[{"id":"not-a-uuid"}]}');
		const outcome = await buildApp({
			config: loadConfig(env),
			store: stubStore(),
			embeddings: new FakeEmbeddingProvider(),
			keysStore: new KeyStore(file()),
		}).then(
			() => "the app started",
			(error: Error) => error.message,
		);
		expect(outcome).toContain("keys file");
		expect(outcome).toContain(file());
	});

	it("keeps the last good keys and logs one error per change when the file becomes invalid", async () => {
		const logs = captureLogs();
		const store = new KeyStore(file());
		const [created] = await store.create([{ name: "app", tenants: ["tenant-a"], access: "write" }]);
		if (created === undefined) throw new Error("the key was created");
		const app = await build({ LOG_LEVEL: "error" }, store);

		// The key works: the cache has loaded the file.
		expect((await get(app, created.key, "tenant-a")).statusCode).toBe(200);
		await sleep(1_100);
		// The file becomes invalid.
		await writeFile(file(), '{"version":1,"keys":[{"id":"not-a-uuid"}]}');
		// The last good keys stay, and one error is logged for this change of the file.
		expect((await get(app, created.key, "tenant-a")).statusCode).toBe(200);
		expect(countOf(logs(), "keys file is invalid")).toBe(1);
		await sleep(1_100);
		// The file did not change again: no new error, and the keys still work.
		expect((await get(app, created.key, "tenant-a")).statusCode).toBe(200);
		expect(countOf(logs(), "keys file is invalid")).toBe(1);
	}, 30_000);

	it("starts, warns once and answers 401 with no key in either place", async () => {
		const logs = captureLogs();
		// The file does not exist and API_KEYS is empty: there is no key anywhere.
		const app = await build({ API_KEYS: "", LOG_LEVEL: "info" }, new KeyStore(file()));
		expect(countOf(logs(), "fullrag keys create")).toBe(1);
		// Every /v1 call gets the usual 401, and the warning is not logged again per request.
		expect((await get(app, "whatever-key-000000", "tenant-x")).statusCode).toBe(401);
		expect((await get(app, ENV_KEY, "tenant-env")).statusCode).toBe(401);
		expect(countOf(logs(), "fullrag keys create")).toBe(1);
	});

	it("warns once at the boot that API_KEYS is deprecated, with the count and the command", async () => {
		const logs = captureLogs();
		// The default env has one entry of API_KEYS: the warning is there at the boot.
		const app = await build({ LOG_LEVEL: "info" }, new KeyStore(file()));
		expect(countOf(logs(), "API_KEYS is deprecated")).toBe(1);
		expect(logs()).toContain("will be removed in a future version");
		expect(logs()).toContain("1 entry set");
		expect(logs()).toContain("fullrag keys migrate");
		// Never a key, a tenant or a name: no part of the key of the env is in the logs, and
		// the tenant of it is not either.
		expectNoPartOf(ENV_KEY, logs());
		expect(logs()).not.toContain("tenant-env");
		// The warning is not logged again per request.
		expect((await get(app, ENV_KEY, "tenant-env")).statusCode).toBe(200);
		expect(countOf(logs(), "API_KEYS is deprecated")).toBe(1);
	});

	it("warns with the number of entries, in the plural", async () => {
		const logs = captureLogs();
		await build(
			{
				API_KEYS: `${ENV_KEY}:tenant-env,key-of-the-env-00001:tenant-two`,
				LOG_LEVEL: "info",
			},
			new KeyStore(file()),
		);
		expect(logs()).toContain("2 entries set");
	});
});

describe("the keys in the logs", () => {
	it("keeps the keys and the hashes out of the logs, even at trace level", async () => {
		const logs = captureLogs();
		const store = new KeyStore(file());
		const [created] = await store.create([{ name: "app", tenants: ["tenant-a"], access: "write" }]);
		if (created === undefined) throw new Error("the key was created");
		const app = await build({ LOG_LEVEL: "trace" }, store);

		expect((await get(app, created.key, "tenant-a")).statusCode).toBe(200);
		expect((await get(app, "wrong-key-000000000", "tenant-a")).statusCode).toBe(401);
		expect(
			(await post(app, created.key, "/v1/retrieve", { tenant_id: "tenant-a", query: "q" }))
				.statusCode,
		).toBe(200);

		const text = logs();
		// The logs are there: trace level writes plenty.
		expect(text.length).toBeGreaterThan(0);
		// No 8 characters in a row of the key are in them, and no part of its hash.
		expectNoPartOf(created.key, text);
		const hash = hashKey(created.key);
		expect(text).not.toContain(hash);
		for (let at = 0; at + 16 <= hash.length; at++) {
			expect(text).not.toContain(hash.slice(at, at + 16));
		}
	});
});

describe("the tenants of the panel", () => {
	it("shows the tenant of a new stored key without a restart", async () => {
		const other = new KeyStore(file());
		await other.create([{ name: "env-side", tenants: ["tenant-env"], access: "write" }]);
		const app = await build({ ENABLE_ADMIN: "true", ADMIN_KEY }, new KeyStore(file()));
		const cookie = await login(app);

		const listed = async (): Promise<string[]> => {
			const response = await app.inject({
				method: "GET",
				url: "/admin/api/tenants",
				headers: { host: "admin.test", origin: "http://admin.test", cookie },
			});
			expect(response.statusCode).toBe(200);
			return response.json().tenants.map((tenant: { tenant_id: string }) => tenant.tenant_id);
		};
		// The tenants of the configuration and of the stored keys are there.
		expect(await listed()).toContain("tenant-env");

		// A new key with a new tenant, made by another instance: it shows within two seconds,
		// without a restart.
		await other.create([{ name: "new-app", tenants: ["tenant-new"], access: "read" }]);
		const started = Date.now();
		let names: string[] = [];
		for (;;) {
			names = await listed();
			if (names.includes("tenant-new") || Date.now() - started >= 2_000) break;
			await sleep(100);
		}
		expect(names).toContain("tenant-new");
	}, 30_000);
});
