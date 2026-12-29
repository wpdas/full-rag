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
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/run.js";
import { cleanHarness, type Harness, harness, key } from "../helpers/cli-harness.js";

// QA of "Open the admin panel" (#19): the admin key never leaves where it is, and the edges the
// developer's tests do not reach. The launcher is a COPY in a temporary folder with a fake .env,
// so the real .env is never near it; docker, uname and the openers are fakes.

const repo = resolve(__dirname, "..", "..");
const SECRET = "fake-admin-key-0123456789-do-not-leak";

let h: Harness | undefined;
let root: string;
let bin: string;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "fullrag-admin-qa-"));
	bin = join(root, "bin");
	mkdirSync(bin);
	mkdirSync(join(root, "scripts"));
	for (const script of ["fullrag", "check-update.sh"]) {
		copyFileSync(join(repo, "scripts", script), join(root, "scripts", script));
	}
	writeFileSync(join(root, ".env"), `ENABLE_ADMIN=true\nADMIN_KEY=${SECRET}\n`);
	for (const path of [
		"/bin/bash",
		"/bin/sh",
		"/usr/bin/env",
		"/usr/bin/dirname",
		"/usr/bin/readlink",
		"/usr/bin/sed",
		"/usr/bin/tail",
		"/usr/bin/tr",
		"/bin/cat",
	]) {
		if (existsSync(path)) symlinkSync(path, join(bin, path.split("/").pop() as string));
	}
	writeTool(
		"docker",
		`printf '%s\\n' "$@" >>"$S/docker-args"
if [ "$1" = inspect ]; then printf true; exit 0; fi
if [ "$1" = port ]; then cat "$S/binding"; exit 0; fi
if [ "$2" = ps ]; then echo container; exit 0; fi
case "$*" in *" node "*) exit "$PROGRAM_EXIT" ;; esac
exit 0`,
	);
	writeTool("uname", `cat "$S/system"`);
	// A clipboard tool that records being used: the admin path must never copy anything.
	writeTool("pbcopy", `cat >"$S/clipboard"`);
	writeFileSync(join(root, "system"), "Darwin\n");
});

afterEach(async () => {
	rmSync(root, { recursive: true, force: true });
	if (h !== undefined) await cleanHarness(h);
	h = undefined;
});

