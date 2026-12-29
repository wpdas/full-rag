import { type FileHandle, open, rm } from "node:fs/promises";
import { type ApiKey, apiKeyEntryName, type KeyAccess, parseApiKeys, readFlag } from "../config.js";
import { authorizeOperator } from "../middlewares/auth.js";
import {
	hashKey,
	type KeyStore,
	KeyStoreError,
	type MigrateKeyRequest,
	type StoredKeyRecord,
	type UndoOutcome,
} from "../services/key-store.js";
import type { AuthorizedTenant } from "../utils/tenant.js";
import { TENANT_ID_PATTERN } from "../utils/tenant.js";
import { VERSION } from "../version.js";
import { parseArgs, UsageError } from "./args.js";
import { colorMode, dim, gradientAt, LOGO_COLORS, style } from "./color.js";
import type { CliIo, KeyReader } from "./io.js";
import { Interrupted, type MenuChoice, pick } from "./menu.js";
import { titleLines } from "./title.js";

/** What the command asks for in `keys create`: one key, or a pair of them. */
type CreateAccess = "pair" | KeyAccess;

/** The limit of a key name: TENANT_ID_PATTERN allows one start and at most 63 more. */
const NAME_MAX = 64;

/** What the command needs from the outside world; the tests replace the pieces. */
export interface CliDeps {
	io: CliIo;
	keys: KeyReader;
	env: NodeJS.ProcessEnv;
	store: KeyStore;
	/** Counts the documents of a tenant; only `tenants list` uses it. */
	countDocuments(tenant: AuthorizedTenant): Promise<number>;
}

/** A failure the command expects: one line on stderr, exit code 1. */
export class ExpectedFailure extends Error {}

const isYes = (answer: string): boolean => /^(y|yes)$/i.test(answer.trim());

const firstLine = (error: unknown): string =>
	(error instanceof Error ? error.message : String(error)).split("\n")[0] ?? String(error);

/** A message: stdout in a terminal, stderr without one, so scripts read only the data. */
const say = (io: CliIo, text: string): void => {
	if (io.tty) io.out(text);
	else io.err(text);
};

/** Runs the command: the exit code of the process. */
export async function runCli(argv: readonly string[], deps: CliDeps): Promise<number> {
	try {
		return await dispatch(argv, deps);
	} catch (error) {
		if (error instanceof UsageError) {
			deps.io.err(`${error.message}\n`);
			return 2;
		}
		if (error instanceof ExpectedFailure || error instanceof KeyStoreError) {
			deps.io.err(`${error.message}\n`);
			return 1;
		}
		if (error instanceof Interrupted) {
			return 130;
		}
		// Anything else is a bug, not an expected failure: one opaque line, like the service.
		deps.io.err("fullrag: unexpected error.\n");
		return 1;
	}
}

async function dispatch(argv: readonly string[], deps: CliDeps): Promise<number> {
	// Alone in a terminal: the menu. Not a terminal: the help.
	if (argv.length === 0) {
		if (deps.io.interactive) return runMenu(deps);
		deps.io.out(helpText([]));
		return 0;
	}
	const [first, ...rest] = argv;
	if (first === "--version") {
		deps.io.out(`${VERSION}\n`);
		return 0;
	}
	if (first === undefined) throw new UsageError(`Unknown command. Run \`fullrag help\`.`);
	if (first === "--help" || first === "-h" || first === "help") return helpCommand(rest, deps);
	if (first === "keys") return keysCommand(rest, deps);
	if (first === "tenants") return tenantsCommand(rest, deps);
	throw new UsageError(`Unknown command "${first}". Run \`fullrag help\`.`);
}

// --- help -------------------------------------------------------------------------------

function helpCommand(path: readonly string[], deps: CliDeps): number {
	// `help`, `help keys`, `help keys create`, ...: the path is validated, then its help prints.
	const [first, second] = path;
	if (first !== undefined) {
		if (first !== "keys" && first !== "tenants") {
			throw new UsageError(`Unknown command "${first}". Run \`fullrag help\`.`);
		}
		if (second !== undefined) {
			const known = first === "keys" ? ["create", "list", "migrate", "rotate", "revoke"] : ["list"];
			if (!known.includes(second)) {
				throw new UsageError(`Unknown command "${second}". Run \`fullrag ${first} help\`.`);
			}
		}
	}
	deps.io.out(helpText(path));
	return 0;
}

/** The help of a command path: `[]` the general one, `["keys"]`, `["keys", "create"]`, ... */
function helpText(path: readonly string[]): string {
	if (path.length === 0) {
		return `fullrag — manage the API keys of the Full RAG service.

Usage:
  fullrag                 a menu, in a terminal
  fullrag <command>       run a command

Commands:
  keys create             create API keys
  keys list               list the API keys
  keys migrate            move the keys of API_KEYS to the file
  keys rotate <name>      rotate a key; --finish ends it, --cancel undoes it
  keys revoke <name>      revoke a key
  tenants list            list the tenants, with their documents and keys
  update [<tag>]          update the service to a new release
  help [command]          show this help

Options:
  -h, --help              show the help of a command
  --version               show the version

Run \`fullrag\` alone in a terminal for the menu. The full reference is in docs/CLI.md.
`;
	}
	const [first, second] = path;
	if (first === "keys") {
		if (second === undefined) {
			return `fullrag keys — manage the API keys kept in a file of hashes.

Usage:
  fullrag keys <command>

Commands:
  create                  create API keys
  list                    list the API keys
  migrate                 move the keys of API_KEYS to the file
  rotate <name>           rotate a key; --finish ends it, --cancel undoes it
  revoke <name>           revoke a key

Run \`fullrag keys <command> --help\` for the details of each one.
`;
		}
		if (second === "create") {
			return `fullrag keys create — create API keys.

Usage:
  fullrag keys create [--tenant a[,b]] [--access pair|read|write] [--name n] [--show] [--yes]

Creates one key, or a pair when the access is "pair": <name>-search reads and <name>-index
writes. The names come from --name, or from the first tenant. What is missing is asked in a
terminal. The new keys are copied to the clipboard without being shown; --show prints them as
"name<TAB>key" lines on stdout instead, and without a terminal it is required.
`;
		}
		if (second === "list") {
			return `fullrag keys list — list the API keys.

Usage:
  fullrag keys list

The keys of API_KEYS appear as ".env entry <n>", without a date; a pending rotation is
marked.
`;
		}
		if (second === "migrate") {
			return `fullrag keys migrate — move the keys of API_KEYS to the file.

Usage:
  fullrag keys migrate [--yes]

Reads the keys the running service has in API_KEYS — nobody types a key, and a key never appears
on the screen, in an argument, in a file or in a log — and stores them as hashes, in one change:
all of them, or none. An entry whose hash is stored already is skipped and reported, so running
it twice changes nothing. An entry with "*" asks for the list of tenants, because a stored key
names its tenants; an empty answer skips it. The suggested names come from the first tenant, as
\`keys create\` makes them; a terminal asks for each one, and Enter takes the suggestion. --yes
takes the suggested names and refuses an entry with "*" — that entry needs a terminal. At the end
it says which entries can leave API_KEYS in .env, followed by \`make up\`. It never edits .env.
`;
		}
		if (second === "rotate") {
			return `fullrag keys rotate — rotate a key.

Usage:
  fullrag keys rotate <name> [--show] [--yes]
  fullrag keys rotate <name> --finish [--yes]
  fullrag keys rotate <name> --cancel [--yes]

Creates and copies the new value; the old one still works until the rotation is finished.
Run \`fullrag keys rotate <name> --finish\` once the application uses the new one. \`--cancel\`
is the way out when the new value was lost: the new key stops working and the old one goes
on alone. Both ask for confirmation.
`;
		}
		if (second === "revoke") {
			return `fullrag keys revoke — revoke a key.

Usage:
  fullrag keys revoke <name> [--yes]

Shows the tenants and the access, and asks for confirmation (the default is no). The keys of
API_KEYS are not in the file: \`fullrag keys migrate\` moves them to it; the entry is then
removed in .env, followed by \`make up\`.
`;
		}
	}
	if (first === "tenants") {
		return `fullrag tenants — the tenants of the service.

Usage:
  fullrag tenants <command>

Commands:
  list                    list the tenants, with their documents and keys

If Qdrant or the configuration fails, the tenants still show, with "?" as the document count.
`;
	}
	throw new UsageError(`Unknown command. Run \`fullrag help\`.`);
}

