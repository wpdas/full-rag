import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import {
	appendFileSync,
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hasPython, repo, runPty } from "../helpers/pty.js";

// The update tests run the real scripts in temporary repositories with a local bare origin, and
// fake docker and curl on the PATH: never the real containers, never the network. Every test
// starts several processes: 30 s is the limit.
vi.setConfig({ testTimeout: 30_000 });

let dir: string;
let install: string;
let state: string;
let bin: string;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "fullrag-update-"));
});

afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

/** The fake docker: it logs every call and simulates the build, the up and the keys export. */
const FAKE_DOCKER = `#!/usr/bin/env bash
set -uo pipefail
state="\${FULLRAG_TEST_STATE:?}"
printf '%s\\n' "$*" >>"$state/docker-args"
cmd="\${1:-}"
[ "$#" -gt 0 ] && shift
if [ "$cmd" = compose ]; then
	sub="\${1:-}"
	case "$sub" in
		build)
			: >"$state/build-started"
			if [ -e "$state/slow-build" ]; then sleep 2; fi
			if [ -e "$state/dirty-tree-on-build" ]; then printf 'dirty\\n' >>package.json; fi
			if [ -e "$state/build-fails" ]; then exit 1; fi
			exit 0
			;;
		up)
			: >"$state/up-started"
			count=0
			if [ -f "$state/up-count" ]; then count="$(cat "$state/up-count")"; fi
			printf '%s\\n' "$((count + 1))" >"$state/up-count"
			# Only the first up fails: the one of the way back must succeed.
			if [ -e "$state/up-fails" ] && [ "$count" = 0 ]; then exit 1; fi
			exit 0
			;;
		exec)
			case "$*" in
				*"keys export"*)
					if [ -e "$state/keys-stopped" ]; then exit 1; fi
					if [ -f "$state/keys.json" ]; then cat "$state/keys.json"; fi
					exit 0
					;;
			esac
			exit 0
			;;
	esac
fi
exit 0
`;

/** The fake curl: it logs every call, answers the latest-release check of the update and the
 * snapshot requests. */
const FAKE_CURL = `#!/usr/bin/env bash
set -uo pipefail
state="\${FULLRAG_TEST_STATE:?}"
printf '%s\\n' "$*" >>"$state/curl-args"
# The latest-release check: a HEAD request, the redirect written out.
for arg in "$@"; do
	if [ "$arg" = --head ]; then
		if [ -e "$state/latest-fails" ]; then exit 22; fi
		if [ -f "$state/latest-redirect" ]; then cat "$state/latest-redirect"; fi
		exit 0
	fi
done
# The snapshot requests of snapshot.sh.
out=""
prev=""
for arg in "$@"; do
	if [ "$prev" = --output ]; then out="$arg"; fi
	prev="$arg"
done
if [ -n "$out" ]; then echo snapshot >"$out"; else echo '{"result":{"name":"s1"}}'; fi
`;

/**
 * The notes of the second release hold escape sequences and C1 controls — text from the network —
 * beside accented letters and a dash, which must stay.
 */
const ESCAPE_NOTES =
	"Notes with \u001b[31mred\u001b[0m, \u0007bell and \rcarriage return, " +
	"\u009bCSI and \u0085NEL. café — naïve stay.";

function git(cwd: string, ...args: string[]): string {
	const result = spawnSync("git", args, { cwd, encoding: "utf8" });
	if (result.status !== 0) {
		throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
	}
	return result.stdout;
}

function writeTool(name: string, content: string, into: string = bin): void {
	writeFileSync(join(into, name), content);
	chmodSync(join(into, name), 0o755);
}

const PACKAGE = (version: string): string =>
	`{\n\t"name": "test-service",\n\t"version": "${version}",\n\t"private": true\n}\n`;

/**
 * The repositories of a test: a bare origin, an upstream repository with the releases v0.1.0,
 * v0.2.0 and v0.3.0 — the second one with escape sequences in its notes and the update script
 * replaced, so the merge of an update replaces the running script — and the installation: a clone
 * sitting at v0.1.0, not knowing the later tags, with untracked files that must survive.
 */
