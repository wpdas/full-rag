import { spawn } from "node:child_process";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { repo } from "../helpers/pty.js";

// `make backup` and `make restore-keys`: a copy of the script in a temporary folder, so it never
// reads the real .env nor writes to the real backups/, with fake docker and curl.
let dir: string;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "fullrag-snapshot-"));
	mkdirSync(join(dir, "scripts"));
	mkdirSync(join(dir, "bin"));
	copyFileSync(join(repo, "scripts", "snapshot.sh"), join(dir, "scripts", "snapshot.sh"));
	tool(
		"docker",
		`#!/bin/bash
echo "$*" >>"$S/docker-args"
case "$*" in
	*"keys export"*) [ -e "$S/stopped" ] && exit 1; [ -f "$S/keys.json" ] && cat "$S/keys.json"; exit 0 ;;
	*"keys import"*) cat >"$S/imported"; exit "\${IMPORT_EXIT:-0}" ;;
esac
`,
	);
	tool(
		"curl",
		`#!/bin/bash
out=""; prev=""
for a in "$@"; do [ "$prev" = --output ] && out="$a"; prev="$a"; done
if [ -n "$out" ]; then echo snapshot >"$out"; else echo '{"result":{"name":"s1"}}'; fi
`,
	);
});

afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

function tool(name: string, content: string): void {
	writeFileSync(join(dir, "bin", name), content);
	chmodSync(join(dir, "bin", name), 0o755);
}

function run(args: string[], stdin = "", extra: Record<string, string> = {}) {
	return new Promise<{ code: number; output: string }>((done, fail) => {
		const child = spawn("/bin/bash", [join(dir, "scripts", "snapshot.sh"), ...args], {
			cwd: dir,
			env: { PATH: `${join(dir, "bin")}:/usr/bin:/bin`, S: dir, ...extra },
		});
		let output = "";
		child.stdout.on("data", (chunk) => (output += String(chunk)));
		child.stderr.on("data", (chunk) => (output += String(chunk)));
		child.on("error", fail);
		child.on("close", (code) => done({ code: code ?? -1, output }));
		child.stdin.end(stdin);
	});
}

const backups = () => readdirSync(join(dir, "backups")).sort();

describe("make backup", () => {
	it("saves the keys file beside the snapshot, same date, mode 0600", async () => {
		writeFileSync(join(dir, "keys.json"), '{"version":1,"keys":[]}\n');
		const result = await run(["backup"]);
		expect(result.code).toBe(0);
		const [keysFile, snapshot] = backups();
		expect(keysFile).toBe(`${snapshot?.replace("qdrant", "keys").replace(".snapshot", ".json")}`);
		expect(backups()).toHaveLength(2);
		const path = join(dir, "backups", keysFile as string);
		expect(statSync(path).mode & 0o777).toBe(0o600);
		expect(readFileSync(path, "utf8")).toBe('{"version":1,"keys":[]}\n');
		expect(readFileSync(join(dir, "docker-args"), "utf8")).toContain("compose exec -T rag-api");
	});

	it.each([
		["without a keys file", "There is no keys file"],
		["with the API stopped", "the API is not running"],
	])("still backs up the documents %s, and says so", async (label, message) => {
		if (label === "with the API stopped") writeFileSync(join(dir, "stopped"), "");
		const result = await run(["backup"]);
		expect(result.code).toBe(0);
		expect(result.output).toContain(message);
		expect(backups()).toHaveLength(1);
		expect(backups()[0]).toContain("qdrant_");
	});
});

describe("snapshot.sh backup --strict", () => {
	it("fails when the API is not running, after the snapshot is saved", async () => {
		writeFileSync(join(dir, "stopped"), "");
		const result = await run(["backup", "--strict"]);
		expect(result.code).toBe(1);
		expect(result.output).toContain("The keys were not backed up");
		// The snapshot itself was saved before the keys failed.
		expect(backups()).toHaveLength(1);
		expect(backups()[0]).toContain("qdrant_");
	});

	it("succeeds when there is no keys file", async () => {
		// No keys.json fixture: the export is empty, the keys file is missing — that is fine.
		const result = await run(["backup", "--strict"]);
		expect(result.code).toBe(0);
		expect(result.output).toContain("There is no keys file");
		expect(backups()).toHaveLength(1);
	});

	it("succeeds with the keys file, and saves both", async () => {
		writeFileSync(join(dir, "keys.json"), '{"version":1,"keys":[]}\n');
		const result = await run(["backup", "--strict"]);
		expect(result.code).toBe(0);
		expect(backups()).toHaveLength(2);
	});
});

