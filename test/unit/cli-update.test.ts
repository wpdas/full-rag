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
	statSync,
	writeFileSync,
} from "node:fs";
import { type FileHandle, open as openPromise } from "node:fs/promises";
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
let upstream: string;
let state: string;
let bin: string;

/** The children the tests started: every test ends what it started — a child still running when
 * the test ends is killed, so no job is left behind. */
const started: ChildProcess[] = [];

function track<T extends ChildProcess>(child: T): T {
	started.push(child);
	child.on("close", () => {
		const at = started.indexOf(child);
		if (at >= 0) started.splice(at, 1);
	});
	return child;
}

beforeEach(() => {
	// The path holds a space: the printed repair commands quote it with %q, and every test runs
	// paths with a space in them, as the operator's own paths may hold one.
	dir = mkdtempSync(join(tmpdir(), "fullrag update-"));
});

afterEach(() => {
	for (const child of started) {
		try {
			child.kill("SIGKILL");
		} catch {
			// already gone
		}
	}
	started.length = 0;
	rmSync(dir, { recursive: true, force: true });
});

/** The fake docker: it logs every call, with the HEAD the call saw — the order "code back, then
 * service" is checked with it — and simulates the build, the up, the image of the running
 * service, the keys export, and the image store. The store behaves as the containerd image store
 * does: the build gives the name to the new image, and the id of the old image is gone with it —
 * `docker tag <id>` answers "No such image" — while the second name the old image kept still
 * points to it, so the way back can put the name back. */
const FAKE_DOCKER = `#!/usr/bin/env bash
set -uo pipefail
state="\${FULLRAG_TEST_STATE:?}"
printf '%s %s\\n' "$(git rev-parse HEAD 2>/dev/null || printf '?')" "$*" >>"$state/docker-args"

# The image store: one line per tag, "<name> <id>". The name of the service points to one id at a
# time; an id is a way to an image only while that name points to it.
ensure_image_store() {
	[ -f "$state/image-tags" ] || printf 'fullrag-rag-api sha256:old-image-id\\n' >"$state/image-tags"
}

set_image_name() { # $1 = the name, $2 = the id: the name moves to the id, the other tags stay
	ensure_image_store
	{
		grep -v "^$1 " "$state/image-tags" 2>/dev/null || true
		printf '%s %s\\n' "$1" "$2"
	} >"$state/image-tags.tmp"
	mv "$state/image-tags.tmp" "$state/image-tags"
}

cmd="\${1:-}"
[ "$#" -gt 0 ] && shift
if [ "$cmd" = compose ]; then
	sub="\${1:-}"
	[ "$#" -gt 0 ] && shift
	case "$sub" in
		build)
			: >"$state/build-started"
			if [ -e "$state/slow-build" ]; then sleep 2; fi
			if [ -e "$state/dirty-tree-on-build" ]; then printf 'dirty\\n' >>package.json; fi
			if [ -e "$state/build-fails" ]; then exit 1; fi
			# The build gives the name to the new image.
			set_image_name fullrag-rag-api sha256:new-image-id
			exit 0
			;;
		up)
			if [ -e "$state/up-marker" ]; then printf 'FAKE-UP-STARTED\\n'; fi
			: >"$state/up-started"
			count=0
			if [ -f "$state/up-count" ]; then count="$(cat "$state/up-count")"; fi
			printf '%s\\n' "$((count + 1))" >"$state/up-count"
			# Only the first up fails: the one of the way back must succeed. Or the second
			# one — the way back's up without a build fails, and the fallback build succeeds.
			if [ -e "$state/up-fails" ] && [ "$count" = 0 ]; then exit 1; fi
			if [ -e "$state/second-up-fails" ] && [ "$count" = 1 ]; then exit 1; fi
			if [ -e "$state/wayback-up-fails" ] && [ "$count" != 0 ]; then exit 1; fi
			if [ -e "$state/python-sleep" ]; then
				# A sleep that, unlike a shell's, can be interrupted: a program resets the
				# signals it was given ignored, as docker compose does — so a Ctrl+C that
				# reaches it cancels it, and leaves the service down.
				exec python3 -c 'import signal, sys, time
def cancel(*_):
    sys.exit(130)
signal.signal(signal.SIGINT, cancel)
time.sleep(3)'
			fi
			if [ -e "$state/slow-up" ]; then sleep 2; fi
			exit 0
			;;
		ps)
			printf 'fakecid\\n'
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
elif [ "$cmd" = inspect ]; then
	# The image of the running service: its id, and the name the compose file gives it.
	case "$*" in
		*"{{.Image}}"*) printf 'sha256:old-image-id' ;;
		*"{{.Config.Image}}"*) printf 'fullrag-rag-api' ;;
	esac
	exit 0
elif [ "$cmd" = tag ]; then
	ensure_image_store
	src="\${1:-}"
	dst="\${2:-}"
	# The failure as the containerd store answers it: an id the store no longer knows.
	if [ -e "$state/tag-fails" ]; then
		printf 'Error response from daemon: No such image: %s\\n' "$src" >&2
		exit 1
	fi
	# Only the second tag fails: the way back's, after the save's.
	if [ -e "$state/tag-fails-second" ]; then
		n=0
		[ -f "$state/tag-count" ] && n="$(cat "$state/tag-count")"
		n=$((n + 1))
		printf '%s\\n' "$n" >"$state/tag-count"
		if [ "$n" -gt 1 ]; then
			printf 'Error response from daemon: No such image: %s\\n' "$src" >&2
			exit 1
		fi
	fi
	# The source: a name in the store, or the id the service name points to. Once the name moved
	# to the new image, the id of the old one is unknown: "No such image", as on containerd.
	id=""
	line="$(grep "^$src " "$state/image-tags" 2>/dev/null || true)"
	if [ -n "$line" ]; then
		id="\${line#* }"
	elif grep -q "^fullrag-rag-api $src$" "$state/image-tags" 2>/dev/null; then
		id="$src"
	else
		printf 'Error response from daemon: No such image: %s\\n' "$src" >&2
		exit 1
	fi
	{
		grep -v "^$dst " "$state/image-tags" 2>/dev/null || true
		printf '%s %s\\n' "$dst" "$id"
	} >"$state/image-tags.tmp"
	mv "$state/image-tags.tmp" "$state/image-tags"
	exit 0
elif [ "$cmd" = rmi ]; then
	# The tag goes away; the other tags of the image stay.
	ensure_image_store
	target="\${1:-}"
	if ! grep -q "^$target " "$state/image-tags" 2>/dev/null; then
		printf 'Error response from daemon: No such image: %s\\n' "$target" >&2
		exit 1
	fi
	grep -v "^$target " "$state/image-tags" >"$state/image-tags.tmp" 2>/dev/null || true
	mv "$state/image-tags.tmp" "$state/image-tags"
	exit 0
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

	const upstreamDir = join(dir, "upstream");
	upstream = upstreamDir;
	mkdirSync(upstreamDir);
	git(upstreamDir, "init");
	git(upstreamDir, "symbolic-ref", "HEAD", "refs/heads/main");
	git(upstreamDir, "config", "user.name", "Test");
	git(upstreamDir, "config", "user.email", "test@example.com");
	git(dir, "init", "--bare", join(dir, "origin.git"));
	git(join(dir, "origin.git"), "symbolic-ref", "HEAD", "refs/heads/main");
	git(upstreamDir, "remote", "add", "origin", join(dir, "origin.git"));

	// The first release: 0.1.0.
	writeFileSync(join(upstreamDir, "package.json"), PACKAGE("0.1.0"));
	writeFileSync(join(upstreamDir, ".env.example"), "PORT=3333\nLOG_LEVEL=info\n");
	mkdirSync(join(upstreamDir, "scripts"));
	copyFileSync(join(repo, "scripts", "update.sh"), join(upstreamDir, "scripts", "update.sh"));
	copyFileSync(join(repo, "scripts", "snapshot.sh"), join(upstreamDir, "scripts", "snapshot.sh"));
	copyFileSync(
		join(repo, "scripts", "check-update.sh"),
		join(upstreamDir, "scripts", "check-update.sh"),
	);
	git(upstreamDir, "add", ".");
	git(upstreamDir, "commit", "-m", "first release");
	git(upstreamDir, "tag", "-a", "v0.1.0", "-m", "First release", "-m", "The first notes.");

	// The second: 0.2.0, a new setting, the escape sequences, and the script replaced.
	writeFileSync(join(upstreamDir, "package.json"), PACKAGE("0.2.0"));
	writeFileSync(
		join(upstreamDir, ".env.example"),
		"PORT=3333\nLOG_LEVEL=info\nUPDATE_CHECK=false\n",
	);
	appendFileSync(join(upstreamDir, "scripts", "update.sh"), "\n# released as v0.2.0\n");
	git(upstreamDir, "add", ".");
	git(upstreamDir, "commit", "-m", "second release");
	git(upstreamDir, "tag", "-a", "v0.2.0", "-m", "Second release", "-m", ESCAPE_NOTES);

	// The third: 0.3.0.
	writeFileSync(join(upstreamDir, "package.json"), PACKAGE("0.3.0"));
	appendFileSync(join(upstreamDir, "scripts", "update.sh"), "\n# released as v0.3.0\n");
	git(upstreamDir, "add", ".");
	git(upstreamDir, "commit", "-m", "third release");
	git(upstreamDir, "tag", "-a", "v0.3.0", "-m", "Third release", "-m", "The third notes.");

	git(upstreamDir, "push", "--quiet", "origin", "HEAD");
	git(upstreamDir, "push", "--quiet", "origin", "v0.1.0", "v0.2.0", "v0.3.0");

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
	const child = track(
		spawn("/bin/bash", [join(at, "scripts", "update.sh"), ...args], {
			cwd: at,
			env: {
				PATH: `${bin}:${process.env.PATH ?? ""}`,
				FULLRAG_TEST_STATE: state,
				HOME: dir,
				...options.env,
			},
			stdio: ["pipe", "pipe", "pipe"],
		}),
	);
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
/** The docker calls, each line as the HEAD it met: "<sha> <args>". */
const dockerLines = (): string[] => dockerArgs().split("\n").filter(Boolean);
/** The marker of the swap in the installation's git dir. */
const markerFile = (): string => join(install, ".git", "fullrag-update.unfinished");

/** The lines of one block of the printed commands: the indented lines after the given prose
 * line — without the update: prefix — up to the next prose line, as the operator pastes them. */
function printedBlock(output: string, prose: string): string[] {
	const lines = output.split("\n");
	const start = lines.findIndex((line) => line.includes(prose));
	if (start < 0) throw new Error(`the output holds no ${JSON.stringify(prose)}`);
	const block: string[] = [];
	for (const line of lines.slice(start + 1)) {
		if (line.startsWith("update:")) break;
		if (line.trim() !== "") block.push(line.trim());
	}
	if (block.length === 0) throw new Error(`the block after ${JSON.stringify(prose)} is empty`);
	return block;
}

/** A path as bash's printf %q writes it: the spaces of a temporary path escaped with a
 * backslash — the test paths hold a space. */
function shellQuoted(path: string): string {
	const result = spawnSync("/bin/bash", ["-c", 'printf %q "$1"', "--", path], {
		encoding: "utf8",
	});
	if (result.status !== 0) throw new Error(`printf %q failed: ${result.stderr}`);
	return result.stdout;
}

/**
 * The commands the marker's way out printed — the indented lines, without the update: prefix —
 * run in the installation, as the operator would paste them, one block after the other. The
 * status is not the check: running both blocks of the "two ways out" ends with the second `rm`
 * of a marker the first one already removed. What decides is the state they leave behind.
 */
function repairWithPrintedCommands(output: string): void {
	const commands = output
		.split("\n")
		.filter((line) => line.trim() !== "" && !line.startsWith("update:"))
		.map((line) => line.trim());
	expect(commands.length).toBeGreaterThan(0);
	spawnSync("/bin/bash", ["-c", commands.join("\n")], {
		cwd: install,
		env: {
			PATH: `${bin}:${process.env.PATH ?? ""}`,
			FULLRAG_TEST_STATE: state,
			HOME: dir,
		},
	});
}

/** One block of the printed commands, run alone in the installation, as the operator would
 * paste it: the exit code it ends with. */
function runPrintedBlock(output: string, prose: string): number {
	const result = spawnSync("/bin/bash", ["-c", printedBlock(output, prose).join("\n")], {
		cwd: install,
		env: {
			PATH: `${bin}:${process.env.PATH ?? ""}`,
			FULLRAG_TEST_STATE: state,
			HOME: dir,
		},
	});
	return result.status ?? -1;
}

/** Ages a path, for the minute limit of a lock without a pid. Negative: the path is dated in
 * the future. */
function touchOld(path: string, secondsAgo: number): void {
	const date = new Date(Date.now() - secondsAgo * 1000);
	const pad = (n: number): string => String(n).padStart(2, "0");
	const stamp =
		`${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}` +
		`${pad(date.getHours())}${pad(date.getMinutes())}.${pad(date.getSeconds())}`;
	const result = spawnSync("touch", ["-t", stamp, path]);
	if (result.status !== 0) throw new Error(`touch -t failed: ${result.stderr}`);
}

/** The real git, by its absolute path: the fakes in the test bin pass through to it. */
function realGit(): string {
	const result = spawnSync("/bin/bash", ["-c", "command -v git"], { encoding: "utf8" });
	if (result.status !== 0) throw new Error(`git not found: ${result.stderr}`);
	return result.stdout.trim();
}

/** The real path of a tool, from the test runner's PATH — the fake bin is not in it. */
function realTool(name: string): string {
	const result = spawnSync("/bin/bash", ["-c", `command -v ${name}`], { encoding: "utf8" });
	if (result.status !== 0) throw new Error(`${name} not found: ${result.stderr}`);
	return result.stdout.trim();
}

/** A fake git whose `status` fails, every time: the state of the tree is unknown. */
function fakeGitStatusFails(): void {
	writeTool(
		"git",
		`#!/usr/bin/env bash