function setup(): void {
	state = join(dir, "state");
	bin = join(dir, "bin");
	mkdirSync(state);
	mkdirSync(bin);
	writeTool("docker", FAKE_DOCKER);
	writeTool("curl", FAKE_CURL);

	const upstream = join(dir, "upstream");
	mkdirSync(upstream);
	git(upstream, "init");
	git(upstream, "symbolic-ref", "HEAD", "refs/heads/main");
	git(upstream, "config", "user.name", "Test");
	git(upstream, "config", "user.email", "test@example.com");
	git(dir, "init", "--bare", join(dir, "origin.git"));
	git(join(dir, "origin.git"), "symbolic-ref", "HEAD", "refs/heads/main");
	git(upstream, "remote", "add", "origin", join(dir, "origin.git"));

	// The first release: 0.1.0.
	writeFileSync(join(upstream, "package.json"), PACKAGE("0.1.0"));
	writeFileSync(join(upstream, ".env.example"), "PORT=3333\nLOG_LEVEL=info\n");
	mkdirSync(join(upstream, "scripts"));
	copyFileSync(join(repo, "scripts", "update.sh"), join(upstream, "scripts", "update.sh"));
	copyFileSync(join(repo, "scripts", "snapshot.sh"), join(upstream, "scripts", "snapshot.sh"));
	copyFileSync(
		join(repo, "scripts", "check-update.sh"),
		join(upstream, "scripts", "check-update.sh"),
	);
	git(upstream, "add", ".");
	git(upstream, "commit", "-m", "first release");
	git(upstream, "tag", "-a", "v0.1.0", "-m", "First release", "-m", "The first notes.");

	// The second: 0.2.0, a new setting, the escape sequences, and the script replaced.
	writeFileSync(join(upstream, "package.json"), PACKAGE("0.2.0"));
	writeFileSync(join(upstream, ".env.example"), "PORT=3333\nLOG_LEVEL=info\nUPDATE_CHECK=false\n");
	appendFileSync(join(upstream, "scripts", "update.sh"), "\n# released as v0.2.0\n");
	git(upstream, "add", ".");
	git(upstream, "commit", "-m", "second release");
	git(upstream, "tag", "-a", "v0.2.0", "-m", "Second release", "-m", ESCAPE_NOTES);

	// The third: 0.3.0.
	writeFileSync(join(upstream, "package.json"), PACKAGE("0.3.0"));
	appendFileSync(join(upstream, "scripts", "update.sh"), "\n# released as v0.3.0\n");
	git(upstream, "add", ".");
	git(upstream, "commit", "-m", "third release");
	git(upstream, "tag", "-a", "v0.3.0", "-m", "Third release", "-m", "The third notes.");

	git(upstream, "push", "--quiet", "origin", "HEAD");
	git(upstream, "push", "--quiet", "origin", "v0.1.0", "v0.2.0", "v0.3.0");

	install = join(dir, "install");
	git(dir, "clone", "--quiet", join(dir, "origin.git"), install);
	git(install, "config", "user.name", "Test");
	git(install, "config", "user.email", "test@example.com");
	git(install, "reset", "--hard", "v0.1.0");
	git(install, "tag", "-d", "v0.2.0", "v0.3.0");
	// Untracked files that must survive the update byte by byte.
	writeFileSync(join(install, ".env"), "API_KEYS=secret-key:tenant-a\n");
	writeFileSync(join(install, "docker-compose.override.yml"), "# my override\n");
}

interface RunResult {
	code: number;
	output: string;
}

interface RunOptions {
	/** The repository to update: the installation, unless the test says otherwise. */
	at?: string;
	stdin?: string;
	env?: Record<string, string>;
}

interface Running {
	child: ChildProcess;
	done: Promise<RunResult>;
}

function runUpdate(args: string[], options: RunOptions = {}): Running {
	const at = options.at ?? install;
	const child = spawn("/bin/bash", [join(at, "scripts", "update.sh"), ...args], {
		cwd: at,
		env: {
			PATH: `${bin}:${process.env.PATH ?? ""}`,
			FULLRAG_TEST_STATE: state,
			HOME: dir,
			...options.env,
		},
		stdio: ["pipe", "pipe", "pipe"],
	});
	let output = "";
	child.stdout.on("data", (chunk) => (output += String(chunk)));
	child.stderr.on("data", (chunk) => (output += String(chunk)));
	const done = new Promise<RunResult>((resolveRun, rejectRun) => {
		child.on("error", rejectRun);
		child.on("close", (code) => resolveRun({ code: code ?? -1, output }));
	});
	child.stdin.end(options.stdin ?? "");
	return { child, done };
}

const update = async (args: string[], options: RunOptions = {}): Promise<RunResult> =>
	await runUpdate(args, options).done;

async function waitUntil(check: () => boolean, what: string): Promise<void> {
	const deadline = Date.now() + 10_000;
	while (!check()) {
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
		await new Promise((resolveSleep) => setTimeout(resolveSleep, 50));
	}
}

const head = (): string => git(install, "rev-parse", "HEAD").trim();
const noDocker = (): void => {
	expect(existsSync(join(state, "docker-args"))).toBe(false);
};
const noLock = (): void => {
	expect(existsSync(join(install, ".git", "fullrag-update.lock"))).toBe(false);
};
const dockerArgs = (): string => readFileSync(join(state, "docker-args"), "utf8");

