import { describe, expect, it } from "vitest";
import { loadConfig, parseApiKeys } from "../../src/config.js";

const KEY = "0123456789abcdef";
const env = { API_KEYS: `${KEY}:app-financeiro`, EMBEDDING_BASE_URL: "http://localhost:8081/v1" };

describe("parseApiKeys", () => {
	it("reads tenants and the admin wildcard", () => {
		expect(parseApiKeys(`${KEY}:a|b, ${KEY}x:*`)).toEqual([
			{ key: KEY, tenants: new Set(["a", "b"]) },
			{ key: `${KEY}x`, tenants: "*" },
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
		expect(() => loadConfig({ ...env, API_KEYS: undefined })).toThrow("API_KEYS");
		expect(() => loadConfig({ ...env, RATE_LIMIT_PER_MINUTE: "-1" })).toThrow(
			"RATE_LIMIT_PER_MINUTE",
		);
		expect(() => loadConfig({ ...env, RATE_LIMIT_PER_MINUTE: "1.5" })).toThrow(
			"RATE_LIMIT_PER_MINUTE",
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
});