if [ "\${1:-}" = status ]; then
	exit 128
fi
exec "${realGit()}" "$@"
`,
	);
}

/** A fake git whose `status` fails once the merge has run: before it, the status is the real
 * one; after it, git status exits 128 — a failed status is not a clean tree, whatever its empty
 * output says. */
function fakeGitStatusFailsAfterMerge(): void {
	writeTool(
		"git",
		`#!/usr/bin/env bash
if [ "\${1:-}" = merge ]; then
	printf 'x\\n' >"$FULLRAG_TEST_STATE/saw-merge"
fi
if [ "\${1:-}" = status ] && [ -e "$FULLRAG_TEST_STATE/saw-merge" ]; then
	exit 128
fi
exec "${realGit()}" "$@"
`,
	);
}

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
		// The backup comes before the merge; the merge (its output in the log, the merge runs
		// apart) before the build, which saw the new HEAD.
		expect(result.output).toContain("Saved backups/qdrant_");
		expect(readFileSync(join(install, ".git", "fullrag-update.lock.log"), "utf8")).toContain(
			"Fast-forward",
		);
		const newSha = git(install, "rev-parse", "v0.3.0^{commit}").trim();
		expect(
			dockerLines()
				.find((line) => line.includes("compose build"))
				?.startsWith(newSha),
		).toBe(true);
		expect(dockerArgs().indexOf("compose build")).toBeLessThan(
			dockerArgs().indexOf("compose up -d --wait --wait-timeout 180"),
		);
		expect(dockerArgs()).toContain("compose up -d --wait --wait-timeout 180\n");
		// The old image got its second name before the build took the name: the tag ran while
		// HEAD was still the old commit. At the end, the extra tag is removed.
		expect(
			dockerLines()
				.find((line) => line.includes(" tag "))
				?.startsWith(`${before} tag `),
		).toBe(true);
		expect(dockerArgs()).toContain("tag sha256:old-image-id fullrag-rag-api:before-update\n");
		expect(
			dockerArgs().indexOf("tag sha256:old-image-id fullrag-rag-api:before-update"),
		).toBeLessThan(dockerArgs().indexOf("compose build"));
		expect(dockerArgs()).toContain("rmi fullrag-rag-api:before-update");
		// The success, with the backup paths.
		expect(result.output).toContain("Updated to v0.3.0.");
		const backupLine = result.output.split("\n").find((line) => line.startsWith("Backup: ")) ?? "";
		expect(backupLine).toContain("qdrant_");
		expect(backupLine).toContain("keys_");
		// The marker of the swap is gone at a full success, and the log of the commands that ran
		// apart is owner-only: umask 077.
		expect(existsSync(markerFile())).toBe(false);
		expect(statSync(join(install, ".git", "fullrag-update.lock.log")).mode & 0o777).toBe(0o600);
		// The repository is at the tag now, and the merge replaced the running script.
		expect(head()).not.toBe(before);
		expect(head()).toBe(newSha);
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

	it.each([
		["succeeds", null],
		["goes back", "up-fails"],
	])("never stops nor removes a container or a volume when it %s", async (_label, failure) => {
		setup();
		if (failure !== null) writeFileSync(join(state, failure), "");
		await update(["v0.3.0", "--yes"]);
		const calls = dockerLines().map((line) => line.slice(line.indexOf(" ") + 1));
		// The old service runs while the image is built, and the volumes are never touched.
		expect(calls).toContain("compose build");
		expect(
			calls.filter((call) =>
				/^(compose (down|stop|kill|rm|restart)|stop|kill|rm|volume)\b/.test(call),
			),
		).toEqual([]);
		expect(calls.findIndex((call) => call.startsWith("compose up"))).toBeGreaterThan(
			calls.indexOf("compose build"),
		);
	});

	it("stops when the snapshot cannot be saved, as with the service down, changing nothing", async () => {
		setup();
		writeTool("curl", "#!/usr/bin/env bash\nexit 7\n");
		const before = head();
		const result = await update(["v0.3.0", "--yes"]);
		expect(result.code).toBe(1);
		expect(result.output).toContain("the backup failed; nothing was changed");
		expect(head()).toBe(before);
		expect(existsSync(markerFile())).toBe(false);
		expect(existsSync(join(state, "docker-args"))).toBe(false);
		noLock();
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

	it("refuses when git status fails: the state of the tree is unknown", async () => {
		setup();
		// A git status that fails is not a clean tree: the update stops instead of guessing —
		// the empty output of a failed status must not pass for "nothing changed".
		fakeGitStatusFails();
		const before = head();
		const result = await update(["v0.3.0", "--yes"]);
		expect(result.code).toBe(1);
		expect(result.output).toContain("git status failed");
		expect(head()).toBe(before);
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
		// A live process whose args show update.sh: the lock is busy, and not taken over. The
		// holder takes its sleep with it on TERM, so no job is left behind.
		const holder = join(dir, "holder");
		mkdirSync(holder);
		writeFileSync(
			join(holder, "update.sh"),
			"#!/usr/bin/env bash\nsleep 30 &\ntrap 'kill $! 2>/dev/null' TERM\nwait\n",
		);
		const child = track(spawn("/bin/bash", [join(holder, "update.sh")], { stdio: "ignore" }));
		try {
			const lock = join(install, ".git", "fullrag-update.lock");
			mkdirSync(lock);
			writeFileSync(join(lock, "pid"), String(child.pid));
			const before = head();
			const result = await update(["v0.3.0", "--yes"]);
			expect(result.code).toBe(1);
			expect(result.output).toContain("another update is running");
			expect(result.output).toContain(`(pid ${child.pid})`);
			expect(result.output).toContain(lock);
			expect(head()).toBe(before);
			// The lock of the other update is untouched.
			expect(existsSync(join(lock, "pid"))).toBe(true);
			noDocker();
		} finally {
			child.kill("SIGTERM");
		}
	});

	it("takes over a lock whose pid is a live process that is not an update", async () => {
		setup();
		const lock = join(install, ".git", "fullrag-update.lock");
		mkdirSync(lock);
		// The test runner itself: alive, but its args hold no update.sh — a pid reused by
		// another program is not an update, and the lock is taken over.
		writeFileSync(join(lock, "pid"), String(process.pid));
		const result = await update(["v0.3.0", "--yes"]);
		expect(result.code).toBe(0);
		expect(result.output).toContain("Updated to v0.3.0.");
		expect(existsSync(lock)).toBe(false);
	});

	it("says busy when a second update runs during a slow build", async () => {
		setup();
		writeFileSync(join(state, "slow-build"), "");
		const running = runUpdate(["v0.3.0", "--yes"]);
		await waitUntil(() => existsSync(join(state, "build-started")), "the build to start");
		const second = await update(["v0.3.0", "--yes"]);
		expect(second.code).toBe(1);
		expect(second.output).toContain("another update is running");
		expect(second.output).toContain(join(install, ".git", "fullrag-update.lock"));
		// The first update was untouched and finishes well.
		const first = await running.done;
		expect(first.code).toBe(0);
		expect(first.output).toContain("Updated to v0.3.0.");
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

	it("puts the lock back when its pid changed during the takeover", async () => {
		setup();
		const lock = join(install, ".git", "fullrag-update.lock");
		mkdirSync(lock);
		writeFileSync(join(lock, "pid"), "999999");
		// The fake mv: while the lock is being moved, a new owner writes its pid — the lock
		// changed hands during the takeover. The move goes through, but the pid inside the
		// moved folder is not the one that was judged: the lock goes back, and the update
		// says busy.
		const newOwner = String(process.pid);
		writeTool(
			"mv",
			[
				"#!/usr/bin/env bash",
				`mv_real="${realTool("mv")}"`,
				`case "$*" in *takeover*) printf '%s' "${newOwner}" >"$1/pid" ;; esac`,
				`exec "$mv_real" "$@"`,
				"",
			].join("\n"),
		);
		const before = head();
		const result = await update(["v0.3.0", "--yes"]);
		expect(result.code).toBe(1);
		expect(result.output).toContain("another update is taking the lock");
		// The lock is back, with the new owner's pid: nothing was taken over, nothing ran.
		expect(existsSync(join(lock, "pid"))).toBe(true);
		expect(readFileSync(join(lock, "pid"), "utf8")).toBe(newOwner);
		expect(head()).toBe(before);
		noDocker();
	});

	it.each([
		["fails", "#!/usr/bin/env bash\nexit 1\n"],
		["answers nothing", "#!/usr/bin/env bash\nexit 0\n"],
	])("treats a live pid whose ps %s as busy, not dead", async (_label, ps) => {
		setup();
		const lock = join(install, ".git", "fullrag-update.lock");
		mkdirSync(lock);
		// The test runner itself: alive. A live pid whose ps fails or answers nothing cannot
		// be judged dead — the lock is busy, and not taken over.
		writeFileSync(join(lock, "pid"), String(process.pid));
		writeTool("ps", ps);
		const before = head();
		const result = await update(["v0.3.0", "--yes"]);
		expect(result.code).toBe(1);
		expect(result.output).toContain("another update is running");
		expect(result.output).toContain(`(pid ${process.pid})`);
		// The lock is untouched: no takeover, no update.
		expect(readFileSync(join(lock, "pid"), "utf8")).toBe(String(process.pid));
		expect(head()).toBe(before);
		noDocker();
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
		// The update had not begun to bring the service up: no compose up at all. The old image
		// kept its second name through the build, and the way back that ended well removes it.
		expect(dockerArgs()).not.toContain("compose up");
		expect(dockerArgs()).toContain("rmi fullrag-rag-api:before-update");
		expect(existsSync(markerFile())).toBe(false);
		expect(existsSync(join(install, ".env"))).toBe(true);
		noLock();
	});

	it("goes back, and brings the old service up again without a build, when the up fails", async () => {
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
		// The way back: the code back first, then the service — the sha every docker call saw.
		const lines = dockerLines();
		const ups = lines.filter((line) => line.includes("compose up"));
		expect(ups).toHaveLength(2);
		expect(ups[1]?.startsWith(before)).toBe(true);
		// The old image got its second name before the merge, and the way back put the name
		// back through it: the service came up without a build, so no build was needed.
		const tagLines = lines.filter((line) => line.includes(" tag "));
		expect(tagLines).toHaveLength(2);
		expect(tagLines[0]).toBe(`${before} tag sha256:old-image-id fullrag-rag-api:before-update`);
		expect(tagLines[1]).toBe(`${before} tag fullrag-rag-api:before-update fullrag-rag-api`);
		expect(dockerArgs()).not.toContain("compose up -d --build");
		// The way back ended well: the marker is gone, and the second name is removed.
		expect(existsSync(markerFile())).toBe(false);
		expect(dockerArgs()).toContain("rmi fullrag-rag-api:before-update");
		noLock();
	});

	it("brings the service up with a build when the way back's up fails, and the image was saved", async () => {
		setup();
		// The update's up fails; the way back's up — without a build — fails too; the
		// fallback build succeeds. The saved image is there: its name goes back through the
		// second name, and the way back ends well.
		writeFileSync(join(state, "up-fails"), "");
		writeFileSync(join(state, "second-up-fails"), "");
		const before = head();
		const result = await update(["v0.3.0", "--yes"]);
		expect(result.code).toBe(1);
		expect(result.output).toContain("bringing the new version up failed");
		expect(result.output).toContain("The previous version is back.");
		expect(head()).toBe(before);
		// The update's up, the way back's up without a build, and the fallback: up with a
		// build — the code back before every one of them.
		const ups = dockerLines().filter((line) => line.includes("compose up"));
		expect(ups).toHaveLength(3);
		expect(ups[1]).toContain("compose up -d --wait --wait-timeout 180");
		expect(ups[2]).toContain("compose up -d --build --wait --wait-timeout 180");
		expect(ups[1]?.startsWith(before)).toBe(true);
		expect(ups[2]?.startsWith(before)).toBe(true);
		// The name put back through the saved image, and the second name removed.
		const tagLines = dockerLines().filter((line) => line.includes(" tag "));
		expect(tagLines).toHaveLength(2);
		expect(tagLines[1]).toBe(`${before} tag fullrag-rag-api:before-update fullrag-rag-api`);
		expect(dockerArgs()).toContain("rmi fullrag-rag-api:before-update");
		expect(existsSync(markerFile())).toBe(false);
		noLock();
	});

	it("goes straight to a build when the old image is not there, and the result decides what is said", async () => {
		setup();
		// The tag fails — before the merge and on the way back — so the old image has no second
		// name: the way back goes straight to a build, never bringing the bad image up again
		// first, and the build's result alone decides what is said. Here the build fails too.
		writeFileSync(join(state, "up-fails"), "");
		writeFileSync(join(state, "tag-fails"), "");
		writeFileSync(join(state, "wayback-up-fails"), "");
		const before = head();
		const result = await update(["v0.3.0", "--yes"]);
		expect(result.code).toBe(1);
		expect(result.output).toContain("the service is not up");
		expect(result.output).toContain("docker compose up -d --build --wait --wait-timeout 180");
		// The first docker tag failed: Docker's error is hidden, and one line says what the
		// operator needs to know — the old image could not be kept, going back rebuilds it.
		expect(result.output).toContain("the old image could not be kept; going back would rebuild it");
		expect(result.output).not.toContain("No such image");
		expect(head()).toBe(before);
		// The only up of the way back is the one with a build: the bad image is never brought
		// up again first.
		const ups = dockerLines().filter((line) => line.includes("compose up"));
		expect(ups).toHaveLength(2);
		expect(ups[1]).toContain("compose up -d --build --wait --wait-timeout 180");
		expect(ups[1]?.startsWith(before)).toBe(true);
		// Without a second name there is nothing to remove; the way back did not end well, so
		// the marker stays.
		expect(dockerArgs()).not.toContain("rmi");
		expect(existsSync(markerFile())).toBe(true);
	});

	it("counts the name as back when the fallback build brings the service up", async () => {
		setup();
		// The update's up fails; the way back's tag fails too, so the name does not go back
		// through the saved image — and the fallback up with a build succeeds: the build put
		// the name back itself, so the name counts as back and the marker goes away.
		writeFileSync(join(state, "up-fails"), "");
		writeFileSync(join(state, "tag-fails-second"), "");
		const before = head();
		const result = await update(["v0.3.0", "--yes"]);
		expect(result.code).toBe(1);
		expect(result.output).toContain("bringing the new version up failed");
		expect(result.output).toContain("The previous version is back.");
		expect(head()).toBe(before);
		// The fallback: up with a build — the bad image is never brought up again first.
		expect(dockerArgs()).toContain("compose up -d --build --wait --wait-timeout 180");
		// The name counts as back: the marker is gone, and the second name is removed.
		expect(existsSync(markerFile())).toBe(false);
		expect(dockerArgs()).toContain("rmi fullrag-rag-api:before-update");
		noLock();
	});

	it("rebuilds the old image when the build failed and none was saved, keeping the marker when the rebuild fails too", async () => {
		setup();
		// The tag fails before the merge — no image is saved — and the build fails: the way
		// back rebuilds the old code's image, and the rebuild fails too. The state is unknown:
		// the marker stays, and the next run prints the way out.
		writeFileSync(join(state, "tag-fails"), "");
		writeFileSync(join(state, "build-fails"), "");
		const before = head();
		const result = await update(["v0.3.0", "--yes"]);
		expect(result.code).toBe(1);
		expect(result.output).toContain("the build failed");
		expect(result.output).toContain("the old image could not be kept; going back would rebuild it");
		expect(result.output).toContain("could not be rebuilt");
		expect(head()).toBe(before);
		// The build ran twice: the update's, which failed at the new code, and the way back's,
		// which rebuilt the old code — the sha every call saw says the order.
		const builds = dockerLines().filter((line) => line.includes("compose build"));
		expect(builds).toHaveLength(2);
		expect(builds[1]?.startsWith(before)).toBe(true);
		// The way back did not end well: the marker stays.
		expect(existsSync(markerFile())).toBe(true);
		noLock();
	});

	it("rebuilds the old image when a signal ends the build, and the way back ends well", async () => {
		setup();
		// No image is saved (the tag fails), and a signal ends the build: the way back
		// rebuilds the old code's image, the rebuild succeeds, and the way back ends well —
		// the marker goes away. No second name was kept, so none is removed.
		writeFileSync(join(state, "tag-fails"), "");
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
		// The build ran twice: the interrupted one, and the way back's rebuild of the old code.
		const builds = dockerLines().filter((line) => line.includes("compose build"));
		expect(builds).toHaveLength(2);
		expect(builds[1]?.startsWith(before)).toBe(true);
		expect(existsSync(markerFile())).toBe(false);
		expect(dockerArgs()).not.toContain("rmi");
		noLock();
	});

	it("says the code is back and what to do when the name could not be put back, before the up", async () => {
		setup();
		// The save tag succeeds and the way back's tag fails, so the name does not go back;
		// the build fails before the up begins: the way back says the code is back and prints
		// the commands to do it by hand — and the marker stays.
		writeFileSync(join(state, "tag-fails-second"), "");
		writeFileSync(join(state, "build-fails"), "");
		const before = head();
		const result = await update(["v0.3.0", "--yes"]);
		expect(result.code).toBe(1);
		expect(result.output).toContain("the build failed");
		expect(result.output).toContain(
			"The code is back, but the old image could not be put back under its name. Do it by hand:",
		);
		// The block is pasteable, as the other ones are: the cd, the up with a build, and the
		// rm of the marker — the paths quoted with %q, the test path holds a space.
		expect(result.output).toContain(`cd ${shellQuoted(install)}`);
		expect(result.output).toContain("docker compose up -d --build --wait --wait-timeout 180 && \\");
		expect(result.output).toContain(`rm ${shellQuoted(markerFile())}`);
		expect(head()).toBe(before);
		// The way back did not end well: the marker stays.
		expect(existsSync(markerFile())).toBe(true);
		// The script ran no up itself: the block is for the operator to paste.
		expect(dockerArgs()).not.toContain("compose up");
		noLock();
	});

	it("says the files are half updated when the way back cannot reset", async () => {
		setup();
		// The build succeeds but dirties a tracked file, and the up fails: the way back cannot
		// `git reset --keep` either, so the files are half updated, and the commands to do it
		// by hand are printed — never run by the script itself.
		writeFileSync(join(state, "dirty-tree-on-build"), "");
		writeFileSync(join(state, "up-fails"), "");
		const before = head();
		const result = await update(["v0.3.0", "--yes"]);
		expect(result.code).toBe(1);
		expect(result.output).toContain("The files are half updated");
		expect(result.output).toContain(`git reset --hard ${before}`);
		expect(result.output).toContain("docker compose up -d --build --wait --wait-timeout 180");
		expect(result.output).toContain("Backup: backups/qdrant_");
		// HEAD is still at the new version: the way back failed. The way back did not end well,
		// so the marker of the swap stays.
		expect(head()).not.toBe(before);
		expect(existsSync(markerFile())).toBe(true);
	});

	it("says the files are half updated when going back fails", async () => {
		setup();
		// The build dirties a tracked file: the `git reset --keep` of the way back refuses.
		writeFileSync(join(state, "build-fails"), "");
		writeFileSync(join(state, "dirty-tree-on-build"), "");
		const before = head();
		const result = await update(["v0.3.0", "--yes"]);
		expect(result.code).toBe(1);
		expect(result.output).toContain("The files are half updated");
		expect(result.output).toContain(`git reset --hard ${before}`);
		expect(result.output).toContain("Backup: backups/qdrant_");
		// HEAD is still at the new version: the way back failed. The marker stays.
		expect(head()).not.toBe(before);
		expect(existsSync(markerFile())).toBe(true);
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
		expect(result.output).toContain("Going back to the previous version");
		expect(result.output).toContain("The previous version is back.");
		expect(head()).toBe(before);
		expect(dockerArgs()).toContain("compose build\n");
		expect(dockerArgs()).not.toContain("compose up");
		// The build had begun — it moved the name to the new image already, though the up had
		// not begun: whatever up_started is, the way back puts the name back through the
		// second name, and the name ends on the old image id.
		expect(dockerArgs()).toContain("tag fullrag-rag-api:before-update fullrag-rag-api");
		expect(readFileSync(join(state, "image-tags"), "utf8")).toContain(
			"fullrag-rag-api sha256:old-image-id",
		);
		// The image had kept its second name through the build, and the way back that ended
		// well removes it. The marker is gone with it.
		expect(dockerArgs()).toContain("rmi fullrag-rag-api:before-update");
		expect(existsSync(markerFile())).toBe(false);
		noLock();
	});

	it("goes back with the code of QUIT when QUIT reaches it during the build", async () => {
		setup();
		writeFileSync(join(state, "slow-build"), "");
		const before = head();
		const running = runUpdate(["v0.3.0", "--yes"]);
		await waitUntil(() => existsSync(join(state, "build-started")), "the build to start");
		running.child.kill("SIGQUIT");
		const result = await running.done;
		expect(result.code).toBe(131);
		expect(result.output).toContain("the update was interrupted");
		expect(result.output).toContain("The previous version is back.");
		expect(head()).toBe(before);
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

	it("removes the C1 controls even when one match ends where the next begins", async () => {
		setup();
		// The fourth release: the notes hold the bytes C2 C2 9B 9B. In them, one pass of the
		// removal takes the second sequence and leaves C2 9B — itself a C1 control — behind:
		// the removal must repeat until nothing changes.
		writeFileSync(join(upstream, "package.json"), PACKAGE("0.4.0"));
		writeFileSync(
			join(dir, "notes.bin"),
			Buffer.from([
				// "Fourth release\n"
				0x46, 0x6f, 0x75, 0x72, 0x74, 0x68, 0x20, 0x72, 0x65, 0x6c, 0x65, 0x61, 0x73, 0x65, 0x0a,
				// C2 C2 9B 9B
				0xc2, 0xc2, 0x9b, 0x9b,
				// "tail\n"
				0x74, 0x61, 0x69, 0x6c, 0x0a,
			]),
		);
		git(upstream, "add", ".");
		git(upstream, "commit", "-m", "fourth release");
		git(upstream, "tag", "-a", "v0.4.0", "-F", join(dir, "notes.bin"));
		git(upstream, "push", "--quiet", "origin", "HEAD", "v0.4.0");
		const result = await update(["v0.4.0", "--yes"]);
		expect(result.code).toBe(0);
		expect(result.output).toContain("Fourth release");
		// The notes around the sequence stay, and none of its bytes reaches the terminal.
		expect(result.output).toContain("tail");
		expect(result.output).not.toContain("\u009b");
		const control = [...result.output].filter((character) => {
			const code = character.codePointAt(0) ?? 0;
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

	it("says it could not reach GitHub when the check fails", async () => {
		setup();
		writeFileSync(join(state, "latest-fails"), "");
		const before = head();
		const result = await update(["--yes"], {
			env: { FULLRAG_RELEASES_URL: "https://example.invalid/releases/latest" },
		});
		expect(result.code).toBe(1);
		expect(result.output).toContain("could not reach GitHub");
		expect(head()).toBe(before);
		noDocker();
		noLock();
	});

	it("says the origin is not a GitHub repository, and never prints the address", async () => {
		setup();
		const before = head();
		// No override: the origin of the installation is a local path, not GitHub. The address
		// is never printed — it may hold a token.
		const result = await update(["--yes"]);
		expect(result.code).toBe(1);
		expect(result.output).toContain("origin is not a GitHub repository");
		expect(result.output).not.toContain(join(dir, "origin.git"));
		expect(head()).toBe(before);
		noDocker();
		noLock();
	});

	it("never prints an origin address that holds a token", async () => {
		setup();
		const before = head();
		git(
			install,
			"remote",
			"set-url",
			"origin",
			"https://user:secret-token@github.com/wpdas/full-rag",
		);
		const result = await update(["--yes"]);
		expect(result.code).toBe(1);
		expect(result.output).toContain("origin is not a GitHub repository");
		expect(result.output).not.toContain("secret-token");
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
		expect(result.output).toContain("could not reach GitHub");
		expect(head()).toBe(before);
		noDocker();
		noLock();
	});

	it("says the files are half updated when the merge fails after writing them", async () => {
		setup();
		// The real <branch>.lock: git writes the files, then cannot move the ref. The merge
		// fails half way: saying "nothing was changed" would be a lie.
		const branch = git(install, "symbolic-ref", "--short", "HEAD").trim();
		writeFileSync(join(install, ".git", "refs", "heads", `${branch}.lock`), "");
		const before = head();
		const result = await update(["v0.3.0", "--yes"]);
		expect(result.code).toBe(1);
		expect(result.output).toContain("half updated");
		expect(result.output).toContain(`git reset --hard ${before}`);
		expect(result.output).toContain("docker compose up -d --build --wait --wait-timeout 180");
		expect(result.output).toContain("Backup: backups/qdrant_");
		// The ref never moved: HEAD is still the old commit, the files are the new ones.
		expect(head()).toBe(before);
		expect(readFileSync(join(install, "package.json"), "utf8")).toContain('"version": "0.3.0"');
		// The service was never touched: the backup asked for the keys, nothing more.
		expect(dockerArgs()).toContain("keys export");
		expect(dockerArgs()).not.toContain("compose build");
		expect(dockerArgs()).not.toContain("compose up");
		// The swap began and did not end: the marker stays, for the next run to find.
		expect(existsSync(markerFile())).toBe(true);
	});

	it("does not say nothing was changed when git status fails after the merge", async () => {
		setup();
		// The real <branch>.lock: git writes the files, then cannot move the ref — and from
		// there on, git status fails: tree_is must not take the empty output of a failed
		// status for a clean tree, or "nothing was changed" would be said of a half-updated
		// repository.
		const branch = git(install, "symbolic-ref", "--short", "HEAD").trim();
		writeFileSync(join(install, ".git", "refs", "heads", `${branch}.lock`), "");
		fakeGitStatusFailsAfterMerge();
		const before = head();
		const result = await update(["v0.3.0", "--yes"]);
		expect(result.code).toBe(1);
		expect(result.output).toContain("half updated");
		expect(result.output).not.toContain("nothing was changed");
		// The ref never moved: HEAD is still the old commit, the files the new ones. The swap
		// began and did not end: the marker stays.
		expect(head()).toBe(before);
		expect(existsSync(markerFile())).toBe(true);
	});

	it("reports the marker on a second run after a half-updated merge failure", async () => {
		setup();
		// The same real <branch>.lock, run twice: the first run fails half way and leaves the
		// marker; the second finds it — before "Already up to date" could say otherwise, the
		// files are already the new ones — and prints the way out by the real state: HEAD is
		// the old commit but the tree is dirty, so `git reset --hard` is the way out.
		const branch = git(install, "symbolic-ref", "--short", "HEAD").trim();
		writeFileSync(join(install, ".git", "refs", "heads", `${branch}.lock`), "");
		const before = head();
		const first = await update(["v0.3.0", "--yes"]);
		expect(first.code).toBe(1);
		expect(first.output).toContain("half updated");
		expect(existsSync(markerFile())).toBe(true);
		const second = await update(["v0.3.0", "--yes"]);
		expect(second.code).toBe(1);
		expect(second.output).toContain("did not finish");
		expect(second.output).not.toContain("Already up to date");
		expect(second.output).toContain("not clean");
		expect(second.output).toContain(`git reset --hard ${before}`);
		expect(second.output).toContain(shellQuoted(markerFile()));
		// Nothing was touched: HEAD is still the old commit, the files still the new ones, and
		// the marker stays until the operator runs the printed commands.
		expect(head()).toBe(before);
		expect(readFileSync(join(install, "package.json"), "utf8")).toContain('"version": "0.3.0"');
		expect(existsSync(markerFile())).toBe(true);
	});

	it("goes back when a signal reaches it during the up", async () => {
		setup();
		writeFileSync(join(state, "slow-up"), "");
		const before = head();
		const running = runUpdate(["v0.3.0", "--yes"]);
		await waitUntil(() => existsSync(join(state, "up-started")), "the up to start");
		running.child.kill("SIGINT");
		const result = await running.done;
		expect(result.code).toBe(130);
		expect(result.output).toContain("the update was interrupted");
		expect(result.output).toContain("Going back to the previous version");
		expect(result.output).toContain("The previous version is back.");
		expect(head()).toBe(before);
		// The way back: the code back first, then the service — the sha every docker call saw.
		const ups = dockerLines().filter((line) => line.includes("compose up"));
		expect(ups).toHaveLength(2);
		expect(ups[1]?.startsWith(before)).toBe(true);
		// The way back put the name back through the old image's second name.
		const tagLines = dockerLines().filter((line) => line.includes(" tag "));
		expect(tagLines[1]).toBe(`${before} tag fullrag-rag-api:before-update fullrag-rag-api`);
		expect(existsSync(markerFile())).toBe(false);
		noLock();
	});

	it("finishes the way back when the output closes", async () => {
		setup();
		writeFileSync(join(state, "slow-up"), "");
		const before = head();
		// The script's output goes to a FIFO the test holds; at the signal the read side closes
		// and every write of the script fails. The script runs in its own process group (the
		// wrapper's set -m), so the signal reaches the script and its foreground commands, and
		// not the wrapper — and the way back runs with the output closed.
		const fifo = join(dir, "out.fifo");
		spawnSync("mkfifo", [fifo]);
		const wrapper = track(
			spawn(
				"/bin/bash",
				[
					"-c",
					`set -m