describe("the update script", () => {
	it("updates in order — backup, merge, build, up — and says so", async () => {
		setup();
		writeFileSync(join(state, "keys.json"), '{"version":1,"keys":[]}\n');
		const before = head();
		const result = await update(["v0.3.0", "--yes"]);
		expect(result.code).toBe(0);
		// The show: current -> new, the releases in between oldest first, the new setting.
		expect(result.output).toContain("Update: v0.1.0 -> v0.3.0");
		expect(result.output.indexOf("v0.2.0 — Second release")).toBeLessThan(
			result.output.indexOf("v0.3.0 — Third release"),
		);
		expect(result.output).toContain("The third notes.");
		expect(result.output).toContain("New settings in .env.example: UPDATE_CHECK");
		// The backup comes before the merge; the build before the up.
		expect(result.output).toContain("Saved backups/qdrant_");
		expect(result.output.indexOf("Saved backups/qdrant_")).toBeLessThan(
			result.output.indexOf("Fast-forward"),
		);
		expect(dockerArgs().indexOf("compose build")).toBeLessThan(
			dockerArgs().indexOf("compose up -d --wait --wait-timeout 180"),
		);
		expect(dockerArgs()).toContain("compose up -d --wait --wait-timeout 180\n");
		// The success, with the backup paths.
		expect(result.output).toContain("Updated to v0.3.0.");
		const backupLine = result.output.split("\n").find((line) => line.startsWith("Backup: ")) ?? "";
		expect(backupLine).toContain("qdrant_");
		expect(backupLine).toContain("keys_");
		// The repository is at the tag now, and the merge replaced the running script.
		expect(head()).not.toBe(before);
		expect(head()).toBe(git(install, "rev-parse", "v0.3.0^{commit}").trim());
		expect(readFileSync(join(install, "package.json"), "utf8")).toContain('"version": "0.3.0"');
		expect(readFileSync(join(install, "scripts", "update.sh"), "utf8")).toContain(
			"# released as v0.3.0",
		);
		noLock();
	});

	it("leaves the untracked .env and docker-compose.override.yml byte for byte", async () => {
		setup();
		const envBefore = readFileSync(join(install, ".env"));
		const overrideBefore = readFileSync(join(install, "docker-compose.override.yml"));
		const result = await update(["v0.3.0", "--yes"]);
		expect(result.code).toBe(0);
		expect(readFileSync(join(install, ".env"))).toEqual(envBefore);
		expect(readFileSync(join(install, "docker-compose.override.yml"))).toEqual(overrideBefore);
	});

	it.each([["1.2.3"], ["v1.2"], ["v1.2.3.4"], ["release-1"]])(
		"refuses the tag %j, changing nothing",
		async (bad) => {
			setup();
			const before = head();
			const result = await update([bad, "--yes"]);
			expect(result.code).toBe(1);
			expect(result.output).toContain("not a release tag");
			expect(head()).toBe(before);
			noDocker();
			noLock();
		},
	);

	it("exits 0 when the tag is the installed version", async () => {
		setup();
		const before = head();
		const result = await update(["v0.1.0", "--yes"]);
		expect(result.code).toBe(0);
		expect(result.output).toContain("Already up to date: v0.1.0.");
		expect(head()).toBe(before);
		noDocker();
		noLock();
	});

	it("refuses a tag older than the installed version", async () => {
		setup();
		const before = head();
		const result = await update(["v0.0.9", "--yes"]);
		expect(result.code).toBe(1);
		expect(result.output).toContain("not newer than the installed version");
		expect(head()).toBe(before);
		noDocker();
		noLock();
	});

	it("compares the versions numerically, per field: v0.10.0 is newer than 0.9.0", async () => {
		// A repository of its own: by text 0.10.0 is older than 0.9.0, by number it is newer.
		setup();
		const work = join(dir, "work");
		mkdirSync(work);
		git(work, "init");
		git(work, "symbolic-ref", "HEAD", "refs/heads/main");
		git(work, "config", "user.name", "Test");
		git(work, "config", "user.email", "test@example.com");
		git(dir, "init", "--bare", join(dir, "origin2.git"));
		git(join(dir, "origin2.git"), "symbolic-ref", "HEAD", "refs/heads/main");
		git(work, "remote", "add", "origin", join(dir, "origin2.git"));
		writeFileSync(join(work, "package.json"), PACKAGE("0.9.0"));
		git(work, "add", ".");
		git(work, "commit", "-m", "zero point nine");
		writeFileSync(join(work, "package.json"), PACKAGE("0.10.0"));
		git(work, "add", ".");
		git(work, "commit", "-m", "zero point ten");
		git(work, "tag", "-a", "v0.10.0", "-m", "Zero point ten");
		git(work, "push", "--quiet", "origin", "HEAD", "v0.10.0");

		const clone = join(dir, "clone");
		git(dir, "clone", "--quiet", join(dir, "origin2.git"), clone);
		git(clone, "reset", "--hard", "HEAD~1");
		// The scripts of the real repository, untracked: the dirty check ignores untracked files.
		mkdirSync(join(clone, "scripts"));
		copyFileSync(join(repo, "scripts", "update.sh"), join(clone, "scripts", "update.sh"));
		copyFileSync(join(repo, "scripts", "snapshot.sh"), join(clone, "scripts", "snapshot.sh"));
		copyFileSync(
			join(repo, "scripts", "check-update.sh"),
			join(clone, "scripts", "check-update.sh"),
		);

		const result = await update(["v0.10.0", "--yes"], { at: clone });
		expect(result.code).toBe(0);
		expect(result.output).toContain("Updated to v0.10.0.");
	});

	it("refuses when tracked files changed, and the untracked ones are fine", async () => {
		setup();
		writeFileSync(join(install, ".env.example"), "PORT=3333\nLOG_LEVEL=info\n# my change\n");
		const before = head();
		const result = await update(["v0.3.0", "--yes"]);
		expect(result.code).toBe(1);
		expect(result.output).toContain("uncommitted changes");
		expect(head()).toBe(before);
		// The change is still there, untouched.
		expect(readFileSync(join(install, ".env.example"), "utf8")).toContain("# my change");
		noDocker();
		noLock();
	});

	it("refuses when HEAD is not an ancestor of the tag", async () => {
		setup();
		git(install, "checkout", "--quiet", "-b", "own");
		writeFileSync(join(install, "own.txt"), "mine\n");
		git(install, "add", "own.txt");
		git(install, "commit", "-m", "my own commit");
		const before = head();
		const result = await update(["v0.3.0", "--yes"]);
		expect(result.code).toBe(1);
		expect(result.output).toContain("not an ancestor");
		expect(head()).toBe(before);
		expect(readFileSync(join(install, "own.txt"), "utf8")).toBe("mine\n");
		noDocker();
		noLock();
	});

	it("refuses when another update holds the lock", async () => {
		setup();
		const lock = join(install, ".git", "fullrag-update.lock");
		mkdirSync(lock);
		writeFileSync(join(lock, "pid"), String(process.pid));
		const before = head();
		const result = await update(["v0.3.0", "--yes"]);
		expect(result.code).toBe(1);
		expect(result.output).toContain("another update is running");
		expect(head()).toBe(before);
		// The lock of the other update is untouched.
		expect(existsSync(join(lock, "pid"))).toBe(true);
		noDocker();
	});

	it("takes over a stale lock whose pid is dead", async () => {
		setup();
		const lock = join(install, ".git", "fullrag-update.lock");
		mkdirSync(lock);
		writeFileSync(join(lock, "pid"), "999999");
		const result = await update(["v0.3.0", "--yes"]);
		expect(result.code).toBe(0);
		expect(result.output).toContain("Updated to v0.3.0.");
		expect(existsSync(lock)).toBe(false);
	});

	it("requires --yes without a terminal", async () => {
		setup();
		const before = head();
		// The stdin of the test is a pipe: not a terminal.
		const result = await update(["v0.3.0"]);
		expect(result.code).toBe(1);
		expect(result.output).toContain("--yes");
		expect(head()).toBe(before);
		noDocker();
		noLock();
	});

	it("stops when the backup fails, and changes nothing", async () => {
		setup();
		writeFileSync(join(state, "keys-stopped"), "");
		const before = head();
		const result = await update(["v0.3.0", "--yes"]);
		expect(result.code).toBe(1);
		expect(result.output).toContain("The keys were not backed up");
		expect(result.output).toContain("the backup failed; nothing was changed");
		expect(head()).toBe(before);
		// The docker was asked for the keys only — no build, no up.
		expect(dockerArgs()).toContain("keys export");
		expect(dockerArgs()).not.toContain("compose build");
		expect(dockerArgs()).not.toContain("compose up");
		noLock();
	});

	it("goes back when the build fails", async () => {
		setup();
		writeFileSync(join(state, "build-fails"), "");
		const before = head();
		const result = await update(["v0.3.0", "--yes"]);
		expect(result.code).toBe(1);
		expect(result.output).toContain("the build failed");
		expect(result.output).toContain("The previous version is back.");
		expect(result.output).toContain("Backup: backups/qdrant_");
		expect(head()).toBe(before);
		expect(dockerArgs()).toContain("compose build\n");
		// The update had not begun to bring the service up: no compose up at all.
		expect(dockerArgs()).not.toContain("compose up");
		expect(existsSync(join(install, ".env"))).toBe(true);
		noLock();
	});

	it("goes back, and brings the old service up again, when the up fails", async () => {
		setup();
		writeFileSync(join(state, "up-fails"), "");
		const before = head();
		const result = await update(["v0.3.0", "--yes"]);
		expect(result.code).toBe(1);
		expect(result.output).toContain("bringing the new version up failed");
		expect(result.output).toContain("The previous version is back.");
		expect(head()).toBe(before);
		// Both the update's wait and the way back's wait are bounded: a version that crashes at
		// boot restarts for ever, and the wait could never end.
		expect(dockerArgs()).toContain("compose up -d --wait --wait-timeout 180\n");
		// The way back brings the old service up again.
		expect(dockerArgs()).toContain("compose up -d --build --wait --wait-timeout 180\n");
		noLock();
	});

	it("names the bounded wait in the commands printed to do it by hand", async () => {
		setup();
		// The build succeeds but dirties a tracked file, and the up fails: the way back cannot
		// `git reset --keep` either, so it prints the commands to do it by hand.
		writeFileSync(join(state, "dirty-tree-on-build"), "");
		writeFileSync(join(state, "up-fails"), "");
		const before = head();
		const result = await update(["v0.3.0", "--yes"]);
		expect(result.code).toBe(1);
		expect(result.output).toContain("Going back failed");
		expect(result.output).toContain(`git reset --keep ${before}`);
		expect(result.output).toContain("docker compose up -d --build --wait --wait-timeout 180");
		// HEAD is still at the new version: the way back failed.
		expect(head()).not.toBe(before);
	});

	it("says the commands to do it by hand when going back fails", async () => {
		setup();
		// The build dirties a tracked file: the `git reset --keep` of the way back refuses.
		writeFileSync(join(state, "build-fails"), "");
		writeFileSync(join(state, "dirty-tree-on-build"), "");
		const before = head();
		const result = await update(["v0.3.0", "--yes"]);
		expect(result.code).toBe(1);
		expect(result.output).toContain("Going back failed");
		expect(result.output).toContain(`git reset --keep ${before}`);
		// HEAD is still at the new version: the way back failed.
		expect(head()).not.toBe(before);
	});

	it("goes back when interrupted during the build, with the code of the signal", async () => {
		setup();
		writeFileSync(join(state, "slow-build"), "");
		const before = head();
		const running = runUpdate(["v0.3.0", "--yes"]);
		await waitUntil(() => existsSync(join(state, "build-started")), "the build to start");
		running.child.kill("SIGINT");
		const result = await running.done;
		expect(result.code).toBe(130);
		expect(result.output).toContain("the update was interrupted");
		expect(result.output).toContain("The previous version is back.");
		expect(head()).toBe(before);
		expect(dockerArgs()).toContain("compose build\n");
		expect(dockerArgs()).not.toContain("compose up");
		noLock();
	});

	it("removes the control characters from the notes: they are text from the network", async () => {
		setup();
		const result = await update(["v0.3.0", "--yes"]);
		expect(result.code).toBe(0);
		// The notes of v0.2.0 hold escape sequences and C1 controls; none of them reaches the
		// terminal, and the accented letters and the dash of the notes stay.
		expect(result.output).toContain("Second release");
		expect(result.output).toContain("[31mred");
		expect(result.output).toContain("bell and carriage return,");
		expect(result.output).toContain("CSI and NEL. café — naïve stay.");
		const control = [...result.output].filter((character) => {
			const code = character.codePointAt(0) ?? 0;
			// The ASCII controls and the C1 block (U+0080 to U+009F), beyond newline and tab.
			return (
				(code < 32 || code === 127 || (code >= 128 && code <= 159)) && code !== 9 && code !== 10
			);
		});
		expect(control).toEqual([]);
	});

	it("updates to the latest release when no tag is given", async () => {
		setup();
		writeFileSync(join(state, "latest-redirect"), "https://example.invalid/releases/tag/v0.3.0\n");
		const result = await update(["--yes"], {
			env: { FULLRAG_RELEASES_URL: "https://example.invalid/releases/latest" },
		});
		expect(result.code).toBe(0);
		expect(result.output).toContain("Update: v0.1.0 -> v0.3.0");
		expect(result.output).toContain("Updated to v0.3.0.");
	});

	it("says so when the latest release cannot be found", async () => {
		setup();
		writeFileSync(join(state, "latest-fails"), "");
		const before = head();
		const result = await update(["--yes"], {
			env: { FULLRAG_RELEASES_URL: "https://example.invalid/releases/latest" },
		});
		expect(result.code).toBe(1);
		expect(result.output).toContain("could not find the latest release");
		expect(head()).toBe(before);
		noDocker();
		noLock();
	});

	it("cannot find the latest release when the origin is not GitHub", async () => {
		setup();
		const before = head();
		// No override: the origin of the installation is a local path, not GitHub.
		const result = await update(["--yes"]);
		expect(result.code).toBe(1);
		expect(result.output).toContain("could not find the latest release");
		expect(head()).toBe(before);
		noDocker();
		noLock();
	});

	it.each([
		["https://example.invalid/somewhere/else"],
		["https://example.invalid/releases/tag/not-a-tag"],
	])("does not take the redirect %j", async (redirect) => {
		setup();
		writeFileSync(join(state, "latest-redirect"), `${redirect}\n`);
		const before = head();
		const result = await update(["--yes"], {
			env: { FULLRAG_RELEASES_URL: "https://example.invalid/releases/latest" },
		});
		expect(result.code).toBe(1);
		expect(result.output).toContain("could not find the latest release");
		expect(head()).toBe(before);
		noDocker();
		noLock();
	});
});