// --- keys -------------------------------------------------------------------------------

async function keysCommand(rest: readonly string[], deps: CliDeps): Promise<number> {
	const [sub, ...args] = rest;
	if (sub === undefined || sub === "--help" || sub === "-h" || sub === "help") {
		deps.io.out(helpText(["keys", ...(sub === "help" ? args : [])]));
		return 0;
	}
	switch (sub) {
		case "create":
			return keysCreate(args, deps);
		case "list":
			return keysList(args, deps);
		case "migrate":
			return keysMigrate(args, deps);
		case "rotate":
			return keysRotate(args, deps);
		case "revoke":
			return keysRevoke(args, deps);
		case "import":
			return keysImport(deps);
		case "export":
			return keysExport(deps);
		default:
			throw new UsageError(`Unknown command "${sub}". Run \`fullrag keys help\`.`);
	}
}

/** The new keys must reach the operator: the clipboard of the launcher, or --show. */
function requireDelivery(deps: CliDeps, show: boolean): string | undefined {
	const handoff = deps.env.FULLRAG_HANDOFF;
	if (show) return undefined;
	if (handoff === undefined || !deps.io.interactive) {
		throw new ExpectedFailure(
			"The new key needs a terminal to copy it to: run with --show to print it.",
		);
	}
	return handoff;
}

/**
 * Claims the handoff file of the launcher — `wx`, mode 0600 — BEFORE any change of the store:
 * if it cannot be opened, nothing was created.
 */
async function claimHandoff(path: string): Promise<FileHandle> {
	try {
		return await open(path, "wx", 0o600);
	} catch {
		throw new ExpectedFailure(
			"The handoff file could not be opened: nothing was created. Run the command again.",
		);
	}
}

/**
 * Removes the claim of the handoff file: the command ends with no key of this call stored — a
 * cancelled question, a refused name, a store that failed — and the launcher must know nothing
 * was created, so it does not warn of a key. The removal is best effort: a claim that cannot be
 * removed leaves the launcher to warn, which is the safe side.
 */
async function releaseClaim(handle: FileHandle, path: string): Promise<void> {
	await handle.close().catch(() => {});
	await rm(path, { force: true }).catch(() => {});
}

/**
 * Writes the claimed handoff file and closes it. If the write fails, `undo` takes back what
 * this call created — the records it made and no others — and the operator is told what
 * happened, naming the keys, and the command exits 1. Answers undefined when the keys
 * reached the file.
 */
async function handoffOutcome(
	io: CliIo,
	handle: FileHandle,
	path: string,
	created: ReadonlyArray<{ name: string; key: string }>,
	undo: () => Promise<UndoOutcome>,
	/** Whether, after a successful undo, a key of this call still exists: a finished rotation
	 * left alone keeps the new value, and the launcher must be warned of it. */
	stillExists: (outcome: UndoOutcome) => boolean,
	messages: {
		undone: (created: ReadonlyArray<{ name: string; key: string }>, outcome: UndoOutcome) => string;
		lost: (names: string) => string;
	},
): Promise<number | undefined> {
	let written = false;
	try {
		await handle.writeFile(
			`${created.map(({ name, key }) => `${name}\t${key}`).join("\n")}\n`,
			"utf8",
		);
		written = true;
	} catch {
		// The write failed: below, undo and tell.
	}
	await handle.close().catch(() => {});
	if (written) return undefined;
	const names = created.map(({ name }) => name).join(", ");
	try {
		const outcome = await undo();
		say(io, `${messages.undone(created, outcome)}\n`);
		// Nothing of this call remains — the claim goes away, so the launcher knows nothing
		// was created and does not warn of keys that no longer exist. When a key still
		// exists, the claim stays, and the launcher warns of it.
		if (!stillExists(outcome)) await rm(path, { force: true }).catch(() => {});
	} catch {
		say(io, `${messages.lost(names)}\n`);
	}
	return 1;
}

/** Delivers the new keys: on stdout with --show, or the message when the launcher reads them
 * from the handoff file. */
async function deliver(
	deps: CliDeps,
	created: ReadonlyArray<{ name: string; key: string }>,
	show: boolean,
	message: string,
): Promise<number> {
	if (show) {
		// With --show and no terminal, stdout has only the keys: scripts read it.
		for (const { name, key } of created) deps.io.out(`${name}\t${key}\n`);
		if (deps.io.tty) deps.io.out(`${message}\n`);
		else deps.io.err(`${message}\n`);
		return 0;
	}
	say(deps.io, `${message}\n`);
	return 0;
}

