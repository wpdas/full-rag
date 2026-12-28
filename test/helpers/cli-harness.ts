import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CliIo, KeyReader, MenuKey } from "../../src/cli/io.js";
import type { CliDeps } from "../../src/cli/run.js";
import { KeyStore } from "../../src/services/key-store.js";
import type { AuthorizedTenant } from "../../src/utils/tenant.js";

/**
 * The pieces the command is tested through: captured output, queued stdin lines, queued keypress
 * and a temporary key store. No real terminal, no real Qdrant.
 */
export interface Harness {
	deps: CliDeps;
	stdout: () => string;
	stderr: () => string;
	store: KeyStore;
	dir: string;
	/** What countDocuments was asked for. */
	counts: { asked: string[] };
	/** How many times the menu ended raw mode. */
	keysDone: () => number;
}

export interface HarnessOptions {
	env?: Record<string, string>;
	/** The stdin lines, one per question or confirmation; empty ends the input. */
	lines?: string[];
	/** The whole stdin as text, for the commands that read it at once (`keys import`). */
	input?: string;
	/** The keypresses of the menu. */
	keys?: MenuKey[];
	interactive?: boolean;
	tty?: boolean;
	columns?: number;
	/** The document count per tenant; a function that throws fails the counts. */
	countDocuments?: (tenant: AuthorizedTenant) => Promise<number>;
}

export async function harness(options: HarnessOptions = {}): Promise<Harness> {
	const dir = await mkdtemp(join(tmpdir(), "fullrag-cli-"));
	const store = new KeyStore(join(dir, "keys.json"));
	const out: string[] = [];
	const err: string[] = [];
	const lines = [...(options.lines ?? [])];
	const interactive = options.interactive ?? false;
	const tty = options.tty ?? false;
	const io: CliIo = {
		out: (text) => out.push(text),
		err: (text) => err.push(text),
		interactive,
		tty,
		columns: options.columns ?? 80,
		line: async () => (lines.length > 0 ? (lines.shift() as string) : null),
		readAll: async () => {
			if (options.input !== undefined) return options.input;
			// The lines not asked yet, as one input: the import reads all of stdin at once.
			const rest = lines.splice(0, lines.length);
			return rest.length > 0 ? `${rest.join("\n")}\n` : "";
		},
	};
	const pending = [...(options.keys ?? [])];
	let doneCalls = 0;
	const keys: KeyReader = {
		arm: () => {},
		next: async () => (pending.length > 0 ? (pending.shift() as MenuKey) : null),
		done: () => {
			doneCalls++;
		},
	};
	const counts = { asked: [] as string[] };
	const deps: CliDeps = {
		io,
		keys,
		env: { ...options.env },
		store,
		countDocuments:
			options.countDocuments ??
			(async (tenant: AuthorizedTenant) => {
				counts.asked.push(tenant);
				return 0;
			}),
	};
	return {
		deps,
		store,
		dir,
		counts,
		keysDone: () => doneCalls,
		stdout: () => out.join(""),
		stderr: () => err.join(""),
	};
}

export async function cleanHarness(h: Harness): Promise<void> {
	await rm(h.dir, { recursive: true, force: true });
}

/** A keypress helper, so the tests read like the menu. */
export const key = {
	up: { kind: "up" } as MenuKey,
	down: { kind: "down" } as MenuKey,
	enter: { kind: "enter" } as MenuKey,
	escape: { kind: "escape" } as MenuKey,
	interrupt: { kind: "interrupt" } as MenuKey,
	char: (char: string): MenuKey => ({ kind: "char", char }),
};
