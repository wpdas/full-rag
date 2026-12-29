import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KeyStore } from "../../src/services/key-store.js";
import { repo } from "../helpers/pty.js";

// Every test here starts real processes, some of them several: 5 s is not enough under load.
vi.setConfig({ testTimeout: 30_000 });

// The program as a real process with pipes, as `docker compose exec -T` runs it: real stdin,
// stdout, stderr and exit codes.
let dir: string;
let file: string;

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "fullrag-proc-"));
	file = join(dir, "keys.json");
});

afterEach(async () => {
	await rm(dir, { recursive: true, force: true });
});

interface Result {
	code: number;
	stdout: string;
	stderr: string;
}

function run(
	args: string[],
	options: { stdin?: string; env?: Record<string, string> } = {},
): Promise<Result> {
	return new Promise((resolveRun, rejectRun) => {
		const child = spawn(process.execPath, ["--import", "tsx", "src/cli/main.ts", ...args], {
			cwd: repo,
			env: { PATH: "/usr/bin:/bin", HOME: dir, KEYS_FILE: file, ...options.env },
		});
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk) => (stdout += String(chunk)));
		child.stderr.on("data", (chunk) => (stderr += String(chunk)));
		child.on("error", rejectRun);
		child.on("close", (code) => resolveRun({ code: code ?? -1, stdout, stderr }));
		child.stdin.end(options.stdin ?? "");
	});
}

const seed = (names: string[]) =>
	new KeyStore(file).create(
		names.map((name) => ({ name, tenants: ["tenant-a"], access: "write" as const })),
	);

const names = async () => (await new KeyStore(file).list()).map((k) => k.name);

/** One line, no stack trace. */
const oneLine = (text: string) => text.trimEnd().split("\n").length === 1;

describe("the backup of the keys, export then import", () => {
	it("restores exactly what was exported, through stdin", async () => {
		await seed(["one", "two"]);
		const exported = await run(["keys", "export"]);
		expect(exported.code).toBe(0);
		await rm(file);

		const imported = await run(["keys", "import"], { stdin: exported.stdout });
		expect(imported.stderr).not.toContain("not valid");
		expect(imported.code).toBe(0);
		expect(await names()).toEqual(["one", "two"]);
		expect((await run(["keys", "export"])).stdout).toBe(exported.stdout);
		expect((await stat(file)).mode & 0o777).toBe(0o600);
	});

	it("restores the file as the store wrote it (a backup copied by hand)", async () => {
		await seed(["one"]);
		const text = await readFile(file, "utf8");
		await rm(file);
		expect((await run(["keys", "import"], { stdin: text })).code).toBe(0);
		expect(await names()).toEqual(["one"]);
	});

	it("changes nothing on empty or truncated input", async () => {
		await seed(["one"]);
		const before = await readFile(file, "utf8");
		for (const stdin of ["", before.slice(0, 40)]) {
			const result = await run(["keys", "import"], { stdin });
			expect(result.code).toBe(1);
			expect(await readFile(file, "utf8")).toBe(before);
		}
	});
});

describe("exit codes and streams", () => {
	it.each([
		["banana"],
		["keys", "banana"],
		["keys", "help", "banana"],
		["tenants", "banana"],
		["help", "banana"],
		["keys", "list", "extra"],
		["keys", "list", "-x"],
		["keys", "rotate"],
		["keys", "revoke", "a", "b"],
		["keys", "create", "--show=yes"],
		["keys", "create", "--show", "--tenant="],
		["keys", "create", "--show", "--tenant", "a", "--access", "admin"],
		["keys", "create", "--show", "--tenant", "a", "--access", "read", "--name="],
		["keys", "create", "--show", "--tenant", "*", "--access", "read"],
	])("exits 2 with one line on stderr for %j %s %s", async (...args) => {
		const result = await run(args.filter((arg): arg is string => typeof arg === "string"));
		expect(result.code).toBe(2);
		expect(result.stdout).toBe("");
		expect(oneLine(result.stderr)).toBe(true);
		expect(await names()).toEqual([]);
	});

	it("accepts --option=value", async () => {
		const result = await run(["keys", "create", "--show", "--tenant=a,b", "--access=pair"]);
		expect(result.code).toBe(0);
		expect(result.stdout).toMatch(/^a-search\tfrag_\S+\na-index\tfrag_\S+\n$/);
		expect(result.stderr).not.toContain("frag_");
	});

	it("needs --tenant and --access without a terminal", async () => {
		const result = await run(["keys", "create", "--show"]);
		expect(result.code).toBe(1);
		expect(oneLine(result.stderr)).toBe(true);
	});

	it("answers an invalid keys file with one line, and leaves it as it is", async () => {
		await writeFile(file, "{ broken");
		for (const args of [
			["keys", "list"],
			["keys", "revoke", "a", "--yes"],
			["keys", "create", "--show", "--tenant", "a", "--access", "read"],
			["tenants", "list"],
		]) {
			const result = await run(args);
			expect(result.code).toBe(1);
			expect(result.stdout).toBe("");
			expect(oneLine(result.stderr)).toBe(true);
		}
		expect(await readFile(file, "utf8")).toBe("{ broken");
	});

	// A tenant id may have 64 characters; the name made from it then does not fit.
	it.each(["pair", "read", "write"])(
		"says why when the name made from a long tenant id is too long (%s)",
		async (access) => {
			const tenant = "t".repeat(60);
			const result = await run([
				"keys",
				"create",
				"--show",
				"--tenant",
				tenant,
				"--access",
				access,
			]);
			expect(result.stderr).not.toContain("unexpected error");
			expect(result.stderr.toLowerCase()).toContain("name");
		},
	);

	it("keeps every key of six commands creating at once", async () => {
		const results = await Promise.all(
			[1, 2, 3, 4, 5, 6].map((n) =>
				run(["keys", "create", "--show", "--tenant", "a", "--access", "pair", "--name", `n${n}`]),
			),
		);
		expect(results.map((r) => r.code)).toEqual([0, 0, 0, 0, 0, 0]);
		expect(await names()).toHaveLength(12);
	});

	it("counts documents as ? with one line on stderr when Qdrant is down, key set", async () => {
		await seed(["one"]);
		const result = await run(["tenants", "list"], {
			env: { QDRANT_URL: "http://127.0.0.1:1", QDRANT_API_KEY: "secret-of-qdrant" },
		});
		expect(result.code).toBe(0);
		// The keys show by name and access, not only by how many there are.
		expect(result.stdout).toMatch(/tenant-a\s+\?\s+one \(write\)/);
		expect(result.stderr).not.toContain("secret-of-qdrant");
		expect(result.stderr.trimEnd().split("\n")).toHaveLength(1);
	});

	it("still lists the tenants when the settings of Qdrant are invalid", async () => {
		await seed(["one"]);
		const result = await run(["tenants", "list"], { env: { QDRANT_URL: "not a url" } });
		expect(result.code).toBe(0);
		expect(result.stdout).toMatch(/tenant-a\s+\?\s+one \(write\)/);
		expect(oneLine(result.stderr)).toBe(true);
	});
});
