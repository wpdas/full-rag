import { randomUUID } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/run.js";
import { authorizeOperator } from "../../src/middlewares/auth.js";
import { hashKey } from "../../src/services/key-store.js";
import { cleanHarness, type Harness, harness, key } from "../helpers/cli-harness.js";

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

const tab = "\t";
const keyNames = (text: string): string[] =>
	text
		.split("\n")
		.filter(Boolean)
		.map((line) => line.split(tab)[0] ?? "");

describe("top level", () => {
	it("shows the version", async () => {
		const code = await run(["--version"]);
		expect(code).toBe(0);
		expect(h?.stdout()).toMatch(/^\d+\.\d+\.\d+\n$/);
	});

	it("prints the help alone without a terminal, and exits 0", async () => {
		const code = await run([]);
		expect(code).toBe(0);
		expect(h?.stdout()).toContain("fullrag");
		expect(h?.stdout()).toContain("keys create");
	});

	it("lists the update command in the help", async () => {
		const code = await run([]);
		expect(code).toBe(0);
		expect(h?.stdout()).toContain("update [<tag>]");
	});

	it("answers --help, -h and help with the same help", async () => {
		const a = await run(["--help"]);
		const helpA = h?.stdout();
		const b = await run(["-h"]);
		const c = await run(["help"]);
		expect([a, b, c]).toEqual([0, 0, 0]);
		expect(h?.stdout()).toBe(helpA);
	});

	it("gives help per command", async () => {
		expect(await run(["help", "keys", "create"])).toBe(0);
		expect(h?.stdout()).toContain("keys create");
		expect(await run(["keys", "rotate", "--help"])).toBe(0);
		expect(h?.stdout()).toContain("--finish");
	});

	it("answers an unknown command with one line and exit 2", async () => {
		const code = await run(["banana"]);
		expect(code).toBe(2);
		expect(h?.stderr()).toBe('Unknown command "banana". Run `fullrag help`.\n');
		expect(h?.stdout()).toBe("");
	});

	it("answers an unknown option with one line and exit 2", async () => {
		const code = await run(["keys", "list", "--banana"]);
		expect(code).toBe(2);
		expect(h?.stderr()).toContain("Unknown option");
	});

	it("answers an option without its value with exit 2", async () => {
		const code = await run(["keys", "create", "--tenant"]);
		expect(code).toBe(2);
		expect(h?.stderr()).toContain("needs a value");
	});
});

