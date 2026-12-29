import { KeyStore } from "../services/key-store.js";
import { VectorStore } from "../services/vector-store.js";
import type { AuthorizedTenant } from "../utils/tenant.js";
import { processIo, processKeyReader } from "./io.js";
import { type CliDeps, runCli } from "./run.js";

/**
 * The keys file of the service, read straight from the environment: the keys commands never need
 * the rest of the configuration, so the CLI does not load it — only this setting and API_KEYS.
 */
function keysFile(env: NodeJS.ProcessEnv): string {
	return env.KEYS_FILE === undefined || env.KEYS_FILE === "" ? "data/keys.json" : env.KEYS_FILE;
}

/**
 * Counts the documents of a tenant through Qdrant, with the settings of the environment. The
 * store is built once per command, at the first count: building it per tenant would print the
 * Qdrant client's warning about the api key over http once per tenant.
 */
function buildStore(env: NodeJS.ProcessEnv): VectorStore {
	// The Qdrant client prints `console.warn` when the api key goes over http, and there is no
	// option that silences it: the command keeps the warning out of its output by silencing
	// only the construction, which warns and throws nothing else. A real error is a throw, and
	// is never hidden.
	const warn = console.warn;
	console.warn = () => {};
	try {
		return new VectorStore({
			url: env.QDRANT_URL ?? "http://localhost:6333",
			...(env.QDRANT_API_KEY !== undefined &&
				env.QDRANT_API_KEY !== "" && { apiKey: env.QDRANT_API_KEY }),
			collection: env.QDRANT_COLLECTION ?? "knowledge_base",
			embeddingModel: env.EMBEDDING_MODEL ?? "BAAI/bge-m3",
			dimensions: Number(env.EMBEDDING_DIMENSIONS ?? 1024),
		});
	} finally {
		console.warn = warn;
	}
}

function countDocuments(env: NodeJS.ProcessEnv) {
	let store: VectorStore | undefined;
	return async (tenant: AuthorizedTenant): Promise<number> => {
		store ??= buildStore(env);
		return store.countDocuments(tenant);
	};
}

const deps: CliDeps = {
	io: processIo(),
	keys: processKeyReader(),
	env: process.env,
	store: new KeyStore(keysFile(process.env)),
	countDocuments: countDocuments(process.env),
};

// A signal that ends the program: the menu hides the cursor while it moves, and the program
// can end before the menu shows it again — the cursor is shown here, when the process receives
// the signal, so the terminal is not left with it hidden. Only on a terminal: a pipe holds no
// cursor. The code is the one of the signal, as a shell reports it.
for (const [signal, code] of [
	["SIGINT", 130],
	["SIGTERM", 143],
	["SIGHUP", 129],
] as const) {
	process.on(signal, () => {
		if (process.stdout.isTTY === true) process.stdout.write("\x1b[?25h");
		process.exit(code);
	});
}

runCli(process.argv.slice(2), deps).then(
	(code) => {
		process.exitCode = code;
	},
	() => {
		// runCli answers every failure with one line; this is only the guard that the process
		// never ends with a stack trace, which could hold a secret.
		deps.io.err("fullrag: unexpected error.\n");
		process.exitCode = 1;
	},
);
