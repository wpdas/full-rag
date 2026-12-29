import { chmod, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { runCli } from "../../src/cli/run.js";
import { loadConfig } from "../../src/config.js";
import type { KeyStore } from "../../src/services/key-store.js";
import type { VectorStore } from "../../src/services/vector-store.js";
import { cleanHarness, type Harness, harness } from "../helpers/cli-harness.js";
import { FakeEmbeddingProvider } from "../helpers/fixtures.js";

// QA of task #26, as the operator who has two keys and one "*" in API_KEYS.

const SEARCH = "Kq7Zr1mWx4Vb9Tn2-search";
const INDEX = "Hs3Jd8Lp5Qc0Yf6Ua-index";
const STAR = "Nw2Ec7Rt4Gy9Bu1Io-star0";
const KEYS = [SEARCH, INDEX, STAR];
const API_KEYS = `${SEARCH}:shop|blog:read,${INDEX}:shop,${STAR}:*`;
// Enter, Enter, the list of the "*" entry, Enter, yes.
const ANSWERS = ["", "", "shop,blog", "", "y"];

let h: Harness | undefined;
const apps: FastifyInstance[] = [];
afterEach(async () => {
	for (const app of apps.splice(0)) await app.close();
	if (h !== undefined) await cleanHarness(h);
	h = undefined;
});

const stubStore = () =>
	({
		listDocuments: async () => ({ documents: [], nextCursor: null }),
		search: async () => [],
		insertChunks: async () => {},
		countDocuments: async () => 0,
		isReady: async () => true,
	}) as unknown as VectorStore;

async function build(apiKeys: string | undefined, keysStore: KeyStore) {
	const config = loadConfig({
		EMBEDDING_BASE_URL: "http://unused.test",
		LOG_LEVEL: "silent",
		...(apiKeys !== undefined && { API_KEYS: apiKeys }),
	});
	const app = await buildApp({
		config,
		store: stubStore(),
		embeddings: new FakeEmbeddingProvider(),
		keysStore,
	});
	apps.push(app);
	return app;
}

/** What each key gets on each tenant: a listing (read) and a write. */
async function accessMatrix(app: FastifyInstance) {
	const matrix: Record<string, number> = {};
	for (const [index, key] of KEYS.entries()) {
		for (const tenant of ["shop", "blog", "other"]) {
			const headers = { "x-api-key": key };
			const read = await app.inject({
				method: "GET",
				url: `/v1/documents?tenant_id=${tenant}`,
				headers,
			});
			const write = await app.inject({
				method: "POST",
				url: "/v1/documents",
				headers,
				payload: { tenant_id: tenant, content: "some content" },
			});
			matrix[`key${index} ${tenant} read`] = read.statusCode;
			matrix[`key${index} ${tenant} write`] = write.statusCode;
		}
	}
	return matrix;
}

async function setup(options: Parameters<typeof harness>[0] = {}) {
	h = await harness({ interactive: true, env: { API_KEYS }, lines: [...ANSWERS], ...options });
	return h;
}

/** No 8 characters in a row of any key are in `text`. */
function expectNoKey(text: string) {
	for (const key of KEYS) {
		for (let at = 0; at + 8 <= key.length; at++) {
			expect(text).not.toContain(key.slice(at, at + 8));
		}
	}
}

const fileText = (dir: string) => readFile(join(dir, "keys.json"), "utf8");

describe("the same applications, before and after", () => {
	it("gives each key the same answers without API_KEYS; only the '*' one is narrowed to its list", async () => {
		const { deps, store } = await setup();
		const before = await accessMatrix(await build(API_KEYS, store));

		expect(await runCli(["keys", "migrate"], deps)).toBe(0);
		const after = await accessMatrix(await build(undefined, store));

		// The "*" key is the third: it loses the tenant left out of the list, nothing else.
		expect(before["key2 other read"]).toBe(200);
		expect(before["key2 other write"]).toBe(201);
		expect(after).toEqual({ ...before, "key2 other read": 403, "key2 other write": 403 });
		// The matrix is not trivially equal: it holds a yes and each kind of no.
		expect(after["key0 blog read"]).toBe(200);
		expect(after["key0 blog write"]).toBe(403);
		expect(after["key1 shop write"]).toBe(201);
		expect(after["key1 blog read"]).toBe(403);
	});

	it("narrows the '*' key at once, while it is still in API_KEYS, as the question says", async () => {
		const { deps, store, stderr } = await setup();
		expect(await runCli(["keys", "migrate"], deps)).toBe(0);
		const after = await accessMatrix(await build(API_KEYS, store));
		expect(after["key2 other read"]).toBe(403);
		expect(after["key2 shop write"]).toBe(201);
		expect(stderr()).toContain("stops working right away");
	});
});

describe("no key in any output", () => {
	it("holds for the whole run, the second run, list, tenants and the file", async () => {
		const { deps, stdout, stderr, dir } = await setup();
		expect(await runCli(["keys", "migrate"], deps)).toBe(0);
		expect(await runCli(["keys", "migrate"], deps)).toBe(0);
		expect(await runCli(["keys", "list"], deps)).toBe(0);
		expect(await runCli(["tenants", "list"], deps)).toBe(0);
		expect(stderr()).toContain("Moved 3 keys.");
		expectNoKey(stdout() + stderr() + (await fileText(dir)));
	});

	it.each([
		["a comma is missing", `${SEARCH}:shop ${INDEX}:shop`],
		["key and tenant are swapped", `shop:${STAR}`],
		["the colon is missing", `${SEARCH}`],
		["a key is repeated", `${SEARCH}:shop,${SEARCH}:blog`],
		["the access is unknown", `${SEARCH}:shop:admin`],
		["a second entry is broken", `${SEARCH}:shop,${INDEX}`],
	])("says API_KEYS is invalid without a piece of it when %s", async (_label, value) => {
		const { deps, stdout, stderr, store } = await setup({ env: { API_KEYS: value } });
		expect(await runCli(["keys", "migrate"], deps)).toBe(1);
		expect(stderr()).toContain("API_KEYS is set but invalid");
		expectNoKey(stdout() + stderr());
		expect(await store.list()).toEqual([]);
	});
});

describe("all or nothing", () => {
	/** Runs `change` when the confirmation is read, after every question was answered. */
	async function migrateWithAChangeAtTheConfirmation(change: (h: Harness) => Promise<void>) {
		const made = await setup();
		const line = made.deps.io.line;
		let asked = 0;
		made.deps.io.line = async () => {
			if (++asked === ANSWERS.length) await change(made);
			return line();
		};
		const code = await runCli(["keys", "migrate"], made.deps);
		expect(asked).toBe(ANSWERS.length);
		return { ...made, code };
	}

	it("stores none when a name is taken by another command before the confirmation", async () => {
		// "blog" is not the first tenant of any entry: the third suggested name is shop-index-2.
		const made = await migrateWithAChangeAtTheConfirmation(async ({ store }) => {
			await store.create([{ name: "shop-index-2", tenants: ["x"], access: "write" }]);
		});
		expect(made.code).toBe(1);
		expect(made.stderr()).toContain('The name "shop-index-2" is already taken.');
		expect(made.stderr()).not.toContain("Moved");
		expect((await made.store.list()).map((view) => view.name)).toEqual(["shop-index-2"]);
		expectNoKey(made.stdout() + made.stderr());
	});

	it.skipIf(process.getuid?.() === 0)("stores none when the file cannot be written", async () => {
		let dir = "";
		const made = await migrateWithAChangeAtTheConfirmation(async (current) => {
			dir = current.dir;
			await chmod(dir, 0o500);
		});
		await chmod(dir, 0o700);
		expect(made.code).toBe(1);
		expect(made.stderr()).not.toContain("Moved");
		expect(await made.store.list()).toEqual([]);
		expectNoKey(made.stdout() + made.stderr());
	});

	it("--yes stores none of the other entries when one has '*'", async () => {
		const { deps, store, stderr } = await setup({ interactive: false });
		expect(await runCli(["keys", "migrate", "--yes"], deps)).toBe(1);
		expect(stderr()).toContain(".env entry 3");
		expect(await store.list()).toEqual([]);
	});
});

describe("a second run", () => {
	it("asks nothing, reports each key and leaves the file byte for byte", async () => {
		const { deps, stderr, dir } = await setup();
		expect(await runCli(["keys", "migrate"], deps)).toBe(0);
		const first = await fileText(dir);
		const said = stderr().length;

		// No line is left to read: a question would cancel the command with code 1.
		expect(await runCli(["keys", "migrate"], deps)).toBe(0);
		const second = stderr().slice(said);
		expect(second).toContain('.env entry 1 is already stored as "shop-search".');
		expect(second).toContain('.env entry 2 is already stored as "shop-index".');
		expect(second).toContain('.env entry 3 is already stored as "shop-index-2".');
		expect(second).not.toContain("Name [");
		expect(await fileText(dir)).toBe(first);
	});

	it("asks only for the '*' entry that was skipped the first time", async () => {
		const { deps, store, stderr } = await setup({ lines: ["", "", "", "y", "shop", "", "y"] });
		expect(await runCli(["keys", "migrate"], deps)).toBe(0);
		expect((await store.list()).length).toBe(2);
		expect(await runCli(["keys", "migrate"], deps)).toBe(0);
		expect(stderr()).toContain("Moved 1 key.");
		expect((await store.list()).map((view) => view.name)).toEqual([
			"shop-search",
			"shop-index",
			"shop-index-2",
		]);
	});
});
