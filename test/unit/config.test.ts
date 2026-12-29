import { describe, expect, it } from "vitest";
import { loadConfig, parseApiKeys, readFlag } from "../../src/config.js";

const KEY = "0123456789abcdef";
const OTHER = "fedcba9876543210";
const env = { API_KEYS: `${KEY}:app-financeiro`, EMBEDDING_BASE_URL: "http://localhost:8081/v1" };

describe("parseApiKeys", () => {
	it("reads tenants and the admin wildcard", () => {
		expect(parseApiKeys(`${KEY}:a|b, ${KEY}x:*`)).toEqual([
			{ key: KEY, tenants: new Set(["a", "b"]), access: "write" },
			{ key: `${KEY}x`, tenants: "*", access: "write" },
		]);
	});
	it("reads the read-only third part", () => {
		expect(parseApiKeys(`${KEY}:a:read`)).toEqual([
			{ key: KEY, tenants: new Set(["a"]), access: "read" },
		]);
		expect(parseApiKeys(`${KEY}:a|b:read`)).toEqual([
			{ key: KEY, tenants: new Set(["a", "b"]), access: "read" },
		]);
		expect(parseApiKeys(`${KEY}:*:read`)).toEqual([{ key: KEY, tenants: "*", access: "read" }]);
	});
	it("keeps `key:read` a read-write key of a tenant called `read`", () => {
		expect(parseApiKeys(`${KEY}:read`)).toEqual([
			{ key: KEY, tenants: new Set(["read"]), access: "write" },
		]);
	});
	it("trims the parts, as it always did", () => {
		expect(parseApiKeys(`  ${KEY} : a | b : read  `)).toEqual([
			{ key: KEY, tenants: new Set(["a", "b"]), access: "read" },
		]);
	});
	it.each(["", KEY, "short:a", `${KEY}:`, `${KEY}:a|*`, `${KEY}:a,${KEY}:b`])(
		"refuses %j without showing the key",
		(raw) => {
			expect(() => parseApiKeys(raw)).toThrow();
			try {
				parseApiKeys(raw);
			} catch (error) {
				expect(String(error)).not.toContain(KEY);
			}
		},
	);
	it.each(["write", "READ", "", "reads", "banana"])(
		"refuses the third part %j with the position, never the entry",
		(third) => {
			const raw = `${KEY}:ok,${OTHER}:secret-tenant:${third}`;
			expect(() => parseApiKeys(raw)).toThrow("entry 2");
			try {
				parseApiKeys(raw);
			} catch (error) {
				const message = String(error);
				expect(message).not.toContain(OTHER);
				expect(message).not.toContain("secret-tenant");
				// The empty suffix is in no message to begin with; the others must not appear.
				if (third !== "") expect(message).not.toContain(third);
			}
		},
	);
	it("refuses a fourth part with the position, never the entry", () => {
		const raw = `${KEY}:ok,${OTHER}:secret-tenant:read:extra`;
		expect(() => parseApiKeys(raw)).toThrow("entry 2");
		try {
			parseApiKeys(raw);
		} catch (error) {
			const message = String(error);
			expect(message).not.toContain(OTHER);
			expect(message).not.toContain("secret-tenant");
			expect(message).not.toContain("extra");
		}
	});
});