bash "$0" v0.3.0 --yes >"$1" 2>&1 &
pid=$!
set +m
printf 'PID:%s\\n' "$pid"
wait "$pid"
printf 'EXIT:%s\\n' "$?"
`,
					join(install, "scripts", "update.sh"),
					fifo,
				],
				{
					cwd: install,
					env: {
						PATH: `${bin}:${process.env.PATH ?? ""}`,
						FULLRAG_TEST_STATE: state,
						HOME: dir,
					},
					stdio: ["pipe", "pipe", "pipe"],
				},
			),
		);
		let wrapperOutput = "";
		wrapper.stdout.on("data", (chunk) => (wrapperOutput += String(chunk)));
		wrapper.stderr.on("data", (chunk) => (wrapperOutput += String(chunk)));
		const done = new Promise<RunResult>((resolveRun, rejectRun) => {
			wrapper.on("error", rejectRun);
			wrapper.on("close", (code) => resolveRun({ code: code ?? -1, output: wrapperOutput }));
		});
		wrapper.stdin.end();
		// The read side of the FIFO: held until the signal, then closed; drained into
		// fifoOutput, for the failures. The open waits for the writer — the script, started by
		// the wrapper.
		let fifoHandle: FileHandle | undefined;
		let fifoOutput = "";
		const fifoOpened = openPromise(fifo, "r").then(async (handle) => {
			fifoHandle = handle;
			const buf = Buffer.alloc(4096);
			for (;;) {
				let bytes = 0;
				try {
					const res = await handle.read(buf, 0, buf.length, null);
					bytes = res.bytesRead;
				} catch {
					break;
				}
				if (bytes <= 0) break;
				fifoOutput += buf.toString("utf8", 0, bytes);
			}
		});
		await waitUntil(() => wrapperOutput.includes("PID:"), "the script to start");
		const upDeadline = Date.now() + 10_000;
		while (!existsSync(join(state, "up-started"))) {
			if (Date.now() > upDeadline) {
				throw new Error(
					`timed out waiting for the up to start; the script said: ${fifoOutput}; the wrapper said: ${wrapperOutput}`,
				);
			}
			await new Promise((resolveSleep) => setTimeout(resolveSleep, 50));
		}
		const scriptPid = Number.parseInt(wrapperOutput.match(/PID:(\d+)/)?.[1] ?? "", 10);
		expect(scriptPid).toBeGreaterThan(0);
		// The signal during the up, and the output closes at the same moment: the read side
		// goes away, and every write of the script fails from now on.
		try {
			process.kill(scriptPid, "SIGINT");
		} catch (error) {
			throw new Error(
				`the signal reached nothing: ${String(error)}; the script said: ${fifoOutput}; the wrapper said: ${wrapperOutput}`,
			);
		}
		await fifoHandle?.close();
		await fifoOpened;
		const result = await done;
		expect(result.output).toMatch(/EXIT:130/);
		// The way back ran to its end with the output closed: the name put back through the
		// old image's second name, the service up without a build.
		expect(dockerArgs()).toContain("tag fullrag-rag-api:before-update fullrag-rag-api");
		expect(readFileSync(join(state, "up-count"), "utf8").trim()).toBe("2");
		expect(head()).toBe(before);
	});

	it("stops when the fetch fails, even with the tag here", async () => {
		setup();
		// The tag here, then the origin gone: the tag is fetched even when it exists here, so
		// the update stops instead of merging what may be old.
		git(install, "fetch", "--quiet", "origin", "refs/tags/v0.2.0:refs/tags/v0.2.0");
		git(install, "remote", "set-url", "origin", join(dir, "nonexistent.git"));
		const before = head();
		const result = await update(["v0.2.0", "--yes"]);
		expect(result.code).toBe(1);
		expect(result.output).toContain("could not fetch v0.2.0 from origin");
		expect(head()).toBe(before);
		noDocker();
		noLock();
	});

	it("stops when the tag changed on origin, with git's message", async () => {
		setup();
		// The old value of the tag, here.
		git(install, "fetch", "--quiet", "origin", "refs/tags/v0.2.0:refs/tags/v0.2.0");
		// The tag moved on origin: the fetch is refused, and the update stops with git's
		// message instead of merging the old value.
		git(upstream, "tag", "-f", "-a", "v0.2.0", "-m", "Moved second release");
		git(upstream, "push", "--quiet", "--force", "origin", "v0.2.0");
		const before = head();
		const result = await update(["v0.2.0", "--yes"]);
		expect(result.code).toBe(1);
		expect(result.output).toContain("could not fetch v0.2.0 from origin");
		expect(head()).toBe(before);
		noDocker();
		noLock();
	});

	it("lists the releases even when git refuses --merged with --no-merged", async () => {
		setup();
		// A git older than 2.29: --merged together with --no-merged is refused, and the notes
		// would vanish in silence. The listing asks only --merged and filters by hand.
		writeTool(
			"git",
			`#!/usr/bin/env bash