describe("keys create", () => {
	it("refuses to create without a way to deliver the key, before changing anything", async () => {
		// No terminal and no --show: the key would be lost, so nothing is created.
		const code = await run(["keys", "create", "--tenant", "tenant-a", "--access", "read"]);
		expect(code).toBe(1);
		expect(h?.stderr()).toContain("--show");
		expect(await h?.store.list()).toEqual([]);
	});

	it("refuses in a terminal without the handoff, the same rule", async () => {
		// `pnpm cli` in development: there is no launcher to copy the key to.
		const code = await run(["keys", "create", "--tenant", "tenant-a", "--access", "read"], {
			interactive: true,
		});
		expect(code).toBe(1);
		expect(h?.stderr()).toContain("--show");
		expect(await h?.store.list()).toEqual([]);
	});

	it("prints the key on stdout as name<TAB>key with --show, and nothing else there", async () => {
		const code = await run([
			"keys",
			"create",
			"--tenant",
			"tenant-a",
			"--access",
			"read",
			"--show",
		]);
		expect(code).toBe(0);
		// Machine mode: stdout holds only the key line; the message goes to stderr.
		const lines = (h?.stdout() ?? "").split("\n").filter(Boolean);
		expect(lines).toHaveLength(1);
		const [name, value] = (lines[0] ?? "").split(tab);
		expect(name).toBe("tenant-a-search");
		expect(value).toMatch(/^frag_/);
		expect(h?.stderr()).toContain("Created 1 key");
		// The file keeps only the hash.
		const [record] = (await h?.store.load()) ?? [];
		expect(record?.hash).toBe(hashKey(value ?? ""));
	});

	it("writes the handoff file for the launcher, with mode 0600, and keeps the key out of the output", async () => {
		h = await harness({ interactive: true });
		const handoff = join(h.dir, "handoff");
		h.deps.env.FULLRAG_HANDOFF = handoff;
		const code = await runCli(
			["keys", "create", "--tenant", "tenant-a", "--access", "pair"],
			h.deps,
		);
		expect(code).toBe(0);
		const text = await readFile(handoff, "utf8");
		expect(keyNames(text)).toEqual(["tenant-a-search", "tenant-a-index"]);
		for (const line of text.split("\n").filter(Boolean)) {
			expect(line.split(tab)[1]).toMatch(/^frag_/);
		}
		expect((await stat(handoff)).mode & 0o777).toBe(0o600);
		// The key is only in the file: never in the output.
		expect(h.stdout()).not.toContain("frag_");
		expect(h.stderr()).not.toContain("frag_");
	});

	it("makes a pair with the names <base>-search and <base>-index", async () => {
		const code = await run([
			"keys",
			"create",
			"--tenant",
			"tenant-a",
			"--access",
			"pair",
			"--name",
			"app",
			"--show",
		]);
		expect(code).toBe(0);
		expect(keyNames(h?.stdout() ?? "")).toEqual(["app-search", "app-index"]);
		const views = await h?.store.list();
		expect(views?.map((view) => [view.name, view.access])).toEqual([
			["app-search", "read"],
			["app-index", "write"],
		]);
	});

	it("names a single key after the first tenant with its suffix", async () => {
		await run(["keys", "create", "--tenant", "tenant-a,tenant-b", "--access", "write", "--show"]);
		expect(keyNames(h?.stdout() ?? "")).toEqual(["tenant-a-index"]);
	});

	it("asks for what is missing in a terminal", async () => {
		// Interactive but not a tty: the questions go to stderr and stdout stays only the keys.
		const code = await run(["keys", "create", "--show"], {
			interactive: true,
			lines: ["tenant-x"],
			// The access is the arrow menu: Enter chooses the first, the recommended pair.
			keys: [key.enter],
		});
		expect(code).toBe(0);
		// The pair question was asked.
		expect(h?.stderr()).toContain("What should the key do?");
		expect(keyNames(h?.stdout() ?? "")).toEqual(["tenant-x-search", "tenant-x-index"]);
	});

	it("explains an invalid tenant typed at the question and asks again", async () => {
		const code = await run(["keys", "create", "--show"], {
			interactive: true,
			lines: ["Bad Tenant", "tenant-x"],
			keys: [key.enter],
		});
		expect(code).toBe(0);
		expect(h?.stderr()).toContain("Invalid tenant id");
		expect(keyNames(h?.stdout() ?? "")).toEqual(["tenant-x-search", "tenant-x-index"]);
	});

	it("checks the name limit before creating, and asks again in a terminal", async () => {
		// A tenant of 60 characters gives names of 67 with the suffixes: over the limit.
		const code = await run(
			["keys", "create", "--tenant", "t".repeat(60), "--access", "pair", "--show"],
			{
				interactive: true,
				lines: ["short"],
			},
		);
		expect(code).toBe(0);
		expect(h?.stderr()).toContain("at most 64 characters");
		expect(keyNames(h?.stdout() ?? "")).toEqual(["short-search", "short-index"]);
	});

	it("explains the name limit without a terminal, and creates nothing", async () => {
		const code = await run([
			"keys",
			"create",
			"--tenant",
			"t".repeat(60),
			"--access",
			"pair",
			"--show",
		]);
		expect(code).toBe(1);
		expect(h?.stderr()).toContain("name");
		expect(h?.stderr()).toContain("64");
		expect(await h?.store.list()).toEqual([]);
	});

	it("explains a taken name and asks for another one in a terminal", async () => {
		h = await harness({ interactive: true, lines: ["fresh"] });
		await h.store.create([{ name: "app-search", tenants: ["tenant-a"], access: "read" }]);
		const code = await runCli(
			["keys", "create", "--tenant", "tenant-a", "--access", "pair", "--name", "app", "--show"],
			h.deps,
		);
		expect(code).toBe(0);
		expect(h.stderr()).toContain("already taken");
		expect(keyNames(h.stdout())).toEqual(["fresh-search", "fresh-index"]);
	});

	it("refuses an invalid tenant id", async () => {
		const code = await run([
			"keys",
			"create",
			"--tenant",
			"Bad Tenant",
			"--access",
			"read",
			"--show",
		]);
		expect(code).toBe(2);
		expect(h?.stderr()).toContain("Invalid tenant id");
	});
});

