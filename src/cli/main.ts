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

/** Counts the documents of a tenant through Qdrant, with the settings of the environment. */
function countDocuments(env: NodeJS.ProcessEnv) {
	return async (tenant: AuthorizedTenant): Promise<number> => {
		const store = new VectorStore({
			url: env.QDRANT_URL ?? "http://localhost:6333",
			...(env.QDRANT_API_KEY !== undefined &&
				env.QDRANT_API_KEY !== "" && { apiKey: env.QDRANT_API_KEY }),
			collection: env.QDRANT_COLLECTION ?? "knowledge_base",
			embeddingModel: env.EMBEDDING_MODEL ?? "BAAI/bge-m3",
			dimensions: Number(env.EMBEDDING_DIMENSIONS ?? 1024),
		});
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