describe.skipIf(!hasPython)("the update script in a real terminal", () => {
	const ptyEnv = (): Record<string, string> => ({
		PATH: `${bin}:${process.env.PATH ?? ""}`,
		FULLRAG_TEST_STATE: state,
		HOME: dir,
		TERM: "xterm-256color",
	});

	it("asks, and cancels when the answer is no", async () => {
		setup();
		const before = head();
		const result = await runPty({
			argv: ["/bin/bash", join(install, "scripts", "update.sh"), "v0.3.0"],
			env: ptyEnv(),
			cwd: install,
			steps: [{ expect: "[y/N] ", send: "\n" }],
		});
		expect(result.code).toBe(0);
		expect(result.output).toContain("Update to v0.3.0? A backup is saved first. [y/N]");
		expect(result.output).toContain("Cancelled; nothing was changed.");
		expect(head()).toBe(before);
		expect(existsSync(join(state, "docker-args"))).toBe(false);
	});

	it("updates when the answer is yes", async () => {
		setup();
		const result = await runPty({
			argv: ["/bin/bash", join(install, "scripts", "update.sh"), "v0.3.0"],
			env: ptyEnv(),
			cwd: install,
			steps: [{ expect: "[y/N] ", send: "y\r" }],
		});
		expect(result.code).toBe(0);
		expect(result.output).toContain("Updated to v0.3.0.");
	});
});