describe("keys list", () => {
	it("lists the stored keys and the .env entries, marking a pending rotation", async () => {
		h = await harness({ env: { API_KEYS: "key-of-the-env-00000:tenant-env" } });
		await h.store.create([{ name: "app", tenants: ["tenant-a"], access: "write" }]);
		await h.store.rotate("app");
		const code = await runCli(["keys", "list"], h.deps);
		expect(code).toBe(0);
		const out = h?.stdout() ?? "";
		expect(out).toContain(".env entry 1");
		expect(out).toContain("tenant-env");
		expect(out).toContain(".env");
		expect(out).toContain("app");
		expect(out).toContain("(rotating)");
		expect(out).toContain("file");
	});

	it("says so when there is no key anywhere", async () => {
		const code = await run(["keys", "list"]);
		expect(code).toBe(0);
		// A message, not data: stderr without a terminal.
		expect(h?.stderr()).toContain("No keys");
	});

	it("lists the stored keys even when API_KEYS is invalid, with a line on stderr", async () => {
		h = await harness({ env: { API_KEYS: "not a valid entry" } });
		await h.store.create([{ name: "app", tenants: ["tenant-a"], access: "write" }]);
		const code = await runCli(["keys", "list"], h.deps);
		expect(code).toBe(0);
		expect(h?.stderr()).toContain("API_KEYS is set but invalid");
		expect(h?.stdout()).toContain("app");
	});
});

