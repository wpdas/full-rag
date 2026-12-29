import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KeyStore } from "../../src/services/key-store.js";
import { hasPython, keys, repo, runPty, type Step, terminalRestored } from "../helpers/pty.js";

// Every test here starts several processes: 5 s is not enough under load.
vi.setConfig({ testTimeout: 30_000 });

// Round 3: the flows of docs/CLI.md through the installed link and the launcher, the Ctrl+C
// repeated, and what the launcher says when it is interrupted after a key was delivered.
let state: string;
let bin: string;
const launcher = join(repo, "scripts", "fullrag");

const FAKE_DOCKER = `#!/bin/bash
[ "$1" = inspect ] && { printf true; exit 0; }
shift
sub="$1"; shift
[ "$sub" = ps ] && { echo container; exit 0; }
tty=1
vars=()
while [ "$#" -gt 0 ]; do
	case "$1" in
		-T) tty=0; shift ;;
		-e) vars+=("$2"); shift 2 ;;
		rag-api) shift; break ;;
		*) shift ;;
	esac
done
case "$1" in
	node)
		shift; shift
		inner=(PATH=/usr/bin:/bin "KEYS_FILE=$S/keys.json" QDRANT_URL=http://127.0.0.1:1 "API_KEYS=$API_KEYS")
		[ "$tty" = 1 ] && inner+=(TERM=xterm)
		for v in "\${vars[@]}"; do
			case "$v" in
				FULLRAG_HANDOFF=*) inner+=("FULLRAG_HANDOFF=$S/devshm/\${v##*/}") ;;
				*=*) inner+=("$v") ;;
			esac
		done
		cd "$REPO" && exec env -i "\${inner[@]}" "$NODE" --import tsx src/cli/main.ts "$@"
		;;
	sh) sh -c "$3" sh "$S/devshm/$(basename "$5")" ;;
	rm) rm -f "$S/devshm/\${3##*/}" ;;
esac
`;

function writeTool(name: string, content: string): void {
	writeFileSync(join(bin, name), content);
	chmodSync(join(bin, name), 0o755);
}

beforeEach(() => {
	state = mkdtempSync(join(tmpdir(), "fullrag-qa3-"));
	bin = join(state, "bin");
	mkdirSync(join(state, "devshm"), { recursive: true });
	mkdirSync(bin);
	for (const [tool, path] of [
		["bash", "/bin/bash"],
		["sh", "/bin/sh"],
		["dirname", "/usr/bin/dirname"],
		["basename", "/usr/bin/basename"],
		["readlink", "/usr/bin/readlink"],
		["base64", "/usr/bin/base64"],
		["tr", "/usr/bin/tr"],
		["cat", "/bin/cat"],
		["rm", "/bin/rm"],
		["env", "/usr/bin/env"],
		["stty", "/bin/stty"],
		["mkdir", "/bin/mkdir"],
		["ln", "/bin/ln"],
	] as const) {
		if (existsSync(path)) symlinkSync(path, join(bin, tool));
	}
	writeTool("docker", FAKE_DOCKER);
	writeTool("pbcopy", '#!/bin/bash\ncat >"$S/clip"\n');
});

afterEach(() => {
	rmSync(state, { recursive: true, force: true });
});

const env = (extra: Record<string, string> = {}): Record<string, string> => ({
	PATH: bin,
	HOME: state,
	TERM: "xterm-256color",
	S: state,
	REPO: repo,
	NODE: process.execPath,
	API_KEYS: "",
	...extra,
});

const store = () => new KeyStore(join(state, "keys.json"));
const names = async () => (await store().list()).map((k) => k.name);
const clip = () => readFileSync(join(state, "clip"), "utf8");
const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const handoffs = () => readdirSync(join(state, "devshm"));

const tty = (args: string[], steps: Step[], extra: Record<string, string> = {}) =>
	runPty({ argv: ["/bin/bash", launcher, ...args], env: env(extra), steps });

