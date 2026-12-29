import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/run.js";
import { hashKey } from "../../src/services/key-store.js";
import { cleanHarness, type Harness, harness, key } from "../helpers/cli-harness.js";

// `fullrag keys migrate`: the keys of API_KEYS move into the file of hashes. Nobody types a key
// and a key never appears on the screen, in an argument, in a file or in a log: the fake keys of
// these tests are looked for in every stream and in the file, and only their hashes are there.

let h: Harness | undefined;
afterEach(async () => {
	if (h !== undefined) await cleanHarness(h);
	h = undefined;
});

/** Runs the command with a fresh harness and returns the exit code. */
async function run(argv: string[], options?: Parameters<typeof harness>[0]): Promise<number> {
	h = await harness(options);
	return runCli(argv, h.deps);
}

const ENV_KEY = "key-of-the-env-00000";
const ENV_KEY2 = "key-of-the-env-00001";

describe("keys migrate: what it reads", () => {
	it("says there is nothing to move when API_KEYS is absent, and writes nothing", async () => {
		const code = await run(["keys", "migrate"]);
		expect(code).toBe(0);
		expect(h?.stderr()).toContain("API_KEYS has no keys: there is nothing to move.");
		expect(await h?.store.list()).toEqual([]);
	});

	it("says there is nothing to move when API_KEYS is empty", async () => {
		const code = await run(["keys", "migrate"], { env: { API_KEYS: "" } });
		expect(code).toBe(0);
		expect(h?.stderr()).toContain("API_KEYS has no keys: there is nothing to move.");
		expect(await h?.store.list()).toEqual([]);
	});

	it("refuses an invalid API_KEYS without a piece of the value, and stores nothing", async () => {
		// The parse errors name the position of the entry, never the key or the tenant.
		const code = await run(["keys", "migrate"], {
			env: { API_KEYS: `${ENV_KEY}:Bad Tenant` },
		});
		expect(code).toBe(1);
		expect(h?.stderr()).toContain("API_KEYS is set but invalid");
		expect(h?.stderr()).not.toContain(ENV_KEY);
		expect(h?.stderr()).not.toContain("Bad Tenant");
		expect(await h?.store.list()).toEqual([]);
	});

	it("stores nothing when the keys file cannot be read", async () => {
		h = await harness({ env: { API_KEYS: `${ENV_KEY}:tenant-a` } });
		await writeFile(join(h.dir, "keys.json"), "{ not json");
		const code = await runCli(["keys", "migrate", "--yes"], h.deps);
		expect(code).toBe(1);
		expect(h.stderr()).toContain("keys file");
		expect(h.stderr()).not.toContain(ENV_KEY);
	});
});