async function keysCreate(args: readonly string[], deps: CliDeps): Promise<number> {
	const { options, flags, rest } = parseArgs(args, ["tenant", "access", "name"], ["show", "yes"]);
	if (flags.has("help")) {
		deps.io.out(helpText(["keys", "create"]));
		return 0;
	}
	if (rest.length > 0) throw new UsageError(`Unexpected argument "${rest[0]}".`);
	const show = flags.has("show");
	// Refused BEFORE changing anything: the keys are shown only once, so they must have a way
	// out — the clipboard of the launcher, or --show.
	const handoff = requireDelivery(deps, show);

	const tenants = await resolveTenants(options.tenant, deps);
	const access = await resolveAccess(options.access, deps);

	// The names: a pair gives <base>-search and <base>-index; a single key gives <base>. The
	// base is --name or the first tenant, plus the suffix for a single key without --name.
	const first = tenants[0];
	if (first === undefined) throw new ExpectedFailure("At least one tenant is required.");
	let base =
		options.name ??
		(access === "pair" ? first : `${first}${access === "read" ? "-search" : "-index"}`);
	if (options.name !== undefined && !TENANT_ID_PATTERN.test(options.name)) {
		throw new UsageError(`Invalid name "${options.name}".`);
	}
	// The names are checked against the limit before anything is created.
	base = await resolveBaseName(base, access, deps);

	// The handoff file is claimed right before the change: if it cannot be opened, nothing
	// changes, and if the write fails once the keys exist, this call takes them back. It is
	// never held during a question: Ctrl+C there ends the program at once, and the claim left
	// behind would make the launcher warn of a key that was never created.
	let claimed: FileHandle | undefined;
	// Whether the keys reached the handoff file: after that, the claim stays whatever
	// happens — the keys are in the file, for the launcher to read.
	let written = false;
	try {
		for (;;) {
			const requests =
				access === "pair"
					? [
							{ name: `${base}-search`, tenants, access: "read" as KeyAccess },
							{ name: `${base}-index`, tenants, access: "write" as KeyAccess },
						]
					: [{ name: base, tenants, access }];
			if (handoff !== undefined) claimed = await claimHandoff(handoff);
			try {
				const created = await deps.store.create(requests);
				const names = created.map(({ name }) => name).join(", ");
				const plural = created.length === 1 ? "key" : "keys";
				// The claim exists only with the handoff: both are checked, for the types.
				if (claimed !== undefined && handoff !== undefined) {
					const failure = await handoffOutcome(
						deps.io,
						claimed,
						handoff,
						created,
						// The undo acts on what this call created: the hash of each key says it,
						// inside the program only — a hash is never printed.
						() =>
							deps.store.revokeCreated(
								created.map(({ name, key }) => ({ name, hash: hashKey(key) })),
							),
						// The undo of a create leaves nothing of this call: a record left alone
						// is no longer the one created — the claim goes away with it.
						() => false,
						{
							undone: (_made, outcome) => {
								const revoked = outcome.done;
								const left = outcome.leftAlone;
								const revokedText =
									revoked.length > 0
										? `the new ${revoked.length === 1 ? "key" : "keys"} ${revoked.join(", ")} ${revoked.length === 1 ? "was" : "were"} revoked`
										: "";
								const leftText =
									left.length > 0
										? `the ${left.length === 1 ? "key" : "keys"} ${left.join(", ")} ${left.length === 1 ? "is" : "are"} no longer ${left.length === 1 ? "the one" : "the ones"} created, and ${left.length === 1 ? "was" : "were"} left alone`
										: "";
								const undone =
									revokedText.length > 0 && leftText.length > 0
										? `${revokedText}; ${leftText}`
										: revokedText || leftText;
								const again =
									revoked.length > 0
										? ` Create ${revoked.length === 1 ? "it" : "them"} again.`
										: "";
								return `The handoff file could not be written: ${undone}.${again}`;
							},
							lost: (taken) =>
								`The handoff file could not be written, and revoking ${taken} failed too. The ${plural} exist: revoke ${taken} with \`fullrag keys revoke\` and create new ones.`,
						},
					);
					if (failure !== undefined) return failure;
					written = true;
				}
				return await deliver(deps, created, show, `Created ${created.length} ${plural}: ${names}.`);
			} catch (error) {
				// A taken name explains itself and, in a terminal, asks for another one.
				if (error instanceof KeyStoreError && error.code === "name_taken" && deps.io.interactive) {
					say(deps.io, `${error.message}\n`);
					if (claimed !== undefined && handoff !== undefined) {
						await releaseClaim(claimed, handoff);
						claimed = undefined;
					}
					// The new base goes through the same check of the limit: one over it explains
					// itself and asks again, instead of failing the create.
					base = await resolveBaseName(await askName(deps), access, deps);
					continue;
				}
				throw error;
			}
		}
	} catch (error) {
		// The loop leaves through a failure of the store or a cancelled question — before any
		// key was created: the claim goes away, so the launcher knows nothing was created.
		// After the keys reached the file, the claim stays: the launcher reads the keys.
		if (claimed !== undefined && handoff !== undefined && !written) {
			await releaseClaim(claimed, handoff);
		}
		throw error;
	}
}

/** The base name, checked against the name limit before anything is created: a name over the
 * limit explains the limit, and in a terminal asks for another base name. */
async function resolveBaseName(base: string, access: CreateAccess, deps: CliDeps): Promise<string> {
	for (;;) {
		const names = access === "pair" ? [`${base}-search`, `${base}-index`] : [base];
		const long = names.find((name) => name.length > NAME_MAX);
		if (long === undefined) return base;
		if (!deps.io.interactive) {
			throw new ExpectedFailure(
				`The name "${long}" is over the limit of ${NAME_MAX} characters for a name: use --name with a shorter name, or a shorter tenant id.`,
			);
		}
		say(deps.io, `A name may have at most ${NAME_MAX} characters, and "${long}" is longer.\n`);
		base = await askName(deps);
	}
}

/** The tenants of --tenant, or the question, in a terminal. */
async function resolveTenants(given: string | undefined, deps: CliDeps): Promise<string[]> {
	if (given !== undefined) return splitTenants(given);
	if (!deps.io.interactive) {
		throw new ExpectedFailure("keys create needs --tenant without a terminal.");
	}
	const answer = await ask(deps, "Tenant id(s), comma separated: ", (value) => splitTenants(value));
	return answer;
}

function splitTenants(given: string): string[] {
	const tenants = given
		.split(",")
		.map((tenant) => tenant.trim())
		.filter(Boolean);
	if (tenants.length === 0) throw new UsageError("List at least one tenant id.");
	for (const tenant of tenants) {
		if (!TENANT_ID_PATTERN.test(tenant)) {
			throw new UsageError(`Invalid tenant id "${tenant}".`);
		}
	}
	return tenants;
}

const ACCESS_CHOICES = [
	{ label: "One key to search, another to index (recommended for applications)", value: "pair" },
	{ label: "Search only", value: "read" },
	{ label: "Search, add, replace and delete", value: "write" },
] as const;

/** The access of --access, or the arrow menu of the choices, in a terminal. */
async function resolveAccess(given: string | undefined, deps: CliDeps): Promise<CreateAccess> {
	if (given !== undefined) {
		if (given === "pair" || given === "read" || given === "write") return given;
		throw new UsageError(`Unknown access "${given}": it must be "pair", "read" or "write".`);
	}
	if (!deps.io.interactive) {
		throw new ExpectedFailure("keys create needs --access without a terminal.");
	}
	say(deps.io, "What should the key do?\n");
	// The question is an interface, like the menu: without a terminal on stdout it goes to
	// stderr, so the keys of --show stay the only thing on stdout.
	const io = deps.io.tty ? deps.io : { ...deps.io, out: deps.io.err };
	const chosen = await pick(
		io,
		deps.keys,
		ACCESS_CHOICES.map((choice) => choice.label),
		colorMode(deps.env, deps.io.tty),
	);
	if (chosen === null) throw new ExpectedFailure("Cancelled.");
	const choice = ACCESS_CHOICES[chosen];
	if (choice === undefined) throw new ExpectedFailure("Cancelled.");
	return choice.value;
}

async function askName(deps: CliDeps): Promise<string> {
	return ask(deps, "Choose another base name: ", (value) => {
		if (!TENANT_ID_PATTERN.test(value)) {
			throw new ExpectedFailure(`Invalid name "${value}".`);
		}
		return value;
	});
}

/** Asks until the answer parses; an invalid answer explains itself and asks again — a question
 * never leaves with a usage error; the input ending cancels the command. */
async function ask<T>(deps: CliDeps, question: string, parse: (value: string) => T): Promise<T> {
	for (;;) {
		say(deps.io, question);
		const line = await deps.io.line();
		if (line === null) throw new ExpectedFailure("Cancelled.");
		const value = line.trim();
		if (value.length > 0) {
			try {
				return parse(value);
			} catch (error) {
				if (error instanceof ExpectedFailure || error instanceof UsageError) {
					say(deps.io, `${error.message}\n`);
					continue;
				}
				throw error;
			}
		}
	}
}