if [ "\${1:-}" = tag ] && [[ "$*" == *--no-merged* ]]; then
	printf 'fatal: unknown option: --no-merged\\n' >&2
	exit 128
fi
exec "${realGit()}" "$@"
`,
		);
		const result = await update(["v0.3.0", "--yes"]);
		expect(result.code).toBe(0);
		expect(result.output).toContain("v0.2.0 — Second release");
		expect(result.output).toContain("v0.3.0 — Third release");
		expect(result.output).toContain("Updated to v0.3.0.");
	});

	it("refuses a lock without a pid while it is young", async () => {
		setup();
		// A lock without a pid is busy unless it is older than a minute: it may be an update
		// starting, about to write it.
		const lock = join(install, ".git", "fullrag-update.lock");
		mkdirSync(lock);
		const before = head();
		const result = await update(["v0.3.0", "--yes"]);
		expect(result.code).toBe(1);
		expect(result.output).toContain("another update is");
		expect(head()).toBe(before);
		noDocker();
		// The lock is untouched: it is not stale, and it is not taken over.
		expect(existsSync(lock)).toBe(true);
	});

	it("takes over a lock without a pid once it is older than a minute", async () => {
		setup();
		const lock = join(install, ".git", "fullrag-update.lock");
		mkdirSync(lock);
		touchOld(lock, 120);
		const result = await update(["v0.3.0", "--yes"]);
		expect(result.code).toBe(0);
		expect(result.output).toContain("Updated to v0.3.0.");
		expect(existsSync(lock)).toBe(false);
	});

	it("leaves the marker when killed during the build, and the second run reports it", async () => {
		setup();
		// SIGKILL in a slow build: no trap runs, the lock and the marker stay. The marker was
		// written by the script — before the merge — not by the test.
		writeFileSync(join(state, "slow-build"), "");
		const before = head();
		const running = runUpdate(["v0.3.0", "--yes"]);
		await waitUntil(() => existsSync(join(state, "build-started")), "the build to start");
		running.child.kill("SIGKILL");
		const killed = await running.done;
		expect(killed.code).toBe(-1);
		expect(existsSync(markerFile())).toBe(true);
		const marker = readFileSync(markerFile(), "utf8").split("\n");
		expect(marker[0]).toBe(before);
		expect(marker[1]).toBe("v0.3.0");
		// The second run takes the dead lock over and reports the marker by the real state:
		// HEAD is at the tag and the tree is clean.
		const second = await update(["v0.3.0", "--yes"]);
		expect(second.code).toBe(1);
		expect(second.output).toContain("did not finish");
		expect(second.output).toContain("to finish");
		expect(second.output).toContain("to go back");
		expect(second.output).toContain(`rm ${shellQuoted(markerFile())}`);
		// The lock of the killed run is gone, taken over; the marker stays for the operator.
		noLock();
		expect(existsSync(markerFile())).toBe(true);
	});

	it("repairs the marker at the tag state with its printed commands", async () => {
		setup();
		// HEAD at the tag, clean: the merge survived, the service may be old. The tag is the
		// installed version now: without the marker the run would say "Already up to date".
		git(install, "fetch", "--quiet", "origin", "refs/tags/v0.2.0:refs/tags/v0.2.0");
		git(install, "reset", "--hard", "v0.2.0");
		const oldSha = git(install, "rev-parse", "v0.1.0^{commit}").trim();
		writeFileSync(markerFile(), `${oldSha}\nv0.2.0\n`);
		const result = await update(["v0.2.0", "--yes"]);
		expect(result.code).toBe(1);
		expect(result.output).toContain("did not finish");
		expect(result.output).not.toContain("Already up to date");
		expect(result.output).toContain("to finish");
		expect(result.output).toContain("to go back");
		expect(result.output).toContain(`git reset --keep ${oldSha}`);
		expect(result.output).toContain("docker compose up -d --build --wait --wait-timeout 180");
		// The commands are pasteable: indented, without the update: prefix, joined with &&,
		// the paths quoted with %q — the test path holds a space.
		expect(result.output).toContain(`cd ${shellQuoted(install)}`);
		expect(result.output).toContain(`rm ${shellQuoted(markerFile())}`);
		// The printed commands run in the repository, as the operator would run them: both
		// blocks, and they end clean — the code at the old commit, the marker gone.
		repairWithPrintedCommands(result.output);
		expect(head()).toBe(oldSha);
		expect(existsSync(markerFile())).toBe(false);
	});

	it("repairs the marker at the old-code state with its printed commands", async () => {
		setup();
		// HEAD at the old commit, clean: the code never moved; the service may be half updated.
		const oldSha = head();
		writeFileSync(markerFile(), `${oldSha}\nv0.2.0\n`);
		const result = await update(["v0.2.0", "--yes"]);
		expect(result.code).toBe(1);
		expect(result.output).toContain("The code is the old one");
		expect(result.output).toContain("docker compose up -d --build --wait --wait-timeout 180");
		repairWithPrintedCommands(result.output);
		expect(head()).toBe(oldSha);
		expect(existsSync(markerFile())).toBe(false);
	});

	it("repairs the marker at the dirty state with its printed commands", async () => {
		setup();
		// The tree has changes: the way out is `git reset --hard`, with its warning.
		const oldSha = head();
		writeFileSync(join(install, ".env.example"), "PORT=3333\nLOG_LEVEL=info\n# my change\n");
		writeFileSync(markerFile(), `${oldSha}\nv0.2.0\n`);
		const result = await update(["v0.2.0", "--yes"]);
		expect(result.code).toBe(1);
		expect(result.output).toContain("not clean");
		// The dirty case says what git status shows: new files that the update may have left.
		expect(result.output).toContain("git status shows new files that the update may have left");
		expect(result.output).toContain("discards the changes in tracked files");
		expect(result.output).toContain(`git reset --hard ${oldSha}`);
		repairWithPrintedCommands(result.output);
		expect(head()).toBe(oldSha);
		expect(readFileSync(join(install, ".env.example"), "utf8")).toBe("PORT=3333\nLOG_LEVEL=info\n");
		expect(existsSync(markerFile())).toBe(false);
	});

	it("does not offer --hard when HEAD is elsewhere with a clean tree", async () => {
		setup();
		// HEAD at a third release, clean: neither the old commit of the marker nor its target.
		git(install, "fetch", "--quiet", "origin", "refs/tags/v0.3.0:refs/tags/v0.3.0");
		git(install, "checkout", "--quiet", "v0.3.0");
		const oldSha = git(install, "rev-parse", "v0.1.0^{commit}").trim();
		writeFileSync(markerFile(), `${oldSha}\nv0.2.0\n`);
		const result = await update(["v0.2.0", "--yes"]);
		expect(result.code).toBe(1);
		// No --hard: the tree is clean, HEAD is elsewhere on purpose — the code is where it
		// is, and the way out says so and puts the service up at the current code.
		expect(result.output).not.toContain("git reset --hard");
		const short = git(install, "rev-parse", "--short", "HEAD").trim();
		expect(result.output).toContain(short);
		expect(result.output).toContain("neither of the two");
		expect(result.output).toContain("docker compose up -d --build --wait --wait-timeout 180");
		// The run changes nothing: the marker stays for the operator.
		expect(existsSync(markerFile())).toBe(true);
		noDocker();
	});

	it("runs the finish block alone: the exit code is 0 and the up ran", async () => {
		setup();
		// HEAD at the tag, clean: the marker's way out offers to finish — up at the target
		// code — and to go back. The finish block, run alone as the operator would paste it.
		git(install, "fetch", "--quiet", "origin", "refs/tags/v0.2.0:refs/tags/v0.2.0");
		git(install, "reset", "--hard", "v0.2.0");
		const oldSha = git(install, "rev-parse", "v0.1.0^{commit}").trim();
		writeFileSync(markerFile(), `${oldSha}\nv0.2.0\n`);
		const result = await update(["v0.2.0", "--yes"]);
		expect(result.code).toBe(1);
		expect(runPrintedBlock(result.output, "to finish:")).toBe(0);
		// The up ran — at the target code — and the marker went away with the block.
		expect(existsSync(join(state, "docker-args"))).toBe(true);
		expect(dockerArgs()).toContain("compose up -d --build --wait --wait-timeout 180\n");
		expect(head()).toBe(git(install, "rev-parse", "v0.2.0^{commit}").trim());
		expect(existsSync(markerFile())).toBe(false);
	});

	it("runs the go-back block alone: the exit code is 0, the up ran and the code is old", async () => {
		setup();
		git(install, "fetch", "--quiet", "origin", "refs/tags/v0.2.0:refs/tags/v0.2.0");
		git(install, "reset", "--hard", "v0.2.0");
		const oldSha = git(install, "rev-parse", "v0.1.0^{commit}").trim();
		writeFileSync(markerFile(), `${oldSha}\nv0.2.0\n`);
		const result = await update(["v0.2.0", "--yes"]);
		expect(result.code).toBe(1);
		expect(runPrintedBlock(result.output, "to go back:")).toBe(0);
		expect(existsSync(join(state, "docker-args"))).toBe(true);
		expect(dockerArgs()).toContain("compose up -d --build --wait --wait-timeout 180\n");
		expect(head()).toBe(oldSha);
		expect(existsSync(markerFile())).toBe(false);
	});

	it("says so when the marker cannot be read, and prints only its path and the hint", async () => {
		setup();
		// A well-formed sha the repository does not know: the way out cannot be printed by the
		// real state. The marker stays: the state is unknown.
		writeFileSync(markerFile(), `${"0".repeat(40)}\nv0.2.0\n`);
		const result = await update(["v0.2.0", "--yes"]);
		expect(result.code).toBe(1);
		expect(result.output).toContain("cannot be read");
		expect(result.output).toContain(markerFile());
		expect(result.output).toContain("git status");
		expect(result.output).not.toContain("to finish");
		expect(existsSync(markerFile())).toBe(true);
		noDocker();
	});

	it("says it is not a git repository, outside one", async () => {
		setup();
		const outside = join(dir, "outside");
		mkdirSync(join(outside, "scripts"), { recursive: true });
		copyFileSync(join(repo, "scripts", "update.sh"), join(outside, "scripts", "update.sh"));
		copyFileSync(
			join(repo, "scripts", "check-update.sh"),
			join(outside, "scripts", "check-update.sh"),
		);
		copyFileSync(join(repo, "scripts", "snapshot.sh"), join(outside, "scripts", "snapshot.sh"));
		const before = head();
		const result = await update(["v0.3.0", "--yes"], { at: outside });
		expect(result.code).toBe(1);
		expect(result.output).toContain("not a git repository");
		expect(head()).toBe(before);
		noDocker();
		expect(existsSync(join(outside, ".git"))).toBe(false);
	});

	it("starts the way back after the merge ended, when a signal reaches it during the merge", async () => {
		setup();
		// The merge waits for a file to appear: the test decides when it ends. A signal during
		// the merge only records: the way back starts after the merge ended, never in the
		// middle of it — the broken code would have raced the merge. The loop has a limit in
		// time — thirty seconds — so it ends by itself even if the test never releases the
		// merge: no job is left running, and the merge never runs late.
		writeTool(
			"git",
			`#!/usr/bin/env bash