function writeTool(name: string, body: string): void {
	writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`);
	chmodSync(join(bin, name), 0o755);
}

const opener = (name: string) => writeTool(name, `printf '%s\\n' "$*" >"$S/opened"`);
const opened = (): string | null =>
	existsSync(join(root, "opened")) ? readFileSync(join(root, "opened"), "utf8") : null;

async function waitForOpened(): Promise<void> {
	for (let i = 0; i < 200 && !opened(); i++) await new Promise((done) => setTimeout(done, 25));
}

/** One menu round of the copied launcher, traced with `bash -x`: every value the script expands
 * is on stderr, so a key it read — even without printing it — would show. */
function menuRound(exit: number, extra: Record<string, string> = {}) {
	const env: NodeJS.ProcessEnv = {
		PATH: bin,
		HOME: root,
		S: root,
		TERM: "xterm-256color",
		UPDATE_CHECK: "false",
		FULLRAG_SESSION: "1",
		PROGRAM_EXIT: String(exit),
		ADMIN_KEY: SECRET,
		...extra,
	};
	return new Promise<{ code: number; stdout: string; trace: string }>((done, fail) => {
		const child = spawn("/bin/bash", ["-x", join(root, "scripts", "fullrag")], {
			env,
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stdout = "";
		let trace = "";
		child.stdout.on("data", (chunk) => (stdout += String(chunk)));
		// Not `close` of stderr alone: the backgrounded opener holds no descriptor of ours.
		child.stderr.on("data", (chunk) => (trace += String(chunk)));
		child.on("error", fail);
		child.on("close", (code) => done({ code: code ?? -1, stdout, trace }));
	});
}

describe("the launcher never reads, prints, copies or passes the admin key", () => {
	const cases: Array<
		[name: string, system: string, tool: string | null, env: Record<string, string>]
	> = [
		["macOS", "Darwin", "open", {}],
		["Linux with a display", "Linux", "xdg-open", { DISPLAY: ":0" }],
		["over SSH", "Darwin", "open", { SSH_CONNECTION: "1.2.3.4 5 1.2.3.4 22" }],
		["without an opener", "Linux", null, {}],
	];
	it.each(cases)("%s", async (_name, system, tool, extra) => {
		writeFileSync(join(root, "system"), `${system}\n`);
		writeFileSync(join(root, "binding"), "192.168.1.10:3333\n");
		if (tool !== null) opener(tool);
		const result = await menuRound(20, extra);
		if (tool !== null && !("SSH_CONNECTION" in extra)) await waitForOpened();

		// The round did its work, so what follows is not checked against empty outputs.
		expect(result.code).toBe(0);
		expect(result.stdout).toContain("http://192.168.1.10:3333/admin");
		expect(result.trace).toContain("open_admin_url");
		const dockerArgs = readFileSync(join(root, "docker-args"), "utf8");
		expect(dockerArgs).toContain("FULLRAG_ADMIN_URLS=http://192.168.1.10:3333/admin");

		expect(result.stdout).not.toContain(SECRET);
		expect(result.trace).not.toContain(SECRET);
		expect(dockerArgs).not.toContain(SECRET);
		expect(dockerArgs).not.toContain("ADMIN_KEY");
		expect(existsSync(join(root, "clipboard"))).toBe(false);
		// The only file that holds the key is the .env it started in.
		for (const file of readdirSync(root, { withFileTypes: true })) {
			if (!file.isFile() || file.name === ".env") continue;
			expect(readFileSync(join(root, file.name), "utf8")).not.toContain(SECRET);
		}
		if (opened() !== null) expect(opened()).toBe("http://192.168.1.10:3333/admin\n");
	});
});

describe("edges of the opener", () => {
	beforeEach(() => writeFileSync(join(root, "binding"), "127.0.0.1:3333\n"));

	it("opens nothing with only SSH_TTY set", async () => {
		opener("open");
		const result = await menuRound(20, { SSH_TTY: "/dev/ttys001" });
		expect(result.stdout).toContain("http://localhost:3333/admin");
		expect(result.stdout).toContain("only on that machine");
		expect(opened()).toBe(null);
	});

	it("opens with xdg-open with only WAYLAND_DISPLAY set", async () => {
		writeFileSync(join(root, "system"), "Linux\n");
		opener("xdg-open");
		await menuRound(20, { WAYLAND_DISPLAY: "wayland-0" });
		await waitForOpened();
		expect(opened()).toBe("http://localhost:3333/admin\n");
	});

	it("still offers localhost on Linux with neither ip nor ifconfig", async () => {
		writeFileSync(join(root, "system"), "Linux\n");
		writeFileSync(join(root, "binding"), "0.0.0.0:3333\n");
		const result = await menuRound(20);
		expect(result.code).toBe(0);
		expect(result.stdout).toBe("http://localhost:3333/admin\n");
	});
});

describe("the program never shows the admin key", () => {
	const url = "http://192.168.1.5:3333/admin";
	const env = { FULLRAG_MENU: "1", ADMIN_KEY: SECRET, ENABLE_ADMIN: "true" };
	// "6" and Enter choose the admin item; what follows acts on the list of addresses.
	const item = [key.char("6"), key.enter];

	it.each([
		["choosing an address", [...item, key.enter], { FULLRAG_ADMIN_URLS: url }, 20, url],
		["leaving the list", [...item, key.escape], { FULLRAG_ADMIN_URLS: url }, 11, url],
		["no address", item, {}, 0, "publishes no address"],
		["panel off", item, { ENABLE_ADMIN: "false" }, 0, "panel is off"],
		[
			"an address that carries the key",
			item,
			{
				FULLRAG_ADMIN_URLS: `http://${SECRET}@localhost:3333/admin http://localhost:3333/admin?key=${SECRET}`,
			},
			0,
			"publishes no address",
		],
	])("%s", async (_name, keys, extra, code, shown) => {
		h = await harness({ interactive: true, tty: true, keys, env: { ...env, ...extra } });
		expect(await runCli([], h.deps)).toBe(code);
		expect(h.stdout()).toContain(shown);
		expect(h.stdout() + h.stderr()).not.toContain(SECRET);
	});
});

describe("edges of the menu item", () => {
	it("shows the whole warning beside the longest IPv4 address at 80 columns", async () => {
		const longest = "http://192.168.100.200:65535/admin";
		h = await harness({
			interactive: true,
			tty: true,
			keys: [key.char("6"), key.enter, key.escape],
			env: { FULLRAG_MENU: "1", ENABLE_ADMIN: "true", FULLRAG_ADMIN_URLS: longest },
		});
		await runCli([], h.deps);
		expect(h.stdout()).toContain(longest);
		expect(h.stdout()).toContain("plain HTTP: the admin key is not encrypted");
	});

	it("is still the item chosen when the Update one is above it", async () => {
		h = await harness({
			interactive: true,
			tty: true,
			keys: [key.char("7"), key.enter],
			env: { FULLRAG_MENU: "1", FULLRAG_UPDATE: "v9.9.9" },
		});
		expect(await runCli([], h.deps)).toBe(0);
		expect(h.stdout()).toContain("The admin panel is off");
	});
});
