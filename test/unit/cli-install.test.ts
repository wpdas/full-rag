import { spawn } from "node:child_process";
import {
	mkdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// The installer tests use a temporary BIN_DIR, so they never touch the real ~/.local/bin.
const repo = realpathSync(resolve(__dirname, "..", ".."));
const installer = join(repo, "scripts", "install-cli.sh");
const expectedSource = join(repo, "scripts", "fullrag");

let state: string;
let binDir: string;

beforeEach(() => {
	state = join(tmpdir(), `fullrag-install-${Date.now()}-${Math.floor(Math.random() * 1e6)}`);
	binDir = join(state, "bin");
	mkdirSync(state, { recursive: true });
});

afterEach(() => {
	rmSync(state, { recursive: true, force: true });
});

interface RunResult {
	code: number;
	stdout: string;
	stderr: string;
}

/** Runs the installer with bash and the temporary BIN_DIR. */
function runInstaller(
	args: string[],
	path?: string,
	options: { cwd?: string; script?: string } = {},
): Promise<RunResult> {
	const env: NodeJS.ProcessEnv = {
		...process.env,
		BIN_DIR: binDir,
		PATH: path ?? "/usr/bin:/bin",
	};
	return new Promise((resolveRun, rejectRun) => {
		const child = spawn("/bin/bash", [options.script ?? installer, ...args], {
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
		child.stdin.end();
	});
}

const target = () => join(binDir, "fullrag");

describe("make install-cli", () => {
	it("links the launcher into BIN_DIR", async () => {
		const result = await runInstaller(["install"]);
		expect(result.code).toBe(0);
		expect(readlinkSync(target())).toBe(expectedSource);
	});

	it("is safe to repeat", async () => {
		await runInstaller(["install"]);
		const second = await runInstaller(["install"]);
		expect(second.code).toBe(0);
		expect(second.stdout).toContain("Already installed");
		expect(readlinkSync(target())).toBe(expectedSource);
	});

	it("prints the line to add to PATH when the folder is not in it", async () => {
		// A PATH that does not hold BIN_DIR.
		const result = await runInstaller(["install"], "/usr/bin:/bin");
		expect(result.code).toBe(0);
		expect(result.stdout).toContain(`export PATH="${binDir}:$PATH"`);
	});

	it("says nothing about PATH when the folder is already in it", async () => {
		const result = await runInstaller(["install"], `${binDir}:/usr/bin:/bin`);
		expect(result.code).toBe(0);
		expect(result.stdout).not.toContain("Add this to your PATH");
	});

	it("refuses to replace a file that is not our link", async () => {
		mkdirSync(binDir, { recursive: true });
		writeFileSync(target(), "not a link");
		const result = await runInstaller(["install"]);
		expect(result.code).toBe(1);
		expect(result.stderr).toContain("Refusing to replace");
		// The file is untouched.
		expect(readFileSync(target(), "utf8")).toBe("not a link");
	});

	it("refuses to replace a link that points elsewhere", async () => {
		mkdirSync(binDir, { recursive: true });
		symlinkSync("/bin/ls", target());
		const result = await runInstaller(["install"]);
		expect(result.code).toBe(1);
		expect(result.stderr).toContain("Refusing to replace");
		expect(readlinkSync(target())).toBe("/bin/ls");
	});

	it("replaces a link to the fullrag of another folder, saying so", async () => {
		mkdirSync(binDir, { recursive: true });
		// A moved repository: the link points to the launcher of another folder.
		const otherLauncher = join(state, "elsewhere", "scripts", "fullrag");
		mkdirSync(join(state, "elsewhere", "scripts"), { recursive: true });
		symlinkSync(otherLauncher, target());
		const result = await runInstaller(["install"]);
		expect(result.code).toBe(0);
		expect(result.stdout).toContain("Replacing");
		expect(readlinkSync(target())).toBe(expectedSource);
	});

	it("works from any folder, with a relative path of its own", async () => {
		// The script resolves its folder before any `cd`: run with a relative $0, from the
		// scripts folder itself, so a folder computed after the `cd` would be the wrong one.
		const result = await runInstaller(["install"], undefined, {
			cwd: join(repo, "scripts"),
			script: "./install-cli.sh",
		});
		expect(result.code).toBe(0);
		expect(readlinkSync(target())).toBe(expectedSource);
	});
});

describe("make uninstall-cli", () => {
	it("removes only its own link", async () => {
		await runInstaller(["install"]);
		const result = await runInstaller(["uninstall"]);
		expect(result.code).toBe(0);
		expect(result.stdout).toContain("Removed");
		expect(() => readlinkSync(target())).toThrow();
	});

	it("is safe to repeat", async () => {
		await runInstaller(["install"]);
		await runInstaller(["uninstall"]);
		const second = await runInstaller(["uninstall"]);
		expect(second.code).toBe(0);
		expect(second.stdout).toContain("Nothing to remove");
	});

	it("refuses to remove a file that is not our link", async () => {
		mkdirSync(binDir, { recursive: true });
		writeFileSync(target(), "not a link");
		const result = await runInstaller(["uninstall"]);
		expect(result.code).toBe(1);
		expect(result.stderr).toContain("Refusing to remove");
	});
});
