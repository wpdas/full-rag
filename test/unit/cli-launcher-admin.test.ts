import { spawn } from "node:child_process";
import {
	chmodSync,
	existsSync,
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
// binding with one `docker port`, turns it into the addresses of FULLRAG_ADMIN_URLS, and — when
// the program answers MENU_ADMIN_BASE + the index (20 + index) — opens the address that was shown.
//
// These run the real `scripts/fullrag` with a fake `docker`, `uname`, `ifconfig`, `ip`, `open`,
// `xdg-open` and `setsid` on a PATH of their own, so no real container, browser or network is
// touched. The PATH holds only the fakes and the few real tools the launcher needs, so
// `command -v open` finds the fake or nothing, as on a machine without a browser opener.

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
	["sleep", "/bin/sleep"],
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
	// The launcher chooses the opener and the interfaces by `uname -s`: the tests say which
	// system it is. The default is Darwin, the macOS way — most tests here open with the fake
	// `open`; the ones of the Linux way write "Linux" into the file below.
	fakeUname("Darwin");
});

afterEach(() => {
	rmSync(state, { recursive: true, force: true });
});

/**
 * The fake docker. It answers only what the launcher calls and logs every call:
 *  - `compose ps -q rag-api`: the container id, only with the `running` marker.
 *  - `inspect -f '{{.State.Running}}'`: `true` — the service check; any other template is
 *    refused, the binding no longer comes from an inspect.
 *  - `port <container> 3333/tcp`: the bindings of the `binding` file, one per line, as the real
 *    `docker port` prints them; a call the real one would refuse is refused, and a container with
 *    no published port answers the real one's stderr message and exit code 1.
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
  # The launcher inspects only the running state: the binding comes from the docker port call
  # alone, and any other template is a call the test refuses.
  [ "$fmt" = "{{.State.Running}}" ] || { echo "fake docker: unexpected inspect: $fmt" >&2; exit 1; }
  printf 'true'
  exit 0
fi

if [ "$cmd" = port ]; then
  # The real docker port answers only for a container id it knows and the port spec; a call
  # otherwise is refused, so the launcher must call it exactly as it does.
  if [ "$#" -ne 2 ] || [ "$1" != fakecontainer ] || [ "$2" != 3333/tcp ]; then
    echo "fake docker: unexpected call: port $*" >&2
    exit 1
  fi
  # No published port: the real docker says so on stderr and exits 1.
  if [ ! -f "$state/binding" ]; then
    echo "no public port '3333/tcp' published for fakecontainer" >&2
    exit 1
  fi
  cat "$state/binding"
  exit 0
fi

echo "fake docker: unexpected call: $cmd" >&2
exit 1
`;

/** A fake `uname -s`: the system the launcher believes it runs on. The tool is always here, so
 * the launcher never finds the host's real `uname`; the tests of the other system overwrite the
 * file. */
function fakeUname(system: string): void {
	writeFileSync(join(state, "uname-s"), `${system}\n`);
	writeTool("uname", `#!/usr/bin/env bash\ncat "$FULLRAG_TEST_STATE/uname-s"\n`);
}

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

/** A fake `setsid`: records that it ran, and with what, then runs the command as the real one
 * does — so the opener's own record still comes. */
