import { spawn, spawnSync } from "node:child_process";
import { join, resolve } from "node:path";

/** The repository, for the tests that run the real program or scripts. */
export const repo = resolve(__dirname, "..", "..");

/** The pseudo-terminal helper needs python3; without it those tests are skipped. */
export const hasPython = spawnSync("python3", ["-I", "-c", "import pty"]).status === 0;

export interface Step {
	/** Text to wait for, after what the step before waited for. */
	expect: string;
	send: string;
	/** Seconds to wait before sending; 0.25 by default. */
	delay?: number;
	/** A file the test creates when it is ready: the step waits for it before sending, so the
	 * input goes when the test's checks are done, not after a fixed delay. */
	wait_file?: string;
}

export interface PtyResult {
	output: string;
	code: number;
	/** The terminal as `stty -a` shows it after the command left. */
	stty: string;
	/** Everything the terminal showed, the `EXIT:` marker included, for ordering checks. */
	raw: string;
}

export const keys = {
	up: "\x1b[A",
	down: "\x1b[B",
	enter: "\r",
	escape: "\x1b",
	ctrlC: "\x03",
	ctrlD: "\x04",
};

export function runPty(options: {
	argv: string[];
	env: Record<string, string>;
	cwd?: string;
	cols?: number;
	rows?: number;
	steps?: Step[];
}): Promise<PtyResult> {
	return new Promise((resolveRun, rejectRun) => {
		const child = spawn("python3", ["-I", "-B", join(repo, "test", "helpers", "pty_run.py")]);
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk) => (stdout += String(chunk)));
		child.stderr.on("data", (chunk) => (stderr += String(chunk)));
		child.on("error", rejectRun);
		child.on("close", () => {
			try {
				const result = JSON.parse(stdout) as { output: string; failed: string | null };
				if (result.failed !== null) {
					rejectRun(
						new Error(
							`the terminal never showed ${JSON.stringify(result.failed)}: ${JSON.stringify(result.output)}`,
						),
					);
					return;
				}
				const [before = "", after = ""] = result.output.split(/\r?\nEXIT:/);
				resolveRun({
					output: before,
					code: Number.parseInt(after, 10),
					stty: after,
					raw: result.output,
				});
			} catch {
				rejectRun(new Error(`pty helper failed: ${stderr}${stdout}`));
			}
		});
		child.stdin.end(JSON.stringify({ cwd: repo, ...options }));
	});
}

/** Canonical mode and echo are on: the terminal was left usable. */
export function terminalRestored(stty: string): boolean {
	return /(^|\s)icanon(\s|$)/m.test(stty) && /(^|\s)echo(\s|$)/m.test(stty);
}
