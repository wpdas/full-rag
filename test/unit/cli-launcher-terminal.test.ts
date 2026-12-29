import { spawn } from "node:child_process";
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
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { KeyStore } from "../../src/services/key-store.js";
import { hasPython, keys, repo, runPty, type Step, terminalRestored } from "../helpers/pty.js";

// The real launcher, in a real terminal, with a fake docker that runs the real program the way
// `docker compose exec` would: only the variables given with -e reach it, plus the TERM=xterm
// that Docker sets for a terminal. The PATH holds no real docker nor real clipboard tool.
const launcher = join(repo, "scripts", "fullrag");
let state: string;
let bin: string;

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
});

afterEach(() => {
	rmSync(state, { recursive: true, force: true });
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
		[ "$tty" = 1 ] && inner+=(TERM=xterm)
		for v in "\${vars[@]}"; do
			case "$v" in
				FULLRAG_HANDOFF=*) inner+=("FULLRAG_HANDOFF=$S/devshm/\${v##*/}") ;;
				*=*) inner+=("$v") ;;
				*) [ -n "\${!v+x}" ] && inner+=("$v=\${!v}") ;;
			esac
		done
		# The pid of the program, for the tests that check no process is left behind: the exec
		# below replaces this shell with the program, keeping the pid.
		printf '%s\\n' "$$" >>"$S/program-pids"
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

	it("says a key may exist when the interrupt comes before the handoff is read", async () => {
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
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stdout = "";
		child.stdout.on("data", (chunk) => (stdout += String(chunk)));
		const closed = new Promise<number | null>((done) => child.on("close", done));
		while (!existsSync(join(state, "started"))) await new Promise((r) => setTimeout(r, 50));
		// The interrupt arrives while the program runs: the handoff was not read yet, so the
		// names are unknown.
		process.kill(-(child.pid as number), "SIGINT");
		expect(await closed).toBe(130);
		expect(handoffs()).toEqual([]);
		// The guide is the general one: it points to the list of keys and to the two cases.
		expect(stdout).toContain("fullrag keys list");
		expect(stdout).toContain("fullrag keys revoke");
		expect(stdout).toContain("fullrag keys rotate");
		expect(stdout).toContain("the old key still works");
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
		// clear of the menu — the message is the only thing printed.
		const lines = result.output.trim().split("\n");
		expect(lines).toHaveLength(1);
		expect(lines[0]).toContain("The service is not running");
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