function fakeSetsid(): void {
	writeTool(
		"setsid",
		`#!/usr/bin/env bash\nprintf '%s\\n' "$*" >>"$FULLRAG_TEST_STATE/setsid-args"\nexec "$@"\n`,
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
		// The real `docker port` prints a loopback binding as `127.0.0.1:<port>`.
		writeFileSync(join(state, "binding"), "127.0.0.1:3399\n");
		await menuRound();
		expect(passedAdminUrls()).toBe("http://localhost:3399/admin");
	});

	it("passes localhost for a port bound to ::1", async () => {
		touch("running");
		// The brackets of the IPv6 address are removed by the launcher.
		writeFileSync(join(state, "binding"), "[::1]:3456\n");
		await menuRound();
		expect(passedAdminUrls()).toBe("http://localhost:3456/admin");
	});

	it("passes localhost first, then each private IPv4, for a port bound to 0.0.0.0 (ifconfig)", async () => {
		touch("running");
		// The real wildcard binding comes as two lines: the IPv4 one and the IPv6 one.
		writeFileSync(join(state, "binding"), "0.0.0.0:3458\n[::]:3458\n");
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
			"http://localhost:3458/admin http://192.168.1.10:3458/admin http://10.0.0.5:3458/admin",
		);
	});

	it("passes localhost first, then each private IPv4, for a port bound to 0.0.0.0 (ip)", async () => {
		touch("running");
		fakeUname("Linux");
		writeFileSync(join(state, "binding"), "0.0.0.0:3458\n");
		fakeIp([
			["lo", "127.0.0.1"],
			["en0", "192.168.1.10"],
			["docker0", "172.17.0.1"],
		]);
		await menuRound();
		expect(passedAdminUrls()).toBe("http://localhost:3458/admin http://192.168.1.10:3458/admin");
	});

	it("passes localhost alone for a port bound to :: only, where no IPv4 of the machine answers", async () => {
		touch("running");
		fakeUname("Linux");
		writeFileSync(join(state, "binding"), "[::]:3458\n");
		fakeIp([["en0", "192.168.1.10"]]);
		await menuRound();
		expect(passedAdminUrls()).toBe("http://localhost:3458/admin");
	});

	it("reads the interfaces with ifconfig on Darwin, even with ip on the PATH", async () => {
		touch("running");
		// Some Macs have a different `ip` than the Linux one: on Darwin the launcher reads
		// ifconfig whatever else is there.
		writeFileSync(join(state, "binding"), "0.0.0.0:3333\n");
		fakeIfconfig([["en0", ["192.168.1.10"]]]);
		fakeIp([["en0", "10.9.8.7"]]);
		await menuRound();
		expect(passedAdminUrls()).toBe("http://localhost:3333/admin http://192.168.1.10:3333/admin");
	});

	it("reads the interfaces with ifconfig on Linux when there is no ip", async () => {
		touch("running");
		fakeUname("Linux");
		writeFileSync(join(state, "binding"), "0.0.0.0:3333\n");
		// No `ip` on the PATH: the Linux way falls back to ifconfig.
		fakeIfconfig([["en0", ["192.168.1.10"]]]);
		await menuRound();
		expect(passedAdminUrls()).toBe("http://localhost:3333/admin http://192.168.1.10:3333/admin");
	});

	it("passes the address alone for a port bound to any other address", async () => {
		touch("running");
		writeFileSync(join(state, "binding"), "192.168.50.5:3333\n");
		await menuRound();
		expect(passedAdminUrls()).toBe("http://192.168.50.5:3333/admin");
	});

	it("reads every binding of a port published on several addresses", async () => {
		touch("running");
		// The real `docker port` of a port published on three addresses, one line each.
		writeFileSync(join(state, "binding"), "0.0.0.0:3455\n127.0.0.1:3457\n[::1]:3456\n");
		fakeIfconfig([["en0", ["192.168.1.10"]]]);
		await menuRound();
		// The wildcard offers localhost and the machine's address on its port; the two loopback
		// bindings each offer localhost on theirs.
		expect(passedAdminUrls()).toBe(
			"http://localhost:3455/admin http://192.168.1.10:3455/admin http://localhost:3457/admin http://localhost:3456/admin",
		);
	});

	it("removes duplicates", async () => {
		touch("running");
		// Two wildcard bindings on the same port: both offer localhost and the same private
		// address, each once.
		writeFileSync(join(state, "binding"), "0.0.0.0:3455\n[::]:3455\n");
		fakeIfconfig([["en0", ["192.168.1.10"]]]);
		await menuRound();
		expect((passedAdminUrls() ?? "").split(" ")).toEqual([
			"http://localhost:3455/admin",
			"http://192.168.1.10:3455/admin",
		]);
	});

	it("keeps at most 8 addresses", async () => {
		touch("running");
		writeFileSync(join(state, "binding"), "0.0.0.0:3333\n");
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
		// No binding file: `docker port` answers the real one's "no public port" and exit 1.
		await menuRound();
		expect(passedAdminUrls()).toBe(null);
	});

	it("offers only the addresses the program accepts, and opens the one chosen", async () => {
		touch("running");
		// Two IPv4 bindings with a binding on another IPv6 address between them: the program
		// drops the IPv6 one and numbers the two it keeps — the launcher must do the same, or
		// its index opens another address than the one chosen.
		writeFileSync(join(state, "binding"), "10.0.0.5:3333\n[fe80::1]:3333\n192.168.1.6:3333\n");
		fakeOpener("open");
		await menuRound();
		expect(passedAdminUrls()).toBe("http://10.0.0.5:3333/admin http://192.168.1.6:3333/admin");
		// The program answers 21: MENU_ADMIN_BASE + 1, the second accepted address.
		const result = await menuRound({ programExit: 21 });
		expect(result.code).toBe(0);
		expect(readState("open-args")).toContain("http://192.168.1.6:3333/admin");
		expect(readState("open-args")).not.toContain("fe80");
		expect(result.stdout).toContain("http://192.168.1.6:3333/admin");
	});

	it("offers the first and the last port of the range, and drops the ones outside", async () => {
		touch("running");
		// 1 and 65535 are accepted — the last values inside the range; 0 and 65536 are the first
		// ones outside it.
		writeFileSync(
			join(state, "binding"),
			"192.168.1.5:1\n192.168.1.5:65535\n192.168.1.5:0\n192.168.1.5:65536\n",
		);
		await menuRound();
		expect(passedAdminUrls()).toBe("http://192.168.1.5:1/admin http://192.168.1.5:65535/admin");
	});

	it("offers an IPv4 of at most 255 in each number, and drops the others", async () => {
		touch("running");
		// 255 is the last accepted octet; 256 is the first refused, and a host of three numbers
		// is not an IPv4 at all.
		writeFileSync(
			join(state, "binding"),
			"192.168.1.255:3333\n192.168.1.256:3333\n192.168.1:3333\n",
		);
		await menuRound();
		expect(passedAdminUrls()).toBe("http://192.168.1.255:3333/admin");
	});

	it("makes no extra docker call for the addresses in a one-shot command", async () => {
		touch("running");
		// A one-shot command runs the program and leaves: it never reads the admin binding. The
		// service check still inspects and the compose ps runs, but no `docker port` — that call
		// is the menu round's alone.
		await runLauncher(["keys", "list"]);
		const calls = dockerArgs().split("\0");
		expect(calls).toContain("inspect");
		expect(calls).not.toContain("port");
	});
});