function piped(file: string, args: string[], extra: Record<string, string> = {}) {
	return new Promise<{ code: number; stdout: string; stderr: string }>((done, fail) => {
		const child = spawn("/bin/bash", [file, ...args], { env: env(extra), cwd: tmpdir() });
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (c) => (stdout += String(c)));
		child.stderr.on("data", (c) => (stderr += String(c)));
		child.on("error", fail);
		child.on("close", (code) => done({ code: code ?? -1, stdout, stderr }));
		child.stdin.end("");
	});
}

const next = { expect: "or s to show it: ", send: "\r" };

describe.skipIf(!hasPython)("docs/CLI.md through the installed link", () => {
	it("installs, runs from another folder and uninstalls", async () => {
		const script = join(repo, "scripts", "install-cli.sh");
		const folder = join(state, "userbin");
		const installed = await piped(script, ["install"], { BIN_DIR: folder });
		expect(installed.code).toBe(0);
		expect(installed.stdout).toContain("export PATH=");
		const link = join(folder, "fullrag");
		for (const flag of ["help", "--help", "-h"]) {
			const help = await piped(link, [flag]);
			expect(help.code).toBe(0);
			expect(help.stdout).toContain("keys create");
		}
		expect((await piped(link, ["--version"])).stdout).toMatch(/\d+\.\d+\.\d+/);
		expect((await piped(link, ["nope"])).code).toBe(2);
		expect((await piped(link, [])).stdout).toContain("keys create");
		expect((await piped(script, ["uninstall"], { BIN_DIR: folder })).code).toBe(0);
		expect(existsSync(link)).toBe(false);
		// Seven starts of the program through tsx: close to 4 s alone, past 5 s under load.
	}, 30_000);

	it("creates with questions, lists, rotates, finishes, cancels and revokes", async () => {
		const asked = await tty(
			["keys", "create"],
			[
				{ expect: "comma separated: ", send: "tenant-a\r" },
				{ expect: "Search only", send: "\r" },
				next,
				next,
			],
		);
		expect(asked.code).toBe(0);
		expect(asked.output).not.toContain("frag_");
		expect(await names()).toEqual(["tenant-a-search", "tenant-a-index"]);

		const several = await tty(
			["keys", "create", "--tenant", "a,b", "--access", "write", "--name", "app"],
			[next],
		);
		expect(several.code).toBe(0);
		const original = sha(clip());

		const hand = "openkey-qa3-0123456789abcdef0123456789";
		const listed = await piped(launcher, ["keys", "list"], { API_KEYS: `${hand}:tenant-a` });
		expect(listed.code).toBe(0);
		expect(listed.stdout).toContain(".env entry 1");
		expect(listed.stdout).not.toContain(hand);
		expect(listed.stdout).not.toContain(original);
		expect(listed.stdout).not.toContain("frag_");

		expect((await tty(["keys", "rotate", "app"], [next])).code).toBe(0);
		expect((await piped(launcher, ["keys", "list"])).stdout).toContain("(rotating)");
		expect((await piped(launcher, ["keys", "rotate", "app", "--show"])).code).toBe(1);
		expect((await piped(launcher, ["keys", "rotate", "app", "--finish"])).code).not.toBe(0);
		expect((await piped(launcher, ["keys", "rotate", "app", "--finish", "--yes"])).code).toBe(0);
		expect((await piped(launcher, ["keys", "rotate", "app", "--show"])).code).toBe(0);
		expect((await piped(launcher, ["keys", "rotate", "app", "--cancel", "--yes"])).code).toBe(0);

		const env1 = await piped(launcher, ["keys", "revoke", ".env entry 1"], {
			API_KEYS: `${hand}:tenant-a`,
		});
		expect(env1.stdout + env1.stderr).toContain("make up");
		const kept = await tty(["keys", "revoke", "app"], [{ expect: "[y/N]", send: "\r" }]);
		expect(kept.output).toContain("search, add, replace and delete a, b");
		expect(await names()).toContain("app");
		expect((await piped(launcher, ["keys", "revoke", "app"])).code).not.toBe(0);
		expect((await piped(launcher, ["keys", "revoke", "app", "--yes"])).code).toBe(0);
		expect(await names()).not.toContain("app");

		const tenants = await piped(launcher, ["tenants", "list"]);
		expect(tenants.code).toBe(0);
		expect(tenants.stdout).toContain("tenant-a-search (read)");
		expect(tenants.stdout).toContain("?");
		expect(tenants.stderr.trim().split("\n")).toHaveLength(1);
		expect(handoffs()).toEqual([]);
	}, 90_000);

	it("needs --show without a terminal, and prints name<TAB>key with it", async () => {
		const refused = await piped(launcher, ["keys", "create", "--tenant", "a", "--access", "read"]);
		expect(refused.code).not.toBe(0);
		expect(await names()).toEqual([]);
		const shown = await piped(launcher, [
			"keys",
			"create",
			"--tenant",
			"a",
			"--access",
			"pair",
			"--show",
		]);
		expect(shown.code).toBe(0);
		expect(shown.stdout).toMatch(/^a-search\tfrag_\S+\na-index\tfrag_\S+\n$/);
		expect(handoffs()).toEqual([]);
	});

	it("follows the message of a pair interrupted midway: revoke the new key and create another", async () => {
		const result = await tty(
			["keys", "create", "--tenant", "tenant-a", "--access", "pair"],
			[{ expect: "or s to show it: ", send: keys.ctrlC }],
		);
		expect(result.output).toContain("Not copied: tenant-a-index.");
		expect((await piped(launcher, ["keys", "revoke", "tenant-a-index", "--yes"])).code).toBe(0);
		const again = await tty(
			["keys", "create", "--tenant", "tenant-a", "--access", "write", "--name", "tenant-a-index"],
			[next],
		);
		expect(again.code).toBe(0);
		expect(await names()).toEqual(["tenant-a-search", "tenant-a-index"]);
	}, 30_000);
});

