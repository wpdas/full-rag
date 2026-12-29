import { createHash, randomUUID } from "node:crypto";
import {
	chmod,
	mkdtemp,
	open,
	readdir,
	readFile,
	rm,
	stat,
	unlink,
	utimes,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	hashKey,
	KeyFileCache,
	KeyStore,
	KeyStoreError,
	newKey,
} from "../../src/services/key-store.js";

// The failed-write test makes one rename fail, and the failed-lock test makes one unlink fail,
// through flags the test sets: no other test is affected, and a test that fails before the call
// cannot leak the failure. The takeover test swaps the lock in the moment between the taker
// seeing it stale and renaming it.
const state = vi.hoisted(() => ({
	failNextRename: false,
	failNextUnlink: false,
	swapStaleLock: false,
	swapped: false,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...actual,
		rename: vi.fn(async (...args: Parameters<typeof actual.rename>) => {
			if (state.failNextRename) {
				state.failNextRename = false;
				throw new Error("no space left on device");
			}
			if (state.swapStaleLock && String(args[0]).endsWith(".lock")) {
				state.swapStaleLock = false;
				state.swapped = true;
				await actual.writeFile(String(args[0]), "fresh-holder-token");
			}
			return actual.rename(...args);
		}),
		unlink: vi.fn(async (...args: Parameters<typeof actual.unlink>) => {
			if (state.failNextUnlink) {
				state.failNextUnlink = false;
				throw Object.assign(new Error("no such file or directory"), { code: "ENOENT" });
			}
			return actual.unlink(...args);
		}),
	};
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The error a promise rejects with; fails the test if it resolves. */
async function rejection(promise: Promise<unknown>): Promise<unknown> {
	try {
		await promise;
	} catch (error) {
		return error;
	}
	throw new Error("the call resolved, but it should have failed");
}

let dir: string;
const file = () => join(dir, "keys.json");

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "fullrag-keys-"));
});
afterEach(async () => {
	state.failNextRename = false;
	state.failNextUnlink = false;
	state.swapStaleLock = false;
	state.swapped = false;
	await rm(dir, { recursive: true, force: true });
});

describe("newKey and hashKey", () => {
	it("makes a key of frag_ plus 32 random bytes in base64url", () => {
		const key = newKey();
		// 32 bytes in base64url are 43 characters, without padding.
		expect(key).toMatch(/^frag_[A-Za-z0-9_-]{43}$/);
		expect(newKey()).not.toBe(key);
	});
	it("hashes a key with SHA-256 in hex", () => {
		expect(hashKey("abc")).toBe(createHash("sha256").update("abc").digest("hex"));
		expect(hashKey(newKey())).toMatch(/^[0-9a-f]{64}$/);
	});
});

