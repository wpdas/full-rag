import { spawn } from "node:child_process";
import {
	chmodSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// The launcher tests run the real `scripts/fullrag` with fake `docker`, `pbcopy` and friends on a
// temporary PATH. The repository is found by the launcher itself; the tests point it at the real
// one and drive the fake docker through a state folder.
const repo = realpathSync(resolve(__dirname, "..", ".."));
const launcher = join(repo, "scripts", "fullrag");

let state: string;

beforeEach(() => {
	state = join(tmpdir(), `fullrag-launcher-${Date.now()}-${Math.floor(Math.random() * 1e6)}`);
	mkdirSync(join(state, "bin"), { recursive: true });
});

afterEach(() => {
	rmSync(state, { recursive: true, force: true });
});

/** The fake docker: it simulates only what the launcher calls, and logs every call. */
const FAKE_DOCKER = `#!/usr/bin/env bash
set -uo pipefail
state="\${FULLRAG_TEST_STATE:?}"
mkdir -p "$state"
printf '%s\\n' "$PWD" >"$state/cwd"
printf '%s\\0' "$@" >>"$state/docker-args"

cmd="\${1:-}"
[ "$#" -gt 0 ] && shift

if [ "$cmd" = compose ]; then
  sub="\${1:-}"
  [ "$#" -gt 0 ] && shift
  case "$sub" in
    ps)
      # \`ps -q rag-api\`: the container id only when the service is running.
      if [ -e "$state/running" ]; then printf 'fakecontainer\\n'; fi
      exit 0
      ;;
    exec)
      handoff=""
      while [ "$#" -gt 0 ]; do
        case "$1" in
          -T) shift ;;
          -e)
            # Only the handoff variable names the file; the terminal settings are ignored here.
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
        node)
          # The program: it writes the fixture keys to the handoff file, mode 0600.
          if [ -n "$handoff" ] && [ -f "$state/keys" ]; then
            mkdir -p "$state/devshm"
            mapped="$state/devshm/$(basename "$handoff")"
            (umask 177; cat "$state/keys" >"$mapped")
          fi
          exit "\${FULLRAG_TEST_PROGRAM_EXIT:-0}"
          ;;
        sh)
          # The launcher reads the handoff with a shell snippet: run it against the fake
          # /dev/shm. With the marker, the read fails, as a broken docker would.
          [ -e "$state/read-fails" ] && exit 1
          shift # -c
          script="\${1:-}"; shift
          shift # $0 of the snippet
          sh -c "$script" sh "$state/devshm/$(basename "\${1:-}")"
          ;;
        cat)
          mapped="$state/devshm/$(basename "\${1:-}")"
          [ -f "$mapped" ] || exit 1
          cat "$mapped"
          ;;
        rm)
          [ "\${1:-}" = "-f" ] && shift
          mapped="$state/devshm/$(basename "\${1:-}")"
          rm -f "$mapped"
          ;;
      esac
      exit 0
      ;;
  esac
fi

if [ "$cmd" = inspect ]; then
  printf 'true'
  exit 0
fi

echo "fake docker: unexpected call: $cmd" >&2
exit 1
`;

/** A fake clipboard tool that captures stdin, or fails when `FULLRAG_TEST_TOOL_FAILS` is set. */
const fakeClipboard = (capture: string) => `#!/usr/bin/env bash
set -uo pipefail
state="\${FULLRAG_TEST_STATE:?}"
if [ -e "$state/tool-fails" ]; then exit 1; fi
cat >"$state/${capture}"
`;

interface RunOptions {
	env?: Record<string, string>;
	stdin?: string;
	cwd?: string;
	/** The launcher path to run: the real one, or a symlink to it. */
	script?: string;
}

interface RunResult {
	code: number;
	stdout: string;
	stderr: string;
}

/** Runs the launcher with bash, the fake tools on PATH, and the given stdin. */
function runLauncher(args: string[], options: RunOptions = {}): Promise<RunResult> {
	const bin = join(state, "bin");
	const env: NodeJS.ProcessEnv = {
		...process.env,
		PATH: `${bin}:${process.env.PATH ?? ""}`,
		FULLRAG_TEST_STATE: state,
		...options.env,
	};
	return new Promise((resolveRun, rejectRun) => {
		const child = spawn("/bin/bash", [options.script ?? launcher, ...args], {
			cwd: options.cwd ?? repo,
			env,
			stdio: ["pipe", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk) => (stdout += String(chunk)));
		child.stderr.on("data", (chunk) => (stderr += String(chunk)));
		child.on("error", rejectRun);
		child.on("close", (code) => resolveRun({ code: code ?? -1, stdout, stderr }));
		if (options.stdin !== undefined) child.stdin.end(options.stdin);
		else child.stdin.end();
	});
}

/** Writes a fake tool into the temporary bin and makes it executable. */
function writeTool(name: string, content: string): void {
	const path = join(state, "bin", name);
	writeFileSync(path, content);
	chmodSync(path, 0o755);
}

const readState = (name: string): string => readFileSync(join(state, name), "utf8");
const stateExists = (name: string): boolean => {
	try {
		readFileSync(join(state, name));
		return true;
	} catch {
		return false;
	}
};

describe("the launcher", () => {
	it("runs the program in the container and copies the exact key, without a newline", async () => {
		writeTool("docker", FAKE_DOCKER);
		writeTool("pbcopy", fakeClipboard("clipboard"));
		touch("running");
		writeFileSync(join(state, "keys"), "app\tfrag_testkey123\n");

		const result = await runLauncher(["keys", "create"], { stdin: "\n" });
		expect(result.code).toBe(0);
		// The key reached the clipboard exactly, with no trailing newline.
		expect(readState("clipboard")).toBe("frag_testkey123");
		// The message is there; the key is not shown.
		expect(result.stdout).toContain('Key "app" copied to the clipboard');
		expect(result.stdout).not.toContain("frag_testkey123");
	});

	it("passes arguments with spaces through to the program", async () => {
		writeTool("docker", FAKE_DOCKER);
		touch("running");
		await runLauncher(["keys", "revoke", "a name with spaces"], { stdin: "" });
		// The argument with spaces is one token in the logged docker calls.
		const logged = readState("docker-args");
		expect(logged).toContain("a name with spaces\0");
	});

	it("keeps the key out of every argument", async () => {
		writeTool("docker", FAKE_DOCKER);
		writeTool("pbcopy", fakeClipboard("clipboard"));
		touch("running");
		writeFileSync(join(state, "keys"), "app\tfrag_secretkey999\n");
		await runLauncher(["keys", "create"], { stdin: "\n" });
		const logged = readState("docker-args");
		expect(logged).not.toContain("frag_secretkey999");
		// The clipboard tool got it through a pipe, not an argument: it is in the file, and the
		// docker log holds no trace of it.
		expect(readState("clipboard")).toBe("frag_secretkey999");
	});

	it("works through a symlink and from another folder", async () => {
		writeTool("docker", FAKE_DOCKER);
		writeTool("pbcopy", fakeClipboard("clipboard"));
		touch("running");
		writeFileSync(join(state, "keys"), "app\tfrag_key\n");
		// A symlink to the launcher, in the temporary bin, run from a different folder.
		const link = join(state, "bin", "fullrag-link");
		symlinkSync(launcher, link);
		const elsewhere = join(state, "elsewhere");
		mkdirSync(elsewhere, { recursive: true });

		const result = await runLauncher(["keys", "create"], {
			stdin: "\n",
			cwd: elsewhere,
			script: link,
		});
		expect(result.code).toBe(0);
		expect(readState("clipboard")).toBe("frag_key");
		// The launcher found the repository by following the symlink and ran there.
		expect(readState("cwd").trim()).toBe(repo);
	});

	it("says so and exits 1 when the service is not running", async () => {
		writeTool("docker", FAKE_DOCKER);
		// No "running" marker: the service is stopped.
		const result = await runLauncher(["keys", "list"]);
		expect(result.code).toBe(1);
		expect(result.stderr).toContain("The service is not running");
		expect(result.stderr).toContain("make up");
	});

	it("sends the key to the terminal over SSH, and does not call the clipboard tools", async () => {
		writeTool("docker", FAKE_DOCKER);
		writeTool("pbcopy", fakeClipboard("clipboard"));
		touch("running");
		writeFileSync(join(state, "keys"), "app\tfrag_sshkey456\n");
		const osc = join(state, "osc52");

		const result = await runLauncher(["keys", "create"], {
			stdin: "\n",
			env: { SSH_CONNECTION: "1.2.3.4 5 1.2.3.4 22", FULLRAG_TTY: osc },
		});
		expect(result.code).toBe(0);
		expect(result.stdout).toContain("Sent to the clipboard of your terminal");
		// pbcopy was never called.
		expect(stateExists("clipboard")).toBe(false);
		// The OSC 52 sequence went to the terminal device, holding the base64 of the key.
		const sequence = readFileSync(osc, "utf8");
		expect(sequence).toContain("\x1b]52;c;");
		expect(sequence).toContain(Buffer.from("frag_sshkey456").toString("base64"));
	});

	it("shows the key when s is typed, so a copy never loses it", async () => {
		writeTool("docker", FAKE_DOCKER);
		writeTool("pbcopy", fakeClipboard("clipboard"));
		touch("running");
		writeFileSync(join(state, "keys"), "app\tfrag_shownkey789\n");

		const result = await runLauncher(["keys", "create"], { stdin: "s\n\n" });
		expect(result.code).toBe(0);
		// After `s`, the key is shown on the terminal.
		expect(result.stdout).toContain("frag_shownkey789");
	});

	it("does not lose the key when the clipboard tool fails", async () => {
		writeTool("docker", FAKE_DOCKER);
		writeTool("pbcopy", fakeClipboard("clipboard"));
		touch("running");
		touch("tool-fails");
		writeFileSync(join(state, "keys"), "app\tfrag_failkey321\n");
		const osc = join(state, "osc52");

		// pbcopy fails, so the launcher falls back to OSC 52; `s` can still show the key.
		const result = await runLauncher(["keys", "create"], {
			stdin: "s\n\n",
			env: { FULLRAG_TTY: osc },
		});
		expect(result.code).toBe(0);
		expect(result.stdout).toContain("frag_failkey321");
	});

	it("delivers a pair one key at a time", async () => {
		writeTool("docker", FAKE_DOCKER);
		writeTool("pbcopy", fakeClipboard("clipboard"));
		touch("running");
		writeFileSync(join(state, "keys"), "app-search\tfrag_a\napp-index\tfrag_b\n");

		const result = await runLauncher(["keys", "create"], { stdin: "\n\n" });
		expect(result.code).toBe(0);
		expect(result.stdout).toContain('Key "app-search" copied');
		expect(result.stdout).toContain('Key "app-index" copied');
		// The last key copied is the second one.
		expect(readState("clipboard")).toBe("frag_b");
	});

	it("treats a missing handoff as no keys, and passes the exit code on", async () => {
		writeTool("docker", FAKE_DOCKER);
		writeTool("pbcopy", fakeClipboard("clipboard"));
		touch("running");
		// No fixture: the program created nothing, so there is no handoff file to read.
		const result = await runLauncher(["keys", "list"], { stdin: "" });
		expect(result.code).toBe(0);
		expect(stateExists("clipboard")).toBe(false);
	});

	it("warns of a key that may exist when the handoff is claimed but empty, and exits 1", async () => {
		writeTool("docker", FAKE_DOCKER);
		writeTool("pbcopy", fakeClipboard("clipboard"));
		touch("running");
		// The program claimed the handoff and ended before writing it — an empty file: claimed,
		// not written. The key may exist, and its name is unknown.
		writeFileSync(join(state, "keys"), "");

		const result = await runLauncher(["keys", "create"], { stdin: "\n" });
		expect(result.code).toBe(1);
		// The general warning, with the guide of how to replace the key.
		expect(result.stdout).toContain("A new key may exist");
		expect(result.stdout).toContain("fullrag keys list");
		expect(result.stdout).toContain("fullrag keys revoke");
		expect(result.stdout).toContain("fullrag keys rotate");
		// The empty file holds nothing: it goes away.
		expect(readdirSync(join(state, "devshm"))).toHaveLength(0);
	});

	it("keeps the code of an interrupted program when the handoff is claimed but empty", async () => {
		writeTool("docker", FAKE_DOCKER);
		writeTool("pbcopy", fakeClipboard("clipboard"));
		touch("running");
		writeFileSync(join(state, "keys"), "");
		const result = await runLauncher(["keys", "create"], {
			stdin: "\n",
			env: { FULLRAG_TEST_PROGRAM_EXIT: "130" },
		});
		// The session ends on 130; a 1 would show the menu again.
		expect(result.code).toBe(130);
		expect(result.stdout).toContain("A new key may exist");
	});

	it("says nothing of a new key when the read fails after a command that creates none", async () => {
		writeTool("docker", FAKE_DOCKER);
		touch("running");
		touch("read-fails");
		const result = await runLauncher(["keys", "list"], { stdin: "" });
		expect(result.code).toBe(0);
		expect(result.stdout + result.stderr).not.toContain("may exist");
	});

	it("says the key could not be read, keeps the handoff and exits 1 when reading fails", async () => {
		writeTool("docker", FAKE_DOCKER);
		writeTool("pbcopy", fakeClipboard("clipboard"));
		touch("running");
		writeFileSync(join(state, "keys"), "app\tfrag_testkey123\n");
		touch("read-fails");

		const result = await runLauncher(["keys", "create"], { stdin: "\n" });
		expect(result.code).toBe(1);
		expect(result.stderr).toContain("could not be read");
		expect(result.stderr).toContain("fullrag keys list");
		// Both cases are named: revoking a rotated key would cut the old one the application
		// still uses, so the guide says the two ways apart.
		expect(result.stderr).toContain("fullrag keys revoke <name>");
		expect(result.stderr).toContain("create another");
		expect(result.stderr).toContain("fullrag keys rotate <name> --cancel");
		expect(result.stderr).toContain("the old key still works");
		// The handoff file is kept: the key may still be read from it.
		expect(readdirSync(join(state, "devshm"))).toHaveLength(1);
	});

	it("prompts for the next key and for the last one differently", async () => {
		writeTool("docker", FAKE_DOCKER);
		writeTool("pbcopy", fakeClipboard("clipboard"));
		touch("running");
		writeFileSync(join(state, "keys"), "app-search\tfrag_a\napp-index\tfrag_b\n");

		const result = await runLauncher(["keys", "create"], { stdin: "\n\n" });
		expect(result.code).toBe(0);
		expect(result.stdout).toContain("Press Enter for the next key, or s to show it");
		expect(result.stdout).toContain("Press Enter to finish, or s to show it");
	});

	it("says which keys were not copied when the input ends, and exits 1", async () => {
		writeTool("docker", FAKE_DOCKER);
		writeTool("pbcopy", fakeClipboard("clipboard"));
		touch("running");
		writeFileSync(join(state, "keys"), "app-search\tfrag_a\napp-index\tfrag_b\n");

		// The input ends at the prompt of the first key: the second was never copied.
		const result = await runLauncher(["keys", "create"], { stdin: "" });
		expect(result.code).toBe(1);
		expect(result.stdout).toContain("Not copied: app-index.");
		// Both cases are named: revoking a rotated key would cut the old one the application
		// still uses, so the guide says the two ways apart.
		expect(result.stdout).toContain("fullrag keys revoke <name>");
		expect(result.stdout).toContain("create another");
		expect(result.stdout).toContain("fullrag keys rotate <name> --cancel");
		expect(result.stdout).toContain("the old key still works");
		// The first key was copied before its prompt.
		expect(readState("clipboard")).toBe("frag_a");
	});

	// A DEBUG trap, loaded through BASH_ENV, sends the launcher an INT before the N-th command it
	// runs inside `drop_name`: every point where an interrupt can land while the list of
	// undelivered keys is rebuilt, one run for each.
	it("names the keys left whenever Ctrl+C lands while the list is rebuilt", async () => {
		writeTool("docker", FAKE_DOCKER);
		writeTool("pbcopy", fakeClipboard("clipboard"));
		touch("running");
		writeFileSync(join(state, "keys"), "app-search\tfrag_a\napp-index\tfrag_b\n");
		const interrupter = join(state, "interrupter.sh");
		writeFileSync(
			interrupter,
			`__n=0
__stop() {
	[ "\${FUNCNAME[1]:-}" = drop_name ] || return 0
	__n=$((__n + 1))
	if [ "$__n" = "$STOP_AT" ]; then
		printf '%s' "$1" >"$FULLRAG_TEST_STATE/stopped-in"
		kill -INT $$
	fi
}
set -T
trap '__stop "\${1:-}"' DEBUG
`,
		);

		let firstKey = 0;
		for (let stopAt = 1; stopAt <= 60; stopAt++) {
			rmSync(join(state, "stopped-in"), { force: true });
			const result = await runLauncher(["keys", "create"], {
				stdin: "\n\n",
				env: { BASH_ENV: interrupter, STOP_AT: String(stopAt) },
			});
			// Past the last command of the last call: the delivery ran whole.
			if (!stateExists("stopped-in")) {
				expect(result.code).toBe(0);
				break;
			}
			expect(result.code, `stop ${stopAt}`).toBe(130);
			expect(result.stdout, `stop ${stopAt}`).not.toContain("may exist");
			// While the first key is dropped, the second never reached the operator.
			if (readState("stopped-in") === "app-search") {
				firstKey += 1;
				expect(result.stdout, `stop ${stopAt}`).toMatch(/Not copied: .*app-index/);
			}
		}
		// The interrupter did fire inside the function, or this test proves nothing.
		expect(firstKey).toBeGreaterThan(3);
	}, 60_000);

	it("makes no request for the update check: a one-shot command never checks", async () => {
		writeTool("docker", FAKE_DOCKER);
		writeTool(
			"curl",
			`#!/usr/bin/env bash\nprintf '%s\\n' "$*" >>"$FULLRAG_TEST_STATE/curl-args"\nexit 22\n`,
		);
		touch("running");
		const result = await runLauncher(["keys", "list"], { stdin: "" });
		expect(result.code).toBe(0);
		// The one-shot path has no menu to offer the update to: no request was made. Only the
		// session checks, in the background, and `fullrag update`, which asks directly.
		expect(stateExists("curl-args")).toBe(false);
	}, 30_000);

	it("uses no here-string or here-document, which bash before 5.1 writes to a file", () => {
		const script = readFileSync(launcher, "utf8");
		// The check works: the script is read, and holds the process substitution used instead.
		expect(script).toContain("< <(printf");
		expect(script).not.toMatch(/<<<|<<\s*['"]?[A-Za-z_]/);
	});
});

function touch(name: string): void {
	writeFileSync(join(state, name), "");
}