describe("the round opens the address the menu showed", () => {
	it("opens the localhost address and answers 0 so the pause comes", async () => {
		touch("running");
		writeFileSync(join(state, "binding"), "127.0.0.1:3333\n");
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
		writeFileSync(join(state, "binding"), "0.0.0.0:3333\n");
		fakeIfconfig([["en0", ["192.168.1.10"]]]);
		fakeOpener("open");
		// The program answers 21: MENU_ADMIN_BASE + 1, the second address — the private IPv4.
		const result = await menuRound({ programExit: 21 });
		expect(result.code).toBe(0);
		expect(readState("open-args")).toContain("http://192.168.1.10:3333/admin");
		expect(result.stdout).toContain("http://192.168.1.10:3333/admin");
		// A non-localhost address is plain HTTP: the warning is repeated, in full.
		expect(result.stdout).toContain("plain HTTP: the admin key crosses the network unencrypted");
	});

	it("repeats the plain-HTTP warning over SSH, where nothing opens", async () => {
		touch("running");
		writeFileSync(join(state, "binding"), "0.0.0.0:3333\n");
		fakeIfconfig([["en0", ["192.168.1.10"]]]);
		fakeOpener("open");
		// Over SSH the browser is on the operator's machine: the round prints the address and
		// the warning — a non-localhost address crosses the network — and opens nothing.
		const result = await menuRound({
			programExit: 21,
			env: { SSH_CONNECTION: "1.2.3.4 5 1.2.3.4 22" },
		});
		expect(result.code).toBe(0);
		expect(result.stdout).toContain("http://192.168.1.10:3333/admin");
		expect(result.stdout).toContain("plain HTTP: the admin key crosses the network unencrypted");
		let opened = false;
		try {
			readState("open-args");
			opened = true;
		} catch {
			opened = false;
		}
		expect(opened).toBe(false);
	});

	it("opens with xdg-open on Linux, with a display, in the background", async () => {
		touch("running");
		fakeUname("Linux");
		writeFileSync(join(state, "binding"), "127.0.0.1:3333\n");
		// No `open` on the Linux way, but `xdg-open` with a display: the Linux path.
		fakeOpener("xdg-open");
		const result = await menuRound({ programExit: 20, env: { DISPLAY: ":0" } });
		// The launcher did not wait for the browser: it already left, in success.
		expect(result.code).toBe(0);
		expect(result.stdout).toContain("http://localhost:3333/admin");
		// The opener ran in the background, with the address.
		await waitForFile("xdg-open-args");
		expect(readState("xdg-open-args")).toContain("http://localhost:3333/admin");
	});

	it("detaches the opener with setsid when it exists", async () => {
		touch("running");
		fakeUname("Linux");
		writeFileSync(join(state, "binding"), "127.0.0.1:3333\n");
		fakeOpener("xdg-open");
		fakeSetsid();
		const result = await menuRound({ programExit: 20, env: { DISPLAY: ":0" } });
		expect(result.code).toBe(0);
		// setsid ran the opener in a session of its own, so a Ctrl+C at the pause — the
		// terminal's signal — does not reach the browser.
		await waitForFile("setsid-args");
		expect(readState("setsid-args")).toContain("xdg-open http://localhost:3333/admin");
		// The opener itself ran, with the address — it runs after setsid, so wait for it too.
		await waitForFile("xdg-open-args");
		expect(readState("xdg-open-args")).toContain("http://localhost:3333/admin");
	});

	it("opens nothing with xdg-open but no display", async () => {
		touch("running");
		fakeUname("Linux");
		writeFileSync(join(state, "binding"), "127.0.0.1:3333\n");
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

	it("never uses open on Linux, where open is another program", async () => {
		touch("running");
		fakeUname("Linux");
		writeFileSync(join(state, "binding"), "127.0.0.1:3333\n");
		// On some Linux systems `open` is openvt, not a browser opener: the launcher must not
		// run it. With no `xdg-open` either, nothing opens and the address is only printed.
		fakeOpener("open");
		const result = await menuRound({ programExit: 20, env: { DISPLAY: ":0" } });
		expect(result.code).toBe(0);
		expect(result.stdout).toContain("http://localhost:3333/admin");
		let opened = false;
		try {
			readState("open-args");
			opened = true;
		} catch {
			opened = false;
		}
		expect(opened).toBe(false);
	});

	it("opens nothing over SSH, and says localhost opens only on that machine", async () => {
		touch("running");
		writeFileSync(join(state, "binding"), "127.0.0.1:3333\n");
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
		writeFileSync(join(state, "binding"), "127.0.0.1:3333\n");
		// No `open`, no `xdg-open` on the PATH: nothing to open with.
		const result = await menuRound({ programExit: 20 });
		expect(result.code).toBe(0);
		expect(result.stdout).toContain("http://localhost:3333/admin");
	});

	it("says so when the opener fails at once", async () => {
		touch("running");
		writeFileSync(join(state, "binding"), "127.0.0.1:3333\n");
		fakeOpener("open", true); // the opener fails
		const result = await menuRound({ programExit: 20 });
		expect(result.code).toBe(0);
		expect(result.stdout).toContain("http://localhost:3333/admin");
		expect(result.stdout).toContain("Could not open the browser");
	});

	it("opens nothing for a code beyond the list, and leaves the code on", async () => {
		touch("running");
		writeFileSync(join(state, "binding"), "127.0.0.1:3333\n");
		fakeOpener("open");
		// The program answers 27: MENU_ADMIN_BASE + 7, but the list has one address: the index
		// is not in the list, so the round does not handle it — it falls through to what the
		// script did before: the handoff is read (nothing is there) and the code goes on.
		const result = await menuRound({ programExit: 27 });
		expect(result.code).toBe(27);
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

	it("leaves the code of an admin command out of a session, opening nothing", async () => {
		touch("running");
		fakeOpener("open");
		// A one-shot command — no menu round, so the launcher computed no addresses — whose program
		// nonetheless answers an admin code: the round does not handle it, the handoff is read
		// and the code goes on; there is no list to open, so nothing opens.
		const result = await runLauncher(["keys", "list"], { programExit: 20 });
		expect(result.code).toBe(20);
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

	it("says nothing of keys when Ctrl+C comes while an address is being opened", async () => {
		touch("running");
		writeFileSync(join(state, "binding"), "127.0.0.1:3333\n");
		// The opener is slow and says when it starts: the interrupt arrives while the round is
		// opening the address. The admin item created no key, so the interrupt must not say a
		// key may exist.
		writeTool(
			"open",
			`#!/usr/bin/env bash\nprintf 'started\\n' >"$FULLRAG_TEST_STATE/open-started"\nsleep 2\n`,
		);
		const child = spawn("/bin/bash", [launcher], {
			cwd: repo,
			env: {
				PATH: bin,
				HOME: state,
				TERM: "xterm-256color",
				FULLRAG_TEST_STATE: state,
				UPDATE_CHECK: "false",
				FULLRAG_SESSION: "1",
				FULLRAG_TEST_PROGRAM_EXIT: "20",
			},
			stdio: ["pipe", "pipe", "pipe"],
		});
		let stdout = "";
		child.stdout.on("data", (chunk) => (stdout += String(chunk)));
		child.stdin.end();
		const closed = new Promise<number | null>((done) => child.on("close", (code) => done(code)));
		// The interrupt arrives while the opener runs, as a terminal's Ctrl+C does.
		while (!existsSync(join(state, "open-started"))) {
			await new Promise((done) => setTimeout(done, 25));
		}
		child.kill("SIGINT");
		expect(await closed).toBe(130);
		// The address was already printed; of the keys, nothing — no key was created.
		expect(stdout).toContain("http://localhost:3333/admin");
		expect(stdout).not.toContain("may exist");
		expect(stdout).not.toContain("Not copied");
	}, 15_000);

	// The round reads the panel addresses and the update cache before the menu appears — and
	// before the program runs. An interrupt there creates no key either: no warning.
	const roundInterruptedWhile = async (marker: string) => {
		const child = spawn("/bin/bash", [launcher], {
			cwd: repo,
			env: {
				PATH: bin,
				HOME: state,
				TERM: "xterm-256color",
				FULLRAG_TEST_STATE: state,
				// The update check is off: the round goes straight to the addresses.
				UPDATE_CHECK: "false",
				FULLRAG_SESSION: "1",
			},
			stdio: ["pipe", "pipe", "pipe"],
		});
		let stdout = "";
		child.stdout.on("data", (chunk) => (stdout += String(chunk)));
		child.stdin.end();
		const closed = new Promise<number | null>((done) => child.on("close", (code) => done(code)));
		while (!existsSync(join(state, marker))) {
			await new Promise((done) => setTimeout(done, 25));
		}
		child.kill("SIGINT");
		expect(await closed).toBe(130);
		return stdout;
	};

	it("says nothing of keys when Ctrl+C comes while the panel addresses are read", async () => {
		touch("running");
		// The round reads the container's binding with one `docker port`: the fake says when it
		// starts and sleeps, so the interrupt arrives while the addresses are read.
		writeFileSync(join(state, "binding"), "127.0.0.1:3333\n");
		writeTool(
			"docker",
			FAKE_DOCKER.replace(
				'cat "$state/binding"',
				'printf \'started\\n\' >"$state/port-started"\nsleep 2\ncat "$state/binding"',
			),
		);
		const stdout = await roundInterruptedWhile("port-started");
		expect(stdout).not.toContain("may exist");
		expect(stdout).not.toContain("Not copied");
	}, 15_000);

	it("says nothing of keys when Ctrl+C comes while the update cache is read", async () => {
		touch("running");
		// The round reads the update cache with one `git rev-parse`: the fake git says when it
		// starts and sleeps, so the interrupt arrives before the menu appears. The check is on,
		// and the real git never runs.
		writeTool(
			"git",
			`#!/usr/bin/env bash
if [ "\${1:-}" = rev-parse ] && [ "\${2:-}" = --git-path ]; then
	printf 'started\\n' >"$FULLRAG_TEST_STATE/git-path-started"
	sleep 2
fi
exit 1
`,
		);
		const child = spawn("/bin/bash", [launcher], {
			cwd: repo,
			env: {
				PATH: bin,
				HOME: state,
				TERM: "xterm-256color",
				FULLRAG_TEST_STATE: state,
				// The check on: the round reads the cache — the fake git holds it.
				UPDATE_CHECK: "true",
				FULLRAG_SESSION: "1",
			},
			stdio: ["pipe", "pipe", "pipe"],
		});
		let stdout = "";
		child.stdout.on("data", (chunk) => (stdout += String(chunk)));
		child.stdin.end();
		const closed = new Promise<number | null>((done) => child.on("close", (code) => done(code)));
		while (!existsSync(join(state, "git-path-started"))) {
			await new Promise((done) => setTimeout(done, 25));
		}
		child.kill("SIGINT");
		expect(await closed).toBe(130);
		expect(stdout).not.toContain("may exist");
		expect(stdout).not.toContain("Not copied");
	}, 15_000);
});

function touch(name: string): void {
	writeFileSync(join(state, name), "");
}