describe("keys rotate", () => {
	it("rotates, delivers the new key and says the old one still works", async () => {
		h = await harness();
		await h.store.create([{ name: "app", tenants: ["tenant-a"], access: "write" }]);
		const code = await runCli(["keys", "rotate", "app", "--show"], h.deps);
		expect(code).toBe(0);
		const [name, value] = h?.stdout().split("\n")[0]?.split(tab) ?? [];
		expect(name).toBe("app");
		expect(value).toMatch(/^frag_/);
		expect(h?.stderr()).toContain("still works");
		expect(h?.stderr()).toContain("--finish");
	});

	it("refuses a rotation of a name it does not know", async () => {
		const code = await run(["keys", "rotate", "ghost", "--show"]);
		expect(code).toBe(1);
		expect(h?.stderr()).toContain("ghost");
	});

	it("refuses --finish without confirmation when there is no terminal", async () => {
		h = await harness();
		await h.store.create([{ name: "app", tenants: ["tenant-a"], access: "write" }]);
		await h.store.rotate("app");
		const code = await runCli(["keys", "rotate", "app", "--finish"], h.deps);
		expect(code).toBe(1);
		expect(h?.stderr()).toContain("--yes");
		// The rotation is still pending.
		expect((await h.store.list())[0]?.rotating).toBe(true);
	});

	it("finishes the rotation with --yes", async () => {
		h = await harness();
		await h.store.create([{ name: "app", tenants: ["tenant-a"], access: "write" }]);
		await h.store.rotate("app");
		const code = await runCli(["keys", "rotate", "app", "--finish", "--yes"], h.deps);
		expect(code).toBe(0);
		expect((await h.store.list())[0]?.rotating).toBe(false);
	});

	it("asks for confirmation and cancels on no", async () => {
		h = await harness({ interactive: true, tty: true, lines: ["n"] });
		await h.store.create([{ name: "app", tenants: ["tenant-a"], access: "write" }]);
		await h.store.rotate("app");
		const code = await runCli(["keys", "rotate", "app", "--finish"], h.deps);
		expect(code).toBe(0);
		expect(h?.stdout()).toContain("Cancelled");
		expect((await h.store.list())[0]?.rotating).toBe(true);
	});

	it("names --finish and --cancel when a rotation is already pending", async () => {
		h = await harness();
		await h.store.create([{ name: "app", tenants: ["tenant-a"], access: "write" }]);
		await h.store.rotate("app");
		const code = await runCli(["keys", "rotate", "app", "--show"], h.deps);
		expect(code).toBe(1);
		expect(h?.stderr()).toContain("--finish");
		expect(h?.stderr()).toContain("--cancel");
	});

	it("cancels a pending rotation with --yes: the old hash goes back", async () => {
		h = await harness();
		const [first] = await h.store.create([{ name: "app", tenants: ["tenant-a"], access: "write" }]);
		await h.store.rotate("app");
		const code = await runCli(["keys", "rotate", "app", "--cancel", "--yes"], h.deps);
		expect(code).toBe(0);
		const [record] = await h.store.load();
		// The old key works again, alone: the new value stops.
		expect(record?.hash).toBe(hashKey(first?.key ?? ""));
		expect(record).not.toHaveProperty("previous_hash");
		expect((await h.store.list())[0]?.rotating).toBe(false);
	});

	it("refuses --finish and --cancel together", async () => {
		const code = await run(["keys", "rotate", "app", "--finish", "--cancel", "--yes"]);
		expect(code).toBe(2);
		expect(h?.stderr()).toContain("exclusive");
	});

	it("refuses --cancel without confirmation when there is no terminal", async () => {
		h = await harness();
		await h.store.create([{ name: "app", tenants: ["tenant-a"], access: "write" }]);
		await h.store.rotate("app");
		const code = await runCli(["keys", "rotate", "app", "--cancel"], h.deps);
		expect(code).toBe(1);
		expect(h?.stderr()).toContain("--yes");
		// The rotation is still pending.
		expect((await h.store.list())[0]?.rotating).toBe(true);
	});

	it("asks for confirmation to cancel and keeps the rotation on no", async () => {
		h = await harness({ interactive: true, tty: true, lines: ["n"] });
		await h.store.create([{ name: "app", tenants: ["tenant-a"], access: "write" }]);
		await h.store.rotate("app");
		const code = await runCli(["keys", "rotate", "app", "--cancel"], h.deps);
		expect(code).toBe(0);
		expect(h?.stdout()).toContain("Cancelled");
		expect((await h.store.list())[0]?.rotating).toBe(true);
	});
});

describe("keys revoke", () => {
	it("shows the tenants and access, then revokes on yes", async () => {
		h = await harness({ interactive: true, tty: true, lines: ["y"] });
		await h.store.create([{ name: "app", tenants: ["tenant-a", "tenant-b"], access: "write" }]);
		const code = await runCli(["keys", "revoke", "app"], h.deps);
		expect(code).toBe(0);
		expect(h?.stdout()).toContain("tenant-a, tenant-b");
		expect(h?.stdout()).toContain("Revoked");
		expect(await h.store.list()).toEqual([]);
	});

	it("cancels on no and keeps the key", async () => {
		h = await harness({ interactive: true, tty: true, lines: ["n"] });
		await h.store.create([{ name: "app", tenants: ["tenant-a"], access: "read" }]);
		const code = await runCli(["keys", "revoke", "app"], h.deps);
		expect(code).toBe(0);
		expect(h?.stdout()).toContain("Cancelled");
		expect(await h.store.list()).toHaveLength(1);
	});

	it("explains that a .env entry moves with keys migrate, then is removed in .env, followed by make up", async () => {
		const code = await run(["keys", "revoke", ".env entry 1", "--yes"]);
		expect(code).toBe(1);
		expect(h?.stderr()).toContain(".env");
		expect(h?.stderr()).toContain("fullrag keys migrate");
		expect(h?.stderr()).toContain("make up");
	});

	it("refuses to revoke without confirmation when there is no terminal", async () => {
		h = await harness();
		await h.store.create([{ name: "app", tenants: ["tenant-a"], access: "write" }]);
		const code = await runCli(["keys", "revoke", "app"], h.deps);
		expect(code).toBe(1);
		expect(h?.stderr()).toContain("--yes");
		expect(await h.store.list()).toHaveLength(1);
	});
});