describe.skipIf(!hasPython)("Ctrl+C after the key was delivered", () => {
	// The key is in the clipboard: nothing may say it was not delivered, or the operator revokes
	// (or cancels the rotation of) a key that is fine.
	const notDelivered = /was not delivered|Not copied/;

	it("says nothing false at the last prompt of a single key", async () => {
		const result = await tty(
			["keys", "create", "--tenant", "a", "--access", "read"],
			[{ expect: "or s to show it: ", send: keys.ctrlC }],
		);
		expect(result.output).toContain("copied to the clipboard");
		expect(result.output).not.toMatch(notDelivered);
	});

	it("says nothing false at the last prompt of a pair", async () => {
		const result = await tty(
			["keys", "create", "--tenant", "a", "--access", "pair"],
			[next, { expect: "or s to show it: ", send: keys.ctrlC }],
		);
		expect(result.output).not.toMatch(notDelivered);
	});

	it("says nothing false at the prompt of a rotation", async () => {
		await store().create([{ name: "app", tenants: ["tenant-a"], access: "write" }]);
		const result = await tty(
			["keys", "rotate", "app"],
			[{ expect: "or s to show it: ", send: keys.ctrlC }],
		);
		expect(result.output).not.toMatch(notDelivered);
	});
});

// Round 4, J1: after the handoff was read an interrupt knows the whole delivery. An empty
// list then means every key reached the operator (or none existed): silence, not the false
// alarm that would make the operator revoke or cancel a key that is fine.
describe.skipIf(!hasPython)("an interrupt after the handoff was read", () => {
	it("one key copied, Ctrl+C at the last prompt: exit 130 and no advice to cut it", async () => {
		const result = await tty(
			["keys", "create", "--tenant", "a", "--access", "read"],
			[{ expect: "or s to show it: ", send: keys.ctrlC }],
		);
		expect(result.code).toBe(130);
		expect(result.output).toContain("copied to the clipboard");
		expect(result.output).not.toContain("was not delivered");
		expect(result.output).not.toContain("Not copied");
		expect(result.output).not.toContain("--cancel");
	});

	it("keys list interrupted during the cleanup says nothing false", async () => {
		// `keys list` creates no key, but the launcher still reads and cleans up the handoff.
		// The fake docker marks the cleanup and waits in it, so the Ctrl+C arrives while the
		// cleanup runs: the handoff was read, with no name in it, and nothing may be said.
		symlinkSync("/bin/sleep", join(bin, "sleep"));
		writeTool(
			"docker",
			// The cleanup waits at the start, marked, so the interrupt lands inside it; the
			// marker is kept so the trap's own cleanup does not wait again.
			FAKE_DOCKER.replace(
				"rm) rm -f",
				'rm) printf "CLEANING\\n"; [ -e "$S/cleaning" ] || { : >"$S/cleaning"; sleep 5; }; rm -f',
			),
		);
		await store().create([{ name: "app", tenants: ["tenant-a"], access: "write" }]);
		const result = await tty(["keys", "list"], [{ expect: "CLEANING", send: keys.ctrlC }]);
		expect(result.code).toBe(130);
		// The table is there: the output is not empty, and the interrupt said nothing false.
		expect(result.output).toContain("app");
		expect(result.output).not.toContain("was not delivered");
		expect(result.output).not.toContain("Not copied");
		expect(result.output).not.toContain("--cancel");
	});
});