describe("the launcher's update handling", () => {
	/**
	 * A temporary repository with a copy of the real launcher and a fake update script that logs
	 * its arguments, and a fake docker that would log if the container were ever looked for.
	 */
	function launcherFake(): string {
		const fake = join(dir, "fake");
		mkdirSync(join(fake, "scripts"), { recursive: true });
		mkdirSync(join(fake, "bin"));
		writeFileSync(
			join(fake, "scripts", "fullrag"),
			readFileSync(join(repo, "scripts", "fullrag"), "utf8"),
		);
		// The launcher sources the shared functions: the copy of the repository has them.
		writeFileSync(
			join(fake, "scripts", "check-update.sh"),
			readFileSync(join(repo, "scripts", "check-update.sh"), "utf8"),
		);
		writeFileSync(
			join(fake, "scripts", "update.sh"),
			'#!/usr/bin/env bash\nprintf \'%s\\n\' "$*" >"$UPDATE_LOG"\nif [ -n "$FAKE_UPDATE_EXIT" ]; then exit "$FAKE_UPDATE_EXIT"; fi\nexit 0\n',
		);
		writeTool(
			"docker",
			'#!/usr/bin/env bash\nprintf \'%s\\n\' "$*" >>"$DOCKER_LOG"\nexit 99\n',
			join(fake, "bin"),
		);
		return fake;
	}

	function runLauncherFake(
		fake: string,
		args: string[],
		env: Record<string, string> = {},
	): Promise<RunResult> {
		return new Promise((resolveRun, rejectRun) => {
			const child = spawn("/bin/bash", [join(fake, "scripts", "fullrag"), ...args], {
				cwd: fake,
				env: {
					PATH: `${join(fake, "bin")}:${process.env.PATH ?? ""}`,
					HOME: dir,
					UPDATE_LOG: join(dir, "update-args"),
					DOCKER_LOG: join(dir, "docker-log"),
					...env,
				},
				stdio: ["pipe", "pipe", "pipe"],
			});
			let output = "";
			child.stdout.on("data", (chunk) => (output += String(chunk)));
			child.stderr.on("data", (chunk) => (output += String(chunk)));
			child.on("error", rejectRun);
			child.on("close", (code) => resolveRun({ code: code ?? -1, output }));
			child.stdin.end();
		});
	}

	it("runs the update script with its arguments, before the container is looked for", async () => {
		const fake = launcherFake();
		const result = await runLauncherFake(fake, ["update", "v0.5.0", "--yes"]);
		expect(result.code).toBe(0);
		expect(readFileSync(join(dir, "update-args"), "utf8")).toBe("v0.5.0 --yes\n");
		expect(existsSync(join(dir, "docker-log"))).toBe(false);
	});

	it("forwards `fullrag update` with no tag", async () => {
		const fake = launcherFake();
		const result = await runLauncherFake(fake, ["update"]);
		expect(result.code).toBe(0);
		expect(readFileSync(join(dir, "update-args"), "utf8")).toBe("\n");
	});

	it("passes the exit code of the update script on", async () => {
		const fake = launcherFake();
		const result = await runLauncherFake(fake, ["update", "v0.5.0"], { FAKE_UPDATE_EXIT: "7" });
		expect(result.code).toBe(7);
	});

	it("prints the help for update --help, update -h and help update", async () => {
		const fake = launcherFake();
		for (const args of [
			["update", "--help"],
			["update", "-h"],
			["help", "update"],
		]) {
			const result = await runLauncherFake(fake, args);
			expect(result.code).toBe(0);
			expect(result.output).toContain("fullrag update — update the service to a new release.");
			expect(result.output).toContain("fullrag update [<tag>] [--yes]");
			expect(existsSync(join(dir, "update-args"))).toBe(false);
			expect(existsSync(join(dir, "docker-log"))).toBe(false);
		}
	});

	it("leaves the other commands to the program in the container", async () => {
		const fake = launcherFake();
		const result = await runLauncherFake(fake, ["keys", "list"]);
		// The container is looked for: the fake docker was called, and the service is not running.
		expect(existsSync(join(dir, "docker-log"))).toBe(true);
		expect(result.code).toBe(1);
		expect(result.output).toContain("The service is not running");
	});
});