describe("tenants list", () => {
	it("lists the tenants with their documents and the names of their keys", async () => {
		h = await harness({ env: { API_KEYS: "key-of-the-env-00000:tenant-env" } });
		await h.store.create([{ name: "app", tenants: ["tenant-a"], access: "write" }]);
		const code = await runCli(["tenants", "list"], h.deps);
		expect(code).toBe(0);
		const out = h?.stdout() ?? "";
		expect(out).toContain("tenant-a");
		expect(out).toContain("tenant-env");
		// The keys show by name and access, not only by how many there are; the keys of
		// API_KEYS as `.env entry <n>`. A key without ":read" in API_KEYS writes.
		expect(out).toContain("app (write)");
		expect(out).toContain(".env entry 1 (write)");
		expect(h.counts.asked).toEqual(["tenant-a", "tenant-env"]);
	});

	it("still shows the tenants with ? when Qdrant fails, with one line on stderr", async () => {
		h = await harness({
			countDocuments: async () => {
				throw new Error("The vector store could not complete the operation.");
			},
		});
		await h.store.create([{ name: "app", tenants: ["tenant-a"], access: "write" }]);
		const code = await runCli(["tenants", "list"], h.deps);
		expect(code).toBe(0);
		expect(h?.stdout()).toContain("tenant-a");
		expect(h?.stdout()).toContain("?");
		expect(h?.stderr()).toContain("could not be counted");
	});
});

describe("the menu", () => {
	it("leaves with Esc and exits 0", async () => {
		const code = await run([], { interactive: true, keys: [key.escape] });
		expect(code).toBe(0);
	});

	it("leaves with q and exits 0", async () => {
		const code = await run([], { interactive: true, keys: [key.char("q")] });
		expect(code).toBe(0);
	});

	it("leaves with Ctrl+C and exits 130, cursor visible and raw mode off", async () => {
		const code = await run([], { interactive: true, keys: [key.interrupt] });
		expect(code).toBe(130);
		expect(h?.stdout()).toContain("\x1b[?25h");
		expect(h?.keysDone()).toBeGreaterThan(0);
	});

	it("moves with the arrows and chooses with Enter", async () => {
		// Down to "List keys", then Enter: the list runs and says there are no keys.
		const code = await run([], { interactive: true, tty: true, keys: [key.down, key.enter] });
		expect(code).toBe(0);
		expect(h?.stdout()).toContain("❯ List keys");
		expect(h?.stdout()).toContain("No keys");
	});

	it("moves with the number and with j/k", async () => {
		// "3" jumps to "Rotate a key", j moves to "Revoke a key", Enter chooses it: with no
		// stored keys it says so.
		const code = await run([], {
			interactive: true,
			keys: [key.char("3"), key.char("j"), key.enter],
		});
		expect(code).toBe(0);
		expect(h?.stderr()).toContain("There are no stored keys");
	});

	it("lets the user pick from the stored keys to rotate", async () => {
		h = await harness({
			interactive: true,
			tty: true,
			keys: [key.down, key.down, key.enter, key.enter],
		});
		h.deps.env.FULLRAG_HANDOFF = join(h.dir, "handoff");
		await h.store.create([{ name: "app", tenants: ["tenant-a"], access: "write" }]);
		const code = await runCli([], h.deps);
		expect(code).toBe(0);
		const text = await readFile(join(h.dir, "handoff"), "utf8");
		const [name, value] = text.split("\n")[0]?.split(tab) ?? [];
		expect(name).toBe("app");
		expect(value).toMatch(/^frag_/);
	});

	it("shows one plain line of title under 64 columns", async () => {
		const code = await run([], { interactive: true, keys: [key.char("q")], columns: 40 });
		expect(code).toBe(0);
		const out = h?.stdout() ?? "";
		expect(out).toContain("FULL RAG");
		// No ASCII art block characters under 64 columns.
		expect(out).not.toContain("█");
	});

	it("uses no color with NO_COLOR", async () => {
		const code = await run([], {
			interactive: true,
			keys: [key.char("q")],
			env: { NO_COLOR: "1" },
			tty: true,
		});
		expect(code).toBe(0);
		expect(h?.stdout()).not.toContain("\x1b[38");
	});
});

