import { z } from "zod";
import { TENANT_ID_PATTERN } from "./utils/tenant.js";

/** What one API key may do: read only, or read and write. "write" includes reading. */
export type KeyAccess = "read" | "write";

/** What one API key may access: every tenant, or only the listed ones. */
export type TenantGrant = "*" | ReadonlySet<string>;

export interface ApiKey {
	key: string;
	tenants: TenantGrant;
	access: KeyAccess;
}

/**
 * One entry of API_KEYS without the key itself: what the key grants. The panel lists these, so a
 * key can never reach an answer built from them.
 */
export type ApiKeyGrant = Pick<ApiKey, "tenants" | "access">;

/**
 * The name of the API_KEYS entry at position `index`: `fullrag keys list` and the panel API share
 * this one function, so the two never differ. The position, never the key itself.
 */
export function apiKeyEntryName(index: number): string {
	return `.env entry ${index + 1}`;
}

/**
 * Parses `key-a:tenant-1|tenant-2,key-b:*` and `key-c:tenant-3:read`.
 *
 * The access is only ever the THIRD part: `key:tenants:read` makes the key read-only. Any other
 * third part (`write`, `READ`, empty) or a fourth part stops the boot. `key:read` keeps its old
 * meaning: a read-write key of a tenant called `read`.
 */
export function parseApiKeys(raw: string): ApiKey[] {
	const entries = raw
		.split(",")
		.map((entry) => entry.trim())
		.filter(Boolean);
	if (entries.length === 0) throw new Error("at least one key is required");

	const seen = new Set<string>();
	return entries.map((entry, index) => {
		// The position, never the key itself, goes in messages: they end up in logs.
		const where = `entry ${index + 1}`;
		const separator = entry.indexOf(":");
		if (separator === -1) {
			throw new Error(`${where} must look like "key:tenant", "key:*" or "key:tenants:read"`);
		}

		const key = entry.slice(0, separator).trim();
		if (key.length < 16) throw new Error(`${where} has a key shorter than 16 characters`);
		if (seen.has(key)) throw new Error(`${where} repeats a key`);
		seen.add(key);

		let access: KeyAccess = "write";
		let tenantsPart = entry.slice(separator + 1);
		const suffixAt = tenantsPart.indexOf(":");
		if (suffixAt !== -1) {
			const suffix = tenantsPart.slice(suffixAt + 1);
			if (suffix.includes(":")) {
				throw new Error(
					`${where} has too many parts; it must look like "key:tenants" or "key:tenants:read"`,
				);
			}
			if (suffix.trim() !== "read") {
				throw new Error(
					`${where} has an unknown access; the only one is "read", as in "key:tenants:read"`,
				);
			}
			access = "read";
			tenantsPart = tenantsPart.slice(0, suffixAt);
		}

		const tenants = tenantsPart.split("|").map((tenant) => tenant.trim());
		if (tenants.length === 1 && tenants[0] === "*") return { key, tenants: "*", access };
		for (const tenant of tenants) {
			if (!TENANT_ID_PATTERN.test(tenant)) throw new Error(`${where} has an invalid tenant id`);
		}
		return { key, tenants: new Set(tenants), access };
	});
}

/** The rule a boolean setting follows: only "true" is on. The schema below and the `fullrag`
 * menu share it, so a setting is never read two different ways. */
const isOn = (value: string): boolean => value === "true";

const flag = (fallback: boolean) =>
	z
		.enum(["true", "false"])
		.default(fallback ? "true" : "false")
		.transform(isOn);

/**
 * Reads a boolean setting from its raw value — the shared rule above: only "true" is on, and an
 * absent or empty value is `fallback`. The `fullrag` menu reads ENABLE_ADMIN with it, without
 * loading the whole configuration, so the menu and the boot never differ on whether the panel is
 * on. An invalid value is not "on": the schema refuses it at the boot, and here it reads as off.
 */
export function readFlag(raw: string | undefined, fallback: boolean): boolean {
	if (raw === undefined || raw === "") return fallback;
	return isOn(raw);
}