describe("loadConfig", () => {
	it("applies the defaults, also to empty values", () => {
		expect(loadConfig({ ...env, EMBEDDING_API_KEY: "", QDRANT_COLLECTION: "" })).toMatchObject({
			EMBEDDING_API_KEY: "not-needed",
			EMBEDDING_DIMENSIONS: 1024,
			QDRANT_COLLECTION: "knowledge_base",
			URL_ALLOW_PRIVATE_HOSTS: false,
			RATE_LIMIT_PER_MINUTE: 300,
		});
	});
	it("names the setting that is wrong", () => {
		expect(() => loadConfig({ ...env, CHUNK_OVERLAP_CHARS: "500" })).toThrow("CHUNK_OVERLAP_CHARS");
		expect(() => loadConfig({ ...env, RATE_LIMIT_PER_MINUTE: "-1" })).toThrow(
			"RATE_LIMIT_PER_MINUTE",
		);
		expect(() => loadConfig({ ...env, RATE_LIMIT_PER_MINUTE: "1.5" })).toThrow(
			"RATE_LIMIT_PER_MINUTE",
		);
	});
	it("takes no keys when API_KEYS is missing or empty, and stops for text with no valid entry", () => {
		expect(loadConfig({ ...env, API_KEYS: undefined }).API_KEYS).toEqual([]);
		expect(loadConfig({ ...env, API_KEYS: "" }).API_KEYS).toEqual([]);
		expect(() => loadConfig({ ...env, API_KEYS: ",," })).toThrow("API_KEYS");
	});
	it("defaults the keys file to data/keys.json, relative to the working directory", () => {
		expect(loadConfig(env).KEYS_FILE).toBe("data/keys.json");
		expect(loadConfig({ ...env, KEYS_FILE: "/app/data/keys.json" }).KEYS_FILE).toBe(
			"/app/data/keys.json",
		);
	});
	it("reads the rate limit, including 0 which turns it off", () => {
		expect(loadConfig({ ...env, RATE_LIMIT_PER_MINUTE: "0" })).toMatchObject({
			RATE_LIMIT_PER_MINUTE: 0,
		});
		expect(loadConfig({ ...env, RATE_LIMIT_PER_MINUTE: "60" })).toMatchObject({
			RATE_LIMIT_PER_MINUTE: 60,
		});
	});
	it("reads a read-only key through the whole config", () => {
		const config = loadConfig({ ...env, API_KEYS: `${KEY}:app-financeiro:read` });
		expect(config.API_KEYS).toEqual([
			{ key: KEY, tenants: new Set(["app-financeiro"]), access: "read" },
		]);
	});
	it("stops the boot for an unknown third part, without showing the key", () => {
		expect(() => loadConfig({ ...env, API_KEYS: `${KEY}:app:write` })).toThrow("API_KEYS");
		try {
			loadConfig({ ...env, API_KEYS: `${KEY}:app:write` });
		} catch (error) {
			expect(String(error)).not.toContain(KEY);
		}
	});
});

const ADMIN_KEY = "admin-panel-key-0123456789abcdef"; // 32 characters
const SHORT_ADMIN_KEY = "admin-panel-key-0123456"; // 23 characters, one short

