import { spawn } from "node:child_process";
import {
	chmodSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// The launcher's side of the admin panel: the menu round reads the container's real published
// binding with one `docker inspect`, turns it into the addresses of FULLRAG_ADMIN_URLS, and — when
// the program answers MENU_ADMIN_BASE + the index (20 + index) — opens the address that was shown.
//
// These run the real `scripts/fullrag` with a fake `docker`, `ifconfig`, `ip`, `open` and `xdg-open`
// on a PATH of their own, so no real container, browser or network is touched. The PATH holds only
// the fakes and the few real tools the launcher needs, so `command -v open` finds the fake or
// nothing, as on a machine without a browser opener.

const repo = realpathSync(resolve(__dirname, "..", ".."));
const launcher = join(repo, "scripts", "fullrag");

let state: string;
let bin: string;

/** The real tools the launcher and the fakes need beyond the fakes themselves, symlinked into the
 * temporary bin. The PATH holds only this bin, so the `#!/usr/bin/env bash` of every fake — and the
 * tools the launcher calls — must be here. */
const realTools = [
	["bash", "/bin/bash"],
	["sh", "/bin/sh"],
	["env", "/usr/bin/env"],
	["dirname", "/usr/bin/dirname"],
	["basename", "/usr/bin/basename"],
	["readlink", "/usr/bin/readlink"],
	["tr", "/usr/bin/tr"],
	["sed", "/usr/bin/sed"],
	["tail", "/usr/bin/tail"],
	["cat", "/bin/cat"],
	["rm", "/bin/rm"],
] as const;

beforeEach(() => {
	state = join(tmpdir(), `fullrag-admin-${Date.now()}-${Math.floor(Math.random() * 1e6)}`);
	bin = join(state, "bin");
	mkdirSync(bin, { recursive: true });
	for (const [tool, path] of realTools) {
		try {
			symlinkSync(path, join(bin, tool));
		} catch {
			// the tool is not on this machine: the fake or a builtin covers it
		}
	}
	writeTool("docker", FAKE_DOCKER);
});

afterEach(() => {
	rmSync(state, { recursive: true, force: true });
});

/**
 * The fake docker. It answers only what the launcher calls and logs every call:
 *  - `compose ps -q rag-api`: the container id, only with the `running` marker.
 *  - `inspect -f '{{.State.Running}}'`: `true` — the service check.
 *  - `inspect -f '<the ports template>'`: the binding in the `binding` file — the admin addresses.
 *  - `compose exec ... node ...`: the program, leaving FULLRAG_TEST_PROGRAM_EXIT.
 *  - `compose exec ... sh/rm ...`: the handoff read and cleanup, which find nothing here.
 */
const FAKE_DOCKER = `#!/usr/bin/env bash
set -uo pipefail
state="\${FULLRAG_TEST_STATE:?}"
printf '%s\\0' "$@" >>"$state/docker-args"
cmd="\${1:-}"
[ "$#" -gt 0 ] && shift

if [ "$cmd" = compose ]; then
  sub="\${1:-}"
  [ "$#" -gt 0 ] && shift
  case "$sub" in
    ps)
      [ -e "$state/running" ] && printf 'fakecontainer\\n'
      exit 0
      ;;
    exec)
      handoff=""
      while [ "$#" -gt 0 ]; do
        case "$1" in
          -T) shift ;;
          -e)
            case "$2" in FULLRAG_HANDOFF=*) handoff="\${2#FULLRAG_HANDOFF=}";; esac
            shift 2
            ;;
          rag-api) shift; break ;;
          *) shift ;;
        esac
      done
      prog="\${1:-}"
      [ "$#" -gt 0 ] && shift
      case "$prog" in
        node) exit "\${FULLRAG_TEST_PROGRAM_EXIT:-0}" ;;
        sh) exit 0 ;;
        rm) exit 0 ;;
      esac
      exit 0
      ;;
  esac
fi

if [ "$cmd" = inspect ]; then
  fmt=""
  while [ "$#" -gt 0 ]; do
    case "$1" in
      -f) fmt="\${2:-}"; shift 2 ;;
      *) shift ;;
    esac
  done
  case "$fmt" in
    *NetworkSettings*) [ -f "$state/binding" ] && cat "$state/binding" ;;
    *) printf 'true' ;;
  esac
  exit 0
fi

echo "fake docker: unexpected call: $cmd" >&2
exit 1
`;

/** A fake `ifconfig`: the output is written to a file and the fake cats it, so the tabs and the
 * lines are exact. Each block is an interface name and its IPv4 addresses; an inet6 line follows,
 * which the launcher must skip. */
function fakeIfconfig(blocks: ReadonlyArray<[name: string, addrs: readonly string[]]>): void {
	const lines: string[] = [];
	for (const [name, addrs] of blocks) {
		lines.push(`${name}: flags=8863<UP,BROADCAST,RUNNING,SIMPLEX,MULTICAST> mtu 1500`);
		for (const addr of addrs) lines.push(`\tinet ${addr} netmask 0xffffff00`);
		lines.push("\tinet6 fe80::1 prefixlen 64");
	}
	writeFileSync(join(state, "ifconfig-out"), `${lines.join("\n")}\n`);
	writeTool("ifconfig", `#!/usr/bin/env bash\ncat "$FULLRAG_TEST_STATE/ifconfig-out"\n`);
}

/** A fake `ip -4 -o addr`: the output is written to a file and the fake cats it. */
function fakeIp(entries: ReadonlyArray<[iface: string, addr: string]>): void {
	const lines = entries.map(
		([iface, addr], i) => `${i + 1}: ${iface} inet ${addr}/24 scope global ${iface}`,
	);
	writeFileSync(join(state, "ip-out"), `${lines.join("\n")}\n`);
	writeTool("ip", `#!/usr/bin/env bash\ncat "$FULLRAG_TEST_STATE/ip-out"\n`);
}

/** A fake opener that records the addresses it was asked to open; it can fail. */
function fakeOpener(name: string, fail = false): void {
	writeTool(
		name,
		`#!/usr/bin/env bash\nprintf '%s\\n' "$*" >>"$FULLRAG_TEST_STATE/${name}-args"\n${fail ? "exit 1" : "exit 0"}\n`,
	);
}

interface RunOptions {
	env?: Record<string, string>;
	/** The exit code the fake program leaves — the code the menu round answers. */
	programExit?: number;
}

interface RunResult {
	code: number;
	stdout: string;
	stderr: string;
}

/** Runs the launcher with bash, the fake tools on a PATH of their own, and no stdin. */
function runLauncher(args: string[], options: RunOptions = {}): Promise<RunResult> {
	const env: NodeJS.ProcessEnv = {
		PATH: bin,
		HOME: state,
		TERM: "xterm-256color",
		FULLRAG_TEST_STATE: state,
		// The update check off: these tests run the real launcher of the real repository, and the
		// background check would ask GitHub and write the cache in the git dir of this repository.
		UPDATE_CHECK: "false",
		...options.env,
	};
	if (options.programExit !== undefined)
		env.FULLRAG_TEST_PROGRAM_EXIT = String(options.programExit);
	return new Promise((resolveRun, rejectRun) => {
		const child = spawn("/bin/bash", [launcher, ...args], {
			cwd: repo,
			env,
			stdio: ["pipe", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk) => (stdout += String(chunk)));
		child.stderr.on("data", (chunk) => (stderr += String(chunk)));
		child.on("error", rejectRun);
		child.on("close", (code) => resolveRun({ code: code ?? -1, stdout, stderr }));
		child.stdin.end();
	});
}

function writeTool(name: string, content: string): void {
	const path = join(bin, name);
	writeFileSync(path, content);
	chmodSync(path, 0o755);
}

const readState = (name: string): string => readFileSync(join(state, name), "utf8");
/** Waits for a file the launcher's backgrounded opener writes, so the test does not race it. */
async function waitForFile(name: string, timeoutMs = 5000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		try {
			readFileSync(join(state, name));
			return;
		} catch {
			await new Promise((done) => setTimeout(done, 25));
		}
	}
	throw new Error(`the file ${name} never appeared`);
}
const dockerArgs = (): string => {
	try {
		return readState("docker-args");
	} catch {
		return "";
	}
};
/** The value of FULLRAG_ADMIN_URLS the launcher passed the program, or null when it passed none. */
const passedAdminUrls = (): string | null => {
	const logged = dockerArgs();
	const marker = "FULLRAG_ADMIN_URLS=";
	const at = logged.indexOf(marker);
	if (at === -1) return null;
	const rest = logged.slice(at + marker.length);
	return rest.split("\0")[0] ?? "";
};
/** Runs one menu round of a session: FULLRAG_SESSION=1, no arguments. */
const menuRound = (options: RunOptions = {}): Promise<RunResult> =>
	runLauncher([], { ...options, env: { FULLRAG_SESSION: "1", ...options.env } });

describe("the launcher reads the container's real binding for the admin addresses", () => {
	it("passes localhost for a port bound to 127.0.0.1", async () => {
		touch("running");
		writeFileSync(join(state, "binding"), "{127.0.0.1 3333}\n");
		await menuRound();
		expect(passedAdminUrls()).toBe("http://localhost:3333/admin");
	});

	it("passes localhost for a port bound to ::1", async () => {
		touch("running");
		writeFileSync(join(state, "binding"), "{::1 8080}\n");
		await menuRound();
		expect(passedAdminUrls()).toBe("http://localhost:8080/admin");
	});

	it("passes localhost first, then each private IPv4, for a port bound to 0.0.0.0 (ifconfig)", async () => {
		touch("running");
		writeFileSync(join(state, "binding"), "{0.0.0.0 3333}\n");
		fakeIfconfig([
			["lo0", ["127.0.0.1"]],
			["en0", ["192.168.1.10"]],
			["en1", ["10.0.0.5"]],
			["docker0", ["172.17.0.1"]],
			["utun0", ["10.1.1.1"]],
		]);
		await menuRound();
		// localhost first; en0 and en1 are real private interfaces; lo0, docker0 and utun0 are not.
		expect(passedAdminUrls()).toBe(
			"http://localhost:3333/admin http://192.168.1.10:3333/admin http://10.0.0.5:3333/admin",
		);
	});

	it("passes localhost first, then each private IPv4, for a port bound to :: (ip)", async () => {
		touch("running");
		writeFileSync(join(state, "binding"), "{:: 3333}\n");
		fakeIp([
			["lo", "127.0.0.1"],
			["en0", "192.168.1.10"],
			["docker0", "172.17.0.1"],
		]);
		await menuRound();
		expect(passedAdminUrls()).toBe("http://localhost:3333/admin http://192.168.1.10:3333/admin");
	});

	it("passes the address alone for a port bound to any other address", async () => {
		touch("running");
		writeFileSync(join(state, "binding"), "{192.168.50.5 3333}\n");
		await menuRound();
		expect(passedAdminUrls()).toBe("http://192.168.50.5:3333/admin");
	});

	it("removes duplicates", async () => {
		touch("running");
		// Two wildcard bindings: both offer localhost and the same private address, each once.
		writeFileSync(join(state, "binding"), "{0.0.0.0 3333}\n{:: 3333}\n");
		fakeIfconfig([["en0", ["192.168.1.10"]]]);
		await menuRound();
		expect((passedAdminUrls() ?? "").split(" ")).toEqual([
			"http://localhost:3333/admin",
			"http://192.168.1.10:3333/admin",
		]);
	});

	it("keeps at most 8 addresses", async () => {
		touch("running");
		writeFileSync(join(state, "binding"), "{0.0.0.0 3333}\n");
		// localhost + nine private addresses: only eight fit, and the ninth is dropped.
		fakeIfconfig([
			[
				"en0",
				[
					"192.168.1.1",
					"192.168.1.2",
					"192.168.1.3",
					"192.168.1.4",
					"192.168.1.5",
					"192.168.1.6",
					"192.168.1.7",
					"192.168.1.8",
					"192.168.1.9",
				],
			],
		]);
		await menuRound();
		const urls = (passedAdminUrls() ?? "").split(" ");
		expect(urls).toHaveLength(8);
		expect(urls[0]).toBe("http://localhost:3333/admin");
		// localhost takes the first slot, so the private addresses fill the other seven.
		expect(urls[7]).toBe("http://192.168.1.7:3333/admin");
		expect(urls).not.toContain("http://192.168.1.8:3333/admin");
	});

	it("passes no addresses when the container publishes none", async () => {
		touch("running");
		// No binding file: the inspect finds no 3333/tcp binding.
		await menuRound();
		expect(passedAdminUrls()).toBe(null);
	});

	it("makes no extra docker inspect for a one-shot command", async () => {
		touch("running");
		// A one-shot command runs the program and leaves: it never reads the admin binding. The
		// ports inspect — the one with NetworkSettings — is the extra one, and a one-shot command
		// must not pay for it. The service check still inspects, so `inspect` is in the log.
		await runLauncher(["keys", "list"]);
		expect(dockerArgs()).toContain("inspect");
		expect(dockerArgs()).not.toContain("NetworkSettings");
	});
});

describe("the round opens the address the menu showed", () => {
	it("opens the localhost address and answers 0 so the pause comes", async () => {
		touch("running");
		writeFileSync(join(state, "binding"), "{127.0.0.1 3333}\n");
		fakeOpener("open");
		// The program answers 20: MENU_ADMIN_BASE + 0, the first address.
		const result = await menuRound({ programExit: 20 });
		expect(result.code).toBe(0);
		expect(readState("open-args")).toContain("http://localhost:3333/admin");
		expect(result.stdout).toContain("http://localhost:3333/admin");
		// localhost is not plain HTTP over the network: no warning.
		expect(result.stdout).not.toContain("plain HTTP");
	});

	it("opens the address by its index and repeats the warning for a non-localhost one", async () => {
		touch("running");
		writeFileSync(join(state, "binding"), "{0.0.0.0 3333}\n");
		fakeIfconfig([["en0", ["192.168.1.10"]]]);
		fakeOpener("open");
		// The program answers 21: MENU_ADMIN_BASE + 1, the second address — the private IPv4.
		const result = await menuRound({ programExit: 21 });
		expect(result.code).toBe(0);
		expect(readState("open-args")).toContain("http://192.168.1.10:3333/admin");
		expect(result.stdout).toContain("http://192.168.1.10:3333/admin");
		// A non-localhost address is plain HTTP: the warning is repeated.
		expect(result.stdout).toContain("plain HTTP: the admin key crosses the network unencrypted");
	});

	it("opens with xdg-open on Linux, with a display, in the background", async () => {
		touch("running");
		writeFileSync(join(state, "binding"), "{127.0.0.1 3333}\n");
		// No `open` (macOS), but `xdg-open` with a display: the Linux path.
		fakeOpener("xdg-open");
		const result = await menuRound({ programExit: 20, env: { DISPLAY: ":0" } });
		// The launcher did not wait for the browser: it already left, in success.
		expect(result.code).toBe(0);
		expect(result.stdout).toContain("http://localhost:3333/admin");
		// The opener ran in the background, with the address.
		await waitForFile("xdg-open-args");
		expect(readState("xdg-open-args")).toContain("http://localhost:3333/admin");
	});

	it("opens nothing with xdg-open but no display", async () => {
		touch("running");
		writeFileSync(join(state, "binding"), "{127.0.0.1 3333}\n");
		// `xdg-open` exists, but no DISPLAY and no WAYLAND_DISPLAY: the Linux path is not taken,
		// and there is no `open` either — so nothing opens, and the address is only printed.
		fakeOpener("xdg-open");
		const result = await menuRound({ programExit: 20 });
		expect(result.code).toBe(0);
		expect(result.stdout).toContain("http://localhost:3333/admin");
		let opened = false;
		try {
			readState("xdg-open-args");
			opened = true;
		} catch {
			opened = false;
		}
		expect(opened).toBe(false);
	});

	it("opens nothing over SSH, and says localhost opens only on that machine", async () => {
		touch("running");
		writeFileSync(join(state, "binding"), "{127.0.0.1 3333}\n");
		fakeOpener("open");
		const result = await menuRound({
			programExit: 20,
			env: { SSH_CONNECTION: "1.2.3.4 5 1.2.3.4 22" },
		});
		expect(result.code).toBe(0);
		// The address is printed, but the browser is not opened: it is on the operator's machine.
		expect(result.stdout).toContain("http://localhost:3333/admin");
		expect(result.stdout).toContain("only on that machine");
		let opened = false;
		try {
			readState("open-args");
			opened = true;
		} catch {
			opened = false;
		}
		expect(opened).toBe(false);
	});

	it("prints the address and opens nothing when the machine has no opener", async () => {
		touch("running");
		writeFileSync(join(state, "binding"), "{127.0.0.1 3333}\n");
		// No `open`, no `xdg-open` on the PATH: nothing to open with.
		const result = await menuRound({ programExit: 20 });
		expect(result.code).toBe(0);
		expect(result.stdout).toContain("http://localhost:3333/admin");
	});

	it("says so when the opener fails at once", async () => {
		touch("running");
		writeFileSync(join(state, "binding"), "{127.0.0.1 3333}\n");
		fakeOpener("open", true); // the opener fails
		const result = await menuRound({ programExit: 20 });
		expect(result.code).toBe(0);
		expect(result.stdout).toContain("http://localhost:3333/admin");
		expect(result.stdout).toContain("Could not open the browser");
	});

	it("opens nothing for a code beyond the list, and answers 0", async () => {
		touch("running");
		writeFileSync(join(state, "binding"), "{127.0.0.1 3333}\n");
		fakeOpener("open");
		// The program answers 27: MENU_ADMIN_BASE + 7, but the list has one address.
		const result = await menuRound({ programExit: 27 });
		expect(result.code).toBe(0);
		expect(result.stdout).not.toContain("http://");
		let opened = false;
		try {
			readState("open-args");
			opened = true;
		} catch {
			opened = false;
		}
		expect(opened).toBe(false);
	});

	it("opens nothing for an admin code out of a session", async () => {
		touch("running");
		fakeOpener("open");
		// A one-shot command — no menu round, so the launcher computed no addresses — whose program
		// nonetheless answers an admin code: there is no list to open, so nothing opens.
		const result = await runLauncher(["keys", "list"], { programExit: 20 });
		expect(result.code).toBe(0);
		expect(result.stdout).not.toContain("http://");
		let opened = false;
		try {
			readState("open-args");
			opened = true;
		} catch {
			opened = false;
		}
		expect(opened).toBe(false);
	});
});

function touch(name: string): void {
	writeFileSync(join(state, name), "");
}
