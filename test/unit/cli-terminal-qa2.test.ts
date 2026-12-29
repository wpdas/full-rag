import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KeyStore } from "../../src/services/key-store.js";
import { hasPython, keys, runPty, type Step, terminalRestored } from "../helpers/pty.js";

// Every test here starts real processes: 5 s is not enough under load.
vi.setConfig({ testTimeout: 30_000 });

// Typed-ahead keys, the question that follows the access menu, narrow terminals and an early Ctrl+C.
let dir: string;
let env: Record<string, string>;

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "fullrag-tty2-"));
	env = {
		PATH: "/usr/bin:/bin",
		HOME: dir,
		TERM: "xterm-256color",
		KEYS_FILE: join(dir, "keys.json"),
		FULLRAG_HANDOFF: join(dir, "handoff"),
	};
});

afterEach(async () => {
	await rm(dir, { recursive: true, force: true });
});

const run = (steps: Step[], options: { args?: string[]; cols?: number; preload?: string[] } = {}) =>
	runPty({
		argv: [
			process.execPath,
			...(options.preload ?? []),
			"--import",
			"tsx",
			"src/cli/main.ts",
			...(options.args ?? []),
		],
		env,
		steps,
		...(options.cols !== undefined && { cols: options.cols }),
	});

const stored = async () => (await new KeyStore(join(dir, "keys.json")).list()).map((k) => k.name);

describe.skipIf(!hasPython)("fullrag in a real terminal, round 2", () => {
	it("takes keys pasted in one write: move and choose", async () => {
		const result = await run([{ expect: "Quit", send: "j\r" }]);
		expect(result.code).toBe(0);
		expect(result.output).toContain("No keys");
		expect(terminalRestored(result.stty)).toBe(true);
	});

	it("ignores letters that mean nothing in the menu", async () => {
		const result = await run([{ expect: "Quit", send: "zx90\x1b[Cq" }]);
		expect(result.code).toBe(0);
		expect(await stored()).toEqual([]);
	});

	// The access menu reads keypresses: none of them may reach the next typed answer.
	it("takes the first name typed after the access menu, when the name is taken", async () => {
		await new KeyStore(join(dir, "keys.json")).create([
			{ name: "tenant-a-search", tenants: ["tenant-a"], access: "read" },
		]);
		const result = await run(
			[
				{ expect: "comma separated: ", send: "tenant-a\r" },
				{ expect: "Search only", send: "\x1b[B\r" },
				{ expect: "another base name: ", send: "other\r" },
			],
			{ args: ["keys", "create"] },
		);
		expect(result.output).not.toContain("Invalid name");
		expect(result.code).toBe(0);
		expect(await stored()).toEqual(["tenant-a-search", "other"]);
	});

	it("keeps every menu line within a terminal of 50 columns", async () => {
		const result = await run([{ expect: "Quit", send: "q" }], { cols: 50 });
		for (const line of result.output.split(/\r?\n/)) {
			// biome-ignore lint/suspicious/noControlCharactersInRegex: strips the ANSI codes.
			expect(line.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "").length).toBeLessThanOrEqual(50);
		}
	});

	it("shows the cursor again when Ctrl+C arrives before raw mode is on", async () => {
		const result = await run([{ expect: "Quit", send: keys.ctrlC }], {
			preload: ["--import", "./test/helpers/slow_raw.mjs"],
		});
		expect(result.code).toBe(130);
		expect(result.output.lastIndexOf("\x1b[?25h")).toBeGreaterThan(
			result.output.lastIndexOf("\x1b[?25l"),
		);
		expect(terminalRestored(result.stty)).toBe(true);
	});
});
