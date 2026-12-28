import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../../src/cli/run.js";
import { hashKey, type KeyStore } from "../../src/services/key-store.js";
import { cleanHarness, type Harness, harness } from "../helpers/cli-harness.js";

// The handoff write can fail once the keys exist: the test makes the open of the handoff file
// return a handle whose write fails, through a flag the mock checks. Every other open — the
// keys file, the lock, the temp file — is the real one.
const state = vi.hoisted(() => ({ failHandoffWrite: false }));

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
	};
});

let h: Harness | undefined;
afterEach(async () => {
	state.failHandoffWrite = false;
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

	it("names the key and says what to do when undoing fails too", async () => {
		h = await harness({ interactive: true });
		h.deps.env.FULLRAG_HANDOFF = join(h.dir, "handoff");
		// The revoke of the undo fails: the store is one whose revoke throws.
		const store = Object.create(h.store) as KeyStore;
		store.revoke = async () => {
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