/** The keys of API_KEYS, or none when the setting is absent or invalid: the keys commands
 * never need the rest of the configuration, so an invalid API_KEYS only leaves them out. */
function readApiKeys(deps: CliDeps): ApiKey[] {
	const raw = deps.env.API_KEYS;
	if (raw === undefined || raw === "") return [];
	try {
		return parseApiKeys(raw);
	} catch {
		deps.io.err("API_KEYS is set but invalid; only the keys of the file are listed.\n");
		return [];
	}
}

/** A table with the width of each column the longest cell of it. */
function table(rows: readonly (readonly string[])[]): string {
	const widths = (rows[0] ?? []).map((_, column) =>
		Math.max(...rows.map((row) => (row[column] ?? "").length)),
	);
	return `${rows
		.map((row) =>
			row
				.map((cell, column) => cell.padEnd(widths[column] ?? 0))
				.join("  ")
				.trimEnd(),
		)
		.join("\n")}\n`;
}

async function keysList(args: readonly string[], deps: CliDeps): Promise<number> {
	const { flags, rest } = parseArgs(args, [], []);
	if (flags.has("help")) {
		deps.io.out(helpText(["keys", "list"]));
		return 0;
	}
	if (rest.length > 0) throw new UsageError(`Unexpected argument "${rest[0]}".`);
	const records = await deps.store.list();
	const rows: string[][] = [["NAME", "TENANTS", "ACCESS", "ORIGIN", "CREATED"]];
	readApiKeys(deps).forEach((apiKey, index) => {
		const tenants = apiKey.tenants === "*" ? "*" : [...apiKey.tenants].join(", ");
		// The name is the one the panel API gives the same entry: one function, so the two
		// never differ.
		rows.push([apiKeyEntryName(index), tenants, apiKey.access, ".env", "—"]);
	});
	for (const record of records) {
		const access = record.rotating ? `${record.access} (rotating)` : record.access;
		rows.push([
			record.name,
			record.tenants.join(", "),
			access,
			"file",
			record.created_at.slice(0, 10),
		]);
	}
	if (rows.length === 1) {
		say(deps.io, "No keys. Create one with `fullrag keys create`.\n");
		return 0;
	}
	deps.io.out(table(rows));
	return 0;
}

async function keysRotate(args: readonly string[], deps: CliDeps): Promise<number> {
	const { flags, rest } = parseArgs(args, [], ["finish", "cancel", "show", "yes"]);
	if (flags.has("help")) {
		deps.io.out(helpText(["keys", "rotate"]));
		return 0;
	}
	if (rest.length !== 1) {
		throw new UsageError(
			rest.length === 0
				? "keys rotate needs the name of the key."
				: `Unexpected argument "${rest[0]}".`,
		);
	}
	const name = rest[0];
	if (name === undefined) throw new UsageError("keys rotate needs the name of the key.");
	if (flags.has("finish") && flags.has("cancel")) {
		throw new UsageError("keys rotate: --finish and --cancel are exclusive.");
	}
	if (flags.has("finish")) return finishRotation(name, flags.has("yes"), deps);
	if (flags.has("cancel")) return cancelRotation(name, flags.has("yes"), deps);
	const show = flags.has("show");
	const handoff = requireDelivery(deps, show);
	// The handoff file is claimed before the rotation: if it cannot be opened, nothing changes,
	// and if the write fails once the new value exists, the rotation is cancelled back.
	const claimed = handoff !== undefined ? await claimHandoff(handoff) : undefined;
	let rotated: { name: string; key: string };
	try {
		rotated = await deps.store.rotate(name);
	} catch (error) {
		// The rotation did not happen — the store refused: no new value exists, and the claim
		// goes away, so the launcher knows nothing was created.
		if (claimed !== undefined && handoff !== undefined) await releaseClaim(claimed, handoff);
		throw error;
	}
	// The claim exists only with the handoff: both are checked, for the types.
	if (claimed !== undefined && handoff !== undefined) {
		const failure = await handoffOutcome(
			deps.io,
			claimed,
			handoff,
			[rotated],
			// The undo acts on what this call created: the new hash says it, inside the
			// program only — a hash is never printed.
			() => deps.store.undoRotation(name, hashKey(rotated.key)),
			// A rotation left alone may keep the new value — a finished rotation is the one
			// case: the claim stays, and the launcher warns of the key.
			(outcome) => outcome.done.length === 0,
			{
				undone: (_made, outcome) =>
					outcome.done.length > 0
						? `The handoff file could not be written: the rotation of ${name} was cancelled and the old key works. Rotate again when ready.`
						: `The handoff file could not be written: the rotation of ${name} is no longer the one started, and was left alone.`,
				// Only `--cancel`: the new value was never delivered, so `--finish` would stop
				// the old key — the only one the application uses.
				lost: (names) =>
					`The handoff file could not be written and cancelling the rotation of ${names} failed too. The old key still works: cancel the rotation with \`fullrag keys rotate ${names} --cancel\`. Do not finish it: the new value was never delivered, and finishing it would cut the only key the application uses.`,
			},
		);
		if (failure !== undefined) return failure;
	}
	return deliver(
		deps,
		[rotated],
		show,
		`The old key of "${name}" still works; run \`fullrag keys rotate ${name} --finish\` once the application uses the new one.`,
	);
}

/** Cancels a pending rotation: the way out when a rotated key was lost. */
async function cancelRotation(name: string, yes: boolean, deps: CliDeps): Promise<number> {
	if (!yes) {
		if (!deps.io.interactive) {
			throw new ExpectedFailure("Cancelling a rotation needs confirmation: run with --yes.");
		}
		say(
			deps.io,
			`Cancel the rotation of "${name}"? The new key stops working and the old one goes on alone. [y/N] `,
		);
		const answer = await deps.io.line();
		if (answer === null) throw new ExpectedFailure("Cancelled.");
		if (!isYes(answer)) {
			say(deps.io, "Cancelled.\n");
			return 0;
		}
	}
	await deps.store.cancelRotation(name);
	say(
		deps.io,
		`The rotation of "${name}" is cancelled: the new key no longer works and the old one keeps working.\n`,
	);
	return 0;
}

async function finishRotation(name: string, yes: boolean, deps: CliDeps): Promise<number> {
	if (!yes) {
		if (!deps.io.interactive) {
			throw new ExpectedFailure("Finishing a rotation needs confirmation: run with --yes.");
		}
		say(deps.io, `Finish the rotation of "${name}"? The old key stops working. [y/N] `);
		const answer = await deps.io.line();
		if (answer === null) throw new ExpectedFailure("Cancelled.");
		if (!isYes(answer)) {
			say(deps.io, "Cancelled.\n");
			return 0;
		}
	}
	await deps.store.finishRotation(name);
	say(deps.io, `The rotation of "${name}" is finished: the old key no longer works.\n`);
	return 0;
}

