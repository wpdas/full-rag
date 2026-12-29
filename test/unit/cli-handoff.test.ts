import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../../src/cli/run.js";
import { hashKey, type KeyStore } from "../../src/services/key-store.js";
import { cleanHarness, type Harness, harness } from "../helpers/cli-harness.js";

// The handoff write can fail once the keys exist: the test makes the open of the handoff file
// return a handle whose write fails, through a flag the mock checks. Every other open — the
// keys file, the lock, the temp file — is the real one. The rename counter fails one rename of
// the undo, to tell one change from two.
const state = vi.hoisted(() => ({ failHandoffWrite: false, failRenameAt: 0, renames: 0 }));

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	const realOpen = actual.open as unknown as (path: string, ...rest: unknown[]) => Promise<unknown>;
	return {
		...actual,
		open: async (path: string, ...rest: unknown[]) => {
			if (state.failHandoffWrite && path.endsWith("handoff")) {
				return {
					writeFile: async () => {
						throw new Error("no space left on device");
					},
					close: async () => {},
				};
			}
			return realOpen(path, ...rest);
		},
		rename: async (...args: Parameters<typeof actual.rename>) => {
			state.renames += 1;
			if (state.failRenameAt > 0 && state.renames === state.failRenameAt) {
				throw new Error("no space left on device");
			}
			return actual.rename(...args);
		},
	};
});

let h: Harness | undefined;
afterEach(async () => {
	state.failHandoffWrite = false;
	state.failRenameAt = 0;
	state.renames = 0;
	if (h !== undefined) await cleanHarness(h);
	h = undefined;
});

