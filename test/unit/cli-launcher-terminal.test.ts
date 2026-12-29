import { execFileSync, spawn, spawnSync } from "node:child_process";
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
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hashKey, KeyStore } from "../../src/services/key-store.js";
import { hasPython, keys, repo, runPty, type Step, terminalRestored } from "../helpers/pty.js";

// Every test here starts several processes: 5 s is not enough under load.
vi.setConfig({ testTimeout: 30_000 });

// The real launcher, in a real terminal, with a fake docker that runs the real program the way
// `docker compose exec` would: only the variables given with -e reach it, plus the TERM=xterm
// that Docker sets for a terminal. The PATH holds no real docker nor real clipboard tool.
const launcher = join(repo, "scripts", "fullrag");
let state: string;
let bin: string;
/** The git dir of the repository where the tests run, before the test: no test writes it. */
let gitBefore: Record<string, string>;

/**
 * The update machinery writes its cache in the git dir of the repository it runs in, and the
 * session tests run the real launcher of the real repository. No test may write that .git: the
 * shared env() turns UPDATE_CHECK off everywhere but the update tests, which run in temporary
 * repositories. These are the entries of the real git dir that the update machinery owns — the
 * cache, its lock, the takeover and the temp writes — before and after every test.
 */
const gitUpdateEntries = (): Record<string, string> => {
	const entries: Record<string, string> = {};
	// Asked of git, not `.git`: in a linked worktree that is a file.
	const git = spawnSync("git", ["rev-parse", "--absolute-git-dir"], {
		cwd: repo,
		encoding: "utf8",
	});
	const gitDir = (git.stdout ?? "").trim();
	if (git.status !== 0 || !existsSync(gitDir)) return entries;
	for (const name of readdirSync(gitDir)) {
		if (!name.startsWith("fullrag-update")) continue;
		const path = join(gitDir, name);
		entries[name] = statSync(path).isDirectory() ? "<dir>" : readFileSync(path, "utf8");
	}
	return entries;
};

beforeEach(() => {
	state = mkdtempSync(join(tmpdir(), "fullrag-launch-"));
	bin = join(state, "bin");
	mkdirSync(join(state, "devshm"), { recursive: true });
	mkdirSync(bin);
	// Only what the launcher and the fake docker need, so `command -v pbcopy` finds the fake or
	// nothing. The fake docker reads the handoff with `sh`, as the container has it.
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
		["sleep", "/bin/sleep"],
		["env", "/usr/bin/env"],
		["stty", "/bin/stty"],
	] as const) {
		if (existsSync(path)) symlinkSync(path, join(bin, tool));
	}
	writeTool("docker", FAKE_DOCKER);
	// The launcher chooses the opener by `uname -s`: the tests say which system it is. The
	// default is Darwin, the macOS way — the admin test opens with a fake `open`.
	writeFileSync(join(state, "uname-s"), "Darwin\n");
	writeTool("uname", `#!/usr/bin/env bash\ncat "$S/uname-s"\n`);
	gitBefore = gitUpdateEntries();
});

afterEach(() => {
	rmSync(state, { recursive: true, force: true });
	// No test wrote the git dir of the repository where the tests run.
	expect(gitUpdateEntries()).toEqual(gitBefore);
});

const FAKE_DOCKER = `#!/bin/bash
printf '%s\\0' "$@" >>"$S/docker-args"
[ "$1" = inspect ] && { printf true; exit 0; }
shift # compose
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
		shift; shift # node dist/cli/main.js
		inner=(PATH=/usr/bin:/bin "KEYS_FILE=$S/keys.json")
		# The container's own environment carries API_KEYS — Compose reads .env — and the
		# program reads what the running service has: the fake passes it from the launcher's
		# environment, which the tests set. The launcher itself never passes it as an argument.
		[ -n "\${API_KEYS:-}" ] && inner+=("API_KEYS=$API_KEYS")
		[ "$tty" = 1 ] && inner+=(TERM=xterm)
		for v in "\${vars[@]}"; do
			case "$v" in
				FULLRAG_HANDOFF=*) inner+=("FULLRAG_HANDOFF=$S/devshm/\${v##*/}") ;;
				*=*) inner+=("$v") ;;
				*) [ -n "\${!v+x}" ] && inner+=("$v=\${!v}") ;;
			esac
		done
		# The pids of the program and of the launcher that ran it, for the tests that check no
		# process is left behind: the exec below replaces this shell with the program, keeping
		# the pid; $PPID is the launcher — the session's round, or the one-shot launcher.
		printf '%s\\n' "$$" "$PPID" >>"$S/program-pids"
		cd "$REPO" && exec env -i "\${inner[@]}" "$NODE" --import tsx src/cli/main.ts "$@"
		;;
	sh)
		# The launcher reads the handoff with a shell snippet: run it against the fake /dev/shm.
		shift # sh
		shift # -c
		script="$1"; shift
		shift # $0 of the snippet
		[ -e "$S/read-fails" ] && exit 1
		sh -c "$script" sh "$S/devshm/$(basename "\${1:-}")"
		;;
	cat) cat "$S/devshm/\${2##*/}" 2>/dev/null ;;
	rm) rm -f "$S/devshm/\${3##*/}" ;;
esac
`;

function writeTool(name: string, content: string): void {
	writeFileSync(join(bin, name), content);
	chmodSync(join(bin, name), 0o755);
}

/** A clipboard tool that keeps the exact bytes and its arguments. */
const clipboard = (name: string) =>
	writeTool(name, `#!/bin/bash\nprintf '%s\\n' "$*" >"$S/${name}-args"\ncat >"$S/${name}-clip"\n`);

const env = (extra: Record<string, string> = {}): Record<string, string> => ({
	PATH: bin,
	HOME: state,
	TERM: "xterm-256color",
	S: state,
	REPO: repo,
	NODE: process.execPath,
	// The update check off: these tests run the real launcher of the real repository, and the
	// session's background check would write its cache — and ask GitHub — in the git dir of the
	// repository where the tests run. Only the update tests turn it on, in temporary ones.
	UPDATE_CHECK: "false",
	...extra,
});

const read = (name: string) => readFileSync(join(state, name), "utf8");
const handoffs = () => readdirSync(join(state, "devshm"));
const create = ["keys", "create", "--tenant", "tenant-a", "--access", "pair"];
const store = () => new KeyStore(join(state, "keys.json"));

/** The key of a clipboard or of the screen belongs to the record of that name. */
async function isKeyOf(value: string, name: string): Promise<boolean> {
	const { createHash } = await import("node:crypto");
	const records = await store().load();
	return records.some(
		(r) => r.name === name && r.hash === createHash("sha256").update(value).digest("hex"),
	);
}

/** The key belonged to the record of that name at some point: a rotation keeps the old hash as
 * `previous_hash`, so a copy made before the rotation still belongs to the key. */
async function isKeyOfEver(value: string, name: string): Promise<boolean> {
	const { createHash } = await import("node:crypto");
	const records = await store().load();
	const hash = createHash("sha256").update(value).digest("hex");
	return records.some((r) => r.name === name && (r.hash === hash || r.previous_hash === hash));
}

const onePair = [
	{ expect: "or s to show it: ", send: "\r" },
	{ expect: "or s to show it: ", send: "\r" },
];