describe("keys import and export", () => {
	it("exports the keys the service reads, and nothing when there are none", async () => {
		expect(await run(["keys", "export"])).toBe(0);
		expect(h?.stdout()).toBe("");
		await h?.store.create([{ name: "app", tenants: ["tenant-a"], access: "write" }]);
		h = h ?? (await harness());
		expect(await runCli(["keys", "export"], h.deps)).toBe(0);
		const exported = JSON.parse(h?.stdout() ?? "{}") as { version: number; keys: unknown[] };
		expect(exported.version).toBe(1);
		expect(exported.keys).toHaveLength(1);
	});

	it("imports a valid file from stdin and writes it", async () => {
		const file = {
			version: 1,
			keys: [
				{
					id: randomUUID(),
					name: "imported",
					hash: hashKey("imported-key"),
					tenants: ["tenant-a"],
					access: "write",
					created_at: new Date().toISOString(),
				},
			],
		};
		h = await harness({ lines: [JSON.stringify(file)] });
		const code = await runCli(["keys", "import"], h.deps);
		expect(code).toBe(0);
		expect((await h.store.list()).map((view) => view.name)).toEqual(["imported"]);
		expect(await readdir(h.dir)).toContain("keys.json");
	});

	it("imports a whole file that arrives as one chunk of many lines", async () => {
		const text = `${JSON.stringify(
			{
				version: 1,
				keys: [
					{
						id: randomUUID(),
						name: "imported",
						hash: hashKey("imported-key"),
						tenants: ["tenant-a"],
						access: "write",
						created_at: new Date().toISOString(),
					},
				],
			},
			null,
			"\t",
		)}\n`;
		h = await harness({ input: text });
		const code = await runCli(["keys", "import"], h.deps);
		expect(code).toBe(0);
		expect((await h.store.list()).map((view) => view.name)).toEqual(["imported"]);
	});

	it("fails, and writes nothing, when the import input is empty", async () => {
		h = await harness({ input: "  \n" });
		const code = await runCli(["keys", "import"], h.deps);
		expect(code).toBe(1);
		expect(h?.stderr()).toContain("empty");
		expect(await h.store.list()).toEqual([]);
		expect(await readdir(h.dir)).not.toContain("keys.json");
	});

	it("refuses an invalid file and changes nothing", async () => {
		h = await harness({ lines: ["{ not json"] });
		const code = await runCli(["keys", "import"], h.deps);
		expect(code).toBe(1);
		expect(h?.stderr()).toContain("not valid JSON");
		expect(await h.store.list()).toEqual([]);
	});
});

describe("authorizeOperator", () => {
	it("is imported by no HTTP route and not by app.ts", async () => {
		// The check works: the function exists where it should, and the files are read.
		const auth = await readFile(join(process.cwd(), "src", "middlewares", "auth.ts"), "utf8");
		expect(auth).toContain("export function authorizeOperator");
		const routesDir = join(process.cwd(), "src", "routes");
		const files = (await readdir(routesDir)).filter((name) => name.endsWith(".ts"));
		expect(files.length).toBeGreaterThan(0);
		const sources = await Promise.all(files.map((name) => readFile(join(routesDir, name), "utf8")));
		sources.push(await readFile(join(process.cwd(), "src", "app.ts"), "utf8"));
		for (const source of sources) {
			expect(source).not.toContain("authorizeOperator");
		}
	});

	it("brands the tenant of the command, which runs on the machine itself", () => {
		expect(authorizeOperator("tenant-a")).toBe("tenant-a");
	});
});