// Round 4, J2: the Enter past a failed copy ends the delivery with the key named, not cleared
// in silence: the key exists and never reached the operator.
describe.skipIf(!hasPython)("the Enter past a failed copy", () => {
	it("names the key and exits 1 instead of finishing in silence", async () => {
		// No clipboard tool, and the terminal of OSC 52 cannot be written (it is a folder):
		// the copy fails. The Enter at the last prompt must not end the delivery in silence.
		rmSync(join(bin, "pbcopy"));
		const result = await tty(
			["keys", "create", "--tenant", "a", "--access", "read"],
			[{ expect: "Could not copy the key", send: "\r" }],
			{ FULLRAG_TTY: state },
		);
		expect(result.output).toContain("Could not copy the key");
		expect(result.code).toBe(1);
		expect(result.output).toContain("Not copied: a-search");
		expect(result.output).toContain("fullrag keys revoke");
		// The key exists: the message names a real key, not a false one.
		expect(await names()).toContain("a-search");
	});
});

// Round 4, nearby cases: a pair with one failed copy, `s` after a failed copy, the end of the
// input, and an interrupt at the other stages.
describe.skipIf(!hasPython)("a delivery where copies fail or are interrupted", () => {
	const prompt = "or s to show it: ";
	const single = ["keys", "create", "--tenant", "a", "--access", "read"];
	const pair = ["keys", "create", "--tenant", "a", "--access", "pair"];
	// No terminal for OSC 52 (a folder), so a failed pbcopy means the key did not leave.
	const noTerminal = () => ({ FULLRAG_TTY: state });
	/** A pbcopy that fails on the given call only. */
	const failingCall = (call: number) => {
		symlinkSync("/usr/bin/touch", join(bin, "touch"));
		writeTool(
			"pbcopy",
			`#!/bin/bash\ncat >/dev/null\nif [ ! -e "$S/one" ]; then n=1; touch "$S/one"; else n=2; fi\n[ "$n" != ${call} ]\n`,
		);
	};

	it.each([
		[1, "a-search", "a-index"],
		[2, "a-index", "a-search"],
	])("a pair whose copy %i fails names only that key, exit 1", async (call, lost, sent) => {
		failingCall(call);
		const result = await tty(pair, [next, next], noTerminal());
		expect(result.code).toBe(1);
		expect(result.output).toContain(`Not copied: ${lost}.`);
		expect(result.output).not.toMatch(new RegExp(`Not copied: [^\\n]*${sent}`));
	});

	it.each([
		["Enter", "\r", 0],
		["end of input", keys.ctrlD, 0],
		["Ctrl+C", keys.ctrlC, 130],
	])("`s` after a failed copy delivers it: then %s says nothing", async (_, send, code) => {
		rmSync(join(bin, "pbcopy"));
		const result = await tty(
			single,
			[
				{ expect: prompt, send: "s\r" },
				{ expect: prompt, send },
			],
			noTerminal(),
		);
		expect(result.code).toBe(code);
		expect(result.output).toContain("frag_");
		expect(result.output).not.toContain("Not copied");
		expect(result.output).not.toContain("--cancel");
	});

	it("Ctrl+C at the second prompt after a failed first copy names the first only", async () => {
		failingCall(1);
		const result = await tty(pair, [next, { expect: prompt, send: keys.ctrlC }], noTerminal());
		expect(result.code).toBe(130);
		expect(result.output).toContain("Not copied: a-search.");
	});

	it("the end of the input at the last prompt, all copied, is a normal end", async () => {
		const result = await tty(single, [{ expect: prompt, send: keys.ctrlD }]);
		expect(result.code).toBe(0);
		expect(result.output).not.toContain("Not copied");
	});

	it("the end of the input at the first prompt of a pair names the second", async () => {
		const result = await tty(pair, [{ expect: prompt, send: keys.ctrlD }]);
		expect(result.code).toBe(1);
		expect(result.output).toContain("Not copied: a-index.");
	});

	it.each([
		[
			"the read of the handoff",
			"sh)",
			'sh) printf "STAGE\\n" >&2; sleep 5;',
			"A new key may exist",
		],
		["the cleanup after a create", "rm)", "rm) WAIT;", "Not copied: a-search."],
	])("Ctrl+C during %s still warns", async (_, from, to, expected) => {
		symlinkSync("/bin/sleep", join(bin, "sleep"));
		const wait = 'printf "STAGE\\n"; [ -e "$S/w" ] || { : >"$S/w"; sleep 5; }';
		writeTool("docker", FAKE_DOCKER.replace(`\t${from} `, `\t${to.replace("WAIT", wait)} `));
		const result = await tty(single, [{ expect: "STAGE", send: keys.ctrlC }]);
		expect(result.code).toBe(130);
		expect(result.output).toContain(expected);
	});

	it.each([
		["SIGTERM", 143],
		["SIGHUP", 129],
		["SIGINT", 130],
	] as const)("%s after the only key was copied says nothing", async (signal, code) => {
		writeTool(
			"docker",
			FAKE_DOCKER.replace(
				"shift; shift\n",
				`for v in "\${vars[@]}"; do case "$v" in FULLRAG_HANDOFF=*) printf 'a\\tfrag_x\\n' >"$S/devshm/\${v##*/}";; esac; done; exit 0\n`,
			),
		);
		const child = spawn("/bin/bash", [launcher, "keys", "create"], {
			env: env(),
			detached: true,
			stdio: ["pipe", "pipe", "pipe"],
		});
		let output = "";
		const prompted = new Promise<void>((done) => {
			child.stdout.on("data", (chunk) => {
				output += String(chunk);
				if (output.includes(prompt)) done();
			});
		});
		child.stderr.on("data", (chunk) => (output += String(chunk)));
		const closed = new Promise<number | null>((done) => child.on("close", done));
		await prompted;
		process.kill(-(child.pid as number), signal);
		expect(await closed).toBe(code);
		expect(output).not.toContain("Not copied");
		expect(output).not.toContain("was not delivered");
	});
});