describe("keys migrate: moving the keys", () => {
	it("--yes moves the keys with the suggested names, and the key stays out of the output and the file", async () => {
		const code = await run(["keys", "migrate", "--yes"], {
			env: { API_KEYS: `${ENV_KEY}:tenant-a` },
		});
		expect(code).toBe(0);
		const views = await h?.store.list();
		expect(views?.map((view) => [view.name, view.tenants, view.access])).toEqual([
			["tenant-a-index", ["tenant-a"], "write"],
		]);
		const [record] = (await h?.store.load()) ?? [];
		expect(record?.hash).toBe(hashKey(ENV_KEY));
		// The key never appears: not in the output, not in the file — only its hash.
		expect(h?.stdout()).not.toContain(ENV_KEY);
		expect(h?.stderr()).not.toContain(ENV_KEY);
		if (h === undefined) throw new Error("the harness was not built");
		const text = await readFile(join(h.dir, "keys.json"), "utf8");
		expect(text).not.toContain(ENV_KEY);
		expect(text).toContain(hashKey(ENV_KEY));
		// What to do next: remove API_KEYS from .env and run `make up`; it never edits .env.
		expect(h?.stderr()).toContain("Moved 1 key.");
		expect(h?.stderr()).toContain("The applications keep using the same key.");
		expect(h?.stderr()).toContain("remove API_KEYS from .env");
		expect(h?.stderr()).toContain("make up");
		expect(h?.stderr()).toContain("revoking or rotating its key does not stop the old value");
	});

	it("keeps the key out of the screen in a terminal too", async () => {
		const code = await run(["keys", "migrate", "--yes"], {
			interactive: true,
			tty: true,
			env: { API_KEYS: `${ENV_KEY}:tenant-a` },
		});
		expect(code).toBe(0);
		// In a terminal the messages go to stdout: the key is out of both streams.
		expect(h?.stdout()).toContain("Moved 1 key.");
		expect(h?.stdout()).not.toContain(ENV_KEY);
		expect(h?.stderr()).not.toContain(ENV_KEY);
	});

	it("suggests the first tenant plus the suffix of create, made unique with -2", async () => {
		// The store already has tenant-b-index: the write entry of tenant-b|tenant-a suggests
		// tenant-b-index-2; the read entry of tenant-a suggests tenant-a-search.
		h = await harness({
			env: { API_KEYS: `${ENV_KEY}:tenant-b|tenant-a,${ENV_KEY2}:tenant-a:read` },
		});
		await h.store.create([{ name: "tenant-b-index", tenants: ["tenant-x"], access: "write" }]);
		const code = await runCli(["keys", "migrate", "--yes"], h.deps);
		expect(code).toBe(0);
		expect((await h.store.list()).map((view) => view.name)).toEqual([
			"tenant-b-index",
			"tenant-b-index-2",
			"tenant-a-search",
		]);
	});

	it("shows each entry with its tenants and access, and the summary before the confirmation", async () => {
		const code = await run(["keys", "migrate", "--yes"], {
			env: { API_KEYS: `${ENV_KEY}:tenant-a|tenant-b:read` },
		});
		expect(code).toBe(0);
		expect(h?.stderr()).toContain(".env entry 1: tenants tenant-a, tenant-b, access read");
		expect(h?.stderr()).toContain("The keys to move:");
		expect(h?.stderr()).toContain("  tenant-a-search: tenant-a, tenant-b (read)");
	});

	it("skips an entry whose hash is stored already and reports it; running it twice changes nothing", async () => {
		h = await harness({ env: { API_KEYS: `${ENV_KEY}:tenant-a` } });
		expect(await runCli(["keys", "migrate", "--yes"], h.deps)).toBe(0);
		expect(h.stderr()).toContain("Moved 1 key.");
		// The second time the hash is stored already: reported, skipped, nothing changes.
		expect(await runCli(["keys", "migrate", "--yes"], h.deps)).toBe(0);
		expect(h.stderr()).toContain('.env entry 1 is already stored as "tenant-a-index".');
		expect(h.stderr()).toContain("No key was moved.");
		expect((await h.store.list()).map((view) => view.name)).toEqual(["tenant-a-index"]);
	});

	it("takes a hash stored as the previous hash of a rotation as stored", async () => {
		// The key is stored, then rotated: its hash is now the previous hash, and the key still
		// works — so the entry is skipped, not moved a second time.
		h = await harness({ env: { API_KEYS: `${ENV_KEY}:tenant-a` } });
		await h.store.migrateKeys([
			{ name: "app", hash: hashKey(ENV_KEY), tenants: ["tenant-a"], access: "write" },
		]);
		await h.store.rotate("app");
		const code = await runCli(["keys", "migrate", "--yes"], h.deps);
		expect(code).toBe(0);
		expect(h.stderr()).toContain('already stored as "app"');
		expect((await h.store.list()).map((view) => view.name)).toEqual(["app"]);
	});
});