describe("the admin panel setting", () => {
	it("is off by default and reads the key when on", () => {
		expect(loadConfig({ ...env })).toMatchObject({ ENABLE_ADMIN: false });
		expect(loadConfig({ ...env, ENABLE_ADMIN: "true", ADMIN_KEY })).toMatchObject({
			ENABLE_ADMIN: true,
			ADMIN_KEY,
		});
	});
	it("does not check ADMIN_KEY at all when the panel is off", () => {
		expect(() => loadConfig({ ...env, ADMIN_KEY: SHORT_ADMIN_KEY })).not.toThrow();
		expect(() => loadConfig({ ...env, ENABLE_ADMIN: "false", ADMIN_KEY })).not.toThrow();
		expect(() => loadConfig({ ...env, ENABLE_ADMIN: "false", ADMIN_KEY: KEY })).not.toThrow();
	});
	it("stops the boot for a missing or empty key", () => {
		expect(() => loadConfig({ ...env, ENABLE_ADMIN: "true" })).toThrow("ADMIN_KEY");
		expect(() => loadConfig({ ...env, ENABLE_ADMIN: "true", ADMIN_KEY: "" })).toThrow("ADMIN_KEY");
	});
	it("stops the boot for a key shorter than 24 characters, without showing it", () => {
		expect(() => loadConfig({ ...env, ENABLE_ADMIN: "true", ADMIN_KEY: SHORT_ADMIN_KEY })).toThrow(
			"ADMIN_KEY",
		);
		try {
			loadConfig({ ...env, ENABLE_ADMIN: "true", ADMIN_KEY: SHORT_ADMIN_KEY });
		} catch (error) {
			expect(String(error)).not.toContain(SHORT_ADMIN_KEY);
		}
	});
	it("accepts exactly 24 characters", () => {
		expect(loadConfig({ ...env, ENABLE_ADMIN: "true", ADMIN_KEY: "x".repeat(24) })).toMatchObject({
			ENABLE_ADMIN: true,
			ADMIN_KEY: "x".repeat(24),
		});
	});
	it("stops the boot for a key that repeats one of API_KEYS, without showing it", () => {
		const keys = `${KEY}:app-financeiro,${ADMIN_KEY}:*`;
		expect(() => loadConfig({ ...env, API_KEYS: keys, ENABLE_ADMIN: "true", ADMIN_KEY })).toThrow(
			"ADMIN_KEY",
		);
		try {
			loadConfig({ ...env, API_KEYS: keys, ENABLE_ADMIN: "true", ADMIN_KEY });
		} catch (error) {
			expect(String(error)).not.toContain(ADMIN_KEY);
		}
	});
	it("trims a valid key, so padding spaces are not part of it", () => {
		expect(
			loadConfig({ ...env, ENABLE_ADMIN: "true", ADMIN_KEY: `  ${ADMIN_KEY}  ` }),
		).toMatchObject({ ENABLE_ADMIN: true, ADMIN_KEY });
	});
	it("refuses a padded API key, which trims to the key itself", () => {
		const longKey = "0123456789abcdef01234567"; // 24 characters, an API key
		const keys = `${KEY}:app-financeiro,${longKey}:*`;
		const padded = ` ${longKey} `;
		expect(() =>
			loadConfig({ ...env, API_KEYS: keys, ENABLE_ADMIN: "true", ADMIN_KEY: padded }),
		).toThrow("ADMIN_KEY");
		try {
			loadConfig({ ...env, API_KEYS: keys, ENABLE_ADMIN: "true", ADMIN_KEY: padded });
		} catch (error) {
			expect(String(error)).not.toContain(longKey);
		}
	});
	it("refuses 24 blanks, which trim to nothing", () => {
		expect(() => loadConfig({ ...env, ENABLE_ADMIN: "true", ADMIN_KEY: " ".repeat(24) })).toThrow(
			"ADMIN_KEY",
		);
	});
	it("accepts 500 characters and refuses 501, without showing the key", () => {
		expect(loadConfig({ ...env, ENABLE_ADMIN: "true", ADMIN_KEY: "k".repeat(500) })).toMatchObject({
			ADMIN_KEY: "k".repeat(500),
		});
		const over = "k".repeat(501);
		expect(() => loadConfig({ ...env, ENABLE_ADMIN: "true", ADMIN_KEY: over })).toThrow(
			"ADMIN_KEY",
		);
		try {
			loadConfig({ ...env, ENABLE_ADMIN: "true", ADMIN_KEY: over });
		} catch (error) {
			expect(String(error)).not.toContain(over);
		}
	});
});

// The `fullrag` menu reads ENABLE_ADMIN without loading the whole configuration, through this one
// reading — the rule the schema's `flag` also uses, so the two never differ.
describe("readFlag, the boolean reading the menu shares with the schema", () => {
	it('reads only "true" as on', () => {
		expect(readFlag("true", false)).toBe(true);
		expect(readFlag("true", true)).toBe(true);
		expect(readFlag("false", false)).toBe(false);
		expect(readFlag("false", true)).toBe(false);
	});
	it("falls back when the value is absent or empty", () => {
		expect(readFlag(undefined, false)).toBe(false);
		expect(readFlag("", false)).toBe(false);
		expect(readFlag(undefined, true)).toBe(true);
		expect(readFlag("", true)).toBe(true);
	});
	it("reads anything else as off — the schema refuses it at the boot", () => {
		expect(readFlag("yes", false)).toBe(false);
		expect(readFlag("1", false)).toBe(false);
		expect(readFlag("TRUE", false)).toBe(false);
	});
	it("agrees with the schema on ENABLE_ADMIN", () => {
		expect(loadConfig({ ...env, ENABLE_ADMIN: "true", ADMIN_KEY }).ENABLE_ADMIN).toBe(
			readFlag("true", false),
		);
		expect(loadConfig({ ...env }).ENABLE_ADMIN).toBe(readFlag(undefined, false));
		expect(loadConfig({ ...env, ENABLE_ADMIN: "false" }).ENABLE_ADMIN).toBe(
			readFlag("false", false),
		);
	});
});