async function keysRevoke(args: readonly string[], deps: CliDeps): Promise<number> {
	const { flags, rest } = parseArgs(args, [], ["yes"]);
	if (flags.has("help")) {
		deps.io.out(helpText(["keys", "revoke"]));
		return 0;
	}
	if (rest.length !== 1) {
		throw new UsageError(
			rest.length === 0
				? "keys revoke needs the name of the key."
				: `Unexpected argument "${rest[0]}".`,
		);
	}
	const name = rest[0];
	if (name === undefined) throw new UsageError("keys revoke needs the name of the key.");
	// The keys of API_KEYS are not in the file: they are moved with `keys migrate`, then
	// removed in .env, with a restart.
	const envEntry = /^\.env entry (\d+)$/.exec(name);
	if (envEntry !== null) {
		throw new ExpectedFailure(
			`The key of .env entry ${envEntry[1]} is set in API_KEYS in .env: \`fullrag keys migrate\` moves the keys to the file; then remove it there and run \`make up\`.`,
		);
	}
	const records = await deps.store.list();
	const record = records.find((candidate) => candidate.name === name);
	if (record === undefined) {
		throw new KeyStoreError("not_found", `No key named "${name}".`);
	}
	const yes = flags.has("yes");
	if (!yes) {
		if (!deps.io.interactive) {
			throw new ExpectedFailure("Revoke needs confirmation: run with --yes.");
		}
		const what = record.access === "write" ? "search, add, replace and delete" : "only search";
		say(
			deps.io,
			`Key "${name}" may ${what} ${record.tenants.join(", ")}. Revoke it? The key stops working at once. [y/N] `,
		);
		const answer = await deps.io.line();
		if (answer === null) throw new ExpectedFailure("Cancelled.");
		if (!isYes(answer)) {
			say(deps.io, "Cancelled.\n");
			return 0;
		}
	}
	await deps.store.revoke(name);
	say(deps.io, `Revoked "${name}".\n`);
	return 0;
}

/** One entry of API_KEYS that `keys migrate` may move: the entry, its position, the hash of
 * its key, and the name of the record that stores that hash, when one does. */
interface MigrateCandidate {
	apiKey: ApiKey;
	entryName: string;
	hash: string;
	storedAs: string | undefined;
}

/** The candidates of `keys migrate`: the entries of API_KEYS with the hash of their key and the
 * name of the record that stores it, when one does. A key is stored when its hash is the hash
 * or the previous hash of a record — the key works in both cases. The hash is computed here,
 * inside the program only: the clear key never leaves the parse of API_KEYS. */
function migrateCandidates(
	apiKeys: readonly ApiKey[],
	records: readonly StoredKeyRecord[],
): MigrateCandidate[] {
	const storedAs = new Map<string, string>();
	for (const record of records) {
		storedAs.set(record.hash, record.name);
		if (record.previous_hash !== undefined) storedAs.set(record.previous_hash, record.name);
	}
	return apiKeys.map((apiKey, index) => {
		const hash = hashKey(apiKey.key);
		return { apiKey, entryName: apiKeyEntryName(index), hash, storedAs: storedAs.get(hash) };
	});
}

/** The tenants known to the service, as `tenants list` knows them without Qdrant: the ones named
 * in API_KEYS — "*" is not a name — and the ones of the stored keys, unique and sorted. */
function knownTenants(apiKeys: readonly ApiKey[], records: readonly StoredKeyRecord[]): string[] {
	const names = new Set<string>();
	for (const apiKey of apiKeys) {
		if (apiKey.tenants !== "*") {
			for (const tenant of apiKey.tenants) names.add(tenant);
		}
	}
	for (const record of records) {
		for (const tenant of record.tenants) names.add(tenant);
	}
	return [...names].sort();
}

/** The suggested name of an entry, as `create` makes it: the first tenant plus `-search` for a
 * read key or `-index` for a write one — made unique with -2, -3 against the names taken, which
 * are finite, so a number always frees it. */
function suggestName(
	tenants: readonly string[],
	access: KeyAccess,
	taken: ReadonlySet<string>,
): string {
	const first = tenants[0];
	if (first === undefined) throw new ExpectedFailure("At least one tenant is required.");
	const base = `${first}${access === "read" ? "-search" : "-index"}`;
	if (!taken.has(base)) return base;
	for (let n = 2; ; n++) {
		const candidate = `${base}-${n}`;
		if (!taken.has(candidate)) return candidate;
	}
}

/** The name of an entry to move: the suggestion is offered and Enter takes it; an invalid or
 * taken name explains itself and asks again — a question never leaves with a usage error, and
 * the input ending cancels the command. */
async function askMigrateName(
	deps: CliDeps,
	suggestion: string,
	taken: ReadonlySet<string>,
	keyHashes: ReadonlySet<string>,
): Promise<string> {
	for (;;) {
		say(deps.io, `Name [${suggestion}]: `);
		const line = await deps.io.line();
		if (line === null) throw new ExpectedFailure("Cancelled.");
		const typed = line.trim();
		const name = typed === "" ? suggestion : typed;
		// A key pasted by mistake would be kept in clear, as a name. The answer never repeats it.
		if (keyHashes.has(hashKey(name))) {
			say(deps.io, "That is one of the keys, not a name. Type a name for it.\n");
			continue;
		}
		if (!TENANT_ID_PATTERN.test(name)) {
			say(deps.io, `Invalid name "${name}".\n`);
			continue;
		}
		if (taken.has(name)) {
			say(deps.io, `The name "${name}" is already taken.\n`);
			continue;
		}
		return name;
	}
}

/** The tenant list of an entry with "*": a stored key names its tenants, so the list is asked —
 * the same parser and validation as `create`, and an empty answer skips the entry. The tenants
 * known to the service are shown as plain text, never as a default. Returns null when skipped. */
async function askStarTenants(
	deps: CliDeps,
	entryName: string,
	known: readonly string[],
	keyHashes: ReadonlySet<string>,
): Promise<string[] | null> {
	say(
		deps.io,
		`A stored key names its tenants: ${entryName} reaches every tenant ("*"), and the stored one would not.\n`,
	);
	say(
		deps.io,
		"The list takes effect at once: while the key is in API_KEYS and in the file, the stored one wins — a tenant left out stops working right away.\n",
	);
	// The service cannot know these: a tenant reached only through "*" is named nowhere.
	say(
		deps.io,
		`${known.length > 0 ? `Tenants named by the other keys: ${known.join(", ")}. ` : ""}A tenant used only through this key is not listed anywhere: check the applications that use it.\n`,
	);
	for (;;) {
		say(deps.io, `Tenant id(s), comma separated — empty skips ${entryName}: `);
		const line = await deps.io.line();
		if (line === null) throw new ExpectedFailure("Cancelled.");
		const value = line.trim();
		if (value === "") return null;
		try {
			const tenants = splitTenants(value);
			// As in the name: a key pasted here would be kept in clear, as a tenant.
			if (tenants.some((tenant) => keyHashes.has(hashKey(tenant)))) {
				say(deps.io, "That is one of the keys, not a tenant.\n");
				continue;
			}
			return tenants;
		} catch (error) {
			if (error instanceof UsageError) {
				say(deps.io, `${error.message}\n`);
				continue;
			}
			throw error;
		}
	}
}

/** The end of a migrate: what to do next — it never edits .env. An entry left out works only
 * while it is in API_KEYS, so with one of them the message never says to remove the setting: the
 * operator who follows it would cut an application that is running. `total` is the number of
 * entries in API_KEYS. */