describe("keys migrate: the questions", () => {
	it("asks the name: Enter takes the suggestion, an invalid or taken name explains itself and asks again", async () => {
		const code = await run(["keys", "migrate"], {
			interactive: true,
			env: { API_KEYS: `${ENV_KEY}:tenant-a` },
			// An invalid name, then Enter (the suggestion), then yes at the confirmation.
			lines: ["Bad Name", "", "y"],
		});
		expect(code).toBe(0);
		expect(h?.stderr()).toContain('Invalid name "Bad Name".');
		expect((await h?.store.list())?.map((view) => view.name)).toEqual(["tenant-a-index"]);
	});

	it("explains a taken name and asks again", async () => {
		h = await harness({
			interactive: true,
			env: { API_KEYS: `${ENV_KEY}:tenant-a` },
			lines: ["taken", "my-key", "y"],
		});
		await h.store.create([{ name: "taken", tenants: ["tenant-x"], access: "write" }]);
		const code = await runCli(["keys", "migrate"], h.deps);
		expect(code).toBe(0);
		expect(h.stderr()).toContain('The name "taken" is already taken.');
		expect((await h.store.list()).map((view) => view.name)).toEqual(["taken", "my-key"]);
	});

	it("the confirmation defaults to no, as revoke", async () => {
		const code = await run(["keys", "migrate"], {
			interactive: true,
			env: { API_KEYS: `${ENV_KEY}:tenant-a` },
			// Enter takes the suggestion; Enter at the confirmation is no.
			lines: ["", ""],
		});
		expect(code).toBe(0);
		expect(h?.stderr()).toContain("[y/N] ");
		expect(h?.stderr()).toContain("Cancelled.");
		expect(await h?.store.list()).toEqual([]);
	});

	it("needs a terminal without --yes, and stores nothing", async () => {
		const code = await run(["keys", "migrate"], { env: { API_KEYS: `${ENV_KEY}:tenant-a` } });
		expect(code).toBe(1);
		expect(h?.stderr()).toContain("--yes");
		expect(await h?.store.list()).toEqual([]);
	});

	it("--yes fails on a suggestion over the name limit, and stores nothing", async () => {
		// A tenant of 60 characters: the suggestion is 66 with the suffix, over the limit of
		// a name, and there is no terminal to ask for another.
		const code = await run(["keys", "migrate", "--yes"], {
			env: { API_KEYS: `${ENV_KEY}:t${"a".repeat(59)}` },
		});
		expect(code).toBe(1);
		expect(h?.stderr()).toContain("over the limit");
		expect(h?.stderr()).toContain("without --yes");
		expect(await h?.store.list()).toEqual([]);
	});

	it("explains a suggestion over the limit when Enter takes it, and asks again", async () => {
		const code = await run(["keys", "migrate"], {
			interactive: true,
			env: { API_KEYS: `${ENV_KEY}:t${"a".repeat(59)}` },
			// Enter takes the suggestion — invalid — then a short name, then yes.
			lines: ["", "short", "y"],
		});
		expect(code).toBe(0);
		expect(h?.stderr()).toContain("Invalid name");
		expect((await h?.store.list())?.map((view) => view.name)).toEqual(["short"]);
	});

	it("stores nothing when the input ends at a question", async () => {
		// The end of the input at a question cancels the command, as Ctrl+D does: nothing is
		// stored, and the exit code is the usual one of a cancelled command.
		const code = await run(["keys", "migrate"], {
			interactive: true,
			env: { API_KEYS: `${ENV_KEY}:tenant-a` },
			lines: [],
		});
		expect(code).toBe(1);
		expect(h?.stderr()).toContain("Cancelled.");
		expect(await h?.store.list()).toEqual([]);
	});
});

describe("keys migrate: a key typed as a name", () => {
	it("refuses it without repeating it, and asks again", async () => {
		const code = await run(["keys", "migrate"], {
			interactive: true,
			env: { API_KEYS: `${ENV_KEY}:tenant-a,${ENV_KEY2}:tenant-b` },
			// The key of the other entry is refused too.
			lines: [ENV_KEY2, ENV_KEY, "good-name", "", "y"],
		});
		expect(code).toBe(0);
		expect(h?.stderr()).toContain("That is one of the keys, not a name.");
		expect(h?.stderr()).not.toContain(ENV_KEY);
		expect(h?.stderr()).not.toContain(ENV_KEY2);
		expect((await h?.store.list())?.map((view) => view.name)).toEqual([
			"good-name",
			"tenant-b-index",
		]);
	});
});

