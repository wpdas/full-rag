import { describe, expect, it, vi } from "vitest";
import { buildApp } from "../../src/app.js";
import { loadConfig, parseApiKeys } from "../../src/config.js";
import type { VectorStore } from "../../src/services/vector-store.js";
import { FakeEmbeddingProvider } from "../helpers/fixtures.js";

// Task 12 (#12), QA. A route of the /v1 scope is replaced by one that declares nothing, so that
// only the wiring in app.ts can stop the boot: without its onRoute hook this file fails.
vi.mock("../../src/routes/retrieve.js", () => ({
	retrieveRoutes: async (app: { post: (url: string, handler: () => object) => void }) => {
		app.post("/undeclared", () => ({}));
	},
}));

const KEY = "0123456789abcdef";

describe("the access declaration in the app", () => {
	it("stops the boot when a /v1 route declares no access", async () => {
		const config = loadConfig({
			API_KEYS: `${KEY}:a`,
			EMBEDDING_BASE_URL: "http://unused.test",
			LOG_LEVEL: "silent",
		});
		const outcome = await buildApp({
			config,
			store: {} as VectorStore,
			embeddings: new FakeEmbeddingProvider(),
		}).then(
			() => "the app started",
			(error: Error) => error.message,
		);
		expect(outcome).toContain("declares no access");
	});
});

describe("API_KEYS with a wrong access", () => {
	it.each([
		"a:read:read",
		"*:read:read",
		"a|b:write",
		"a:",
		":read",
		"a:READ",
		"a:read:",
		"a:read:x",
		"*:",
		"read:a",
		"a:read|read",
	])("refuses `key:%s` by position, without the key or a part of the entry", (rest) => {
		let message = "";
		try {
			parseApiKeys(`${KEY}x:ok,${KEY}:${rest}`);
		} catch (error) {
			message = String(error);
		}
		expect(message).toContain("entry 2");
		expect(message).not.toContain(KEY);
		expect(message).not.toContain("READ");
	});

	it("accepts `*` and a tenant called `read` as read-only", () => {
		expect(parseApiKeys(`${KEY} : * : read , ${KEY}y:read:read`)).toEqual([
			{ key: KEY, tenants: "*", access: "read" },
			{ key: `${KEY}y`, tenants: new Set(["read"]), access: "read" },
		]);
	});

	it("refuses the same key twice with another access", () => {
		expect(() => parseApiKeys(`${KEY}:a:read,${KEY}:a`)).toThrow("entry 2 repeats a key");
		expect(() => parseApiKeys(`${KEY}:a,${KEY} :a:read`)).toThrow("entry 2 repeats a key");
	});
});