if [ "\${1:-}" = merge ]; then
	printf 'started\\n' >>"$FULLRAG_TEST_STATE/merge-started"
	i=0
	while [ ! -e "$FULLRAG_TEST_STATE/merge-release" ] && [ "$i" -lt 300 ]; do
		sleep 0.1
		i=$((i + 1))
	done
	if [ ! -e "$FULLRAG_TEST_STATE/merge-release" ]; then exit 1; fi
fi
exec "${realGit()}" "$@"
`,
		);
		const before = head();
		const running = runUpdate(["v0.3.0", "--yes"]);
		try {
			await waitUntil(() => existsSync(join(state, "merge-started")), "the merge to start");
			running.child.kill("SIGINT");
			let exited = false;
			running.done.then(() => {
				exited = true;
			});
			await new Promise((resolveSleep) => setTimeout(resolveSleep, 700));
			expect(exited).toBe(false);
			// The merge ends well; now the way back starts.
			writeFileSync(join(state, "merge-release"), "");
			const result = await running.done;
			expect(result.code).toBe(130);
			expect(result.output).toContain("the update was interrupted");
			expect(result.output).toContain("The previous version is back.");
			expect(head()).toBe(before);
			// The build never began: the merge ended first, then the way back.
			expect(dockerArgs()).not.toContain("compose build");
			expect(existsSync(markerFile())).toBe(false);
		} finally {
			// The test ends what it started: the merge is released — the fake git never runs
			// past its limit — and the update is ended if it still runs.
			writeFileSync(join(state, "merge-release"), "");
			try {
				running.child.kill("SIGKILL");
			} catch {
				// the child already ended
			}
		}
	});

	it("merges with --no-overwrite-ignore, so an ignored file is not overwritten", async () => {
		setup();
		// A fourth release tracks the file the installation ignores and has its own version of.
		writeFileSync(join(upstream, "local-note.txt"), "theirs\n");
		git(upstream, "add", "local-note.txt");
		git(upstream, "commit", "-m", "track the local note");
		git(upstream, "tag", "-a", "v0.4.0", "-m", "Fourth release");
		git(upstream, "push", "--quiet", "origin", "HEAD", "v0.4.0");
		writeFileSync(join(install, ".gitignore"), "local-note.txt\n");
		writeFileSync(join(install, "local-note.txt"), "mine\n");
		// The git args, logged: the merge carries --no-overwrite-ignore.
		const gitLog = join(dir, "git-args");
		writeTool(
			"git",
			`#!/usr/bin/env bash