describe("keys migrate: the entry with *", () => {
	it("explains, warns the list takes effect at once, and skips it on an empty answer", async () => {
		const code = await run(["keys", "migrate"], {
			interactive: true,
			env: { API_KEYS: `${ENV_KEY}:*:read` },
			lines: [""],
		});
		expect(code).toBe(0);
		expect(h?.stderr()).toContain(".env entry 1: tenants *, access read");
		expect(h?.stderr()).toContain("A stored key names its tenants");
		// Before the question: the list takes effect at once, the stored one wins.
		expect(h?.stderr()).toContain("takes effect at once");
		expect(h?.stderr()).toContain("stored one wins");
		expect(h?.stderr()).toContain("stops working right away");
		// Skipped: named at the end, with what happens when API_KEYS is removed.
		expect(h?.stderr()).toContain(
			"Not moved: .env entry 1. It works only while it is in API_KEYS: keep it there",
		);
		expect(h?.stderr()).toContain("No key was moved.");
		// Following the end of the message never cuts the key that was left out.
		expect(h?.stderr()).not.toMatch(/remove/i);
		// The list of tenants is never complete, and says so even when no other key names one.
		expect(h?.stderr()).toContain("A tenant used only through this key is not listed anywhere");
		expect(await h?.store.list()).toEqual([]);
	});

	it("says what the key lost, and the way back, when a list took the place of the *", async () => {
		const code = await run(["keys", "migrate"], {
			interactive: true,
			env: { API_KEYS: `${ENV_KEY}:*` },
			lines: ["tenant-a, tenant-b", "", "y"],
		});
		expect(code).toBe(0);
		expect(h?.stderr()).toContain('"tenant-a-index" now reaches only tenant-a, tenant-b.');
		expect(h?.stderr()).toContain("fullrag keys revoke tenant-a-index");
	});

	it("suggests the tenants known to the service as plain text, not as a default", async () => {
		h = await harness({
			interactive: true,
			env: { API_KEYS: `${ENV_KEY}:*:read,${ENV_KEY2}:tenant-known` },
			// The star entry is skipped on empty; the other one takes its suggestion; yes at
			// the confirmation.
			lines: ["", "", "y"],
		});
		const code = await runCli(["keys", "migrate"], h.deps);
		expect(code).toBe(0);
		expect(h.stderr()).toContain("Tenants named by the other keys: tenant-known");
		expect(h.stderr()).toContain(
			"Not moved: .env entry 1. It works only while it is in API_KEYS: keep it there",
		);
		expect((await h.store.list()).map((view) => view.name)).toEqual(["tenant-known-index"]);
	});

	it("asks the list with the parser of create: an invalid tenant explains itself and asks again", async () => {
		const code = await run(["keys", "migrate"], {
			interactive: true,
			env: { API_KEYS: `${ENV_KEY}:*:read` },
			lines: ["Bad Tenant", "tenant-b", "", "y"],
		});
		expect(code).toBe(0);
		expect(h?.stderr()).toContain('Invalid tenant id "Bad Tenant".');
		const views = await h?.store.list();
		expect(views?.map((view) => [view.name, view.tenants, view.access])).toEqual([
			["tenant-b-search", ["tenant-b"], "read"],
		]);
	});

	it("refuses a key pasted as a tenant, without repeating it", async () => {
		const code = await run(["keys", "migrate"], {
			interactive: true,
			env: { API_KEYS: `${ENV_KEY}:*` },
			lines: [`tenant-a, ${ENV_KEY}`, "tenant-a", "", "y"],
		});
		expect(code).toBe(0);
		expect(h?.stderr()).toContain("That is one of the keys, not a tenant.");
		expect(h?.stderr()).not.toContain(ENV_KEY);
		expect((await h?.store.list())?.map((view) => view.tenants)).toEqual([["tenant-a"]]);
	});

	it("--yes refuses an entry with * before storing anything", async () => {
		const code = await run(["keys", "migrate", "--yes"], {
			env: { API_KEYS: `${ENV_KEY}:*:read` },
		});
		expect(code).toBe(1);
		expect(h?.stderr()).toContain("*");
		expect(h?.stderr()).toContain("without --yes");
		expect(await h?.store.list()).toEqual([]);
	});

	it("names the skipped entry at the end when another one moved", async () => {
		h = await harness({
			interactive: true,
			env: { API_KEYS: `${ENV_KEY}:tenant-a,${ENV_KEY2}:*:read` },
			// The first entry takes its suggestion; the star entry is skipped; yes at the end.
			lines: ["", "", "y"],
		});
		const code = await runCli(["keys", "migrate"], h.deps);
		expect(code).toBe(0);
		expect(h.stderr()).toContain("Moved 1 key.");
		expect(h.stderr()).toContain(
			"Not moved: .env entry 2. It works only while it is in API_KEYS: keep it there",
		);
		expect(h.stderr()).toContain("Now remove the other entries from API_KEYS");
		expect(h.stderr()).not.toContain("remove API_KEYS");
		expect((await h.store.list()).map((view) => view.name)).toEqual(["tenant-a-index"]);
	});
});