// Prints what each finding of round 2 looks like now, for the evidence: skipped unless
// QA_CAPTURE=1.
describe.skipIf(process.env.QA_CAPTURE !== "1")("the output of the findings", () => {
	const direct = (
		args: string[],
		steps: Step[],
		extra: { cols?: number; preload?: string[] } = {},
	) =>
		runPty({
			argv: [
				process.execPath,
				...(extra.preload ?? []),
				"--import",
				"tsx",
				"src/cli/main.ts",
				...args,
			],
			env: {
				PATH: "/usr/bin:/bin",
				HOME: state,
				TERM: "xterm-256color",
				KEYS_FILE: join(state, "keys.json"),
				FULLRAG_HANDOFF: join(state, "handoff"),
			},
			steps,
			...(extra.cols !== undefined && { cols: extra.cols }),
		});
	const show = (label: string, r: { output: string; code: number }) =>
		process.stdout.write(
			`\n=== ${label} (exit ${r.code})\n${JSON.stringify(r.output).replaceAll("\\r\\n", "\n")}\n`,
		);

	it("captures", async () => {
		rmSync(join(bin, "pbcopy"));
		const none = { FULLRAG_TTY: state };
		const prompt = "or s to show it: ";
		show(
			"F8 pair ctrl-c",
			await tty(
				["keys", "create", "--tenant", "tenant-a", "--access", "pair"],
				[{ expect: prompt, send: keys.ctrlC }],
				none,
			),
		);
		show(
			"F8 single ctrl-d",
			await tty(
				["keys", "create", "--tenant", "b", "--access", "read"],
				[{ expect: prompt, send: keys.ctrlD }],
				none,
			),
		);
		show(
			"F14 enter past a failed copy",
			await tty(["keys", "create", "--tenant", "c", "--access", "read"], [next], none),
		);
		await store().create([{ name: "d-search", tenants: ["d"], access: "read" }]);
		show(
			"F9 name taken after down arrow",
			await direct(
				["keys", "create"],
				[
					{ expect: "comma separated: ", send: "d\r" },
					{ expect: "Search only", send: "\x1b[B\r" },
					{ expect: "another base name: ", send: "other\r" },
				],
			),
		);
		show("F10 50 columns", await direct([], [{ expect: "Quit", send: "q" }], { cols: 50 }));
		show(
			"F11 ctrl-c, slow raw mode",
			await direct([], [{ expect: "Quit", send: keys.ctrlC }], {
				preload: ["--import", "./test/helpers/slow_raw.mjs"],
			}),
		);
		await store().create([{ name: "e-search", tenants: ["e"], access: "read" }]);
		show(
			"F12 long name after taken",
			await direct(
				["keys", "create", "--show", "--tenant", "e", "--access", "pair"],
				[
					{ expect: "another base name: ", send: `${"x".repeat(60)}\r` },
					{ expect: "another base name: ", send: "short\r" },
				],
			),
		);
	}, 90_000);
});

describe.skipIf(!hasPython)("Ctrl+C in the menu, repeated", () => {
	it.each(Array.from({ length: 10 }, (_, i) => i))(
		"run %i leaves the cursor visible and the terminal restored",
		async () => {
			const result = await runPty({
				argv: [process.execPath, "--import", "tsx", "src/cli/main.ts"],
				env: {
					PATH: "/usr/bin:/bin",
					HOME: state,
					TERM: "xterm-256color",
					KEYS_FILE: join(state, "keys.json"),
				},
				// No wait after the menu shows: the earliest moment a user could press it.
				steps: [{ expect: "Quit", send: keys.ctrlC, delay: 0 } as Step],
			});
			expect(result.code).toBe(130);
			expect(result.output.lastIndexOf("\x1b[?25h")).toBeGreaterThan(
				result.output.lastIndexOf("\x1b[?25l"),
			);
			expect(terminalRestored(result.stty)).toBe(true);
		},
	);
});