// `backup_keys ... || exit 1` turns `set -e` off inside the function: a step that fails must end
// the script itself, loudly, in both modes — not go unnoticed behind a "Saved".
describe("the keys backup fails loudly when a step fails", () => {
	it.each([
		["make backup", ["backup"] as const],
		["snapshot.sh backup --strict", ["backup", "--strict"] as const],
	])("%s exits 1 when chmod fails, and does not say Saved", async (_label, args) => {
		writeFileSync(join(dir, "keys.json"), '{"version":1,"keys":[]}\n');
		tool("chmod", "#!/bin/bash\nexit 1\n");
		const result = await run([...args]);
		expect(result.code).toBe(1);
		expect(result.output).toContain("could not be made private");
		expect(result.output).not.toContain("Saved backups/keys_");
		// The snapshot was saved before the keys failed.
		expect(backups()).toHaveLength(1);
		expect(backups()[0]).toContain("qdrant_");
	});

	it.each([
		["make backup", ["backup"] as const],
		["snapshot.sh backup --strict", ["backup", "--strict"] as const],
	])("%s exits 1 when mv fails, and does not say Saved", async (_label, args) => {
		writeFileSync(join(dir, "keys.json"), '{"version":1,"keys":[]}\n');
		// The fake mv fails only for the keys file, so the snapshot moves for real.
		tool(
			"mv",
			`#!/bin/bash
for a in "$@"; do case "$a" in *keys_*.json) exit 1 ;; esac; done
exec /bin/mv "$@"`,
		);
		const result = await run([...args]);
		expect(result.code).toBe(1);
		expect(result.output).toContain("Saved backups/qdrant_");
		expect(result.output).toContain("could not be saved");
		expect(result.output).not.toContain("Saved backups/keys_");
	});
});

describe("make restore and restore-keys", () => {
	it("restore says the keys are not changed, and calls no docker", async () => {
		writeFileSync(join(dir, "a.snapshot"), "x");
		const result = await run(["restore", "a.snapshot"], "knowledge_base\n");
		expect(result.code).toBe(0);
		expect(result.output).toContain("keys are not changed");
		expect(existsSync(join(dir, "docker-args"))).toBe(false);
	});

	it.each(["", "yes\n", "restore\n"])("does nothing when the answer is %j", async (answer) => {
		writeFileSync(join(dir, "k.json"), "{}");
		const result = await run(["restore-keys", "k.json"], answer);
		expect(result.code).not.toBe(0);
		expect(result.output).toContain("revoked");
		expect(existsSync(join(dir, "imported"))).toBe(false);
	});

	it("pipes the file to the program after `restore keys`", async () => {
		const content = '{\n\t"version": 1,\n\t"keys": []\n}\n';
		writeFileSync(join(dir, "k.json"), content);
		const result = await run(["restore-keys", "k.json"], "restore keys\n");
		expect(result.code).toBe(0);
		expect(readFileSync(join(dir, "imported"), "utf8")).toBe(content);
		// `run --rm` starts the program even while the service keeps restarting, and the file
		// goes in by redirection: the command the fake docker logged.
		expect(readFileSync(join(dir, "docker-args"), "utf8")).toContain(
			"compose run --rm -T --no-deps rag-api node dist/cli/main.js keys import",
		);
	});

	it("does not claim success when the program refuses the file", async () => {
		writeFileSync(join(dir, "k.json"), "{}");
		const result = await run(["restore-keys", "k.json"], "restore keys\n", { IMPORT_EXIT: "1" });
		expect(result.code).not.toBe(0);
		expect(result.output).not.toContain("Restored the keys");
	});
});