describe("the menu and the help", () => {
	it("shows the Move item after List keys when API_KEYS has a key not stored", async () => {
		h = await harness({
			interactive: true,
			tty: true,
			keys: [key.escape],
			env: { API_KEYS: `${ENV_KEY}:tenant-a` },
		});
		await runCli([], h.deps);
		const out = h.stdout();
		// The menu is there — the output is proved not to be empty — with the item in place.
		expect(out).toContain("❯ Create keys");
		const list = out.indexOf("List keys");
		const move = out.indexOf("Move the keys of .env");
		const rotate = out.indexOf("Rotate a key");
		expect(move).toBeGreaterThan(list);
		expect(move).toBeLessThan(rotate);
	});

	it.each([
		["API_KEYS is absent", {}],
		["API_KEYS is empty", { API_KEYS: "" }],
		["API_KEYS is invalid", { API_KEYS: "not-a-valid-entry" }],
	])("hides the Move item when %s", async (_label, env) => {
		h = await harness({
			interactive: true,
			tty: true,
			keys: [key.escape],
			env: env as Record<string, string>,
		});
		await runCli([], h.deps);
		// The menu is drawn; the item is not in it.
		expect(h.stdout()).toContain("❯ Create keys");
		expect(h.stdout()).not.toContain("Move the keys of .env");
	});

	it("hides the Move item when every key is stored already", async () => {
		h = await harness({
			interactive: true,
			tty: true,
			keys: [key.escape],
			env: { API_KEYS: `${ENV_KEY}:tenant-a` },
		});
		await h.store.migrateKeys([
			{ name: "tenant-a-index", hash: hashKey(ENV_KEY), tenants: ["tenant-a"], access: "write" },
		]);
		await runCli([], h.deps);
		expect(h.stdout()).toContain("❯ Create keys");
		expect(h.stdout()).not.toContain("Move the keys of .env");
	});

	it("hides the Move item when the store cannot be read", async () => {
		h = await harness({
			interactive: true,
			tty: true,
			keys: [key.escape],
			env: { API_KEYS: `${ENV_KEY}:tenant-a` },
		});
		await writeFile(join(h.dir, "keys.json"), "{ not json");
		await runCli([], h.deps);
		// The menu does not fail on it: it is drawn, without the item.
		expect(h.stdout()).toContain("❯ Create keys");
		expect(h.stdout()).not.toContain("Move the keys of .env");
	});

	it("moves the keys when the item is chosen from the menu", async () => {
		h = await harness({
			interactive: true,
			tty: true,
			// Down past List keys to the Move item, Enter; then the name question and the
			// confirmation.
			keys: [key.down, key.down, key.enter],
			env: { API_KEYS: `${ENV_KEY}:tenant-a` },
			lines: ["", "y"],
		});
		expect(await runCli([], h.deps)).toBe(0);
		expect((await h.store.list()).map((view) => view.name)).toEqual(["tenant-a-index"]);
	});

	it("answers the code of the action in a session round, not a reserved one", async () => {
		h = await harness({
			interactive: true,
			tty: true,
			keys: [key.down, key.down, key.enter],
			env: { API_KEYS: `${ENV_KEY}:tenant-a`, FULLRAG_MENU: "1" },
			lines: ["", "y"],
		});
		// The migration ends in success: 0, which is not MENU_QUIT, MENU_BACK nor MENU_UPDATE.
		expect(await runCli([], h.deps)).toBe(0);
		expect((await h.store.list()).map((view) => view.name)).toEqual(["tenant-a-index"]);
	});

	it("is covered by the help and by --help", async () => {
		expect(await run(["help", "keys", "migrate"])).toBe(0);
		expect(h?.stdout()).toContain("fullrag keys migrate");
		expect(await run(["keys", "migrate", "--help"])).toBe(0);
		expect(h?.stdout()).toContain("API_KEYS");
		expect(h?.stdout()).toContain("--yes");
		// The general help lists it, as it lists every command.
		expect(await run([])).toBe(0);
		expect(h?.stdout()).toContain("keys migrate");
	});
});
