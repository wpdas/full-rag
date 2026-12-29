import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KeyStore } from "../../src/services/key-store.js";
import { hasPython, keys, runPty, type Step, terminalRestored } from "../helpers/pty.js";

// Every test here starts real processes: 5 s is not enough under load.
vi.setConfig({ testTimeout: 30_000 });

// The program as a real process in a real pseudo-terminal: raw mode, keypresses and questions.
let dir: string;
let env: Record<string, string>;

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "fullrag-tty-"));
	env = {
		PATH: "/usr/bin:/bin",
		HOME: dir,
		TERM: "xterm-256color",
		KEYS_FILE: join(dir, "keys.json"),
		QDRANT_URL: "http://127.0.0.1:1",
	};
});

afterEach(async () => {
	await rm(dir, { recursive: true, force: true });
});

const program = [process.execPath, "--import", "tsx", "src/cli/main.ts"];

const run = (steps: Step[], options: { args?: string[]; cols?: number } = {}) =>
	runPty({
		argv: [...program, ...(options.args ?? [])],
		env,
		steps,
		...(options.cols !== undefined && { cols: options.cols }),
	});

const stored = async () => (await new KeyStore(join(dir, "keys.json")).list()).map((k) => k.name);

describe.skipIf(!hasPython)("fullrag in a real terminal", () => {
	it.each([
		["Esc", keys.escape, 0],
		["q", "q", 0],
		["Ctrl+C", keys.ctrlC, 130],
	])("leaves the menu with %s, cursor visible and terminal restored", async (_, send, code) => {
		const result = await run([{ expect: "Quit", send }]);
		expect(result.code).toBe(code);
		expect(result.output.lastIndexOf("\x1b[?25h")).toBeGreaterThan(
			result.output.lastIndexOf("\x1b[?25l"),
		);
		expect(terminalRestored(result.stty)).toBe(true);
		expect(result.output).not.toContain("at ");
	});

	it("wraps the arrows around: up from the first item is Quit", async () => {
		const result = await run([
			{ expect: "Quit", send: keys.up },
			{ expect: "❯ Quit", send: keys.enter },
		]);
		expect(result.code).toBe(0);
	});

	it("chooses an item with the arrows and Enter", async () => {
		const result = await run([
			{ expect: "Quit", send: keys.down },
			{ expect: "❯ List keys", send: keys.enter },
		]);
		expect(result.code).toBe(0);
		expect(result.output).toContain("No keys");
	});

	it("draws a colored block title in a wide terminal", async () => {
		const result = await run([{ expect: "Quit", send: "q" }]);
		expect(result.output).toContain("█");
		expect(result.output).toContain("\x1b[38;5;");
		env.COLORTERM = "truecolor";
		const truecolor = await run([{ expect: "Quit", send: "q" }]);
		// The gradient goes from the orange of the logo, at the top, to the teal.
		expect(truecolor.output).toContain("\x1b[38;2;255;122;89m");
	});

	it("uses no color with NO_COLOR", async () => {
		env.NO_COLOR = "1";
		const result = await run([{ expect: "Quit", send: "q" }]);
		expect(result.output).not.toContain("\x1b[38");
		expect(result.output).toContain("█");
	});

	it.each([
		[63, false],
		[64, true],
	])("with %i columns draws the block title: %s", async (cols, art) => {
		const result = await run([{ expect: "Quit", send: "q" }], { cols });
		expect(result.output.includes("█")).toBe(art);
		for (const line of result.output.split(/\r?\n/)) {
			// biome-ignore lint/suspicious/noControlCharactersInRegex: strips the ANSI codes.
			expect(line.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "").length).toBeLessThanOrEqual(cols);
		}
	});

	it("reads the questions after the menu left raw mode", async () => {
		env.FULLRAG_HANDOFF = join(dir, "handoff");
		const result = await run([
			{ expect: "Quit", send: keys.enter },
			// An invalid tenant typed at the question explains itself and asks again.
			{ expect: "comma separated: ", send: "Bad Tenant\r" },
			{ expect: "Invalid tenant id", send: "tenant-a\r" },
			// The access is the arrow menu: down to "Search only", then Enter.
			{ expect: "Search only", send: "\x1b[B\r" },
		]);
		expect(result.code).toBe(0);
		expect(await stored()).toEqual(["tenant-a-search"]);
		expect(await readFile(join(dir, "handoff"), "utf8")).toContain("frag_");
		expect(result.output).not.toContain("frag_");
		expect(terminalRestored(result.stty)).toBe(true);
	});

	it.each([
		["Ctrl+C", keys.ctrlC, 130],
		["Ctrl+D", keys.ctrlD, 1],
	])("creates nothing when a question is left with %s", async (_, send, code) => {
		env.FULLRAG_HANDOFF = join(dir, "handoff");
		const result = await run([
			{ expect: "Quit", send: keys.enter },
			{ expect: "comma separated: ", send },
		]);
		expect(result.code).toBe(code);
		expect(await stored()).toEqual([]);
		expect(terminalRestored(result.stty)).toBe(true);
	});

	it("picks a stored key to revoke, asks, and keeps it on the default answer", async () => {
		await new KeyStore(join(dir, "keys.json")).create([
			{ name: "app", tenants: ["tenant-a"], access: "write" },
		]);
		const result = await run([
			{ expect: "Quit", send: "4" },
			{ expect: "❯ Revoke a key", send: keys.enter },
			{ expect: "❯ app", send: keys.enter },
			{ expect: "[y/N]", send: "\r" },
		]);
		expect(result.code).toBe(0);
		expect(await stored()).toEqual(["app"]);
		expect(terminalRestored(result.stty)).toBe(true);
	});

	it("leaves the list of keys to pick with Esc, changing nothing", async () => {
		await new KeyStore(join(dir, "keys.json")).create([
			{ name: "app", tenants: ["tenant-a"], access: "write" },
		]);
		const result = await run([
			{ expect: "Quit", send: "3" },
			{ expect: "❯ Rotate a key", send: keys.enter },
			{ expect: "❯ app", send: keys.escape },
		]);
		expect(result.code).toBe(0);
		expect(await stored()).toEqual(["app"]);
		expect(terminalRestored(result.stty)).toBe(true);
	});
});