describe("the update check and its cache", () => {
	/**
	 * A repository of its own for the check tests: the fake tools, the state folder, and a small
	 * git repository with the given origin, package.json and the real shared functions.
	 */
	function checkSetup(origin: string): string {
		state = join(dir, "state");
		bin = join(dir, "bin");
		mkdirSync(state);
		mkdirSync(bin);
		writeTool("curl", FAKE_CURL);
		const at = join(dir, "check");
		mkdirSync(at);
		git(at, "init");
		git(at, "symbolic-ref", "HEAD", "refs/heads/main");
		git(at, "config", "user.name", "Test");
		git(at, "config", "user.email", "test@example.com");
		git(at, "remote", "add", "origin", origin);
		writeFileSync(join(at, "package.json"), PACKAGE("0.1.0"));
		mkdirSync(join(at, "scripts"));
		copyFileSync(join(repo, "scripts", "check-update.sh"), join(at, "scripts", "check-update.sh"));
		return at;
	}

	/** Runs bash with the real shared functions sourced, in the repository of the test. */
	function runCheck(
		at: string,
		code: string,
		env: Record<string, string> = {},
	): Promise<RunResult> {
		return new Promise((resolveRun, rejectRun) => {
			const child = spawn("/bin/bash", ["-c", `. "${at}/scripts/check-update.sh"; ${code}`], {
				cwd: at,
				env: {
					PATH: `${bin}:${process.env.PATH ?? ""}`,
					HOME: dir,
					FULLRAG_TEST_STATE: state,
					...env,
				},
				stdio: ["pipe", "pipe", "pipe"],
			});
			let output = "";
			child.stdout.on("data", (chunk) => (output += String(chunk)));
			child.stderr.on("data", (chunk) => (output += String(chunk)));
			child.on("error", rejectRun);
			child.on("close", (code) => resolveRun({ code: code ?? -1, output }));
			child.stdin.end();
		});
	}

	const cacheFile = (at: string): string => join(at, ".git", "fullrag-update");
	const curlCalls = (): string[] => {
		if (!existsSync(join(state, "curl-args"))) return [];
		return readFileSync(join(state, "curl-args"), "utf8").split("\n").filter(Boolean);
	};

	it("checks once, writes the time and the tag to the cache, and does not ask again the same day", async () => {
		const at = checkSetup("https://github.com/wpdas/full-rag");
		writeFileSync(
			join(state, "latest-redirect"),
			"https://github.com/wpdas/full-rag/releases/tag/v0.5.0\n",
		);
		const first = await runCheck(at, "check_for_update");
		expect(first.code).toBe(0);
		// One request, and the cache holds the time of the attempt and the tag, written whole:
		// no temp file is left behind.
		expect(curlCalls()).toHaveLength(1);
		const cache = readFileSync(cacheFile(at), "utf8").split("\n");
		expect(cache[0]).toMatch(/^[0-9]+$/);
		expect(cache[1]).toBe("v0.5.0");
		const leftover = readdirSync(join(at, ".git")).filter((name) =>
			name.startsWith("fullrag-update.tmp"),
		);
		expect(leftover).toEqual([]);
		// The second check of the day does not ask again: the cache says the attempt was made.
		const second = await runCheck(at, "check_for_update");
		expect(second.code).toBe(0);
		expect(curlCalls()).toHaveLength(1);
	});

	it("waits a day between attempts: the last second that waits and the first that asks", async () => {
		const at = checkSetup("https://github.com/wpdas/full-rag");
		writeFileSync(join(state, "latest-redirect"), "https://github.com/x/y/releases/tag/v0.5.0\n");
		// The clock is fixed, so the boundary is exact: one second under a day waits, one second
		// over it asks.
		writeTool("date", "#!/usr/bin/env bash\nprintf '%s\\n' 1700000000\n");
		writeFileSync(cacheFile(at), `${1_700_000_000 - 86_399}\nv0.4.0\n`);
		await runCheck(at, "check_for_update");
		expect(curlCalls()).toHaveLength(0);
		writeFileSync(cacheFile(at), `${1_700_000_000 - 86_400}\nv0.4.0\n`);
		await runCheck(at, "check_for_update");
		expect(curlCalls()).toHaveLength(1);
		// The cache is refreshed with the new attempt.
		expect(readFileSync(cacheFile(at), "utf8").split("\n")[0]).toBe("1700000000");
	});

	it("records the attempt even when it fails: offline waits a day too", async () => {
		const at = checkSetup("https://github.com/wpdas/full-rag");
		writeFileSync(join(state, "latest-fails"), "");
		const result = await runCheck(at, "check_for_update");
		expect(result.code).toBe(0);
		// The attempt happened, failed, and the cache says so: the tag is empty, the time is there.
		expect(curlCalls()).toHaveLength(1);
		const cache = readFileSync(cacheFile(at), "utf8").split("\n");
		expect(cache[0]).toMatch(/^[0-9]+$/);
		expect(cache[1]).toBe("");
		// The same day: no new attempt.
		await runCheck(at, "check_for_update");
		expect(curlCalls()).toHaveLength(1);
	});

	it("turns off with UPDATE_CHECK=false, read from .env or from the environment", async () => {
		const at = checkSetup("https://github.com/wpdas/full-rag");
		writeFileSync(
			join(state, "latest-redirect"),
			"https://github.com/wpdas/full-rag/releases/tag/v0.5.0\n",
		);
		// In .env, read as snapshot.sh reads it — never sourced:
		writeFileSync(join(at, ".env"), "UPDATE_CHECK=false\n");
		const fromEnvFile = await runCheck(at, "check_for_update");
		expect(fromEnvFile.code).toBe(0);
		expect(curlCalls()).toHaveLength(0);
		// Or in the environment:
		const fromEnv = await runCheck(at, "check_for_update", { UPDATE_CHECK: "false" });
		expect(fromEnv.code).toBe(0);
		expect(curlCalls()).toHaveLength(0);
		// With it off nothing is written: the menu shows no Update item.
		expect(existsSync(cacheFile(at))).toBe(false);
	});

	it("makes no request when the origin is not GitHub", async () => {
		// The installation's origin is a local path — not GitHub.
		const at = checkSetup(join(dir, "origin.git"));
		const result = await runCheck(at, "check_for_update");
		expect(result.code).toBe(0);
		expect(curlCalls()).toHaveLength(0);
		// The cache says the attempt was made, with no tag: the menu shows no Update item.
		const cache = readFileSync(cacheFile(at), "utf8").split("\n");
		expect(cache[1]).toBe("");
	});

	it.each([
		["https://github.com/wpdas/full-rag.git", "https://github.com/wpdas/full-rag/releases/latest"],
		["https://github.com/wpdas/full-rag", "https://github.com/wpdas/full-rag/releases/latest"],
		["git@github.com:wpdas/full-rag.git", "https://github.com/wpdas/full-rag/releases/latest"],
		[
			"ssh://git@github.com/wpdas/full-rag.git",
			"https://github.com/wpdas/full-rag/releases/latest",
		],
	])("builds the releases URL from the origin %j", async (remote, url) => {
		const at = checkSetup(remote);
		writeFileSync(join(state, "latest-redirect"), "https://example.invalid/releases/tag/v0.5.0\n");
		await runCheck(at, "check_for_update");
		const calls = curlCalls();
		expect(calls).toHaveLength(1);
		expect(calls[0]).toContain(` ${url}`);
	});

	it("the request holds no identifying data: the fixed flags and the releases URL only", async () => {
		const at = checkSetup("https://github.com/wpdas/full-rag");
		writeFileSync(
			join(state, "latest-redirect"),
			"https://github.com/wpdas/full-rag/releases/tag/v0.5.0\n",
		);
		await runCheck(at, "check_for_update");
		// One request, exactly the flags of the check and the URL of the releases page: no API,
		// no token, nothing about the installation — no version, no host, no query.
		const calls = curlCalls();
		expect(calls).toHaveLength(1);
		expect(calls[0]).toBe(
			"--silent --head --max-time 5 --output /dev/null --write-out %{redirect_url} https://github.com/wpdas/full-rag/releases/latest",
		);
		expect(calls[0]).not.toContain("0.1.0");
		expect(calls[0]).not.toContain(hostname());
		expect(calls[0]).not.toContain("?");
	});

	it("nothing waits when the server hangs", async () => {
		const at = checkSetup("https://github.com/wpdas/full-rag");
		// The curl that hangs: it starts, says so, and sleeps — longer than any wait the caller
		// could make. The real curl is bounded by --max-time 5; the fake ignores it, so the hang
		// is visible.
		writeTool(
			"curl",
			`#!/usr/bin/env bash\nprintf '%s\\n' started >>"$FULLRAG_TEST_STATE/curl-args"\nsleep 5\nexit 22\n`,
		);
		// The launch the session does: the check in the background, every descriptor on
		// /dev/null. The caller leaves at once; the check hangs alone, bounded by its own curl.
		const start = Date.now();
		const child = spawn(
			"/bin/bash",
			[
				"-c",
				`. "${at}/scripts/check-update.sh"; ( check_for_update ) </dev/null >/dev/null 2>&1 &`,
			],
			{
				cwd: at,
				env: { PATH: `${bin}:${process.env.PATH ?? ""}`, HOME: dir, FULLRAG_TEST_STATE: state },
				stdio: "ignore",
			},
		);
		const closed = await new Promise<number | null>((done) => child.on("close", done));
		const elapsed = Date.now() - start;
		expect(closed).toBe(0);
		// The caller did not wait for the hang: 5 s of sleep and it left in a fraction of a
		// second.
		expect(elapsed).toBeLessThan(2000);
		// The check did start, and hung: curl said so before sleeping.
		await waitUntil(() => existsSync(join(state, "curl-args")), "the check to start");
		expect(readFileSync(join(state, "curl-args"), "utf8")).toContain("started");
	});
});