describe.skipIf(!hasPython)("the launcher in a real terminal, with the real program", () => {
	it("creates a pair and copies the exact key, never showing it nor passing it as argument", async () => {
		clipboard("pbcopy");
		const result = await runPty({
			argv: ["/bin/bash", launcher, ...create],
			env: env(),
			steps: onePair,
		});
		expect(result.code).toBe(0);
		expect(result.output).not.toContain("frag_");
		expect(read("docker-args")).not.toContain("frag_");
		expect(read("pbcopy-args")).toBe("\n");
		const copied = read("pbcopy-clip");
		expect(copied).toMatch(/^frag_[A-Za-z0-9_-]{43}$/);
		expect(await isKeyOf(copied, "tenant-a-index")).toBe(true);
		expect(handoffs()).toEqual([]);
		expect(terminalRestored(result.stty)).toBe(true);
	});

	it.each([
		["wl-copy", { WAYLAND_DISPLAY: "wayland-0" }, ""],
		["xclip", { DISPLAY: ":0" }, "-selection clipboard"],
		["xsel", { DISPLAY: ":0" }, "--input --clipboard"],
	])("copies with %s", async (tool, display, args) => {
		clipboard(tool);
		const result = await runPty({
			argv: ["/bin/bash", launcher, ...create],
			env: env(display),
			steps: onePair,
		});
		expect(result.code).toBe(0);
		expect(read(`${tool}-args`)).toBe(`${args}\n`);
		expect(await isKeyOf(read(`${tool}-clip`), "tenant-a-index")).toBe(true);
	});

	it.each([
		["wl-copy", { WAYLAND_DISPLAY: "wayland-0" }, "wl-copy"],
		["xclip", { DISPLAY: ":0" }, "xclip -selection clipboard"],
	])(
		"runs %s in a session of its own, so Ctrl+C at the last prompt leaves the key",
		async (tool, display, command) => {
			clipboard(tool);
			writeFileSync(
				join(bin, "setsid"),
				`#!/bin/bash\nprintf '%s\\n' "$*" >>"${join(state, "setsid-args")}"\nexec "$@"\n`,
				{ mode: 0o755 },
			);
			const result = await runPty({
				argv: ["/bin/bash", launcher, ...create],
				env: env(display),
				steps: onePair,
			});
			expect(result.code).toBe(0);
			// One call per key of the pair; the key itself is never an argument.
			expect(read("setsid-args")).toBe(`${command}\n${command}\n`);
			expect(await isKeyOf(read(`${tool}-clip`), "tenant-a-index")).toBe(true);
		},
	);

	it.each([
		["SSH_TTY", { SSH_TTY: "/dev/ttys009" }],
		["no clipboard tool", {}],
	])("sends OSC 52 to the terminal with %s", async (label, extra) => {
		if (label === "SSH_TTY") clipboard("pbcopy");
		const result = await runPty({
			argv: ["/bin/bash", launcher, "keys", "create", "--tenant", "a", "--access", "read"],
			env: env(extra as Record<string, string>),
			steps: [
				{ expect: "or s to show it: ", send: "s\r" },
				{ expect: "or s to show it: ", send: "\r" },
			],
		});
		// biome-ignore lint/suspicious/noControlCharactersInRegex: the OSC 52 sequence.
		const base64 = /\x1b\]52;c;([A-Za-z0-9+/=]+)\x07/.exec(result.output)?.[1] ?? "";
		const value = Buffer.from(base64, "base64").toString();
		expect(await isKeyOf(value, "a-search")).toBe(true);
		expect(result.output).toContain("Sent to the clipboard of your terminal");
		// `s` then shows the same key.
		expect(result.output.split(value)).toHaveLength(2);
		expect(existsSync(join(state, "pbcopy-clip"))).toBe(false);
	});

	it("leaves no handoff file when Ctrl+C is pressed at the copy prompt", async () => {
		clipboard("pbcopy");
		const result = await runPty({
			argv: ["/bin/bash", launcher, ...create],
			env: env(),
			steps: [{ expect: "or s to show it: ", send: keys.ctrlC }],
		});
		expect(result.code).toBe(130);
		expect(handoffs()).toEqual([]);
		expect(result.output).not.toContain("frag_");
		// The key that was never copied is named, with how to replace it.
		expect(result.output).toContain("Not copied: tenant-a-index");
		expect(result.output).toContain("fullrag keys revoke");
		expect(terminalRestored(result.stty)).toBe(true);
	});

	it("passes the exit code of the program on", async () => {
		const cases: [string[], number][] = [
			[["banana"], 2],
			[["keys", "revoke", "ghost", "--yes"], 1],
			[["--version"], 0],
		];
		for (const [args, code] of cases) {
			const result = await runPty({ argv: ["/bin/bash", launcher, ...args], env: env() });
			expect(result.code).toBe(code);
		}
	});

	it("leaves the menu with Ctrl+C: exit 130", async () => {
		const result = await runPty({
			argv: ["/bin/bash", launcher],
			env: env(),
			steps: [{ expect: "Quit", send: keys.ctrlC }],
		});
		expect(result.code).toBe(130);
		expect(terminalRestored(result.stty)).toBe(true);
	});

	// docker sets TERM=xterm inside the container whatever the terminal of the host is: the
	// colors of the menu depend on the launcher passing the host's terminal settings on.
	it.each([
		["TERM=xterm-256color", {}, "\x1b[38;5;"],
		["COLORTERM=truecolor", { COLORTERM: "truecolor" }, "\x1b[38;2;"],
	])("colors the title of the menu with %s on the host", async (_, extra, code) => {
		const result = await runPty({
			argv: ["/bin/bash", launcher],
			env: env(extra as Record<string, string>),
			steps: [{ expect: "Quit", send: "q" }],
		});
		expect(result.output).toContain(code);
	});

	it("keeps the menu without color with NO_COLOR on the host", async () => {
		const result = await runPty({
			argv: ["/bin/bash", launcher],
			env: env({ NO_COLOR: "1" }),
			steps: [{ expect: "Quit", send: "q" }],
		});
		expect(result.output).not.toContain("\x1b[38");
	});
});

describe.skipIf(!hasPython)("the launcher when no copy can be made", () => {
	// No clipboard tool, and the terminal of OSC 52 cannot be written (it is a folder): the key
	// was not delivered, so leaving at the prompt must name it.
	it.each([
		["Ctrl+C", keys.ctrlC],
		["Ctrl+D", keys.ctrlD],
	])("names the keys that never left, the current one too, on %s", async (_, send) => {
		const result = await runPty({
			argv: ["/bin/bash", launcher, ...create],
			env: env({ FULLRAG_TTY: state }),
			steps: [{ expect: "or s to show it: ", send }],
		});
		expect(result.output).toContain("Could not copy the key");
		expect(result.output).toContain("Not copied: tenant-a-search, tenant-a-index");
		expect(result.code).not.toBe(0);
	});

	it("does not exit 0 in silence when the only key never left", async () => {
		const result = await runPty({
			argv: ["/bin/bash", launcher, "keys", "create", "--tenant", "a", "--access", "read"],
			env: env({ FULLRAG_TTY: state }),
			steps: [{ expect: "or s to show it: ", send: keys.ctrlD }],
		});
		expect(result.output).toContain("Not copied: a-search");
		expect(result.code).not.toBe(0);
	});
});