printf '%s\\n' "$*" >>"${gitLog}"
exec "${realGit()}" "$@"
`,
		);
		const before = head();
		const result = await update(["v0.4.0", "--yes"]);
		expect(result.code).toBe(1);
		expect(result.output).toContain("the merge to v0.4.0 failed; nothing was changed");
		expect(readFileSync(join(install, "local-note.txt"), "utf8")).toBe("mine\n");
		expect(head()).toBe(before);
		expect(readFileSync(gitLog, "utf8")).toContain("merge --ff-only --no-overwrite-ignore v0.4.0");
	});

	it("removes the marker and the second name when the merge was refused cleanly", async () => {
		setup();
		// A fourth release tracks the file the installation ignores and has its own version
		// of: git refuses the merge before it touches anything — a clean refusal, the tree
		// stays clean, "nothing was changed" is true.
		writeFileSync(join(upstream, "local-note.txt"), "theirs\n");
		git(upstream, "add", "local-note.txt");
		git(upstream, "commit", "-m", "track the local note");
		git(upstream, "tag", "-a", "v0.4.0", "-m", "Fourth release");
		git(upstream, "push", "--quiet", "origin", "HEAD", "v0.4.0");
		writeFileSync(join(install, ".gitignore"), "local-note.txt\n");
		writeFileSync(join(install, "local-note.txt"), "mine\n");
		const before = head();
		const first = await update(["v0.4.0", "--yes"]);
		expect(first.code).toBe(1);
		expect(first.output).toContain("nothing was changed");
		// The swap never began: the marker and the second name go away before the message —
		// the next run must not report an unfinished update.
		expect(existsSync(markerFile())).toBe(false);
		expect(dockerArgs()).toContain("rmi fullrag-rag-api:before-update");
		// The second run finds no marker: the merge is refused again, cleanly.
		const second = await update(["v0.4.0", "--yes"]);
		expect(second.code).toBe(1);
		expect(second.output).not.toContain("did not finish");
		expect(second.output).toContain("nothing was changed");
		expect(existsSync(markerFile())).toBe(false);
		expect(head()).toBe(before);
	});

	it("refuses the second of two updates started together", async () => {
		setup();
		writeFileSync(join(state, "slow-build"), "");
		// Both started at once: the first takes the lock and holds it through the build; the
		// second is refused while the first runs.
		const first = runUpdate(["v0.3.0", "--yes"]);
		const second = runUpdate(["v0.3.0", "--yes"]);
		const results = await Promise.all([first.done, second.done]);
		expect(results.map((result) => result.code).sort()).toEqual([0, 1]);
		const ok = results.find((result) => result.code === 0);
		const refused = results.find((result) => result.code === 1);
		expect(ok?.output).toContain("Updated to v0.3.0.");
		expect(refused?.output).toContain("another update is");
		noLock();
	});

	it("updates a detached HEAD, and leaves it detached", async () => {
		setup();
		git(install, "checkout", "--quiet", "v0.1.0");
		const result = await update(["v0.3.0", "--yes"]);
		expect(result.code).toBe(0);
		expect(result.output).toContain("Updated to v0.3.0.");
		expect(head()).toBe(git(install, "rev-parse", "v0.3.0^{commit}").trim());
		// Still detached: the merge moved HEAD, not a branch.
		const branch = spawnSync("git", ["symbolic-ref", "-q", "--short", "HEAD"], {
			cwd: install,
			encoding: "utf8",
		});
		expect(branch.status).toBe(1);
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

	it("keeps going back through a second Ctrl+C, in a real terminal", async () => {
		setup();
		// The fake up sleeps in a program that resets the signals it was given ignored, as
		// docker compose does: a Ctrl+C that reaches it cancels it with 130. The first Ctrl+C
		// cancels the up; the way back must survive a second one — its commands run where the
		// terminal's signals do not reach.
		writeFileSync(join(state, "python-sleep"), "");
		writeFileSync(join(state, "up-marker"), "");
		const before = head();
		const result = await runPty({
			argv: ["/bin/bash", join(install, "scripts", "update.sh"), "v0.3.0", "--yes"],
			env: ptyEnv(),
			cwd: install,
			steps: [
				{ expect: "FAKE-UP-STARTED", send: "\x03" },
				// The wait: the way back's up is well under way when the second Ctrl+C
				// arrives — its output goes to the log, so the terminal cannot see it start.
				{ expect: "Going back to the previous version", send: "\x03", delay: 1 },
			],
		});
		expect(result.code).toBe(130);
		expect(result.output).toContain("the update was interrupted");
		expect(result.output).toContain("Going back to the previous version");
		expect(result.output).toContain("The previous version is back.");
		expect(head()).toBe(before);
		// The way back: the code back first, then the service — the sha every docker call
		// saw; the service up without a build, through the second Ctrl+C: the name put back
		// through the old image's second name.
		const lines = dockerLines();
		const ups = lines.filter((line) => line.includes("compose up"));
		expect(ups).toHaveLength(2);
		expect(ups[1]?.startsWith(before)).toBe(true);
		const tagLines = lines.filter((line) => line.includes(" tag "));
		expect(tagLines[1]).toBe(`${before} tag fullrag-rag-api:before-update fullrag-rag-api`);
		expect(dockerArgs()).not.toContain("compose up -d --build");
	});

	it("leaves at the question when Ctrl+C arrives, in a real terminal", async () => {
		setup();
		const before = head();
		const result = await runPty({
			argv: ["/bin/bash", join(install, "scripts", "update.sh"), "v0.3.0"],
			env: ptyEnv(),
			cwd: install,
			steps: [{ expect: "[y/N] ", send: "\x03" }],
		});
		expect(result.code).toBe(130);
		// Before the merge, a signal just leaves: no way back, nothing changed.
		expect(result.output).not.toContain("Going back");
		expect(head()).toBe(before);
		expect(existsSync(join(state, "docker-args"))).toBe(false);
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
			const child = track(
				spawn("/bin/bash", [join(fake, "scripts", "fullrag"), ...args], {
					cwd: fake,
					env: {
						PATH: `${join(fake, "bin")}:${process.env.PATH ?? ""}`,
						HOME: dir,
						UPDATE_LOG: join(dir, "update-args"),
						DOCKER_LOG: join(dir, "docker-log"),
						...env,
					},
					stdio: ["pipe", "pipe", "pipe"],
				}),
			);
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
			const child = track(
				spawn("/bin/bash", ["-c", `. "${at}/scripts/check-update.sh"; ${code}`], {
					cwd: at,
					env: {
						PATH: `${bin}:${process.env.PATH ?? ""}`,
						HOME: dir,
						FULLRAG_TEST_STATE: state,
						...env,
					},
					stdio: ["pipe", "pipe", "pipe"],
				}),
			);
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

	it.each([
		["UPDATE_CHECK=false", false],
		["UPDATE_CHECK=FALSE", false],
		["UPDATE_CHECK=False", false],
		["UPDATE_CHECK=0", false],
		["UPDATE_CHECK=no", false],
		["UPDATE_CHECK=NO", false],
		["UPDATE_CHECK=off", false],
		["UPDATE_CHECK=OFF", false],
		['UPDATE_CHECK="false"', false],
		["UPDATE_CHECK='false'", false],
		['UPDATE_CHECK="OFF"', false],
		["UPDATE_CHECK=false # turn the check off", false],
		["UPDATE_CHECK=off # even with a comment", false],
		['UPDATE_CHECK="false" # no checks', false],
		["UPDATE_CHECK='false' # no checks", false],
		["UPDATE_CHECK = false", false],
		["UPDATE_CHECK= false", false],
		["UPDATE_CHECK=false ", false],
		["UPDATE_CHECK=false\r", false],
		["export UPDATE_CHECK=false", false],
		["export UPDATE_CHECK=true", true],
		["UPDATE_CHECK=true", true],
		["UPDATE_CHECK=1", true],
		["UPDATE_CHECK=yes", true],
		["UPDATE_CHECK=on", true],
		["UPDATE_CHECK=TRUE", true],
		["UPDATE_CHECK=0no", true],
	])("reads the line %j as %s", async (line, enabled) => {
		const at = checkSetup("https://github.com/wpdas/full-rag");
		writeFileSync(join(at, ".env"), `${line}\n`);
		const result = await runCheck(at, "update_check_enabled && printf on || printf off");
		expect(result.code).toBe(0);
		expect(result.output.trim()).toBe(enabled ? "on" : "off");
	});

	it("reads the setting even when .env holds a byte that is not UTF-8", async () => {
		const at = checkSetup("https://github.com/wpdas/full-rag");
		// A byte that is not UTF-8 — a "é" cut in half, as an editor or a paste can leave it.
		// The tools that read .env run with LC_ALL=C, byte by byte: the bad byte does not stop
		// them, and the setting is read. The locale is the one a machine with one runs in.
		writeFileSync(
			join(at, ".env"),
			Buffer.concat([
				Buffer.from("# a note with a broken byte: caf\xe9\n", "latin1"),
				Buffer.from("UPDATE_CHECK=false\n"),
			]),
		);
		const result = await runCheck(at, "update_check_enabled && printf on || printf off", {
			LANG: "en_US.UTF-8",
		});
		expect(result.code).toBe(0);
		expect(result.output.trim()).toBe("off");
	});

	it("keeps the known tag when the check fails: offline, the update it knows still shows", async () => {
		const at = checkSetup("https://github.com/wpdas/full-rag");
		writeFileSync(join(state, "latest-fails"), "");
		// The clock is fixed: the cache knows v0.5.0 from two days ago.
		writeTool("date", "#!/usr/bin/env bash\nprintf '%s\\n' 1700000000\n");
		writeFileSync(cacheFile(at), `${1_700_000_000 - 2 * 86_400}\nv0.5.0\n`);
		const result = await runCheck(at, "check_for_update");
		expect(result.code).toBe(0);
		expect(curlCalls()).toHaveLength(1);
		// The attempt happened and failed: the time is the new attempt's, and the tag is
		// still the one the cache knew — a failed check renews only the time.
		const cache = readFileSync(cacheFile(at), "utf8").split("\n");
		expect(cache[0]).toBe("1700000000");
		expect(cache[1]).toBe("v0.5.0");
	});

	it("leaves the tag empty when the check fails and nothing was known", async () => {
		const at = checkSetup("https://github.com/wpdas/full-rag");
		writeFileSync(join(state, "latest-fails"), "");
		writeTool("date", "#!/usr/bin/env bash\nprintf '%s\\n' 1700000000\n");
		// An attempt of two days ago, with no tag.
		writeFileSync(cacheFile(at), `${1_700_000_000 - 2 * 86_400}\n\n`);
		const result = await runCheck(at, "check_for_update");
		expect(result.code).toBe(0);
		expect(curlCalls()).toHaveLength(1);
		const cache = readFileSync(cacheFile(at), "utf8").split("\n");
		expect(cache[0]).toBe("1700000000");
		expect(cache[1]).toBe("");
	});

	it("makes one request between two checks started together", async () => {
		const at = checkSetup("https://github.com/wpdas/full-rag");
		writeFileSync(join(state, "latest-redirect"), "https://github.com/x/y/releases/tag/v0.5.0\n");
		// The slow curl: it hangs, so the second check meets the first one's lock.
		writeTool(
			"curl",
			`#!/usr/bin/env bash\nprintf '%s\\n' "$*" >>"$FULLRAG_TEST_STATE/curl-args"\nsleep 2\ncat "$FULLRAG_TEST_STATE/latest-redirect"\n`,
		);
		const results = await Promise.all([
			runCheck(at, "check_for_update"),
			runCheck(at, "check_for_update"),
		]);
		expect(results.every((result) => result.code === 0)).toBe(true);
		// The lock let one of them make the request, and only one.
		expect(curlCalls()).toHaveLength(1);
		expect(readFileSync(cacheFile(at), "utf8").split("\n")[1]).toBe("v0.5.0");
	});

	it("makes no request while another check holds the lock", async () => {
		const at = checkSetup("https://github.com/wpdas/full-rag");
		writeFileSync(join(state, "latest-redirect"), "https://github.com/x/y/releases/tag/v0.5.0\n");
		// The lock of another check, young: it is not taken over, and no request is made.
		const lock = `${cacheFile(at)}-check.lock`;
		mkdirSync(lock);
		const result = await runCheck(at, "check_for_update");
		expect(result.code).toBe(0);
		expect(curlCalls()).toHaveLength(0);
		// The lock is untouched: it is not stale.
		expect(existsSync(lock)).toBe(true);
	});

	it("takes the check lock over when it is older than a minute", async () => {
		const at = checkSetup("https://github.com/wpdas/full-rag");
		writeFileSync(join(state, "latest-redirect"), "https://github.com/x/y/releases/tag/v0.5.0\n");
		const lock = `${cacheFile(at)}-check.lock`;
		mkdirSync(lock);
		touchOld(lock, 120);
		const result = await runCheck(at, "check_for_update");
		expect(result.code).toBe(0);
		expect(curlCalls()).toHaveLength(1);
		// The check ran, and the lock went away with it.
		expect(existsSync(lock)).toBe(false);
		expect(readFileSync(cacheFile(at), "utf8").split("\n")[1]).toBe("v0.5.0");
	});

	it("takes the check lock over when it is dated in the future", async () => {
		const at = checkSetup("https://github.com/wpdas/full-rag");
		writeFileSync(join(state, "latest-redirect"), "https://github.com/x/y/releases/tag/v0.5.0\n");
		// The lock is dated two minutes in the future — its age would be negative: a clock
		// that went back, or a hand-made lock. It counts as stale, and the check takes it
		// over, instead of waiting for a lock that cannot be young.
		const lock = `${cacheFile(at)}-check.lock`;
		mkdirSync(lock);
		touchOld(lock, -120);
		const result = await runCheck(at, "check_for_update");
		expect(result.code).toBe(0);
		expect(curlCalls()).toHaveLength(1);
		// The check ran, and the lock went away with it.
		expect(existsSync(lock)).toBe(false);
		expect(readFileSync(cacheFile(at), "utf8").split("\n")[1]).toBe("v0.5.0");
	});

	it("makes no request when the stale lock cannot be taken over", async () => {
		const at = checkSetup("https://github.com/wpdas/full-rag");
		writeFileSync(join(state, "latest-redirect"), "https://github.com/x/y/releases/tag/v0.5.0\n");
		// The lock is stale — older than a minute. The move that takes it over fails: another
		// process won it first, and only one can win. The check makes no request, and the
		// lock is left as it is — the check did not remove it.
		const lock = `${cacheFile(at)}-check.lock`;
		mkdirSync(lock);
		touchOld(lock, 120);
		writeTool(
			"mv",
			[
				"#!/usr/bin/env bash",
				// The takeover fails: another process won the lock. Every other move — the
				// write of the cache — works, as the real mv does.
				`mv_real="${realTool("mv")}"`,
				`case "$*" in *takeover*) exit 1 ;; esac`,
				`exec "$mv_real" "$@"`,
				"",
			].join("\n"),
		);
		const result = await runCheck(at, "check_for_update");
		expect(result.code).toBe(0);
		expect(curlCalls()).toHaveLength(0);
		expect(existsSync(lock)).toBe(true);
	});

	it("does not ask twice when another check finished after this one read the cache", async () => {
		const at = checkSetup("https://github.com/wpdas/full-rag");
		writeFileSync(join(state, "latest-redirect"), "https://github.com/x/y/releases/tag/v0.5.0\n");
		// The cache holds an attempt of two days ago.
		const now = Math.floor(Date.now() / 1000);
		writeFileSync(cacheFile(at), `${now - 2 * 86_400}\nv0.4.0\n`);
		// The fake sed delays every read of the cache's first line: while this check waits
		// inside the read, the test — standing for the session that holds the lock — finishes
		// its check and writes the cache, as check_for_update writes it: the time and the tag
		// it found. The fake answers what the real sed answers: the file's content.
		const sed = realTool("sed");
		writeTool(
			"sed",
			[
				"#!/usr/bin/env bash",
				`sed_real="${sed}"`,
				`if [ "\${1:-}" = "-n" ] && [ "\${2:-}" = "1p" ]; then`,
				`	"$sed_real" "$@"`,
				`	touch "$FULLRAG_TEST_STATE/sed-read-done"`,
				"	sleep 2",
				"	exit 0",
				"fi",
				`exec "$sed_real" "$@"`,
				"",
			].join("\n"),
		);
		// The check reads the cache — the old time — and waits inside the read.
		const running = runCheck(at, "check_for_update");
		// What the other session writes when it finishes: the time of its attempt and the tag it
		// found. A second later than this check's first look at the clock, on purpose: against
		// that old time the attempt would look like the future, and count as never.
		await waitUntil(() => existsSync(join(state, "sed-read-done")), "the check to read the cache");
		await new Promise((resolve) => setTimeout(resolve, 1100));
		writeFileSync(cacheFile(at), `${Math.floor(Date.now() / 1000)}\nv0.5.0\n`);
		const result = await running;
		expect(result.code).toBe(0);
		// The time read again, with the lock held, is the other check's — recent: this one
		// makes no request. Without the second read, the old time read first would ask
		// again, the same day.
		expect(curlCalls()).toHaveLength(0);
		expect(existsSync(`${cacheFile(at)}-check.lock`)).toBe(false);
	});

	it("makes no request when the cache cannot be written", async () => {
		const at = checkSetup("https://github.com/wpdas/full-rag");
		writeFileSync(join(state, "latest-redirect"), "https://github.com/x/y/releases/tag/v0.5.0\n");
		// The cache cannot be written: the move of the atomic write fails, as on a full or a
		// read-only filesystem — and whatever runs the test: file permissions would not do,
		// a root ignores them. Without the record of the attempt, no request is made.
		writeTool("mv", "#!/usr/bin/env bash\nexit 1\n");
		const result = await runCheck(at, "check_for_update");
		expect(result.code).toBe(0);
		expect(curlCalls()).toHaveLength(0);
		// Nothing of the failed attempt is left behind: no lock, no temp file.
		expect(existsSync(`${cacheFile(at)}-check.lock`)).toBe(false);
		const leftover = readdirSync(join(at, ".git")).filter((name) =>
			name.startsWith("fullrag-update.tmp"),
		);
		expect(leftover).toEqual([]);
	});

	it("checks when the cached time is in the future: a clock that went back must not stop it", async () => {
		const at = checkSetup("https://github.com/wpdas/full-rag");
		writeFileSync(join(state, "latest-redirect"), "https://github.com/x/y/releases/tag/v0.5.0\n");
		writeTool("date", "#!/usr/bin/env bash\nprintf '%s\\n' 1700000000\n");
		// The cache says the last attempt was in the future: it counts as never.
		writeFileSync(cacheFile(at), "1700003600\nv0.5.0\n");
		const result = await runCheck(at, "check_for_update");
		expect(result.code).toBe(0);
		expect(curlCalls()).toHaveLength(1);
		expect(readFileSync(cacheFile(at), "utf8").split("\n")[0]).toBe("1700000000");
	});

	it("reads a cached time like 0899 as decimal, not octal", async () => {
		const at = checkSetup("https://github.com/wpdas/full-rag");
		writeFileSync(join(state, "latest-redirect"), "https://github.com/x/y/releases/tag/v0.5.0\n");
		writeTool("date", "#!/usr/bin/env bash\nprintf '%s\\n' 1700000000\n");
		// 0899 is not a valid octal number: read as decimal it is an old time, and the check
		// runs; read as octal it would be an arithmetic error — and the check prints nothing
		// when it runs, so any output is the error.
		writeFileSync(cacheFile(at), "0899\nv0.5.0\n");
		const result = await runCheck(at, "check_for_update");
		expect(result.code).toBe(0);
		expect(result.output).toBe("");
		expect(curlCalls()).toHaveLength(1);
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
		// no token, nothing about the installation — no version, no host, no query. --disable
		// comes first: a ~/.curlrc could break the check or send credentials with it.
		const calls = curlCalls();
		expect(calls).toHaveLength(1);
		expect(calls[0]).toBe(
			"--disable --silent --head --max-time 5 --output /dev/null --write-out %{redirect_url} https://github.com/wpdas/full-rag/releases/latest",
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
		const child = track(
			spawn(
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
			),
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

	function runRound(
		fake: string,
		args: string[],
		env: Record<string, string> = {},
	): Promise<RunResult> {
		return new Promise((resolveRun, rejectRun) => {
			const child = track(
				spawn("/bin/bash", [join(fake, "scripts", "fullrag"), ...args], {
					cwd: fake,
					env: {
						PATH: `${join(fake, "bin")}:${process.env.PATH ?? ""}`,
						HOME: dir,
						DOCKER_LOG: join(fake, "docker-log"),
						CURL_LOG: join(fake, "curl-log"),
						FULLRAG_SESSION: "1",
						...env,
					},
					stdio: ["pipe", "pipe", "pipe"],
				}),
			);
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

	it("hides the cached item with UPDATE_CHECK=false in .env, and the rest still works", async () => {
		// The check is off: the round does not read the cache at all — the item the cache
		// holds is hidden, too.
		const fake = roundFake("v0.5.0", "round-off-env-file");
		writeFileSync(join(fake, ".env"), "UPDATE_CHECK=false\n");
		const result = await runRound(fake, []);
		expect(result.code).toBe(0);
		// The round ran the program — the service check and the menu round happened —
		// without the Update item.
		expect(roundDocker(fake)).toContain("node dist/cli/main.js");
		expect(roundDocker(fake)).not.toContain("FULLRAG_UPDATE");
		expect(roundCurl(fake)).toBeUndefined();
	});

	it("hides the cached item with UPDATE_CHECK=false in the environment, too", async () => {
		const fake = roundFake("v0.5.0", "round-off-env");
		const result = await runRound(fake, [], { UPDATE_CHECK: "false" });
		expect(result.code).toBe(0);
		expect(roundDocker(fake)).toContain("node dist/cli/main.js");
		expect(roundDocker(fake)).not.toContain("FULLRAG_UPDATE");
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