describe("the launcher's menu round reads the update cache", () => {
	/**
	 * A temporary repository with a copy of the real launcher, a git dir holding the cache of the
	 * given tag (null: no cache), a fake docker that says the service is up and logs every call,
	 * and a fake curl that logs if it is ever called.
	 */
	function roundFake(cacheTag: string | null, name: string): string {
		const fake = join(dir, name);
		mkdirSync(join(fake, "scripts"), { recursive: true });
		mkdirSync(join(fake, "bin"));
		writeFileSync(
			join(fake, "scripts", "fullrag"),
			readFileSync(join(repo, "scripts", "fullrag"), "utf8"),
		);
		writeFileSync(
			join(fake, "scripts", "check-update.sh"),
			readFileSync(join(repo, "scripts", "check-update.sh"), "utf8"),
		);
		writeFileSync(join(fake, "package.json"), PACKAGE("0.1.0"));
		git(fake, "init");
		git(fake, "symbolic-ref", "HEAD", "refs/heads/main");
		git(fake, "config", "user.name", "Test");
		git(fake, "config", "user.email", "test@example.com");
		if (cacheTag !== null) {
			writeFileSync(join(fake, ".git", "fullrag-update"), `1700000000\n${cacheTag}\n`);
		}
		writeTool(
			"docker",
			`#!/usr/bin/env bash
printf '%s\\n' "$*" >>"$DOCKER_LOG"
cmd="\${1:-}"
[ "$#" -gt 0 ] && shift
if [ "$cmd" = compose ]; then
	case "\${1:-}" in
		ps) echo container; exit 0 ;;
		exec) exit 0 ;;
	esac
fi
if [ "$cmd" = inspect ]; then printf 'true'; exit 0; fi
exit 0
`,
			join(fake, "bin"),
		);
		writeTool(
			"curl",
			`#!/usr/bin/env bash\nprintf '%s\\n' "$*" >>"$CURL_LOG"\nexit 22\n`,
			join(fake, "bin"),
		);
		return fake;
	}

	function runRound(fake: string, args: string[]): Promise<RunResult> {
		return new Promise((resolveRun, rejectRun) => {
			const child = spawn("/bin/bash", [join(fake, "scripts", "fullrag"), ...args], {
				cwd: fake,
				env: {
					PATH: `${join(fake, "bin")}:${process.env.PATH ?? ""}`,
					HOME: dir,
					DOCKER_LOG: join(fake, "docker-log"),
					CURL_LOG: join(fake, "curl-log"),
					FULLRAG_SESSION: "1",
				},
				stdio: ["pipe", "pipe", "pipe"],
			});
			let output = "";
			child.stdout.on("data", (chunk) => (output += String(chunk)));
			child.stderr.on("data", (chunk) => (output += String(chunk)));
			child.on("error", rejectRun);
			child.on("close", (code) => resolveRun({ code: code ?? -1, output }));
			child.stdin.end();
		});
	}

	const roundDocker = (fake: string): string => readFileSync(join(fake, "docker-log"), "utf8");
	const roundCurl = (fake: string): string | undefined =>
		existsSync(join(fake, "curl-log")) ? readFileSync(join(fake, "curl-log"), "utf8") : undefined;

	it("passes the newer cached tag to the program, and makes no request", async () => {
		const fake = roundFake("v0.5.0", "round-newer");
		const result = await runRound(fake, []);
		expect(result.code).toBe(0);
		// The program was run with FULLRAG_UPDATE: the menu shows the Update item with it.
		expect(roundDocker(fake)).toContain("-e FULLRAG_UPDATE=v0.5.0");
		expect(roundCurl(fake)).toBeUndefined();
	});

	it.each([
		["the installed version", "v0.1.0"],
		["an older version", "v0.0.9"],
		["a malformed tag", "v1.2"],
		["a tag without the v", "0.5.0"],
		["an empty tag, as an offline check leaves", ""],
		["no cache", null],
	])("passes no tag with %s", async (_label, cacheTag) => {
		const fake = roundFake(cacheTag, `round-${cacheTag ?? "none"}`);
		const result = await runRound(fake, []);
		expect(result.code).toBe(0);
		expect(roundDocker(fake)).not.toContain("FULLRAG_UPDATE");
		expect(roundCurl(fake)).toBeUndefined();
	});

	it("reads no cache for a one-shot command, and makes no request", async () => {
		const fake = roundFake("v0.5.0", "round-oneshot");
		const result = await runRound(fake, ["keys", "list"]);
		expect(result.code).toBe(0);
		expect(roundDocker(fake)).not.toContain("FULLRAG_UPDATE");
		expect(roundCurl(fake)).toBeUndefined();
	});
});