describe("load", () => {
	it("reads a missing file as no keys", async () => {
		expect(await new KeyStore(file()).load()).toEqual([]);
	});

	it("reads back what the store wrote", async () => {
		const store = new KeyStore(file());
		const [created] = await store.create([
			{ name: "app", tenants: ["tenant-a", "tenant-b"], access: "read" },
		]);
		expect(created).toBeDefined();
		const [record] = await new KeyStore(file()).load();
		expect(record).toBeDefined();
		expect(record).toMatchObject({
			name: "app",
			hash: hashKey(created?.key ?? ""),
			tenants: ["tenant-a", "tenant-b"],
			access: "read",
		});
		expect(record?.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
		expect(Date.parse(record?.created_at ?? "")).not.toBeNaN();
	});

	/** One entry of the file, with the fields a test may override. */
	const entry = (overrides: Record<string, unknown> = {}) => ({
		id: randomUUID(),
		name: "app",
		hash: hashKey("a-key-of-tenant-a"),
		tenants: ["tenant-a"],
		access: "write",
		created_at: new Date().toISOString(),
		...overrides,
	});

	const duplicatedId = randomUUID();
	const invalid: Array<[string, unknown, string]> = [
		["another version", { version: 2, keys: [] }, "version"],
		["keys that are not a list", { version: 1, keys: {} }, "keys"],
		["an entry that is not an object", { version: 1, keys: ["app"] }, "entry 1"],
		["a missing field", { version: 1, keys: [{ ...entry(), tenants: undefined }] }, "entry 1"],
		["an extra field", { version: 1, keys: [{ ...entry(), extra: 1 }] }, "entry 1"],
		[
			"a duplicated name",
			{ version: 1, keys: [entry(), entry({ hash: hashKey("another-key") })] },
			"entry 2",
		],
		[
			"a duplicated id",
			{
				version: 1,
				keys: [
					entry({ id: duplicatedId }),
					entry({ id: duplicatedId, name: "other", hash: hashKey("another-key") }),
				],
			},
			"entry 2",
		],
		[
			"a duplicated hash",
			{ version: 1, keys: [entry(), { ...entry(), name: "other", id: randomUUID() }] },
			"entry 2",
		],
		[
			"a hash that is the previous hash of another entry",
			{
				version: 1,
				keys: [
					entry({ previous_hash: hashKey("old-key") }),
					{ ...entry(), name: "other", id: randomUUID(), hash: hashKey("old-key") },
				],
			},
			"entry 2",
		],
		["no tenants", { version: 1, keys: [entry({ tenants: [] })] }, "entry 1"],
		["the wildcard tenant", { version: 1, keys: [entry({ tenants: ["*"] })] }, "entry 1"],
		["an invalid tenant id", { version: 1, keys: [entry({ tenants: ["Bad Tenant"] })] }, "entry 1"],
		["an invalid name", { version: 1, keys: [entry({ name: "Bad Name" })] }, "entry 1"],
		["an unknown access", { version: 1, keys: [entry({ access: "banana" })] }, "entry 1"],
		["a hash that is not hex", { version: 1, keys: [entry({ hash: "zz".repeat(32) })] }, "entry 1"],
		[
			"a date that is not ISO",
			{ version: 1, keys: [entry({ created_at: "yesterday" })] },
			"entry 1",
		],
	];

	it.each(invalid)(
		"refuses %s, naming the file and the position, never a hash",
		async (_name, content, where) => {
			const text = JSON.stringify(content);
			await writeFile(file(), text);
			const error = await rejection(new KeyStore(file()).load());
			expect(error).toBeInstanceOf(KeyStoreError);
			const storeError = error as KeyStoreError;
			expect(storeError.code).toBe("invalid_file");
			expect(storeError.message).toContain(file());
			expect(storeError.message).toContain(where);
			// Never a hash: no 64-character hex run of the file is in the message.
			for (const run of text.match(/[0-9a-f]{64}/g) ?? []) {
				expect(storeError.message).not.toContain(run);
			}
		},
	);

	it("refuses a file that is not valid JSON, without showing a piece of it", async () => {
		// Truncated on purpose: the message of JSON.parse shows a piece of the file, and this
		// piece holds a hash.
		const text = `{"version":1,"keys":[{"hash":"${"a".repeat(64)}"`;
		await writeFile(file(), text);
		const error = await rejection(new KeyStore(file()).load());
		expect(error).toBeInstanceOf(KeyStoreError);
		expect((error as KeyStoreError).code).toBe("invalid_file");
		expect((error as KeyStoreError).message).toContain(file());
		expect((error as KeyStoreError).message).not.toContain("a".repeat(64));
	});

	it.skipIf(process.getuid?.() === 0)(
		"refuses a file it cannot read, as unreadable, not invalid",
		async () => {
			await writeFile(file(), "{}");
			await chmod(file(), 0o000);
			const error = await rejection(new KeyStore(file()).load());
			// A read failure is not an invalid file: the cache retries, and a revoked key stops
			// as soon as the read works again.
			expect((error as KeyStoreError).code).toBe("unreadable_file");
			expect((error as KeyStoreError).message).toContain("cannot be read");
		},
	);
});

describe("duplicates of different kinds", () => {
	/** One entry of the file, with the fields a test may override. */
	const entry = (overrides: Record<string, unknown> = {}) => ({
		id: randomUUID(),
		name: "app",
		hash: hashKey("a-key-of-tenant-a"),
		tenants: ["tenant-a"],
		access: "write",
		created_at: new Date().toISOString(),
		...overrides,
	});

	const id = randomUUID();
	const otherHash = hashKey("another-key");
	const oldHash = hashKey("some-old-key");

	// A UUID and a 64-character hex digest are valid names too (TENANT_ID_PATTERN allows
	// them), so the two kinds can collide in a file without anything being wrong.
	it("accepts a name equal to the id of another entry", async () => {
		await writeFile(
			file(),
			JSON.stringify({
				version: 1,
				keys: [entry({ name: id }), entry({ id, name: "other", hash: otherHash })],
			}),
		);
		expect(await new KeyStore(file()).load()).toHaveLength(2);
	});

	it("accepts an id equal to the name of another entry", async () => {
		await writeFile(
			file(),
			JSON.stringify({
				version: 1,
				keys: [entry({ id, name: "first" }), entry({ name: id, hash: otherHash })],
			}),
		);
		expect(await new KeyStore(file()).load()).toHaveLength(2);
	});

	it("accepts a name equal to the hash of another entry", async () => {
		await writeFile(
			file(),
			JSON.stringify({
				version: 1,
				keys: [entry({ name: otherHash }), entry({ name: "other", hash: otherHash })],
			}),
		);
		expect(await new KeyStore(file()).load()).toHaveLength(2);
	});

	it("accepts a previous hash equal to the name of another entry", async () => {
		await writeFile(
			file(),
			JSON.stringify({
				version: 1,
				keys: [entry({ previous_hash: oldHash }), entry({ name: oldHash, hash: otherHash })],
			}),
		);
		expect(await new KeyStore(file()).load()).toHaveLength(2);
	});

	it("still refuses the same previous hash twice: hashes are compared together", async () => {
		await writeFile(
			file(),
			JSON.stringify({
				version: 1,
				keys: [
					entry({ previous_hash: oldHash }),
					entry({ previous_hash: oldHash, name: "other", hash: otherHash }),
				],
			}),
		);
		const error = await rejection(new KeyStore(file()).load());
		expect((error as KeyStoreError).code).toBe("invalid_file");
		expect((error as KeyStoreError).message).toContain("entry 2");
	});
});

describe("the write gate", () => {
	it("refuses to write a file it would refuse to read, and writes nothing", async () => {
		const store = new KeyStore(file());
		const base = {
			id: randomUUID(),
			name: "app",
			hash: hashKey("a-key-of-tenant-a"),
			tenants: ["tenant-a"],
			access: "write",
			created_at: new Date().toISOString(),
		};
		// A duplicated name: `create` would refuse it before writing, but `write` does not
		// trust its callers — the store must never write a file it would refuse to read.
		const write = (
			store as unknown as {
				write(records: unknown[]): Promise<void>;
			}
		).write.bind(store);
		await expect(write([base, { ...base, id: randomUUID() }])).rejects.toThrow(/not valid/);
		await expect(readFile(file(), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
	});
});

describe("the cache of the service", () => {
	/** A log that counts the messages, so the tests can ask what the logs hold. */
	function countingLog() {
		const messages: string[] = [];
		return {
			messages,
			error: (_objects: object, message: string) => {
				messages.push(message);
			},
		};
	}

	it("reads again after a failed read, instead of treating the file as invalid", async () => {
		const store = new KeyStore(file());
		await store.create([{ name: "app", tenants: ["tenant-a"], access: "write" }]);
		const log = countingLog();
		const cache = new KeyFileCache(store, log, await store.load());
		// The operator revokes the key in the file: the stamp changes, the cache must reload.
		await new KeyStore(file()).revoke("app");
		// The read fails once, as EMFILE or EIO would.
		const load = vi.spyOn(store, "load");
		load.mockRejectedValueOnce(new KeyStoreError("unreadable_file", "read failed"));
		await cache.refresh();
		// One error, the last good keys stay, and the stamp is not processed: the file
		// changed, so the next refresh reads again.
		expect(log.messages).toHaveLength(1);
		expect(log.messages[0]).toContain("could not be read");
		expect(cache.keys.map((record) => record.name)).toEqual(["app"]);
		expect(load).toHaveBeenCalledTimes(1);
		// The read fails again: it tries again, but logs one error only, not one per request.
		await sleep(1_100);
		load.mockRejectedValueOnce(new KeyStoreError("unreadable_file", "read failed"));
		await cache.refresh();
		expect(load).toHaveBeenCalledTimes(2);
		expect(log.messages).toHaveLength(1);
		// The read works again: the revoked key is gone, without the file changing again.
		await sleep(1_100);
		load.mockRestore();
		await cache.refresh();
		expect(cache.keys).toEqual([]);
	}, 15_000);
});

describe("list", () => {
	it("lists records without the hashes", async () => {
		const store = new KeyStore(file());
		await store.create([{ name: "app", tenants: ["tenant-a"], access: "write" }]);
		const views = await store.list();
		expect(views).toHaveLength(1);
		expect(views[0]).toMatchObject({
			name: "app",
			tenants: ["tenant-a"],
			access: "write",
			rotating: false,
		});
		expect(views[0]).not.toHaveProperty("hash");
		expect(views[0]).not.toHaveProperty("previous_hash");
	});
});

describe("create", () => {
	it("creates all or none: a taken name stops the whole batch", async () => {
		const store = new KeyStore(file());
		await store.create([{ name: "taken", tenants: ["tenant-a"], access: "write" }]);
		const error = await rejection(
			store.create([
				{ name: "fresh", tenants: ["tenant-b"], access: "write" },
				{ name: "taken", tenants: ["tenant-c"], access: "read" },
			]),
		);
		expect(error).toMatchObject({ code: "name_taken" });
		expect((await new KeyStore(file()).list()).map((view) => view.name)).toEqual(["taken"]);
	});

	it("refuses a name repeated inside the batch", async () => {
		const store = new KeyStore(file());
		await expect(
			store.create([
				{ name: "same", tenants: ["tenant-a"], access: "write" },
				{ name: "same", tenants: ["tenant-b"], access: "write" },
			]),
		).rejects.toMatchObject({ code: "name_taken" });
		expect(await new KeyStore(file()).list()).toEqual([]);
	});

	it("returns the keys in clear, and the file keeps only their hashes", async () => {
		const store = new KeyStore(file());
		const created = await store.create([
			{ name: "app", tenants: ["tenant-a"], access: "write" },
			{ name: "search", tenants: ["tenant-a"], access: "read" },
		]);
		expect(created.map(({ name }) => name)).toEqual(["app", "search"]);
		const text = await readFile(file(), "utf8");
		for (const { key } of created) {
			expect(key).toMatch(/^frag_/);
			expect(text).not.toContain(key);
		}
		expect(text).toContain(hashKey(created[0]?.key ?? ""));
		expect(text).toContain(hashKey(created[1]?.key ?? ""));
	});

	it("refuses an invalid name, tenant or access before writing", async () => {
		const store = new KeyStore(file());
		await expect(
			store.create([{ name: "Bad Name", tenants: ["tenant-a"], access: "write" }]),
		).rejects.toThrow();
		await expect(store.create([{ name: "app", tenants: [], access: "write" }])).rejects.toThrow();
		await expect(
			store.create([{ name: "app", tenants: ["*"], access: "write" }]),
		).rejects.toThrow();
		expect(await new KeyStore(file()).list()).toEqual([]);
	});

	it("makes the folder of a new file", async () => {
		const nested = new KeyStore(join(dir, "deep", "keys.json"));
		await nested.create([{ name: "app", tenants: ["tenant-a"], access: "write" }]);
		expect(await nested.list()).toHaveLength(1);
	});

	it("never overwrites an invalid file", async () => {
		await writeFile(file(), "{ not json");
		const store = new KeyStore(file());
		await expect(
			store.create([{ name: "app", tenants: ["tenant-a"], access: "write" }]),
		).rejects.toMatchObject({ code: "invalid_file" });
		expect(await readFile(file(), "utf8")).toBe("{ not json");
	});
});

describe("migrateKeys", () => {
	/** The hash of a key that stays in the test, never in the file alone. */
	const keyA = "key-of-the-env-00000";
	const keyB = "another-key-of-the-env-01";
	const entry = (overrides: Record<string, unknown> = {}) => ({
		id: randomUUID(),
		name: "app",
		hash: hashKey(keyA),
		tenants: ["tenant-a"],
		access: "write",
		created_at: new Date().toISOString(),
		...overrides,
	});

	it("moves all of them in one change, with the hashes given", async () => {
		const store = new KeyStore(file());
		await store.create([{ name: "before", tenants: ["tenant-z"], access: "write" }]);
		await store.migrateKeys([
			{ name: "moved-a", hash: hashKey(keyA), tenants: ["tenant-a"], access: "write" },
			{ name: "moved-b", hash: hashKey(keyB), tenants: ["tenant-b", "tenant-c"], access: "read" },
		]);
		const records = await new KeyStore(file()).load();
		expect(records.map((record) => record.name)).toEqual(["before", "moved-a", "moved-b"]);
		const moved = records.find((record) => record.name === "moved-a");
		expect(moved?.hash).toBe(hashKey(keyA));
		expect(moved?.tenants).toEqual(["tenant-a"]);
		expect(moved?.access).toBe("write");
		// The keys themselves are nowhere: the file holds only the hashes given.
		const text = await readFile(file(), "utf8");
		expect(text).not.toContain(keyA);
		expect(text).not.toContain(keyB);
	});

	it("moves all or none: a taken name stops the whole batch", async () => {
		const store = new KeyStore(file());
		await store.create([{ name: "taken", tenants: ["tenant-a"], access: "write" }]);
		const error = await rejection(
			store.migrateKeys([
				{ name: "fresh", hash: hashKey(keyA), tenants: ["tenant-b"], access: "write" },
				{ name: "taken", hash: hashKey(keyB), tenants: ["tenant-c"], access: "read" },
			]),
		);
		expect(error).toMatchObject({ code: "name_taken" });
		// Neither of the two was stored: one change, all or none.
		expect((await new KeyStore(file()).list()).map((view) => view.name)).toEqual(["taken"]);
	});

	it("re-checks under the lock: a name stored while it waits stops it", async () => {
		const store = new KeyStore(file());
		const lock = `${file()}.lock`;
		// Another change holds the lock: the migration waits for it, as every change does.
		const handle = await open(lock, "wx");
		await handle.close();
		const pending = store.migrateKeys([
			{ name: "raced", hash: hashKey(keyA), tenants: ["tenant-a"], access: "write" },
		]);
		let settled = false;
		void pending.then(
			() => {
				settled = true;
			},
			() => {
				settled = true;
			},
		);
		await sleep(300);
		expect(settled).toBe(false);
		// While it waits, the file gains the record — as another change would have written it.
		// The migration must check against it once it takes the lock, not against what it read
		// before waiting.
		await writeFile(
			file(),
			JSON.stringify({ version: 1, keys: [entry({ name: "raced", hash: hashKey(keyB) })] }),
		);
		await unlink(lock);
		await expect(pending).rejects.toMatchObject({ code: "name_taken" });
		expect(settled).toBe(true);
	});

	it("refuses a hash already stored, as the hash or the previous hash of any record", async () => {
		const store = new KeyStore(file());
		const [created] = await store.create([{ name: "app", tenants: ["tenant-a"], access: "write" }]);
		if (created === undefined) throw new Error("the key was created");
		// The hash of the record itself.
		await expect(
			store.migrateKeys([
				{ name: "other-name", hash: hashKey(created.key), tenants: ["tenant-b"], access: "write" },
			]),
		).rejects.toMatchObject({ code: "hash_taken" });
		// The previous hash of a rotation: the old value still works, so it is stored.
		await store.rotate("app");
		const [record] = await store.load();
		const oldHash = record?.previous_hash;
		expect(oldHash).toBe(hashKey(created.key));
		const error = await rejection(
			store.migrateKeys([
				{ name: "yet-another", hash: oldHash ?? "", tenants: ["tenant-b"], access: "write" },
			]),
		);
		expect(error).toMatchObject({ code: "hash_taken" });
		expect(String(error)).not.toContain(oldHash ?? "");
		expect((await new KeyStore(file()).list()).map((view) => view.name)).toEqual(["app"]);
	});

	it("refuses a hash or a name repeated inside the batch", async () => {
		const store = new KeyStore(file());
		await expect(
			store.migrateKeys([
				{ name: "first", hash: hashKey(keyA), tenants: ["tenant-a"], access: "write" },
				{ name: "second", hash: hashKey(keyA), tenants: ["tenant-b"], access: "write" },
			]),
		).rejects.toMatchObject({ code: "hash_taken" });
		await expect(
			store.migrateKeys([
				{ name: "same", hash: hashKey(keyA), tenants: ["tenant-a"], access: "write" },
				{ name: "same", hash: hashKey(keyB), tenants: ["tenant-b"], access: "write" },
			]),
		).rejects.toMatchObject({ code: "name_taken" });
		expect(await new KeyStore(file()).list()).toEqual([]);
	});

	it("validates the entries the way create does, and never a value in the error", async () => {
		const store = new KeyStore(file());
		const badHash = "not-a-hash";
		const cases: Array<[Record<string, unknown>, RegExp]> = [
			[{ name: "Bad Name", hash: hashKey(keyA), tenants: ["tenant-a"], access: "write" }, /name/i],
			[{ name: "app", hash: hashKey(keyA), tenants: [], access: "write" }, /tenant/i],
			[{ name: "app", hash: hashKey(keyA), tenants: ["Bad Tenant"], access: "write" }, /tenant/i],
			[{ name: "app", hash: hashKey(keyA), tenants: ["*"], access: "write" }, /tenant/i],
			[{ name: "app", hash: hashKey(keyA), tenants: ["tenant-a"], access: "banana" }, /access/i],
			[{ name: "app", hash: badHash, tenants: ["tenant-a"], access: "write" }, /hash/i],
		];
		for (const [request, pattern] of cases) {
			const error = await rejection(store.migrateKeys([request as never]));
			expect(String(error)).toMatch(pattern);
			// The detail names the rule, never the value: no piece of the bad hash is in it.
			expect(String(error)).not.toContain(badHash);
		}
		expect(await new KeyStore(file()).list()).toEqual([]);
	});

	it("leaves the previous file intact when the write fails: one change, all or none", async () => {
		const store = new KeyStore(file());
		await store.create([{ name: "before", tenants: ["tenant-a"], access: "write" }]);
		const before = await readFile(file(), "utf8");
		state.failNextRename = true;
		await expect(
			store.migrateKeys([
				{ name: "moved-a", hash: hashKey(keyA), tenants: ["tenant-a"], access: "write" },
				{ name: "moved-b", hash: hashKey(keyB), tenants: ["tenant-b"], access: "write" },
			]),
		).rejects.toThrow(/no space left/);
		expect(await readFile(file(), "utf8")).toBe(before);
		expect((await store.list()).map((view) => view.name)).toEqual(["before"]);
	});

	it("never overwrites an invalid file", async () => {
		await writeFile(file(), "{ not json");
		await expect(
			new KeyStore(file()).migrateKeys([
				{ name: "moved", hash: hashKey(keyA), tenants: ["tenant-a"], access: "write" },
			]),
		).rejects.toMatchObject({ code: "invalid_file" });
		expect(await readFile(file(), "utf8")).toBe("{ not json");
	});
});

describe("the file", () => {
	it("is written with mode 0600, on every write", async () => {
		const store = new KeyStore(file());
		await store.create([{ name: "app", tenants: ["tenant-a"], access: "write" }]);
		expect((await stat(file())).mode & 0o777).toBe(0o600);
		// Every write puts the mode back: a file the operator loosened is tightened again.
		await chmod(file(), 0o644);
		expect((await stat(file())).mode & 0o777).toBe(0o644);
		await store.rotate("app");
		expect((await stat(file())).mode & 0o777).toBe(0o600);
	});
});

describe("rotate", () => {
	it("moves the old hash to previous_hash, which keeps working", async () => {
		const store = new KeyStore(file());
		const [first] = await store.create([{ name: "app", tenants: ["tenant-a"], access: "write" }]);
		const rotated = await store.rotate("app");
		expect(rotated.name).toBe("app");
		expect(rotated.key).toMatch(/^frag_/);
		const [record] = await new KeyStore(file()).load();
		expect(record).toMatchObject({
			hash: hashKey(rotated.key),
			previous_hash: hashKey(first?.key ?? ""),
		});
		expect((await store.list())[0]).toMatchObject({ name: "app", rotating: true });
	});

	it("refuses a second rotation while one is pending", async () => {
		const store = new KeyStore(file());
		await store.create([{ name: "app", tenants: ["tenant-a"], access: "write" }]);
		await store.rotate("app");
		await expect(store.rotate("app")).rejects.toMatchObject({ code: "rotation_pending" });
	});

	it("names --finish and --cancel when one is pending", async () => {
		const store = new KeyStore(file());
		await store.create([{ name: "app", tenants: ["tenant-a"], access: "write" }]);
		await store.rotate("app");
		const error = await rejection(store.rotate("app"));
		expect(error).toMatchObject({ code: "rotation_pending" });
		expect(String(error)).toContain("--finish");
		expect(String(error)).toContain("--cancel");
	});
});

describe("finishRotation", () => {
	it("drops the previous hash: the old key stops working", async () => {
		const store = new KeyStore(file());
		await store.create([{ name: "app", tenants: ["tenant-a"], access: "write" }]);
		await store.rotate("app");
		await store.finishRotation("app");
		const [record] = await new KeyStore(file()).load();
		expect(record).not.toHaveProperty("previous_hash");
		expect((await store.list())[0]).toMatchObject({ rotating: false });
	});

	it("refuses a key with no rotation pending", async () => {
		const store = new KeyStore(file());
		await store.create([{ name: "app", tenants: ["tenant-a"], access: "write" }]);
		await expect(store.finishRotation("app")).rejects.toMatchObject({ code: "not_rotating" });
	});
});

describe("cancelRotation", () => {
	it("puts the old hash back: the new value stops working, the old one goes on", async () => {
		const store = new KeyStore(file());
		const [first] = await store.create([{ name: "app", tenants: ["tenant-a"], access: "write" }]);
		await store.rotate("app");
		await store.cancelRotation("app");
		const [record] = await new KeyStore(file()).load();
		expect(record).toMatchObject({ hash: hashKey(first?.key ?? "") });
		expect(record).not.toHaveProperty("previous_hash");
		expect((await store.list())[0]).toMatchObject({ rotating: false });
	});

	it("refuses a key with no rotation pending", async () => {
		const store = new KeyStore(file());
		await store.create([{ name: "app", tenants: ["tenant-a"], access: "write" }]);
		await expect(store.cancelRotation("app")).rejects.toMatchObject({ code: "not_rotating" });
	});
});

describe("revoke", () => {
	it("removes the record and keeps the others", async () => {
		const store = new KeyStore(file());
		await store.create([
			{ name: "app", tenants: ["tenant-a"], access: "write" },
			{ name: "search", tenants: ["tenant-b"], access: "read" },
		]);
		await store.revoke("app");
		expect((await store.list()).map((view) => view.name)).toEqual(["search"]);
	});
});

describe("unknown names", () => {
	it("refuses rotate, finishRotation, cancelRotation and revoke of a name the store does not know", async () => {
		const store = new KeyStore(file());
		await expect(store.rotate("ghost")).rejects.toMatchObject({ code: "not_found" });
		await expect(store.finishRotation("ghost")).rejects.toMatchObject({ code: "not_found" });
		await expect(store.cancelRotation("ghost")).rejects.toMatchObject({ code: "not_found" });
		await expect(store.revoke("ghost")).rejects.toMatchObject({ code: "not_found" });
	});
});

describe("the lock", () => {
	it("keeps every key of concurrent creates from several instances", async () => {
		const instances = Array.from({ length: 5 }, () => new KeyStore(file()));
		const results = await Promise.all(
			instances.map((store, index) =>
				store.create([{ name: `key-${index}`, tenants: [`tenant-${index}`], access: "write" }]),
			),
		);
		// Every instance got its key back: none lost, none duplicated.
		expect(
			results
				.flat()
				.map(({ name }) => name)
				.sort(),
		).toEqual(["key-0", "key-1", "key-2", "key-3", "key-4"]);
		const records = await new KeyStore(file()).load();
		expect(records).toHaveLength(5);
		expect(new Set(records.map((record) => record.hash)).size).toBe(5);
	}, 20_000);

	it("waits for a lock held by another change", async () => {
		const lock = `${file()}.lock`;
		const handle = await open(lock, "wx");
		await handle.close();
		const store = new KeyStore(file());
		const pending = store.create([{ name: "app", tenants: ["tenant-a"], access: "write" }]);
		let done = false;
		void pending.then(() => {
			done = true;
		});
		// While the lock is held the change waits: it does not write over it.
		await sleep(300);
		expect(done).toBe(false);
		await unlink(lock);
		await pending;
		expect(done).toBe(true);
		expect(await store.list()).toHaveLength(1);
	});

	it("gives up after 5 s on a lock held the whole time", async () => {
		const lock = `${file()}.lock`;
		const handle = await open(lock, "wx");
		await handle.close();
		const store = new KeyStore(file());
		const started = Date.now();
		const error = await rejection(
			store.create([{ name: "app", tenants: ["tenant-a"], access: "write" }]),
		);
		expect(error).toMatchObject({ code: "locked" });
		expect(Date.now() - started).toBeGreaterThanOrEqual(4_500);
	}, 20_000);

	it("takes over a lock older than 30 s at once", async () => {
		const lock = `${file()}.lock`;
		const handle = await open(lock, "wx");
		await handle.close();
		const past = new Date(Date.now() - 31_000);
		await utimes(lock, past, past);
		const store = new KeyStore(file());
		await store.create([{ name: "app", tenants: ["tenant-a"], access: "write" }]);
		expect(await store.list()).toHaveLength(1);
	}, 15_000);

	it("waits for a lock younger than 30 s, and takes it over when it turns stale", async () => {
		const lock = `${file()}.lock`;
		const handle = await open(lock, "wx");
		await handle.close();
		const young = new Date(Date.now() - 29_000);
		await utimes(lock, young, young);
		const store = new KeyStore(file());
		const started = Date.now();
		await store.create([{ name: "app", tenants: ["tenant-a"], access: "write" }]);
		// It succeeded: the young lock was waited for, and taken over once it turned stale.
		expect(Date.now() - started).toBeGreaterThanOrEqual(500);
		expect(await store.list()).toHaveLength(1);
	}, 15_000);

	it("keeps the result when removing the lock fails", async () => {
		const store = new KeyStore(file());
		// The lock is gone before the change can remove it, taken over as stale: the unlink
		// fails with ENOENT. The change was saved, so the caller must get the new key, which
		// is shown only once.
		state.failNextUnlink = true;
		const created = await store.create([{ name: "app", tenants: ["tenant-a"], access: "write" }]);
		expect(created[0]?.key).toMatch(/^frag_/);
		expect((await store.list()).map((view) => view.name)).toEqual(["app"]);
	});

	it("keeps the error of the action when removing the lock fails too", async () => {
		const store = new KeyStore(file());
		state.failNextUnlink = true;
		const error = await rejection(store.revoke("ghost"));
		expect(error).toMatchObject({ code: "not_found" });
	});
});

describe("the lock token", () => {
	it("holds a random token, different on every change", async () => {
		const store = new KeyStore(file());
		const lock = `${file()}.lock`;
		const seen: string[] = [];
		// The token is read while the change holds the lock: the load peeks at it.
		const realLoad = store.load.bind(store);
		store.load = async () => {
			seen.push(await readFile(lock, "utf8"));
			return realLoad();
		};
		await store.create([{ name: "one", tenants: ["tenant-a"], access: "write" }]);
		await store.create([{ name: "two", tenants: ["tenant-b"], access: "write" }]);
		expect(seen).toHaveLength(2);
		for (const token of seen) expect(token.trim()).toMatch(/^[0-9a-f]{16}$/);
		expect(seen[0]).not.toBe(seen[1]);
	});

	it("keeps the file and the lock of the taker when the lock was taken over during the change", async () => {
		const store = new KeyStore(file());
		await store.create([{ name: "one", tenants: ["tenant-a"], access: "write" }]);
		const before = await readFile(file(), "utf8");
		const lock = `${file()}.lock`;
		// The change holds the lock: while it runs, someone takes it over and writes their
		// own token. The change must stop before the rename — it would lose the taker's
		// work — and must not remove the taker's lock.
		const realLoad = store.load.bind(store);
		store.load = async () => {
			const records = await realLoad();
			await writeFile(lock, "another-change-token");
			return records;
		};
		const error = await rejection(store.revoke("one"));
		expect(error).toMatchObject({ code: "locked" });
		expect(await readFile(file(), "utf8")).toBe(before);
		expect(await readFile(lock, "utf8")).toBe("another-change-token");
		await unlink(lock);
	});

	it("leaves no stale lock file behind after taking one over", async () => {
		const lock = `${file()}.lock`;
		await writeFile(lock, "a-stale-token");
		const past = new Date(Date.now() - 31_000);
		await utimes(lock, past, past);
		const store = new KeyStore(file());
		await store.create([{ name: "app", tenants: ["tenant-a"], access: "write" }]);
		expect((await store.list()).map((view) => view.name)).toEqual(["app"]);
		const leftovers = (await readdir(dir)).filter((name) => name.includes("lock"));
		expect(leftovers).toEqual([]);
	});
});

describe("the stale lock takeover", () => {
	it("does not take over a lock created after the stale one was seen: puts it back and keeps waiting", async () => {
		const lock = `${file()}.lock`;
		await writeFile(lock, "a-stale-token");
		const past = new Date(Date.now() - 31_000);
		await utimes(lock, past, past);
		// The lock is swapped for a fresh one of another change in the moment between the
		// taker seeing it stale and renaming it: taking that lock over would let a third
		// change in beside the change that holds it.
		state.swapStaleLock = true;
		const store = new KeyStore(file());
		const pending = store.create([{ name: "app", tenants: ["tenant-a"], access: "write" }]);
		// The takeover ran: the fresh lock is back at the lock, put there by the taker.
		const deadline = Date.now() + 5_000;
		while (!state.swapped && Date.now() < deadline) await sleep(10);
		expect(state.swapped).toBe(true);
		await sleep(200);
		expect(await readFile(lock, "utf8")).toBe("fresh-holder-token");
		// The fresh change goes on alone: the taker waits for it, then takes the lock.
		await unlink(lock);
		await pending;
		expect((await store.list()).map((view) => view.name)).toEqual(["app"]);
		const leftovers = (await readdir(dir)).filter((name) => name.includes("lock"));
		expect(leftovers).toEqual([]);
	}, 15_000);
});

describe("the undo of a create", () => {
	/** Two records of the file, with the keys they were created with. */
	async function pair(store: KeyStore): Promise<[string, string]> {
		const [a, b] = await store.create([
			{ name: "app-search", tenants: ["tenant-a"], access: "read" },
			{ name: "app-index", tenants: ["tenant-a"], access: "write" },
		]);
		return [a?.key ?? "", b?.key ?? ""];
	}

	it("revokes the records the call created, matched by name and hash", async () => {
		const store = new KeyStore(file());
		const [a, b] = await pair(store);
		const outcome = await store.revokeCreated([
			{ name: "app-search", hash: hashKey(a) },
			{ name: "app-index", hash: hashKey(b) },
		]);
		expect(outcome).toEqual({ done: ["app-search", "app-index"], leftAlone: [] });
		expect(await store.list()).toEqual([]);
	});

	it("leaves alone a record that is no longer the one created", async () => {
		const store = new KeyStore(file());
		const [a] = await pair(store);
		// Another change gives the name to another key: the hash is not the one created.
		await store.revoke("app-search");
		const [other] = await store.create([
			{ name: "app-search", tenants: ["tenant-a"], access: "read" },
		]);
		const outcome = await store.revokeCreated([{ name: "app-search", hash: hashKey(a) }]);
		expect(outcome).toEqual({ done: [], leftAlone: ["app-search"] });
		// The other change's record stays, whole.
		const record = (await store.load()).find((candidate) => candidate.name === "app-search");
		expect(record?.hash).toBe(hashKey(other?.key ?? ""));
	});

	it("revokes the pair in one change: a failed write leaves both", async () => {
		const store = new KeyStore(file());
		const [a, b] = await pair(store);
		// The write of the undo fails: one change takes both records back or neither, never
		// half the pair.
		state.failNextRename = true;
		await expect(
			store.revokeCreated([
				{ name: "app-search", hash: hashKey(a) },
				{ name: "app-index", hash: hashKey(b) },
			]),
		).rejects.toThrow(/no space left/);
		expect((await store.list()).map((view) => view.name)).toEqual(["app-search", "app-index"]);
	});
});

describe("the undo of a rotation", () => {
	it("cancels the rotation while the record is the one the rotation started", async () => {
		const store = new KeyStore(file());
		await store.create([{ name: "app", tenants: ["tenant-a"], access: "write" }]);
		const rotated = await store.rotate("app");
		const outcome = await store.undoRotation("app", hashKey(rotated.key));
		expect(outcome).toEqual({ done: ["app"], leftAlone: [] });
		const [record] = await store.load();
		expect(record).not.toHaveProperty("previous_hash");
	});

	it("leaves alone a rotation another change finished", async () => {
		const store = new KeyStore(file());
		await store.create([{ name: "app", tenants: ["tenant-a"], access: "write" }]);
		const rotated = await store.rotate("app");
		// Another change finishes the rotation: the old key stopped working on purpose.
		await store.finishRotation("app");
		const outcome = await store.undoRotation("app", hashKey(rotated.key));
		expect(outcome).toEqual({ done: [], leftAlone: ["app"] });
		// The finished rotation stays finished: the old key does not come back on its own.
		const [record] = await store.load();
		expect(record?.hash).toBe(hashKey(rotated.key));
		expect(record).not.toHaveProperty("previous_hash");
	});

	it("leaves alone a record that is no longer the one rotated", async () => {
		const store = new KeyStore(file());
		await store.create([{ name: "app", tenants: ["tenant-a"], access: "write" }]);
		const rotated = await store.rotate("app");
		// Another change revokes the name and rotates a new key under it.
		await store.revoke("app");
		await store.create([{ name: "app", tenants: ["tenant-a"], access: "write" }]);
		await store.rotate("app");
		const outcome = await store.undoRotation("app", hashKey(rotated.key));
		expect(outcome).toEqual({ done: [], leftAlone: ["app"] });
		expect((await store.list()).map((view) => view.name)).toEqual(["app"]);
	});
});

describe("the once-per-second check", () => {
	it("refreshes even when the clock moved back, so a revocation is not delayed", async () => {
		const store = new KeyStore(file());
		const log = { error: () => {} };
		await store.create([{ name: "one", tenants: ["tenant-a"], access: "write" }]);
		const cache = new KeyFileCache(store, log);
		await cache.refresh();
		expect(cache.keys.map((record) => record.name)).toEqual(["one"]);
		// More than a second passes — the check is due — and the clock moves back an hour:
		// a check on the clock would skip the refresh, and the key below would stay valid.
		await sleep(1_100);
		const real = Date.now();
		vi.spyOn(Date, "now").mockReturnValue(real - 3_600_000);
		try {
			await store.create([{ name: "two", tenants: ["tenant-b"], access: "write" }]);
			await cache.refresh();
			expect(cache.keys.map((record) => record.name)).toEqual(["one", "two"]);
		} finally {
			vi.restoreAllMocks();
		}
	});
});

describe("a failed write", () => {
	it("leaves the previous file intact and no temp file behind", async () => {
		const store = new KeyStore(file());
		await store.create([{ name: "before", tenants: ["tenant-a"], access: "write" }]);
		const before = await readFile(file(), "utf8");

		state.failNextRename = true;
		const error = await rejection(
			store.create([{ name: "after", tenants: ["tenant-b"], access: "write" }]),
		);
		expect(String(error)).toContain("no space left on device");

		expect(await readFile(file(), "utf8")).toBe(before);
		const leftovers = (await readdir(dir)).filter((name) => name.endsWith(".tmp"));
		expect(leftovers).toEqual([]);
		// The next change works: the failure was one rename, not a stuck store or lock.
		await store.create([{ name: "after", tenants: ["tenant-b"], access: "write" }]);
		expect((await store.list()).map((view) => view.name)).toEqual(["before", "after"]);
	});
});