describe("the handoff file of the launcher", () => {
	it("changes nothing when the handoff file cannot be claimed", async () => {
		// The handoff is a folder: the open with `wx` fails, and no key is created — the file
		// is claimed BEFORE the store changes.
		h = await harness({ interactive: true });
		const handoff = join(h.dir, "handoff");
		await mkdir(handoff);
		h.deps.env.FULLRAG_HANDOFF = handoff;
		const code = await runCli(
			["keys", "create", "--tenant", "tenant-a", "--access", "pair"],
			h.deps,
		);
		expect(code).toBe(1);
		expect(h.stderr()).toContain("handoff");
		expect(await h.store.list()).toEqual([]);
	});

	it("revokes the keys it created when the handoff write fails", async () => {
		h = await harness({ interactive: true });
		h.deps.env.FULLRAG_HANDOFF = join(h.dir, "handoff");
		state.failHandoffWrite = true;
		const code = await runCli(
			["keys", "create", "--tenant", "tenant-a", "--access", "pair"],
			h.deps,
		);
		expect(code).toBe(1);
		// The operator is told what happened, the keys are named, and they were revoked.
		expect(h.stderr()).toContain("tenant-a-search");
		expect(h.stderr()).toContain("tenant-a-index");
		expect(h.stderr()).toContain("revoked");
		expect(await h.store.list()).toEqual([]);
	});

	it("cancels the rotation when the handoff write fails", async () => {
		h = await harness({ interactive: true });
		h.deps.env.FULLRAG_HANDOFF = join(h.dir, "handoff");
		await h.store.create([{ name: "app", tenants: ["tenant-a"], access: "write" }]);
		const [first] = await h.store.load();
		state.failHandoffWrite = true;
		const code = await runCli(["keys", "rotate", "app"], h.deps);
		expect(code).toBe(1);
		expect(h.stderr()).toContain("app");
		expect(h.stderr()).toContain("cancelled");
		// The rotation is undone: the old hash is back, and works alone.
		const [record] = await h.store.load();
		expect(record?.hash).toBe(first?.hash);
		expect(record).not.toHaveProperty("previous_hash");
	});

	it("offers only --cancel when the rotation is lost: --finish would cut the key in use", async () => {
		h = await harness({ interactive: true });
		h.deps.env.FULLRAG_HANDOFF = join(h.dir, "handoff");
		await h.store.create([{ name: "app", tenants: ["tenant-a"], access: "write" }]);
		const [first] = await h.store.load();
		// The undo fails too: the store is one whose undoRotation throws.
		const store = Object.create(h.store) as KeyStore;
		store.undoRotation = async () => {
			throw new Error("the store is gone");
		};
		h.deps.store = store;
		state.failHandoffWrite = true;
		const code = await runCli(["keys", "rotate", "app"], h.deps);
		expect(code).toBe(1);
		// The old key still works, and the only way out is --cancel: the new value was never
		// delivered, and finishing the rotation would stop the key the application uses.
		expect(h.stderr()).toContain("The old key still works");
		expect(h.stderr()).toContain("--cancel");
		expect(h.stderr()).not.toContain("--finish");
		// The rotation is still pending: the undo failed, so the record keeps the old hash.
		const [record] = await h.store.load();
		expect(record?.previous_hash).toBe(first?.hash);
	});

	it("names the key and says what to do when undoing fails too", async () => {
		h = await harness({ interactive: true });
		h.deps.env.FULLRAG_HANDOFF = join(h.dir, "handoff");
		// The undo fails: the store is one whose revokeCreated throws.
		const store = Object.create(h.store) as KeyStore;
		store.revokeCreated = async () => {
			throw new Error("the store is gone");
		};
		h.deps.store = store;
		state.failHandoffWrite = true;
		const code = await runCli(
			["keys", "create", "--tenant", "tenant-a", "--access", "pair"],
			h.deps,
		);
		expect(code).toBe(1);
		expect(h.stderr()).toContain("tenant-a-search");
		expect(h.stderr()).toContain("revoke");
		expect(h.stderr()).toContain("create");
	});

	it("revokes the pair in one change: the undo fails whole or not at all", async () => {
		h = await harness({ interactive: true });
		h.deps.env.FULLRAG_HANDOFF = join(h.dir, "handoff");
		// The third rename fails: the create's, then the undo's. With one revoke per key the
		// undo is two changes — the first commits, the second fails, and half the pair stays
		// revoked; the undo is one change, so it takes both back or neither.
		state.failHandoffWrite = true;
		state.failRenameAt = 3;
		const code = await runCli(
			["keys", "create", "--tenant", "tenant-a", "--access", "pair"],
			h.deps,
		);
		expect(code).toBe(1);
		expect(await h.store.list()).toEqual([]);
		expect(h.stderr()).toContain("were revoked");
	});

	it("leaves alone the record another change gave a new key, and says so", async () => {
		h = await harness({ interactive: true });
		h.deps.env.FULLRAG_HANDOFF = join(h.dir, "handoff");
		// Between the create and the undo, another change gives the name to another key: the
		// undo acts on what this call created — the hash says it — and leaves the record
		// alone, instead of revoking a key it did not make.
		const store = h.store;
		const realCreate = store.create.bind(store);
		const made: Array<{ name: string; key: string }> = [];
		store.create = async (requests) => {
			const created = await realCreate(requests);
			made.push(...created);
			await store.revoke("tenant-a-search");
			await realCreate([{ name: "tenant-a-search", tenants: ["tenant-a"], access: "read" }]);
			return created;
		};
		state.failHandoffWrite = true;
		const code = await runCli(
			["keys", "create", "--tenant", "tenant-a", "--access", "pair"],
			h.deps,
		);
		expect(code).toBe(1);
		// The other change's record is still there; the index this call created was revoked.
		expect((await h.store.list()).map((view) => view.name)).toEqual(["tenant-a-search"]);
		expect(h.stderr()).toContain("tenant-a-index");
		expect(h.stderr()).toContain("revoked");
		expect(h.stderr()).toContain("tenant-a-search");
		expect(h.stderr()).toContain("left alone");
		// The hashes never appear: they are compared inside the program only.
		for (const { key } of made) {
			expect(h.stderr()).not.toContain(hashKey(key));
		}
	});

	it("leaves the rotation alone when another change finished it, and says so", async () => {
		h = await harness({ interactive: true });
		h.deps.env.FULLRAG_HANDOFF = join(h.dir, "handoff");
		await h.store.create([{ name: "app", tenants: ["tenant-a"], access: "write" }]);
		// Between the rotation and the undo, another change finishes it: the old key stopped
		// working on purpose. Cancelling the rotation would bring it back on its own.
		const store = h.store;
		const realRotate = store.rotate.bind(store);
		let rotated: { name: string; key: string } | undefined;
		store.rotate = async (name: string) => {
			rotated = await realRotate(name);
			await store.finishRotation(name);
			return rotated;
		};
		state.failHandoffWrite = true;
		const code = await runCli(["keys", "rotate", "app"], h.deps);
		expect(code).toBe(1);
		// The finished rotation stays finished.
		const [record] = await h.store.load();
		expect(record?.hash).toBe(hashKey(rotated?.key ?? ""));
		expect(record).not.toHaveProperty("previous_hash");
		expect(h.stderr()).toContain("app");
		expect(h.stderr()).toContain("left alone");
	});
});

describe("the keys of the undo", () => {
	it("keep only their hashes, like every other key", async () => {
		// The revoked keys of a failed delivery are gone: the file holds nothing of them.
		h = await harness({ interactive: true });
		h.deps.env.FULLRAG_HANDOFF = join(h.dir, "handoff");
		state.failHandoffWrite = true;
		await runCli(["keys", "create", "--tenant", "tenant-a", "--access", "read"], h.deps);
		expect((await h.store.load()).map((record) => record.name)).toEqual([]);
		// And a key created after the failure is whole: the undo left the store working.
		state.failHandoffWrite = false;
		const [created] = await h.store.create([
			{ name: "after", tenants: ["tenant-a"], access: "write" },
		]);
		const [record] = await h.store.load();
		expect(record?.hash).toBe(hashKey(created?.key ?? ""));
	});
});