function migrateDone(
	deps: CliDeps,
	total: number,
	moved: number,
	skipped: readonly string[],
	narrowed: readonly { name: string; tenants: readonly string[] }[] = [],
): number {
	if (moved > 0) {
		say(
			deps.io,
			`Moved ${moved} ${moved === 1 ? "key" : "keys"}. The applications keep using the same ${moved === 1 ? "key" : "keys"}.\n`,
		);
	} else {
		say(deps.io, "No key was moved.\n");
	}
	for (const { name, tenants } of narrowed) {
		say(
			deps.io,
			`"${name}" now reaches only ${tenants.join(", ")}. If an application lost a tenant, \`fullrag keys revoke ${name}\` brings "*" back while the key is still in API_KEYS.\n`,
		);
	}
	if (skipped.length > 0) {
		say(
			deps.io,
			`Not moved: ${skipped.join(", ")}. It works only while it is in API_KEYS: keep it there until no application uses it.\n`,
		);
		if (skipped.length === total) return 0;
		say(deps.io, "Now remove the other entries from API_KEYS in .env and run `make up`.\n");
	} else {
		say(deps.io, "Now remove API_KEYS from .env and run `make up`.\n");
	}
	say(
		deps.io,
		"Until an entry leaves API_KEYS, revoking or rotating its key does not stop the old value.\n",
	);
	return 0;
}

/** `keys migrate`: moves the keys the running service has in API_KEYS into the file of hashes,
 * in one change. Nobody types a key and a key never appears on the screen, in an argument, in a
 * file or in a log: the command reads API_KEYS, hashes each key inside the program and stores
 * the hashes. Unlike `keys create` and `keys rotate` it delivers no key, so there is no handoff
 * file and the launcher does not warn of one. */
async function keysMigrate(args: readonly string[], deps: CliDeps): Promise<number> {
	const { flags, rest } = parseArgs(args, [], ["yes"]);
	if (flags.has("help")) {
		deps.io.out(helpText(["keys", "migrate"]));
		return 0;
	}
	if (rest.length > 0) throw new UsageError(`Unexpected argument "${rest[0]}".`);
	const yes = flags.has("yes");

	// The keys the running service has: the program runs inside the container, so API_KEYS is
	// what the service itself reads. Absent or empty: there is nothing to move.
	const raw = deps.env.API_KEYS;
	if (raw === undefined || raw === "") {
		say(deps.io, "API_KEYS has no keys: there is nothing to move.\n");
		return 0;
	}
	let apiKeys: ApiKey[];
	try {
		apiKeys = parseApiKeys(raw);
	} catch (error) {
		// One error that says so, without a piece of the value: the parse errors name the
		// position of the entry, never the key. Nothing is stored.
		throw new ExpectedFailure(`API_KEYS is set but invalid: ${firstLine(error)}`);
	}
	const records = await deps.store.load();
	const candidates = migrateCandidates(apiKeys, records);

	// An entry whose hash is stored already is reported and skipped: running it twice changes
	// nothing. The key works through the stored record, in API_KEYS or not.
	for (const candidate of candidates) {
		if (candidate.storedAs !== undefined) {
			say(deps.io, `${candidate.entryName} is already stored as "${candidate.storedAs}".\n`);
		}
	}
	const toMove = candidates.filter((candidate) => candidate.storedAs === undefined);
	if (toMove.length === 0) return migrateDone(deps, candidates.length, 0, []);

	// The questions need a terminal; --yes answers them with the suggestions.
	if (!deps.io.interactive && !yes) {
		throw new ExpectedFailure(
			"keys migrate needs a terminal: run it in a terminal, or with --yes.",
		);
	}
	// With --yes an entry with "*" cannot be answered: a stored key names its tenants, and the
	// list is a question. Refused before anything is stored.
	if (yes) {
		const star = toMove.find((candidate) => candidate.apiKey.tenants === "*");
		if (star !== undefined) {
			throw new ExpectedFailure(
				`${star.entryName} reaches every tenant ("*"): a stored key names its tenants, so the list is asked in a terminal. Run \`fullrag keys migrate\` without --yes.`,
			);
		}
	}

	// The names taken: the ones of the store and the ones chosen in this run.
	const taken = new Set(records.map((record) => record.name));
	const keyHashes = new Set(candidates.map((candidate) => candidate.hash));
	const chosen: MigrateKeyRequest[] = [];
	const narrowed: { name: string; tenants: string[] }[] = [];
	const skipped: string[] = [];
	for (const candidate of toMove) {
		const { apiKey, entryName } = candidate;
		const tenantsText = apiKey.tenants === "*" ? "*" : [...apiKey.tenants].join(", ");
		say(deps.io, `${entryName}: tenants ${tenantsText}, access ${apiKey.access}\n`);
		let tenants: string[];
		if (apiKey.tenants === "*") {
			// Unreachable with --yes: an entry with "*" is refused before the loop.
			const asked = await askStarTenants(
				deps,
				entryName,
				knownTenants(apiKeys, records),
				keyHashes,
			);
			if (asked === null) {
				skipped.push(entryName);
				continue;
			}
			tenants = asked;
		} else {
			tenants = [...apiKey.tenants];
		}
		const suggestion = suggestName(tenants, apiKey.access, taken);
		// With --yes the suggestion is taken as it is, and there is no terminal to ask for
		// another: a tenant of the limit plus a suffix would be over the limit of a name, so
		// the command explains itself and fails before storing anything.
		if (yes && !TENANT_ID_PATTERN.test(suggestion)) {
			throw new ExpectedFailure(
				`The suggested name "${suggestion}" for ${entryName} is over the limit of ${NAME_MAX} characters: run \`fullrag keys migrate\` without --yes to choose a name.`,
			);
		}
		const name = yes ? suggestion : await askMigrateName(deps, suggestion, taken, keyHashes);
		taken.add(name);
		chosen.push({ name, tenants, access: apiKey.access, hash: candidate.hash });
		if (apiKey.tenants === "*") narrowed.push({ name, tenants });
	}
	if (chosen.length === 0) {
		// Every entry with "*" was skipped: nothing to move, nothing stored.
		return migrateDone(deps, candidates.length, 0, skipped);
	}

	// The summary and one confirmation, the default no, as revoke. --yes skips it.
	say(deps.io, "The keys to move:\n");
	for (const { name, tenants, access } of chosen) {
		say(deps.io, `  ${name}: ${tenants.join(", ")} (${access})\n`);
	}
	if (!yes) {
		const plural = chosen.length === 1 ? "key" : "keys";
		say(
			deps.io,
			`Move ${chosen.length} ${plural} to the file? The applications keep the same keys. [y/N] `,
		);
		const answer = await deps.io.line();
		if (answer === null) throw new ExpectedFailure("Cancelled.");
		if (!isYes(answer)) {
			say(deps.io, "Cancelled.\n");
			return 0;
		}
	}

	// One change: all of them, or none. The hashes go in; the keys never leave this program.
	await deps.store.migrateKeys(chosen);
	return migrateDone(deps, candidates.length, chosen.length, skipped, narrowed);
}

/** Hidden: the backup writes the keys file out through it. A missing file is no keys: empty. */
async function keysExport(deps: CliDeps): Promise<number> {
	// The keys as the service reads them: normalized, and valid by construction.
	const records = await deps.store.load();
	if (records.length === 0) return 0;
	deps.io.out(`${JSON.stringify({ version: 1, keys: records }, null, "\t")}\n`);
	return 0;
}

/** Hidden: `make restore-keys` sends the backup file in; the store validates and writes it.
 * The whole input is read at once: a backup arrives in chunks of any size. */