describe.skipIf(!hasPython)("the colors and the rotation through the launcher", () => {
	const menu = (extra: Record<string, string>) =>
		runPty({
			argv: ["/bin/bash", launcher],
			env: env(extra),
			steps: [{ expect: "Quit", send: "q" }],
		});

	it("uses the 16 basic colors with TERM=xterm", async () => {
		const result = await menu({ TERM: "xterm" });
		expect(result.output).toContain("\x1b[91m");
		expect(result.output).not.toContain("\x1b[38;");
	});

	it("uses no color nor style with TERM=dumb", async () => {
		const result = await menu({ TERM: "dumb" });
		// biome-ignore lint/suspicious/noControlCharactersInRegex: any SGR sequence.
		expect(result.output).not.toMatch(/\x1b\[[0-9;]*m/);
	});

	it("rotates and then cancels: the old hash is back, alone", async () => {
		clipboard("pbcopy");
		await store().create([{ name: "app", tenants: ["tenant-a"], access: "write" }]);
		const [before] = await store().load();
		const rotated = await runPty({
			argv: ["/bin/bash", launcher, "keys", "rotate", "app"],
			env: env(),
			steps: [{ expect: "or s to show it: ", send: "\r" }],
		});
		expect(rotated.code).toBe(0);
		expect(await isKeyOf(read("pbcopy-clip"), "app")).toBe(true);
		const cancelled = await runPty({
			argv: ["/bin/bash", launcher, "keys", "rotate", "app", "--cancel"],
			env: env(),
			steps: [{ expect: "[y/N] ", send: "y\r" }],
		});
		expect(cancelled.code).toBe(0);
		const [after] = await store().load();
		expect(after?.hash).toBe(before?.hash);
		expect(after).not.toHaveProperty("previous_hash");
	});
});

describe("the launcher interrupted while the program runs", () => {
	it("deletes the handoff file", async () => {
		// The program writes the handoff and stays: the interrupt arrives during it.
		writeTool(
			"docker",
			FAKE_DOCKER.replace(
				"shift; shift # node dist/cli/main.js",
				`for v in "\${vars[@]}"; do case "$v" in FULLRAG_HANDOFF=*) echo "a\tfrag_left" >"$S/devshm/\${v##*/}";; esac; done; : >"$S/started"; sleep 5; exit 0`,
			),
		);
		const child = spawn("/bin/bash", [launcher, "keys", "create", "--show"], {
			env: env(),
			detached: true,
			stdio: "ignore",
		});
		const closed = new Promise<number | null>((done) => child.on("close", done));
		while (!existsSync(join(state, "started"))) await new Promise((r) => setTimeout(r, 50));
		// As a terminal does: the signal reaches the whole process group.
		process.kill(-(child.pid as number), "SIGINT");
		expect(await closed).toBe(130);
		expect(handoffs()).toEqual([]);
	});

	it("removes the handoff file when the terminal closes (HUP)", async () => {
		writeTool(
			"docker",
			FAKE_DOCKER.replace(
				"shift; shift # node dist/cli/main.js",
				`for v in "\${vars[@]}"; do case "$v" in FULLRAG_HANDOFF=*) echo "a\tfrag_left" >"$S/devshm/\${v##*/}";; esac; done; : >"$S/started"; sleep 5; exit 0`,
			),
		);
		const child = spawn("/bin/bash", [launcher, "keys", "create", "--show"], {
			env: env(),
			detached: true,
			stdio: "ignore",
		});
		const closed = new Promise<number | null>((done) => child.on("close", done));
		while (!existsSync(join(state, "started"))) await new Promise((r) => setTimeout(r, 50));
		process.kill(-(child.pid as number), "SIGHUP");
		expect(await closed).toBe(129);
		expect(handoffs()).toEqual([]);
	});

	// The interrupt tests share the shape: the fake program writes the handoff and stays, so
	// the interrupt arrives while it runs — the handoff was not read yet.
	const stayingProgram = (writeHandoff: boolean) =>
		FAKE_DOCKER.replace(
			"shift; shift # node dist/cli/main.js",
			`${
				writeHandoff
					? `for v in "\${vars[@]}"; do case "$v" in FULLRAG_HANDOFF=*) echo "a\tfrag_left" >"$S/devshm/\${v##*/}";; esac; done; `
					: ""
			}: >"$S/started"; sleep 5; exit 0`,
		);
	// The interrupt arrives while the fake program runs, and the child leaves with the code of
	// the signal; the stdout is whole once it has gone.
	const interruptDuring = async (
		args: string[],
		signal: NodeJS.Signals = "SIGINT",
		extra: Record<string, string> = {},
	) => {
		const child = spawn("/bin/bash", [launcher, ...args], {
			env: env(extra),
			detached: true,
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stdout = "";
		child.stdout.on("data", (chunk) => (stdout += String(chunk)));
		const closed = new Promise<number | null>((done) => child.on("close", done));
		while (!existsSync(join(state, "started"))) await new Promise((r) => setTimeout(r, 50));
		process.kill(-(child.pid as number), signal);
		const code = await closed;
		return { code, stdout };
	};

	it("says a key may exist when the interrupt comes before the handoff is read", async () => {
		writeTool("docker", stayingProgram(true));
		// `keys create` creates a key, and no `--show`: the interrupt warns of the key.
		const { code, stdout } = await interruptDuring(["keys", "create"]);
		expect(code).toBe(130);
		expect(handoffs()).toEqual([]);
		// The guide is the general one: it points to the list of keys and to the two cases.
		expect(stdout).toContain("fullrag keys list");
		expect(stdout).toContain("fullrag keys revoke");
		expect(stdout).toContain("fullrag keys rotate");
		expect(stdout).toContain("the old key still works");
	});

	it("says nothing of keys when the command creates none, interrupted before the handoff is read", async () => {
		writeTool("docker", stayingProgram(false));
		// `keys list` creates no key: an interrupt says nothing of them.
		const { code, stdout } = await interruptDuring(["keys", "list"]);
		expect(code).toBe(130);
		expect(stdout).not.toContain("may exist");
		expect(stdout).not.toContain("Not copied");
	});

	it("says nothing of keys when --show was given, interrupted before the handoff is read", async () => {
		writeTool("docker", stayingProgram(true));
		// With `--show` the program prints the keys instead of the handoff: no key is ever in
		// it, and the interrupt says nothing of them.
		const { code, stdout } = await interruptDuring(["keys", "create", "--show"]);
		expect(code).toBe(130);
		expect(handoffs()).toEqual([]);
		expect(stdout).not.toContain("may exist");
		expect(stdout).not.toContain("Not copied");
	});

	it.each(["--finish", "--cancel"])(
		"says nothing of keys when `keys rotate %s` is interrupted",
		async (flag) => {
			writeTool("docker", stayingProgram(false));
			const { code, stdout } = await interruptDuring(["keys", "rotate", "app", flag]);
			expect(code).toBe(130);
			expect(stdout).not.toContain("may exist");
		},
	);

	it.each([
		["keys rotate", ["keys", "rotate", "app"], {}],
		["a menu round", [], { FULLRAG_SESSION: "1" }],
	])("warns when %s, which can create a key, is interrupted", async (_, args, extra) => {
		writeTool("docker", stayingProgram(false));
		const { code, stdout } = await interruptDuring(args, "SIGINT", extra);
		expect(code).toBe(130);
		expect(stdout).toContain("A new key may exist");
	});

	it("writes no cursor sequence on TERM when stdout is not a terminal", async () => {
		writeTool("docker", stayingProgram(false));
		const { code, stdout } = await interruptDuring(["keys", "list"], "SIGTERM");
		expect(code).toBe(143);
		expect(stdout).not.toContain("\x1b");
	});
});

// The real program shows the cursor by itself when it is signalled, which hides whether the
// launcher does. This fake one hides the cursor and never shows it again, so only the launcher can.
describe.skipIf(!hasPython)("the cursor the program left hidden", () => {
	const hidingProgram = (then: string) =>
		FAKE_DOCKER.replace(
			"shift; shift # node dist/cli/main.js",
			// A function: in a replacement string, `$$` would become a single `$`.
			() => `printf '%s\\n' "$$" "$PPID" >"$S/pids"; printf '\\033[?25lHIDDEN'; ${then}`,
		);
	const pids = async (): Promise<number[]> => {
		const deadline = Date.now() + 10_000;
		while (!existsSync(join(state, "pids")) || read("pids").split("\n").length < 3) {
			if (Date.now() > deadline) throw new Error("the program never ran");
			await new Promise((r) => setTimeout(r, 50));
		}
		return read("pids").split("\n").filter(Boolean).map(Number);
	};
	const shownLast = (output: string) =>
		output.lastIndexOf("\x1b[?25h") > output.lastIndexOf("\x1b[?25l");

	it.each([
		["SIGTERM", 143],
		["SIGHUP", 129],
	] as const)("is shown by the launcher on %s, exit %i", async (signal, code) => {
		writeTool("docker", hidingProgram("exec sleep 30"));
		const running = runPty({
			argv: ["/bin/bash", launcher, "keys", "list"],
			env: env(),
			steps: [{ expect: "HIDDEN", send: "" }],
		});
		const [program, launcherPid] = await pids();
		await new Promise((r) => setTimeout(r, 500)); // the program is `sleep` now
		process.kill(launcherPid as number, signal);
		process.kill(program as number, signal);
		const result = await running;
		expect(result.code).toBe(code);
		expect(shownLast(result.output)).toBe(true);
	});

	it.each([
		["SIGTERM", 143],
		["SIGHUP", 129],
	] as const)("is shown by the session on %s to it alone, exit %i", async (signal, code) => {
		writeTool("docker", hidingProgram('while [ ! -e "$S/finish" ]; do sleep 0.05; done; exit 0'));
		const running = runPty({
			argv: ["/bin/bash", "-c", `echo $$ >"$S/session-pid"; exec /bin/bash "$0"`, launcher],
			env: env(),
			steps: [{ expect: "HIDDEN", send: "" }],
		});
		await pids();
		process.kill(Number(read("session-pid")), signal);
		await new Promise((r) => setTimeout(r, 500));
		writeFileSync(join(state, "finish"), "");
		const result = await running;
		expect(result.code).toBe(code);
		expect(shownLast(result.output)).toBe(true);
	});
});

describe.skipIf(!hasPython)("the menu session: the menu comes back, round after round", () => {
	// `fullrag` alone, on a terminal: the launcher loops, running itself as a child round each
	// time. Every test here starts several processes: an explicit 30 s timeout, or they flake
	// under load.
	const session = (steps: Step[], extra: Record<string, string> = {}) =>
		runPty({ argv: ["/bin/bash", launcher], env: env(extra), steps });

	/** The program pids the fake docker ran are all gone: no process is left behind. */
	const noProcessLeft = (): boolean => {
		let pids: string[];
		try {
			pids = readFileSync(join(state, "program-pids"), "utf8").split("\n").filter(Boolean);
		} catch {
			return true; // the program never ran: nothing of it can be left behind
		}
		return pids.every((pid) => {
			try {
				process.kill(Number(pid), 0);
				return false;
			} catch {
				return true; // no such process: it is gone
			}
		});
	};

	/** The cursor was hidden and shown again: nothing of the menu is left hidden. */
	const cursorVisible = (output: string): boolean =>
		output.lastIndexOf("\x1b[?25h") > output.lastIndexOf("\x1b[?25l");

	it("list -> Enter -> menu again -> Quit, exit 0", async () => {
		const result = await session([
			{ expect: "Quit", send: `${keys.down}\r` },
			{ expect: "No keys", send: "" },
			{ expect: "Press Enter to go back to the menu: ", send: "\r" },
			{ expect: "Quit", send: "q" },
		]);
		expect(result.code).toBe(0);
		// The list ran, and the menu came back: it was drawn twice.
		expect(result.output).toContain("No keys");
		expect(result.output.split("API keys and tenants").length - 1).toBe(2);
	}, 30_000);

	it("creates from the menu, copies the keys, comes back, and a second action works with a new handoff", async () => {
		// A clipboard that keeps every copy, so the rounds can be told apart.
		writeTool(
			"pbcopy",
			`#!/bin/bash\nprintf '%s\\n' "$*" >"$S/pbcopy-args"\ncat >>"$S/pbcopy-clip"\n`,
		);
		const result = await session([
			{ expect: "Quit", send: "\r" },
			{ expect: "comma separated: ", send: "tenant-a\r" },
			{ expect: "Search only", send: "\r" },
			{ expect: "or s to show it: ", send: "\r" },
			{ expect: "or s to show it: ", send: "\r" },
			{ expect: "Press Enter to go back to the menu: ", send: "\r" },
			{ expect: "Quit", send: "3\r" },
			{ expect: "❯ tenant-a-search", send: "\r" },
			{ expect: "or s to show it: ", send: "\r" },
			{ expect: "Press Enter to go back to the menu: ", send: "\r" },
			{ expect: "Quit", send: "q" },
		]);
		expect(result.code).toBe(0);
		// Three copies in three steps: the pair of the first round, and the new value of the
		// rotation of the second — a handoff of its own, claimed, written and removed.
		const values = read("pbcopy-clip").match(/frag_[A-Za-z0-9_-]{43}/g) ?? [];
		expect(values).toHaveLength(3);
		expect(await isKeyOfEver(values[0] ?? "", "tenant-a-search")).toBe(true);
		expect(await isKeyOfEver(values[1] ?? "", "tenant-a-index")).toBe(true);
		expect(await isKeyOfEver(values[2] ?? "", "tenant-a-search")).toBe(true);
		const records = await store().load();
		expect(records.find((r) => r.name === "tenant-a-search")).toHaveProperty("previous_hash");
		expect(handoffs()).toEqual([]);
	}, 30_000);

	it("comes back from an action that fails", async () => {
		// A key with a rotation already pending: rotating it from the menu fails, and the
		// menu comes back.
		await store().create([{ name: "app", tenants: ["tenant-a"], access: "write" }]);
		await store().rotate("app");
		const result = await session([
			{ expect: "Quit", send: "3\r" },
			{ expect: "❯ app", send: "\r" },
			{ expect: "already has a rotation pending", send: "" },
			{ expect: "Press Enter to go back to the menu: ", send: "\r" },
			{ expect: "Quit", send: "q" },
		]);
		expect(result.code).toBe(0);
		expect(result.output).toContain("Press Enter to go back to the menu: ");
		expect(handoffs()).toEqual([]);
	}, 30_000);

	it("Esc in the list of Rotate comes back without a pause", async () => {
		await store().create([{ name: "app", tenants: ["tenant-a"], access: "write" }]);
		const result = await session([
			{ expect: "Quit", send: "3\r" },
			{ expect: "❯ app", send: keys.escape },
			{ expect: "Quit", send: "q" },
		]);
		expect(result.code).toBe(0);
		// The menu came back — twice drawn — and no pause was printed in between.
		expect(result.output.split("API keys and tenants").length - 1).toBe(2);
		expect(result.output).toContain("❯ app");
		expect(result.output).not.toContain("Press Enter to go back to the menu");
	}, 30_000);

	it("Ctrl+C in the menu: 130, no process left, cursor visible", async () => {
		const result = await session([{ expect: "Quit", send: keys.ctrlC }]);
		expect(result.code).toBe(130);
		expect(noProcessLeft()).toBe(true);
		expect(cursorVisible(result.output)).toBe(true);
		expect(terminalRestored(result.stty)).toBe(true);
	}, 30_000);

	it("Ctrl+C at the pause: 130, and nothing else printed but a newline", async () => {
		const result = await session([
			{ expect: "Quit", send: `${keys.down}\r` },
			{ expect: "Press Enter to go back to the menu: ", send: keys.ctrlC },
		]);
		expect(result.code).toBe(130);
		expect(noProcessLeft()).toBe(true);
		expect(terminalRestored(result.stty)).toBe(true);
		// The terminal echoes the interrupt as ^C; of the script itself, only the newline:
		// the output ends with it — the wrapper's own newline goes with the EXIT marker.
		expect(result.output.endsWith("\n")).toBe(true);
		const prompt = "Press Enter to go back to the menu: ";
		const tail = result.output.slice(result.output.lastIndexOf(prompt) + prompt.length);
		expect(tail.replace("^C", "").trim()).toBe("");
	}, 30_000);

	it("Ctrl+C at the copy prompt: 130, the key not copied is named, no process left", async () => {
		clipboard("pbcopy");
		const result = await session([
			{ expect: "Quit", send: "\r" },
			{ expect: "comma separated: ", send: "tenant-a\r" },
			{ expect: "Search only", send: "\r" },
			{ expect: "or s to show it: ", send: keys.ctrlC },
		]);
		expect(result.code).toBe(130);
		// The first key reached the clipboard; the interrupt names the one that did not.
		expect(await isKeyOf(read("pbcopy-clip"), "tenant-a-search")).toBe(true);
		expect(result.output).toContain("Not copied: tenant-a-index");
		expect(result.output).toContain("fullrag keys revoke");
		expect(handoffs()).toEqual([]);
		expect(noProcessLeft()).toBe(true);
		expect(cursorVisible(result.output)).toBe(true);
		expect(terminalRestored(result.stty)).toBe(true);
	}, 30_000);

	it("the messages of the child come out whole, before the shell prompt", async () => {
		// The fake program writes the handoff and stays: the interrupt arrives during it, and
		// the parent must not die before the child has said what it has to say.
		writeTool(
			"docker",
			FAKE_DOCKER.replace(
				"shift; shift # node dist/cli/main.js",
				`for v in "\${vars[@]}"; do case "$v" in FULLRAG_HANDOFF=*) echo "a\tfrag_left" >"$S/devshm/\${v##*/}";; esac; done; printf 'program running\\n'; sleep 5; exit 0`,
			),
		);
		const result = await session([{ expect: "program running", send: keys.ctrlC }]);
		expect(result.code).toBe(130);
		// The interrupt came before the handoff was read: the general guide is the child's
		// message, and it comes out before the exit marker, the proxy of the shell prompt.
		expect(result.raw).toContain("A new key may exist and was not delivered");
		expect(result.raw.indexOf("A new key may exist")).toBeLessThan(result.raw.indexOf("\nEXIT:"));
		expect(handoffs()).toEqual([]);
	}, 30_000);

	it("says the service is not running at once, before anything is drawn", async () => {
		writeTool(
			"docker",
			FAKE_DOCKER.replace(
				`[ "$sub" = ps ] && { echo container; exit 0; }`,
				`[ "$sub" = ps ] && exit 0`,
			),
		);
		const result = await session([]);
		expect(result.code).toBe(1);
		// Today's message, and nothing of the screen touched: no newlines of the session, no
		// clear of the menu — the message is the only thing printed, and it is the first:
		// the untrimmed start is the message itself.
		expect(result.output.startsWith("The service is not running")).toBe(true);
		const lines = result.output.split("\n").filter(Boolean);
		expect(lines).toHaveLength(1);
		expect(lines[0]).toContain("make up");
	}, 30_000);

	it("when the service stops mid-session: the message, the pause, and it tries again", async () => {
		// The ps of the fake docker answers "up" for the first two calls — the session start
		// and the first round — and "down" from the third on.
		writeTool(
			"docker",
			FAKE_DOCKER.replace(
				`[ "$sub" = ps ] && { echo container; exit 0; }`,
				`[ "$sub" = ps ] && { n=0; [ -f "$S/ps-n" ] && n=$(cat "$S/ps-n"); n=$((n + 1)); echo "$n" >"$S/ps-n"; [ "$n" -lt 3 ] && echo container; exit 0; }`,
			),
		);
		const result = await session([
			{ expect: "Quit", send: `${keys.down}\r` },
			{ expect: "Press Enter to go back to the menu: ", send: "\r" },
			{ expect: "The service is not running", send: "" },
			{ expect: "Press Enter to go back to the menu: ", send: "\r" },
			{ expect: "The service is not running", send: "" },
			{ expect: "Press Enter to go back to the menu: ", send: keys.ctrlC },
		]);
		expect(result.code).toBe(130);
		expect(result.output.split("The service is not running").length - 1).toBe(2);
		expect(result.output.split("Press Enter to go back to the menu:").length - 1).toBe(3);
	}, 30_000);

	it("clears the screen before the title, every round, and never erases the history", async () => {
		const result = await session([
			{ expect: "Quit", send: `${keys.down}\r` },
			{ expect: "Press Enter to go back to the menu: ", send: "\r" },
			{ expect: "Quit", send: "q" },
		]);
		expect(result.code).toBe(0);
		// Two rounds: the screen was cleared before the title twice, and the title lands on
		// its first row.
		expect(result.output.split("\x1b[H\x1b[J").length - 1).toBe(2);
		expect(result.output.indexOf("\x1b[H\x1b[J")).toBeLessThan(result.output.indexOf("█"));
		expect(result.output).not.toContain("\x1b[3J");
		// The session pushed the screen into the scrollback first: only newlines — the
		// terminal shows them as \r\n — came before the first clear.
		const beforeFirstClear = result.output.slice(0, result.output.indexOf("\x1b[H\x1b[J"));
		expect(beforeFirstClear).toMatch(/^[\r\n]+$/);
	}, 30_000);

	it("clears nothing with TERM=dumb", async () => {
		const result = await session([{ expect: "Quit", send: "q" }], { TERM: "dumb" });
		expect(result.code).toBe(0);
		expect(result.output).not.toContain("\x1b[H");
		expect(result.output).not.toContain("\x1b[3J");
	}, 30_000);

	it("fullrag keys list clears nothing", async () => {
		const result = await runPty({
			argv: ["/bin/bash", launcher, "keys", "list"],
			env: env(),
			steps: [],
		});
		expect(result.code).toBe(0);
		expect(result.output).toContain("No keys");
		expect(result.output).not.toContain("\x1b[H\x1b[J");
	}, 30_000);
});

// QA of round 5: the cases around the session that the tests above do not reach.
describe.skipIf(!hasPython)("QA: the menu session", () => {
	const PAUSE = "Press Enter to go back to the menu: ";
	const session = (
		steps: Step[],
		options: { extra?: Record<string, string>; cols?: number; rows?: number } = {},
	) =>
		runPty({
			argv: ["/bin/bash", launcher],
			env: env(options.extra),
			steps,
			cols: options.cols,
			rows: options.rows,
		});
	const count = (text: string, part: string) => text.split(part).length - 1;
	const cursorShown = (output: string) =>
		output.lastIndexOf("\x1b[?25h") >= output.lastIndexOf("\x1b[?25l");
	const listRound: Step[] = [
		{ expect: "Quit", send: `${keys.down}\r` },
		{ expect: PAUSE, send: "\r" },
	];
	const seed = () => store().create([{ name: "app", tenants: ["tenant-a"], access: "write" }]);

	it.each([
		["the tenant question of create", "comma separated: ", [{ expect: "Quit", send: "\r" }]],
		[
			"the access list of create",
			"Search only",
			[
				{ expect: "Quit", send: "\r" },
				{ expect: "comma separated: ", send: "tenant-a\r" },
			],
		],
		["the list of Rotate", "❯ app", [{ expect: "Quit", send: "3\r" }]],
	])(
		"Ctrl+C at %s: 130 and a usable terminal",
		async (_label, at, before) => {
			await seed();
			const result = await session([...(before as Step[]), { expect: at, send: keys.ctrlC }]);
			expect(result.code).toBe(130);
			expect(count(result.output, "API keys and tenants")).toBe(1);
			expect(cursorShown(result.output)).toBe(true);
			expect(terminalRestored(result.stty)).toBe(true);
			expect(handoffs()).toEqual([]);
		},
		30_000,
	);

	it("Ctrl+C at the copy prompt with every key copied says nothing false", async () => {
		clipboard("pbcopy");
		const result = await session([
			{ expect: "Quit", send: "\r" },
			{ expect: "comma separated: ", send: "tenant-a\r" },
			{ expect: "Search only", send: "\r" },
			{ expect: "or s to show it: ", send: "\r" },
			{ expect: "or s to show it: ", send: keys.ctrlC },
		]);
		expect(result.code).toBe(130);
		expect(result.output).not.toContain("Not copied");
		expect(result.output).not.toContain("may exist");
	}, 30_000);

	it("end of input at the copy prompt names the key, pauses and returns", async () => {
		clipboard("pbcopy");
		const result = await session([
			{ expect: "Quit", send: "\r" },
			{ expect: "comma separated: ", send: "tenant-a\r" },
			{ expect: "Search only", send: "\r" },
			{ expect: "or s to show it: ", send: keys.ctrlD },
			{ expect: "Not copied: tenant-a-index", send: "" },
			{ expect: PAUSE, send: "\r" },
			{ expect: "Quit", send: "q" },
		]);
		expect(result.code).toBe(0);
	}, 30_000);

	it("end of input at the pause: exit 0 and a usable terminal", async () => {
		const result = await session([
			{ expect: "Quit", send: `${keys.down}\r` },
			{ expect: PAUSE, send: keys.ctrlD },
		]);
		expect(result.code).toBe(0);
		expect(terminalRestored(result.stty)).toBe(true);
		// The end of the input gets a newline of its own, so the shell prompt starts on its
		// own line: the output ends with it — the wrapper's newline goes with the EXIT marker.
		expect(result.output.endsWith("\n")).toBe(true);
		const afterPause = result.output.slice(result.output.lastIndexOf(PAUSE) + PAUSE.length);
		expect(afterPause).toMatch(/^[^\n]*\r\n$/);
	}, 30_000);

	it("keys typed ahead of an action do not answer its pause", async () => {
		const result = await session([
			{ expect: "Quit", send: `${keys.down}\r\r\r` },
			{ expect: PAUSE, send: keys.ctrlC, delay: 1 },
		]);
		expect(result.code).toBe(130);
		expect(count(result.output, "API keys and tenants")).toBe(1);
	}, 30_000);

	it("five rounds in a row, then Ctrl+C in the menu", async () => {
		const result = await session([
			...listRound,
			...listRound,
			...listRound,
			...listRound,
			...listRound,
			{ expect: "Quit", send: keys.ctrlC },
		]);
		expect(result.code).toBe(130);
		expect(count(result.output, "API keys and tenants")).toBe(6);
		expect(count(result.output, "No keys")).toBe(5);
		expect(terminalRestored(result.stty)).toBe(true);
	}, 30_000);

	it.each([
		[30, 10, 10],
		[0, 0, 24],
	])(
		"cols %i, rows %i: pushes %i lines and draws the menu",
		async (cols, rows, lines) => {
			const result = await session([{ expect: "Quit", send: "q" }], { cols, rows });
			expect(result.code).toBe(0);
			const before = result.output.slice(0, result.output.indexOf("\x1b[H\x1b[J"));
			expect(count(before, "\n")).toBe(lines);
		},
		30_000,
	);

	it("an unset TERM does not stop the session", async () => {
		const result = await session([{ expect: "Quit", send: "q" }], { extra: { TERM: "" } });
		expect(result.code).toBe(0);
	}, 30_000);

	it("TERM=dumb: the launcher pushes no screen of blank lines either", async () => {
		const result = await session([{ expect: "Quit", send: "q" }], { extra: { TERM: "dumb" } });
		expect(result.code).toBe(0);
		expect(result.output).not.toMatch(/^(\r?\n){10}/);
		// Not one blank line: the first thing on the screen is the menu itself.
		expect(result.output).not.toMatch(/^\r?\n/);
	}, 30_000);

	it.each([
		["scripts", "fullrag"],
		["scripts", "./fullrag"],
		["..", `${basename(repo)}/scripts/fullrag`],
	])(
		"started by a relative path (from %s: bash %s), the rounds run",
		async (from, path) => {
			const result = await runPty({
				argv: ["/bin/bash", path],
				cwd: join(repo, from),
				env: env(),
				steps: [{ expect: "Quit", send: "q" }],
			});
			expect(result.code).toBe(0);
		},
		60_000,
	);

	// Signals sent with `kill`, not typed: to the session's own process, or to it and every
	// process under it (what a closed terminal does).
	const tree = (root: number): number[] => {
		const rows = execFileSync("/bin/ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8" })
			.trim()
			.split("\n")
			.map((line) => line.trim().split(/\s+/).map(Number));
		const found = [root];
		for (const parent of found) {
			for (const [pid, ppid] of rows) if (ppid === parent) found.push(pid as number);
		}
		return found;
	};
	const alive = (pid: number) => {
		try {
			process.kill(pid, 0);
			return true;
		} catch {
			return false;
		}
	};
	const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
	/** The program ran: at most 10 s, so a broken launcher fails fast, not at the timeout. */
	const programRan = async (): Promise<void> => {
		const deadline = Date.now() + 10_000;
		while (!existsSync(join(state, "program-pids"))) {
			if (Date.now() > deadline) throw new Error("the program never ran");
			await sleep(50);
		}
	};
	// The outer bash stands for the operator's shell: it leads the terminal session and stays
	// after the command left, or its exit would hang up any orphan and hide it. When the
	// session leaves, it says so, with the code the session left with.
	const outerShell = [
		"/bin/bash",
		"-c",
		`/bin/bash -c 'echo $$ >"$S/session-pid"; exec /bin/bash "$0"' "$0"; code=$?; printf 'SHELL-BACK:%s\\n' "$code"; /bin/sleep 5`,
		launcher,
	];

	// A signal to every process of the session, the deepest first: all of them end, and nothing
	// is left.
	const signalled = async (signal: NodeJS.Signals) => {
		const running = runPty({
			argv: outerShell,
			env: env(),
			// The delay keeps the terminal open while the survivors are counted.
			steps: [{ expect: "SHELL-BACK", send: "", delay: 4 }],
		});
		await programRan();
		await sleep(3000); // the program draws the menu
		const pids = tree(Number(read("session-pid")));
		expect(pids.length).toBeGreaterThan(1);
		for (const pid of [...pids].reverse()) {
			try {
				process.kill(pid, signal);
			} catch {}
		}
		await sleep(2000);
		const survivors = pids.filter(alive);
		for (const pid of survivors) {
			try {
				process.kill(pid, "SIGKILL");
			} catch {}
		}
		const result = await running.catch((error: Error) => error);
		return { survivors, result };
	};

	it.each(["SIGTERM", "SIGHUP"] as const)(
		"%s to every process of the session: nothing left, no handoff",
		async (signal) => {
			const { survivors, result } = await signalled(signal);
			expect(survivors).toEqual([]);
			expect(handoffs()).toEqual([]);
			if (result instanceof Error) throw result;
			// HUP is a closed terminal: its modes do not matter then.
			if (signal === "SIGTERM") expect(terminalRestored(result.stty)).toBe(true);
			// The cursor is visible again: the menu hid it, and the signal ends the program
			// before it shows it again — the program or the launcher shows it, whichever of
			// them gets there.
			expect(result.output).toContain("\x1b[?25l");
			expect(cursorShown(result.output)).toBe(true);
		},
		60_000,
	);

	// The program alone, killed while the menu is open: the launcher is not signalled, so its
	// traps never run — it is the program that must show the cursor again.
	it("the program, killed while the menu is open, shows the cursor again", async () => {
		const running = runPty({
			argv: outerShell,
			env: env(),
			steps: [
				{ expect: "Quit", send: "" },
				{ expect: "SHELL-BACK", send: "", delay: 4 },
			],
		});
		await programRan();
		await sleep(3000); // the menu is drawn, the cursor hidden
		// The pid the fake docker ran: it execs the program, keeping its pid. The pid beside
		// it — the round's launcher — is not signalled here.
		const programPid = Number(read("program-pids").split("\n").filter(Boolean)[0]);
		process.kill(programPid, "SIGTERM");
		const result = await running.catch((error: Error) => error);
		if (result instanceof Error) throw result;
		// The round ended with the program's code, and the session left with it too.
		expect(result.output).toContain("SHELL-BACK:143");
		// Only the program was signalled: only the program can show the cursor again.
		expect(result.output).toContain("\x1b[?25l");
		expect(result.output.lastIndexOf("\x1b[?25h")).toBeGreaterThan(
			result.output.lastIndexOf("\x1b[?25l"),
		);
	}, 60_000);

	// A signal to the session's own process alone: the round did not get it, so it lives, and
	// bash runs the handler when the round ends — until then the operator's shell does not
	// come back. `q` ends the round — when the checks below are done, so the signal has reached
	// the session for sure — and the session leaves with the code of the signal, nothing left.
	it.each([
		["SIGTERM", 143],
		["SIGHUP", 129],
	] as const)(
		"%s to the session alone: the shell waits for the round, then exit %i",
		async (signal, code) => {
			const running = runPty({
				argv: outerShell,
				env: env(),
				// `q` goes to the menu when the test creates its file — after the checks. The
				// session then ends and the shell comes back. The last delay keeps the
				// terminal open.
				steps: [
					{ expect: "Quit", send: "" },
					{ expect: "", send: "q", wait_file: join(state, "ready-for-q") },
					{ expect: "SHELL-BACK", send: "", delay: 4 },
				],
			});
			await programRan();
			await sleep(3000); // the signal arrives while the round lives, on the menu
			const sessionPid = Number(read("session-pid"));
			process.kill(sessionPid, signal);
			await sleep(2000);
			// The session lives, waiting for the round — the program and the launcher that ran
			// it with it: the operator's shell has not come back, no SHELL-BACK yet.
			expect(alive(sessionPid)).toBe(true);
			for (const pid of read("program-pids").split("\n").filter(Boolean).map(Number)) {
				expect(alive(pid)).toBe(true);
			}
			// The checks are done — the signal has reached the session: `q` ends the round.
			writeFileSync(join(state, "ready-for-q"), "");
			const result = await running.catch((error: Error) => error);
			if (result instanceof Error) throw result;
			// The round ended with `q`, and the session left with the code of the signal.
			expect(result.output).toContain(`SHELL-BACK:${code}`);
			// Nothing is left: the session and the round are gone.
			expect(alive(sessionPid)).toBe(false);
			for (const pid of read("program-pids").split("\n").filter(Boolean).map(Number)) {
				expect(alive(pid)).toBe(false);
			}
		},
		60_000,
	);

	// At the pause no round is running, so there is nothing to wait for: the signal must end
	// the session without the operator pressing Enter.
	it.each([
		["SIGTERM", 143],
		["SIGHUP", 129],
	] as const)(
		"%s to the session at the pause: exit %i without waiting for Enter",
		async (signal, code) => {
			const running = runPty({
				argv: outerShell,
				env: env(),
				// Enter comes 6 s after the pause shows: it releases a session that did not leave.
				steps: [
					{ expect: "Quit", send: `${keys.down}\r` },
					{ expect: PAUSE, send: "" },
					{ expect: "", send: "\r", delay: 6 },
				],
			});
			await programRan();
			const round = read("program-pids").split("\n").filter(Boolean).map(Number);
			const deadline = Date.now() + 10_000;
			while (round.some(alive) && Date.now() < deadline) await sleep(50);
			await sleep(1000); // the session is at `read` now
			const sessionPid = Number(read("session-pid"));
			process.kill(sessionPid, signal);
			await sleep(2000);
			const stillThere = alive(sessionPid);
			const result = await running.catch((error: Error) => error);
			if (result instanceof Error) throw result;
			expect(result.output).toContain(`SHELL-BACK:${code}`);
			expect(stillThere).toBe(false);
			// As Ctrl+C does, the pause ends with a newline — and between it and the shell
			// coming back, nothing of the trap but the cursor of the restore, which is
			// harmless there: the cursor is already visible at the pause.
			const tail = result.output.slice(result.output.lastIndexOf(PAUSE) + PAUSE.length);
			expect(tail.startsWith("\r\n")).toBe(true);
			const between = tail.slice(2, tail.indexOf("SHELL-BACK"));
			expect(between.replace("\x1b[?25h", "")).toBe("");
		},
		60_000,
	);
});

describe.skipIf(!hasPython)("the menu session updates from the menu", () => {
	// The Update item chosen in the menu: the session runs scripts/update.sh, pauses, and — the
	// version changed — execs the new launcher. The fake update replaces the launcher, as the
	// merge of an update does: bash reads a script as it runs, and git replaces the launcher's
	// file during the update, so the code after the update must already be read. The test proves
	// the session survives the file being replaced under it.
	const packageJson = (version: string): string =>
		`{\n\t"name": "test",\n\t"version": "${version}",\n\t"private": true\n}\n`;
	const fakeUpdate = [
		"#!/usr/bin/env bash",
		'repo="$(cd "$(dirname "$0")/.." && pwd)"',
		'printf \'%s\\n\' "$*" >"$S/update-args"',
		'printf \'{\\n\\t"name": "test",\\n\\t"version": "0.5.0",\\n\\t"private": true\\n}\\n\' >"$repo/package.json"',
		"{",
		"	echo '#!/usr/bin/env bash'",
		"	echo 'echo \"the new launcher ran\"'",
		"	echo 'exit 0'",
		'} >"$repo/scripts/fullrag"',
		"exit 0",
		"",
	].join("\n");

	/**
	 * A temporary repository for the session's update tests: the real launcher, the shared
	 * functions, a package.json at 0.1.0, a git dir, the tools the launcher needs beyond the
	 * fakes, and the fake update script given. The cache holds a newer tag, checked recently:
	 * the round shows the Update item, and the session's background check finds the attempt of
	 * today and does not ask.
	 */
	function updateRepo(updateScript: string): string {
		const repoDir = join(state, "repo");
		mkdirSync(join(repoDir, "scripts"), { recursive: true });
		copyFileSync(launcher, join(repoDir, "scripts", "fullrag"));
		chmodSync(join(repoDir, "scripts", "fullrag"), 0o755);
		copyFileSync(
			join(repo, "scripts", "check-update.sh"),
			join(repoDir, "scripts", "check-update.sh"),
		);
		writeFileSync(join(repoDir, "package.json"), packageJson("0.1.0"));
		spawnSync("git", ["init", "--quiet", repoDir]);
		writeFileSync(
			join(repoDir, ".git", "fullrag-update"),
			`${Math.floor(Date.now() / 1000)}\nv0.5.0\n`,
		);
		// The tools the launcher and the session need beyond the fakes: the cache reading and
		// the version reading run on the real git, sed, awk and date.
		for (const [tool, path] of [
			["git", "/usr/bin/git"],
			["sed", "/usr/bin/sed"],
			["awk", "/usr/bin/awk"],
			["date", "/bin/date"],
		] as const) {
			if (existsSync(path)) symlinkSync(path, join(bin, tool));
		}
		writeFileSync(join(repoDir, "scripts", "update.sh"), updateScript);
		return repoDir;
	}

	it("runs the update, then the new launcher", async () => {
		const repoDir = join(state, "repo");
		mkdirSync(join(repoDir, "scripts"), { recursive: true });
		copyFileSync(launcher, join(repoDir, "scripts", "fullrag"));
		chmodSync(join(repoDir, "scripts", "fullrag"), 0o755);
		copyFileSync(
			join(repo, "scripts", "check-update.sh"),
			join(repoDir, "scripts", "check-update.sh"),
		);
		writeFileSync(join(repoDir, "package.json"), packageJson("0.1.0"));
		spawnSync("git", ["init", "--quiet", repoDir]);
		// The cache holds a newer tag, checked recently: the round shows the Update item, and
		// the session's background check finds the attempt of today and does not ask.
		writeFileSync(
			join(repoDir, ".git", "fullrag-update"),
			`${Math.floor(Date.now() / 1000)}\nv0.5.0\n`,
		);
		// The tools the launcher and the session need beyond the fakes: the cache reading and
		// the version reading run on the real git, sed, awk and date.
		for (const [tool, path] of [
			["git", "/usr/bin/git"],
			["sed", "/usr/bin/sed"],
			["awk", "/usr/bin/awk"],
			["date", "/bin/date"],
		] as const) {
			if (existsSync(path)) symlinkSync(path, join(bin, tool));
		}
		writeFileSync(join(repoDir, "scripts", "update.sh"), fakeUpdate);
		const result = await runPty({
			argv: ["/bin/bash", join(repoDir, "scripts", "fullrag")],
			cwd: repoDir,
			// The update tests run in a temporary repository: the check is on there, as on a
			// machine — the shared env() keeps it off where the real repository runs.
			env: env({ UPDATE_CHECK: "true" }),
			steps: [
				// The menu shows the Update item first; "1" chooses it, and the session takes over.
				{ expect: "Update (v0.5.0 available)", send: "1\r" },
				{ expect: "Press Enter to go back to the menu: ", send: "\r" },
				{ expect: "the new launcher ran", send: "" },
			],
		});
		expect(result.code).toBe(0);
		expect(result.output).toContain("Update (v0.5.0 available)");
		expect(result.output).toContain("the new launcher ran");
		// The update ran with the tag of the cache, and the version changed.
		expect(read("update-args")).toBe("v0.5.0\n");
		expect(readFileSync(join(repoDir, "package.json"), "utf8")).toContain('"version": "0.5.0"');
	}, 30_000);

	it("brings the menu back when the update is cancelled", async () => {
		// The fake update does what the real one does when the question is answered no: it
		// says so and leaves, the version unchanged.
		const repoDir = updateRepo(
			[
				"#!/usr/bin/env bash",
				`printf '%s\\n' "$*" >"$S/update-args"`,
				`printf 'Cancelled; nothing was changed.\\n'`,
				"exit 0",
				"",
			].join("\n"),
		);
		const result = await runPty({
			argv: ["/bin/bash", join(repoDir, "scripts", "fullrag")],
			cwd: repoDir,
			env: env({ UPDATE_CHECK: "true" }),
			steps: [
				// The Update item is first; "1" chooses it, and the session takes over.
				{ expect: "Update (v0.5.0 available)", send: "1\r" },
				// The update ran and cancelled: the pause, and the menu again.
				{ expect: "Press Enter to go back to the menu: ", send: "\r" },
				{ expect: "Quit", send: "q" },
			],
		});
		expect(result.code).toBe(0);
		expect(result.output).toContain("Cancelled; nothing was changed.");
		// The menu came back: it was drawn twice — the round and the one after the update.
		expect(result.output.split("API keys and tenants").length - 1).toBe(2);
		// The update ran with the tag of the cache, and changed nothing.
		expect(read("update-args")).toBe("v0.5.0\n");
		expect(readFileSync(join(repoDir, "package.json"), "utf8")).toContain('"version": "0.1.0"');
	}, 30_000);

	it("brings the menu back when the update fails", async () => {
		// The fake update fails, as one that could not build does: the session pauses, and
		// the menu comes back — the failure never ends the session.
		const repoDir = updateRepo(
			[
				"#!/usr/bin/env bash",
				`printf '%s\\n' "$*" >"$S/update-args"`,
				`printf 'update: the build failed\\n' >&2`,
				"exit 1",
				"",
			].join("\n"),
		);
		const result = await runPty({
			argv: ["/bin/bash", join(repoDir, "scripts", "fullrag")],
			cwd: repoDir,
			env: env({ UPDATE_CHECK: "true" }),
			steps: [
				{ expect: "Update (v0.5.0 available)", send: "1\r" },
				{ expect: "Press Enter to go back to the menu: ", send: "\r" },
				{ expect: "Quit", send: "q" },
			],
		});
		expect(result.code).toBe(0);
		expect(result.output).toContain("the build failed");
		expect(result.output.split("API keys and tenants").length - 1).toBe(2);
		expect(read("update-args")).toBe("v0.5.0\n");
		expect(readFileSync(join(repoDir, "package.json"), "utf8")).toContain('"version": "0.1.0"');
	}, 30_000);

	it("says the version is no longer known when the cache changed under the round", async () => {
		// The round read the cache while it held a valid tag — the fake update would change
		// the version and exec a new launcher, so it must never run. The cache empties after
		// the round read it and before the session reads it again.
		const repoDir = updateRepo(fakeUpdate);
		const running = runPty({
			argv: ["/bin/bash", join(repoDir, "scripts", "fullrag")],
			cwd: repoDir,
			env: env({ UPDATE_CHECK: "true" }),
			steps: [
				// The item is shown: the round read the valid cache. Nothing is sent for 3 s:
				// below, the cache changes under the session.
				{ expect: "Update (v0.5.0 available)", send: "", delay: 3 },
				// The choice comes after the cache was emptied.
				{ expect: "Quit", send: "1\r" },
				// The session says the version is no longer known, and pauses.
				{ expect: "The new version is no longer known", send: "\r" },
				{ expect: "Quit", send: "q" },
			],
		});
		// The round has read the cache already — it passed FULLRAG_UPDATE to the program, in
		// the docker log. Now the cache changes: the tag is gone, the time is still today's.
		const deadline = Date.now() + 10_000;
		for (;;) {
			let logged = false;
			try {
				logged = read("docker-args").includes("FULLRAG_UPDATE");
			} catch {
				logged = false;
			}
			if (logged) break;
			if (Date.now() > deadline) throw new Error("the round never read the cache");
			await new Promise((doneSleep) => setTimeout(doneSleep, 50));
		}
		writeFileSync(join(repoDir, ".git", "fullrag-update"), `${Math.floor(Date.now() / 1000)}\n\n`);
		const result = await running;
		expect(result.code).toBe(0);
		expect(result.output).toContain('The new version is no longer known; try "fullrag update".');
		// The pause came with it, and the menu again after it — never a silence.
		expect(result.output.split("API keys and tenants").length - 1).toBe(2);
		// The update never ran: the version did not change.
		expect(existsSync(join(state, "update-args"))).toBe(false);
		expect(readFileSync(join(repoDir, "package.json"), "utf8")).toContain('"version": "0.1.0"');
	}, 30_000);

	it("starts the check at the session, and does not wait for it", async () => {
		const repoDir = join(state, "repo");
		mkdirSync(join(repoDir, "scripts"), { recursive: true });
		copyFileSync(launcher, join(repoDir, "scripts", "fullrag"));
		chmodSync(join(repoDir, "scripts", "fullrag"), 0o755);
		copyFileSync(
			join(repo, "scripts", "check-update.sh"),
			join(repoDir, "scripts", "check-update.sh"),
		);
		writeFileSync(join(repoDir, "package.json"), packageJson("0.1.0"));
		spawnSync("git", ["init", "--quiet", repoDir]);
		// No cache: the session's check must run, and find v0.5.0. The cache reading, the lock
		// and the atomic write run on the real git, sed, awk, date, mv, mkdir and rmdir — none
		// of them a bash builtin but printf, echo, read, test and the rest of the session's tools.
		for (const [tool, path] of [
			["git", "/usr/bin/git"],
			["sed", "/usr/bin/sed"],
			["awk", "/usr/bin/awk"],
			["date", "/bin/date"],
			["mv", "/bin/mv"],
			["mkdir", "/bin/mkdir"],
			["rmdir", "/bin/rmdir"],
			["stat", "/usr/bin/stat"],
		] as const) {
			if (existsSync(path)) symlinkSync(path, join(bin, tool));
		}
		// The curl that hangs 3 s: it says when it starts and when it ends, in the log the
		// test compares with the time the program started.
		writeTool(
			"curl",
			[
				"#!/usr/bin/env bash",
				`printf 'start %s\\n' "$(date +%s)" >>"$S/check-log"`,
				"sleep 3",
				`printf 'end %s\\n' "$(date +%s)" >>"$S/check-log"`,
				`printf 'https://github.com/x/y/releases/tag/v0.5.0\\n'`,
			].join("\n"),
		);
		// The fake docker of the session, and the start of the program marked in the log: a
		// replacement function, so the `$$` of the line it replaces stays as it is.
		writeTool(
			"docker",
			FAKE_DOCKER.replace(
				`printf '%s\\n' "$$" "$PPID" >>"$S/program-pids"`,
				() =>
					`printf 'program %s\\n' "$(date +%s)" >>"$S/check-log"; printf '%s\\n' "$$" "$PPID" >>"$S/program-pids"`,
			),
		);
		const result = await runPty({
			argv: ["/bin/bash", join(repoDir, "scripts", "fullrag")],
			cwd: repoDir,
			env: env({
				FULLRAG_RELEASES_URL: "https://example.invalid/releases/latest",
				UPDATE_CHECK: "true",
			}),
			steps: [
				// The menu of the first round: the check hangs 3 s, and the menu must be
				// here before curl ends.
				{ expect: "API keys and tenants", send: `${keys.down}\r` },
				// The list of keys, and the pause after it: the check ends while the
				// operator reads.
				{ expect: "No keys", send: "" },
				{ expect: "Press Enter to go back to the menu: ", send: "\r", delay: 4 },
				// The next round shows the item the check just found.
				{ expect: "Update (v0.5.0 available)", send: "q" },
			],
		});
		expect(result.code).toBe(0);
		// One request only: the session checks once at its start, and the rounds never ask.
		expect(existsSync(join(state, "check-log"))).toBe(true);
		const log = read("check-log").split("\n").filter(Boolean);
		expect(log.filter((entry) => entry.startsWith("start "))).toHaveLength(1);
		const at = (kind: string): number => {
			const line = log.find((entry) => entry.startsWith(`${kind} `));
			expect(line, `the log has no ${kind}`).toBeDefined();
			return Number(line?.slice(kind.length + 1));
		};
		// The menu was up before the check ended: the program started while curl hung. Without
		// the `&` the session would have waited for the check, and the program would have
		// started after curl ended.
		expect(at("program")).toBeLessThan(at("end"));
		// The item appeared at the next round only — the first round had no cache to read.
		expect(result.output.split("Update (v0.5.0 available)").length - 1).toBe(1);
	}, 30_000);
});

describe.skipIf(!hasPython)("the admin panel, through the whole path", () => {
	// The session's fake docker, extended for the admin panel: `docker port` answers with the
	// binding the test configured, and the program is given ENABLE_ADMIN=true — the setting the
	// container gets from .env — so the panel is on. No real browser is opened: `open` is a fake.
	const ADMIN_DOCKER = FAKE_DOCKER.replace(
		`[ "$1" = inspect ] && { printf true; exit 0; }`,
		`if [ "$1" = inspect ]; then printf true; exit 0; fi
if [ "$1" = port ]; then
	# The real docker answers the published bindings, or says there are none on stderr with
	# exit 1; this fake reads the binding the test configured.
	if [ ! -f "$S/binding" ]; then
		echo "no public port '3333/tcp' published for container" >&2
		exit 1
	fi
	cat "$S/binding"
	exit 0
fi`,
	).replace(
		`inner=(PATH=/usr/bin:/bin "KEYS_FILE=$S/keys.json")`,
		`inner=(PATH=/usr/bin:/bin "KEYS_FILE=$S/keys.json" "ENABLE_ADMIN=true")`,
	);

	it("opens the address the menu showed, then the menu comes back", async () => {
		writeTool("docker", ADMIN_DOCKER);
		// The container publishes on localhost: the round offers http://localhost:3333/admin.
		writeFileSync(join(state, "binding"), "127.0.0.1:3333\n");
		// The opener records the address it was asked to open; nothing real is opened.
		writeTool("open", `#!/bin/bash\nprintf '%s\\n' "$*" >"$S/open-args"\n`);
		const result = await runPty({
			argv: ["/bin/bash", launcher],
			env: env(),
			steps: [
				// The menu of a session round has the admin item; "6" is its number.
				{ expect: "Open the admin panel", send: "6\r" },
				// The address the round offered; Enter chooses it.
				{ expect: "http://localhost:3333/admin", send: "\r" },
				// The round opened it and printed it; the session pauses.
				{ expect: "Press Enter to go back to the menu: ", send: "\r" },
				// The menu came back; q leaves.
				{ expect: "Quit", send: "q" },
			],
		});
		expect(result.code).toBe(0);
		// The opener was asked for the address that was shown.
		expect(read("open-args")).toContain("http://localhost:3333/admin");
		// localhost is not plain HTTP over the network: no warning.
		expect(result.output).not.toContain("plain HTTP");
		// The menu was drawn in both rounds.
		expect(result.output.split("API keys and tenants").length - 1).toBe(2);
	}, 30_000);
});

// Task #26: `keys migrate` moves the keys of API_KEYS into the file. The fake docker passes
// API_KEYS to the program, as the container's environment carries it, and runs the real program.
describe.skipIf(!hasPython)("the launcher moves the keys of API_KEYS", () => {
	const ENV_KEY = "key-of-the-env-00000";
	// The env is built per test: `bin` and `state` are made in beforeEach, after the describe
	// body was read — an env() at this level would have no PATH and no S, and the launcher
	// would find the real docker of the machine instead of the fake.
	const withKeys = () => env({ API_KEYS: `${ENV_KEY}:tenant-a` });

	it("imports from the menu: the item shows, the questions run, the key is stored", async () => {
		const result = await runPty({
			argv: ["/bin/bash", launcher],
			env: withKeys(),
			steps: [
				// The menu offers the Move item after List keys: down past List keys, Enter
				// chooses the Move item.
				{ expect: "❯ Create keys", send: `${keys.down}${keys.down}\r` },
				// The name question: Enter takes the suggestion.
				{ expect: "Name [tenant-a-index]: ", send: "\r" },
				// The confirmation: yes.
				{ expect: "[y/N]", send: "y\r" },
				// The migration ended in success: the session pauses, the menu comes back.
				{ expect: "Press Enter to go back to the menu: ", send: "\r" },
				{ expect: "Quit", send: "q" },
			],
		});
		expect(result.code).toBe(0);
		// The key is stored under the suggested name, as its hash; the key itself is nowhere:
		// not on the screen, not in the arguments the launcher gave the program.
		expect(await isKeyOf(ENV_KEY, "tenant-a-index")).toBe(true);
		expect(result.output).not.toContain(ENV_KEY);
		expect(read("docker-args")).not.toContain(ENV_KEY);
		expect(handoffs()).toEqual([]);
		// The end says what to do next.
		expect(result.output).toContain("Moved 1 key.");
		expect(result.output).toContain("remove API_KEYS from .env");
	}, 30_000);

	it("the menu hides the item when the key is stored already", async () => {
		// The key is in the file before the session: the menu has nothing to move.
		await store().migrateKeys([
			{
				name: "tenant-a-index",
				hash: hashKey(ENV_KEY),
				tenants: ["tenant-a"],
				access: "write",
			},
		]);
		const result = await runPty({
			argv: ["/bin/bash", launcher],
			env: withKeys(),
			steps: [{ expect: "Quit", send: "q" }],
		});
		expect(result.code).toBe(0);
		expect(result.output).toContain("❯ Create keys");
		expect(result.output).not.toContain("Move the keys of .env");
	}, 30_000);

	it("leaves no warning of a new key when Ctrl+C ends a question of keys migrate", async () => {
		const result = await runPty({
			argv: ["/bin/bash", launcher, "keys", "migrate"],
			env: withKeys(),
			steps: [{ expect: "Name [tenant-a-index]: ", send: keys.ctrlC }],
		});
		// The program leaves with the code of the signal. The launcher says nothing of keys:
		// migrate delivers no key — there is no handoff — so a new key cannot exist.
		expect(result.code).toBe(130);
		expect(result.output).not.toContain("may exist");
		expect(result.output).not.toContain("Not copied");
		expect(result.output).not.toContain(ENV_KEY);
		expect(await store().list()).toEqual([]);
		expect(handoffs()).toEqual([]);
		expect(terminalRestored(result.stty)).toBe(true);
	}, 30_000);

	it("stores nothing when Ctrl+C ends a question of the menu item, and the terminal is usable", async () => {
		// The menu item runs in a session round, and the launcher warns of a possible new key
		// on any interrupt of a round — it cannot know which item runs, and the warning is
		// named in scripts/fullrag for every round. What migrate must keep true is the rest:
		// the program leaves with the code of the signal, nothing is stored, and the terminal
		// comes back usable.
		const result = await runPty({
			argv: ["/bin/bash", launcher],
			env: withKeys(),
			steps: [
				{ expect: "❯ Create keys", send: `${keys.down}${keys.down}\r` },
				{ expect: "Name [tenant-a-index]: ", send: keys.ctrlC },
			],
		});
		expect(result.code).toBe(130);
		expect(result.output).not.toContain("Not copied");
		expect(result.output).not.toContain(ENV_KEY);
		expect(await store().list()).toEqual([]);
		expect(handoffs()).toEqual([]);
		expect(terminalRestored(result.stty)).toBe(true);
	}, 30_000);
});
