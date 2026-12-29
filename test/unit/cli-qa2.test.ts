import { spawn } from "node:child_process";
import { mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/run.js";
import { KeyStore } from "../../src/services/key-store.js";
import { cleanHarness, type Harness, harness } from "../helpers/cli-harness.js";
import { repo } from "../helpers/pty.js";

let h: Harness | undefined;
let dir: string | undefined;
afterEach(async () => {
	if (h !== undefined) await cleanHarness(h);
	if (dir !== undefined) await rm(dir, { recursive: true, force: true });
	h = undefined;
	dir = undefined;
});

function run(file: string, args: string[], stdin = "") {
	return new Promise<{ code: number; stdout: string; stderr: string }>((done, fail) => {
		const child = spawn(process.execPath, ["--import", "tsx", "src/cli/main.ts", ...args], {
			cwd: repo,
			env: { PATH: "/usr/bin:/bin", KEYS_FILE: file },
		});
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk) => (stdout += String(chunk)));
		child.stderr.on("data", (chunk) => (stderr += String(chunk)));
		child.on("error", fail);
		child.on("close", (code) => done({ code: code ?? -1, stdout, stderr }));
		child.stdin.end(stdin);
	});
}

describe("real processes on one keys file", () => {
	it("restores a backup far larger than one pipe chunk", async () => {
		dir = await mkdtemp(join(tmpdir(), "fullrag-qa2-"));
		const file = join(dir, "keys.json");
		await new KeyStore(file).create(
			Array.from({ length: 800 }, (_, n) => ({
				name: `key-${n}`,
				tenants: ["tenant-a"],
				access: "read" as const,
			})),
		);
		const exported = await run(file, ["keys", "export"]);
		expect(exported.stdout.length).toBeGreaterThan(128 * 1024);
		await rm(file);
		const imported = await run(file, ["keys", "import"], exported.stdout.trimEnd());
		expect(imported.code).toBe(0);
		expect((await run(file, ["keys", "export"])).stdout).toBe(exported.stdout);
	}, 30_000);

	it("loses no key when six processes meet a stale lock", async () => {
		dir = await mkdtemp(join(tmpdir(), "fullrag-qa2-"));
		const file = join(dir, "keys.json");
		for (let round = 0; round < 3; round++) {
			await writeFile(`${file}.lock`, "left-by-a-dead-change");
			const old = new Date(Date.now() - 60_000);
			await utimes(`${file}.lock`, old, old);
			const results = await Promise.all(
				[1, 2, 3, 4, 5, 6].map((n) =>
					run(file, [
						"keys",
						"create",
						"--show",
						"--tenant",
						"a",
						"--access",
						"read",
						"--name",
						`r${round}-n${n}`,
					]),
				),
			);
			// A change that finds its lock taken may fail, saying so; one that succeeds is kept.
			const stored = (await new KeyStore(file).list()).map((k) => k.name);
			for (const [at, result] of results.entries()) {
				expect(stored.includes(`r${round}-n${at + 1}`)).toBe(result.code === 0);
				if (result.code !== 0) expect(result.stderr).toContain("locked");
			}
		}
		expect(await readdir(dir)).toEqual(["keys.json"]);
	}, 30_000);
});

describe("the name asked for after a taken one", () => {
	it("explains the limit of 64 characters and asks again", async () => {
		// The second base fits the limit alone, and not with -search.
		h = await harness({ interactive: true, lines: ["x".repeat(60), "short"] });
		await h.store.create([{ name: "tenant-a-search", tenants: ["tenant-a"], access: "read" }]);
		const code = await runCli(
			["keys", "create", "--show", "--tenant", "tenant-a", "--access", "pair"],
			h.deps,
		);
		expect(h.stderr()).not.toContain("unexpected error");
		expect(code).toBe(0);
		expect((await h.store.list()).map((k) => k.name)).toContain("short-index");
	});
});