async function keysImport(deps: CliDeps): Promise<number> {
	const text = await deps.io.readAll();
	if (text.trim().length === 0) {
		throw new ExpectedFailure("The keys to import are empty: send the backup file.");
	}
	const count = await deps.store.importText(text);
	say(
		deps.io,
		`Imported ${count} ${count === 1 ? "key" : "keys"}: the service rereads the file without a restart.\n`,
	);
	return 0;
}

// --- tenants ----------------------------------------------------------------------------

async function tenantsCommand(rest: readonly string[], deps: CliDeps): Promise<number> {
	const [sub, ...args] = rest;
	if (sub === undefined || sub === "--help" || sub === "-h" || sub === "help") {
		deps.io.out(helpText(["tenants", ...(sub === "help" ? args : [])]));
		return 0;
	}
	if (sub !== "list") {
		throw new UsageError(`Unknown command "${sub}". Run \`fullrag tenants help\`.`);
	}
	return tenantsList(args, deps);
}

async function tenantsList(args: readonly string[], deps: CliDeps): Promise<number> {
	const { flags, rest } = parseArgs(args, [], []);
	if (flags.has("help")) {
		deps.io.out(helpText(["tenants", "list"]));
		return 0;
	}
	if (rest.length > 0) throw new UsageError(`Unexpected argument "${rest[0]}".`);
	const apiKeys = readApiKeys(deps);
	const records = await deps.store.list();
	// The tenants: the ones named in API_KEYS and the ones of the stored keys, unique. "*" is
	// not a name; a tenant reached only through "*" opens by name but is not listed.
	const names = new Set<string>();
	for (const apiKey of apiKeys) {
		if (apiKey.tenants !== "*") {
			for (const tenant of apiKey.tenants) names.add(tenant);
		}
	}
	for (const record of records) {
		for (const tenant of record.tenants) names.add(tenant);
	}
	const ordered = [...names].sort();
	if (ordered.length === 0) {
		say(deps.io, "No tenants. Create a key with `fullrag keys create`.\n");
		return 0;
	}
	// The documents: one count per tenant through Qdrant. If Qdrant or the configuration
	// fails, the tenants still show, with `?` as the count and one line on stderr.
	let failed: string | null = null;
	const rows: string[][] = [["TENANT", "DOCUMENTS", "KEYS"]];
	for (const name of ordered) {
		let count = "?";
		if (failed === null) {
			try {
				count = String(await deps.countDocuments(authorizeOperator(name)));
			} catch (error) {
				failed = firstLine(error);
				count = "?";
			}
		}
		// The names of the keys of the tenant, with their access; the keys of API_KEYS as
		// `.env entry <n>`.
		const keys: string[] = [];
		apiKeys.forEach((apiKey, index) => {
			if (apiKey.tenants === "*" || [...apiKey.tenants].includes(name)) {
				keys.push(`${apiKeyEntryName(index)} (${apiKey.access})`);
			}
		});
		for (const record of records) {
			if (record.tenants.includes(name)) keys.push(`${record.name} (${record.access})`);
		}
		rows.push([name, count, keys.join(", ")]);
	}
	deps.io.out(table(rows));
	if (failed !== null) {
		deps.io.err(`The documents could not be counted: ${failed}\n`);
	}
	return 0;
}

// --- the menu ----------------------------------------------------------------------------

/**
 * The reserved exit codes of the menu round. The launcher's session loop (`scripts/fullrag`,
 * which runs the menu as a child round marked `FULLRAG_SESSION=1` and passes `FULLRAG_MENU=1`
 * to the program) reads them to decide what comes next: quit ends the session, the way back
 * shows the menu again at once, and the Update item runs the update from the session. The
 * launcher names the same constants in its own comment.
 * Without `FULLRAG_MENU=1` — `pnpm cli`, the tests — the menu answers 0, as before: the codes
 * belong to the session, not to the program.
 */
const MENU_QUIT = 10;
const MENU_BACK = 11;
const MENU_UPDATE = 12;
// Choosing an admin address answers MENU_ADMIN_BASE + its index — 0 to 7, the most addresses the
// round offers — and the round opens that address. Named in scripts/fullrag too, as the codes
// above are.
const MENU_ADMIN_BASE = 20;

/** A release tag, the same pattern as the scripts: v0.0.0. The launcher validates FULLRAG_UPDATE
 * before it passes it; the program validates it again before printing it. */
const RELEASE_TAG_PATTERN = /^v[0-9]+\.[0-9]+\.[0-9]+$/;

/** What the menu round answers for `code`: the reserved one with FULLRAG_MENU=1, 0 without it. */
function menuExit(deps: CliDeps, code: number): number {
	return deps.env.FULLRAG_MENU === "1" ? code : 0;
}

const MENU_ITEMS = [
	{ label: "Create keys", description: "create one key, or a pair to search and index" },
	{ label: "List keys", description: "show the keys, their tenants and access" },
	{ label: "Rotate a key", description: "give a key a new value" },
	{ label: "Revoke a key", description: "stop a key from working" },
	{ label: "List tenants", description: "show the tenants and their documents" },
	{ label: "Help", description: "show the help of the command" },
	{ label: "Quit", description: "leave the menu" },
] as const;

/** The item that moves the keys of API_KEYS: after "List keys", and only when API_KEYS has a
 * key the store does not keep (hasKeysToMigrate). */
const MOVE_KEYS_ITEM: MenuChoice = {
	label: "Move the keys of .env",
	description: "keep the same keys, stored as hashes",
};

/** An address the round may offer: `http://localhost:<port>/admin` or `http://<ipv4>:<port>/admin`.
 * Another host, no port, a port out of range or a path after `/admin` is not one. */
const ADMIN_URL_PATTERN =
	/^http:\/\/(localhost|([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})):([0-9]{1,5})\/admin$/;

/** The addresses of FULLRAG_ADMIN_URLS (space separated) that are a valid admin address, in the
 * order they came; the others are dropped. The launcher only offers valid ones, so this drops
 * nothing in practice — it is the guard against a malformed value ever reaching the menu. */
function parseAdminUrls(raw: string | undefined): string[] {
	if (raw === undefined || raw.trim() === "") return [];
	const urls: string[] = [];
	for (const candidate of raw.split(/\s+/)) {
		if (candidate === "") continue;
		const match = ADMIN_URL_PATTERN.exec(candidate);
		if (match === null) continue;
		if (match[1] !== "localhost") {
			// An IPv4: each of the four numbers at most 255.
			if (match.slice(2, 6).some((octet) => Number(octet) > 255)) continue;
		}
		const port = Number(match[6]);
		if (port < 1 || port > 65535) continue;
		urls.push(candidate);
	}
	return urls;
}

/** Whether the address is the localhost one: `http://localhost:<port>/admin`. */
function isLocalhostUrl(url: string): boolean {
	return url.startsWith("http://localhost:");
}

/** The menu items without the Update one: the admin one before Help when it is a session round
 * (`FULLRAG_MENU=1`) — the launcher's round offers the addresses, and only then. The program
 * never opens a browser itself; it answers the index and the round opens it. */
function menuBase(deps: CliDeps): readonly MenuChoice[] {
	if (deps.env.FULLRAG_MENU !== "1") return MENU_ITEMS;
	const admin: MenuChoice = {
		label: "Open the admin panel",
		description: "open the panel in a browser",
	};
	const help = MENU_ITEMS.findIndex((item) => item.label === "Help");
	return [...MENU_ITEMS.slice(0, help), admin, ...MENU_ITEMS.slice(help)];
}