const envSchema = z
	.object({
		HOST: z.string().default("0.0.0.0"),
		PORT: z.coerce.number().int().min(0).max(65535).default(3333),
		LOG_LEVEL: z
			.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"])
			.default("info"),
		ENABLE_API_DOCS: flag(true),

		// Optional: missing or empty gives no keys, and the keys may come from the file below.
		// Text with no valid entry still stops the boot.
		API_KEYS: z
			.string()
			.optional()
			.transform((raw, ctx) => {
				if (raw === undefined || raw === "") return [];
				try {
					return parseApiKeys(raw);
				} catch (error) {
					ctx.addIssue({ code: "custom", message: (error as Error).message });
					return z.NEVER;
				}
			}),

		// Where the keys kept as hashes live, relative to the working directory. The service
		// rereads it without a restart; the `fullrag` command manages it.
		KEYS_FILE: z.string().default("data/keys.json"),

		QDRANT_URL: z.url().default("http://localhost:6333"),
		QDRANT_API_KEY: z.string().optional(),
		QDRANT_COLLECTION: z
			.string()
			.regex(/^[a-zA-Z0-9_-]+$/)
			.default("knowledge_base"),

		EMBEDDING_BASE_URL: z.url(),
		// The SDK refuses an empty key, while most local servers do not check it.
		EMBEDDING_API_KEY: z.string().default("not-needed"),
		EMBEDDING_MODEL: z.string().min(1).default("BAAI/bge-m3"),
		EMBEDDING_DIMENSIONS: z.coerce.number().int().positive().default(1024),
		EMBEDDING_SEND_DIMENSIONS: flag(false),
		EMBEDDING_BATCH_SIZE: z.coerce.number().int().positive().default(16),
		EMBEDDING_TIMEOUT_MS: z.coerce.number().int().positive().default(60_000),
		EMBEDDING_DOCUMENT_PREFIX: z.string().default(""),
		EMBEDDING_QUERY_PREFIX: z.string().default(""),

		// Reserved for a future generation endpoint. Nothing reads them yet.
		LLM_BASE_URL: z.url().optional(),
		LLM_API_KEY: z.string().optional(),
		LLM_MODEL: z.string().optional(),

		CHUNK_MAX_CHARS: z.coerce.number().int().min(50).default(800),
		CHUNK_OVERLAP_CHARS: z.coerce.number().int().min(0).default(150),

		MAX_UPLOAD_MB: z.coerce.number().positive().default(20),
		URL_FETCH_TIMEOUT_MS: z.coerce.number().int().positive().default(15_000),
		URL_ALLOW_PRIVATE_HOSTS: flag(false),

		// Requests per API key per minute on /v1. 0 turns the limit off.
		RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(0).default(300),

		// Admin panel at /admin. Off by default; the refine below checks ADMIN_KEY only when on.
		// The key is trimmed, so padding spaces cannot make it look different from an API key.
		ENABLE_ADMIN: flag(false),
		ADMIN_KEY: z.string().trim().optional(),
	})
	.refine((env) => env.CHUNK_OVERLAP_CHARS <= env.CHUNK_MAX_CHARS / 2, {
		path: ["CHUNK_OVERLAP_CHARS"],
		message: "must be at most half of CHUNK_MAX_CHARS",
	})
	.superRefine((env, ctx) => {
		// The admin key is checked only when the panel is on, and the message never contains
		// the key: configuration errors end up in logs.
		if (!env.ENABLE_ADMIN) return;
		const issue = (message: string) =>
			ctx.addIssue({ code: "custom", path: ["ADMIN_KEY"], message });
		if (!env.ADMIN_KEY) {
			issue("is required when ENABLE_ADMIN is true");
		} else if (env.ADMIN_KEY.length < 24) {
			issue("must have at least 24 characters");
		} else if (env.ADMIN_KEY.length > 500) {
			// The login body accepts at most 500 characters, so a longer key could never sign in.
			issue("must have at most 500 characters");
		} else if (env.API_KEYS.some(({ key }) => key === env.ADMIN_KEY)) {
			issue("must differ from every key in API_KEYS");
		}
	});

export type Config = z.infer<typeof envSchema>;

/** Reads and validates the environment, so a bad setting stops the boot instead of a request. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
	// `FOO=` in a .env file means "not set". Prefixes are the exception, but empty is their default.
	const defined = Object.fromEntries(Object.entries(env).filter(([, value]) => value !== ""));
	const result = envSchema.safeParse(defined);
	if (!result.success) {
		throw new Error(`Invalid configuration:\n${z.prettifyError(result.error)}`);
	}
	return result.data;
}