/** Whether the menu offers the Move item: API_KEYS has a valid entry whose hash the store does
 * not keep. An invalid API_KEYS or a store that cannot be read hides the item — the menu never
 * fails on it, it simply has nothing to move. */
async function hasKeysToMigrate(deps: CliDeps): Promise<boolean> {
	const raw = deps.env.API_KEYS;
	if (raw === undefined || raw === "") return false;
	let apiKeys: ApiKey[];
	let records: StoredKeyRecord[];
	try {
		apiKeys = parseApiKeys(raw);
		records = await deps.store.load();
	} catch {
		return false;
	}
	const stored = new Set<string>();
	for (const record of records) {
		stored.add(record.hash);
		if (record.previous_hash !== undefined) stored.add(record.previous_hash);
	}
	return apiKeys.some((apiKey) => !stored.has(hashKey(apiKey.key)));
}

/** The menu items: the base ones (menuBase), and the Move one after "List keys" when API_KEYS
 * has a key the store does not keep. The numbers choose by position, as always: the items
 * around the Move one shift with it, and without it the menu is the one it always was. */
async function menuItems(deps: CliDeps): Promise<readonly MenuChoice[]> {
	const base: MenuChoice[] = [...menuBase(deps)];
	if (await hasKeysToMigrate(deps)) {
		const list = base.findIndex((item) => item.label === "List keys");
		base.splice(list + 1, 0, MOVE_KEYS_ITEM);
	}
	return base;
}

/** The "Open the admin panel" item, in a session round: the addresses the round offered, as a
 * menu. Choosing one answers MENU_ADMIN_BASE + its index and the round opens it; Esc or q goes
 * back. The panel off and the no-address cases say so and answer 0, so the session pauses. */
async function openAdminPanel(deps: CliDeps): Promise<number> {
	const { io } = deps;
	// The panel off: the same reading of ENABLE_ADMIN the boot uses (readFlag, from config.ts).
	if (!readFlag(deps.env.ENABLE_ADMIN, false)) {
		say(
			io,
			"The admin panel is off. Set ENABLE_ADMIN=true and ADMIN_KEY in .env and run `make up`.\n",
		);
		return 0;
	}
	const urls = parseAdminUrls(deps.env.FULLRAG_ADMIN_URLS);
	if (urls.length === 0) {
		say(io, "The service publishes no address this machine can open.\n");
		return 0;
	}
	// A non-localhost address is plain HTTP: the admin key crosses the network unencrypted.
	// Described, so the operator knows before choosing. localhost carries no warning. The
	// description stays short enough to be read whole at 80 columns, next to the address: the
	// menu cuts each line to the columns. The launcher prints the warning in full.
	const choices: MenuChoice[] = urls.map((url) => ({
		label: url,
		description: isLocalhostUrl(url) ? undefined : "plain HTTP: the admin key is not encrypted",
	}));
	const chosen = await pick(io, deps.keys, choices, colorMode(deps.env, io.tty));
	// Esc or q in the list: back to the menu without doing anything (MENU_BACK).
	if (chosen === null) return menuExit(deps, MENU_BACK);
	return menuExit(deps, MENU_ADMIN_BASE + chosen);
}

/** `fullrag` alone in a terminal: the title, the version and the menu. */
async function runMenu(deps: CliDeps): Promise<number> {
	const { io, keys } = deps;
	const mode = colorMode(deps.env, io.tty);
	// Every round the title lands on the first row of a clean screen: the cursor home and the
	// screen cleared below it — never `\x1b[3J`, which would erase the operator's history.
	// TERM=dumb gets nothing of it; NO_COLOR does clear, it is about color. Only the menu
	// clears: no other command does.
	if (deps.env.TERM !== "dumb") io.out("\x1b[H\x1b[J");
	// The title: the ASCII art in a gradient over the lines, or one plain line under 64
	// columns. 0 or unknown columns are treated as 80 by the io.
	if (io.columns < 64) {
		io.out("FULL RAG\n");
	} else {
		const lines = titleLines();
		lines.forEach((line, index) => {
			io.out(`${style(line, gradientAt(LOGO_COLORS, index / (lines.length - 1)), mode)}\n`);
		});
	}
	io.out(`${dim(`v${VERSION} · API keys and tenants`, mode)}\n\n`);
	// The update the launcher's cache offers, when there is one: the first item of the menu, but
	// the selection starts at Create keys, as always. FULLRAG_UPDATE is validated before it is
	// printed: only a release tag goes on the screen.
	const update =
		deps.env.FULLRAG_UPDATE !== undefined && RELEASE_TAG_PATTERN.test(deps.env.FULLRAG_UPDATE)
			? deps.env.FULLRAG_UPDATE
			: undefined;
	// The base items: the admin one before Help when it is a session round (menuBase), and the
	// Move one after List keys when API_KEYS has a key the store does not keep (menuItems).
	const base = await menuItems(deps);
	const items =
		update === undefined
			? base
			: [
					{
						label: `Update (${update} available)`,
						description: "see what changed and install it",
					},
					...base,
				];
	const chosen = await pick(io, keys, items, mode, update === undefined ? 0 : 1);
	// q or Esc in the menu leaves it: that is the Quit (MENU_QUIT, named in scripts/fullrag).
	if (chosen === null) return menuExit(deps, MENU_QUIT);
	// The Update item is first when there is one; choosing it runs the update in the session
	// (MENU_UPDATE, named in scripts/fullrag too).
	if (update !== undefined && chosen === 0) return menuExit(deps, MENU_UPDATE);
	const action = base[chosen - (update === undefined ? 0 : 1)]?.label ?? "Quit";
	switch (action) {
		case "Create keys":
			return keysCreate([], deps);
		case "List keys":
			return keysList([], deps);
		case "Move the keys of .env":
			return keysMigrate([], deps);
		case "Rotate a key":
			return pickStoredKey(deps, "rotate");
		case "Revoke a key":
			return pickStoredKey(deps, "revoke");
		case "List tenants":
			return tenantsList([], deps);
		case "Open the admin panel":
			return openAdminPanel(deps);
		case "Help":
			io.out(helpText([]));
			return 0;
		case "Quit":
			return menuExit(deps, MENU_QUIT);
		default:
			// Every item of the menu has a case above; this keeps the function whole for the
			// typechecker. Unreachable: `action` is always the label of an item just drawn.
			return 0;
	}
}

/** Rotate and Revoke let the user pick from the stored keys. */
async function pickStoredKey(deps: CliDeps, action: "rotate" | "revoke"): Promise<number> {
	const views = await deps.store.list();
	if (views.length === 0) {
		say(deps.io, "There are no stored keys.\n");
		return 0;
	}
	const names = views.map((view) => view.name);
	const chosen = await pick(deps.io, deps.keys, names, colorMode(deps.env, deps.io.tty));
	// Esc or q in the list of keys: went back without doing anything — the session shows the
	// menu again at once, with no pause (MENU_BACK, named in scripts/fullrag too).
	if (chosen === null) return menuExit(deps, MENU_BACK);
	const name = names[chosen];
	if (name === undefined) return 0;
	return action === "rotate" ? keysRotate([name], deps) : keysRevoke([name], deps);
}
