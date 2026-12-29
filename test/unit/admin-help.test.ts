// biome-ignore-all lint/suspicious/noExplicitAny: modules loaded at run time have no types here

import { readFile } from "node:fs/promises";
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { COPIED_MESSAGE, COPY_FALLBACK_MESSAGE, copyText } from "../../admin/src/lib/clipboard.js";
import {
	CODE_BLOCKS,
	COMMAND_ROWS,
	rateLimitText,
	uploadLimitText,
} from "../../admin/src/lib/help.js";
import { buildApp } from "../../src/app.js";
import { runCli } from "../../src/cli/run.js";
import { loadConfig } from "../../src/config.js";
import { documentBody, listQuery, retrieveBody } from "../../src/routes/schemas.js";
import type { VectorStore } from "../../src/services/vector-store.js";
import { cleanHarness, harness } from "../helpers/cli-harness.js";
import { allElements, type FakeNode, installFakeDom, tick } from "../helpers/fake-dom.js";
import { FakeEmbeddingProvider } from "../helpers/fixtures.js";

/**
 * The help of the panel names commands and calls, and every one of them must be real: each
 * `fullrag ...` the pages show is compared with the help of the command — the program's for the
 * keys and the tenants, the launcher's for the update — and each `curl` with the routes and the
 * fields of `/v1`, as the OpenAPI document and the schemas of the routes answer them.
 */

/** The program runs the keys and the tenants; the launcher (scripts/fullrag) runs the update. */
const LAUNCHER_COMMAND = "update";

/**
 * Every command the pages name, whole: the rows of the table and the lines of the code blocks
 * that are commands. The comment lines and `make` are not commands of the command.
 */
function namedCommands(): string[] {
	const fromBlocks = Object.values(CODE_BLOCKS).flatMap((block) =>
		block.text
			.split("\n")
			.map((line) => line.trim())
			.filter((line) => line.startsWith("fullrag ")),
	);
	return [...new Set([...COMMAND_ROWS.map((row) => row.command), ...fromBlocks])];
}

/** The help of `fullrag update`, from the launcher that owns it: the program never sees it. */
async function launcherUpdateHelp(): Promise<string> {
	const script = await readFile(new URL("../../scripts/fullrag", import.meta.url), "utf8");
	const match = /UPDATE_HELP='([\s\S]*?)'/.exec(script);
	if (match === null) throw new Error("scripts/fullrag holds no UPDATE_HELP");
	return match[1] ?? "";
}

describe("the commands the help names", () => {
	it("names commands that exist: the command answers the help of each one", async () => {
		const commands = namedCommands();
		// The extraction itself is proven: the table and the examples are there to be compared.
		expect(commands).toContain("fullrag keys create");
		expect(commands).toContain("fullrag keys rotate <name> --finish");
		expect(commands).toContain("fullrag update");
		expect(commands.length).toBeGreaterThanOrEqual(9);

		const h = await harness();
		try {
			for (const command of commands) {
				const tokens = command.split(" ").slice(1);
				const first = tokens[0];
				expect(first, command).toBeDefined();
				if (first === LAUNCHER_COMMAND) {
					// The launcher's own command: its help lives in the launcher, and names it.
					expect(await launcherUpdateHelp(), command).toContain(command);
					continue;
				}
				// The path with --help: the program answers the help of the path it knows, or
				// refuses with a usage error — a command the page invented fails here.
				expect(await runCli([...tokens, "--help"], h.deps), command).toBe(0);
			}
		} finally {
			await cleanHarness(h);
		}
	});
});

// --- The curl examples, against the routes and the fields of /v1 ------------------------------

type LooseOperation = {
	parameters?: Array<{ in?: string; name?: string }>;
	requestBody?: { content?: Record<string, { schema?: { properties?: Record<string, unknown> } }> };
};
type OpenApiDoc = { paths: Record<string, Record<string, LooseOperation | undefined>> };

/** The shape the zod schemas of the routes answer with; the structural type keeps it simple. */
type Schema = { safeParse(value: unknown): { success: boolean } };

const BODY_SCHEMAS: Record<string, Schema> = {
	"POST /v1/documents": documentBody,
	"POST /v1/retrieve": retrieveBody,
};
const QUERY_SCHEMAS: Record<string, Schema> = {
	"GET /v1/documents": listQuery,
};

function stubStore(): VectorStore {
	return {
		listDocuments: async () => ({ documents: [], nextCursor: null }),
		search: async () => [],
		isReady: async () => true,
	} as unknown as VectorStore;
}

describe("the curl examples of the help", () => {
	let app: FastifyInstance;

	beforeAll(async () => {
		const config = loadConfig({
			API_KEYS: "fake-key-aaaaaaaa-0001:tenant-a",
			EMBEDDING_BASE_URL: "http://unused.test",
			LOG_LEVEL: "silent",
			CHUNK_MAX_CHARS: "100",
			CHUNK_OVERLAP_CHARS: "20",
		});
		app = await buildApp({ config, store: stubStore(), embeddings: new FakeEmbeddingProvider() });
		await app.ready();
	});

	afterAll(async () => {
		await app.close();
	});

	it("names routes and fields of /v1, and nothing else", () => {
		const examples = Object.values(CODE_BLOCKS).filter((block) => block.text.startsWith("curl"));
		// The design's three: add, ask, list. The count is the proof none was dropped.
		expect(examples).toHaveLength(3);
		const doc = app.swagger() as unknown as OpenApiDoc;

		for (const example of examples) {
			// Every example authenticates with the key of the API, the header the service reads.
			expect(example.text, example.caption).toContain("x-api-key");
			const urlMatch = /\$FULL_RAG_URL(\/v1\/[^"\s\\]*)/.exec(example.text);
			expect(urlMatch, example.caption).not.toBeNull();
			const parts = (urlMatch?.[1] ?? "").split("?");
			const path = parts[0] ?? "";
			const query = parts[1] ?? "";
			const method = example.text.includes(" -d ") ? "post" : "get";
			const operation = doc.paths[path]?.[method];
			expect(operation, `${method.toUpperCase()} ${path} of ${example.caption}`).toBeDefined();
			if (operation === undefined) continue;

			if (method === "post") {
				const bodyMatch = /-d '(\{.*\})'/.exec(example.text);
				expect(bodyMatch, example.caption).not.toBeNull();
				const body: unknown = JSON.parse(bodyMatch?.[1] ?? "{}");
				// The schemas of the routes: strict, so a field outside /v1 fails the parse.
				const schema = BODY_SCHEMAS[`POST ${path}`];
				expect(schema, `${path} has no schema here`).toBeDefined();
				expect(schema?.safeParse(body).success, example.caption).toBe(true);
				// And the OpenAPI document holds every field of the example.
				const properties = operation.requestBody?.content?.["application/json"]?.schema?.properties;
				expect(properties, example.caption).toBeDefined();
				for (const key of Object.keys(body as Record<string, unknown>)) {
					expect(Object.keys(properties ?? {}), `${path} ${key}`).toContain(key);
				}
			} else {
				const params = new URLSearchParams(query);
				expect([...params.keys()].length, example.caption).toBeGreaterThan(0);
				const schema = QUERY_SCHEMAS[`GET ${path}`];
				expect(schema, `${path} has no schema here`).toBeDefined();
				expect(schema?.safeParse(Object.fromEntries(params)).success, example.caption).toBe(true);
				const names = (operation.parameters ?? [])
					.filter((param) => param.in === "query")
					.map((param) => param.name);
				for (const key of params.keys()) {
					expect(names, `${path} ${key}`).toContain(key);
				}
			}
		}
	});
});

// --- The pieces the pages build on ------------------------------------------------------------

describe("copying the text of a code block", () => {
	const selected: string[] = [];
	const said: string[] = [];

	const reset = () => {
		selected.length = 0;
		said.length = 0;
	};

	it("copies through the clipboard, and says Copied", async () => {
		reset();
		const written: string[] = [];
		const outcome = await copyText("fullrag keys create --tenant my-app", {
			clipboard: {
				writeText: async (text) => {
					written.push(text);
				},
			},
			select: (text) => selected.push(text),
			announce: (message) => said.push(message),
		});
		expect(outcome).toBe("copied");
		expect(written).toEqual(["fullrag keys create --tenant my-app"]);
		expect(said).toEqual([COPIED_MESSAGE]);
		// Nothing was selected: the text went through.
		expect(selected).toEqual([]);
	});

	it("says Copied again for a second successful copy", async () => {
		reset();
		const deps = {
			clipboard: {
				writeText: async () => {},
			},
			select: (text: string) => selected.push(text),
			announce: (message: string) => said.push(message),
		};
		expect(await copyText("make install-cli", deps)).toBe("copied");
		expect(await copyText("make install-cli", deps)).toBe("copied");
		expect(said).toEqual([COPIED_MESSAGE, COPIED_MESSAGE]);
		expect(selected).toEqual([]);
	});

	it("copies through the copy command when the clipboard is not there", async () => {
		reset();
		const copied: string[] = [];
		const outcome = await copyText("make install-cli", {
			execCopy: (text) => {
				copied.push(text);
				return true;
			},
			select: (text) => selected.push(text),
			announce: (message) => said.push(message),
		});
		expect(outcome).toBe("copied");
		expect(copied).toEqual(["make install-cli"]);
		expect(said).toEqual([COPIED_MESSAGE]);
		expect(selected).toEqual([]);
	});

	it("selects the text and says so when the copy command is not there", async () => {
		reset();
		const outcome = await copyText("make install-cli", {
			select: (text) => selected.push(text),
			announce: (message) => said.push(message),
		});
		expect(outcome).toBe("selected");
		expect(selected).toEqual(["make install-cli"]);
		expect(said).toEqual([COPY_FALLBACK_MESSAGE]);
	});

	it("takes the way out when the clipboard refuses", async () => {
		reset();
		const outcome = await copyText("make install-cli", {
			clipboard: {
				writeText: async () => {
					throw new Error("not allowed");
				},
			},
			execCopy: () => true,
			select: (text) => selected.push(text),
			announce: (message) => said.push(message),
		});
		expect(outcome).toBe("copied");
		expect(said).toEqual([COPIED_MESSAGE]);
		expect(selected).toEqual([]);
	});

	it("takes the last way out when the clipboard refuses and the command refuses too", async () => {
		reset();
		const outcome = await copyText("make install-cli", {
			clipboard: {
				writeText: async () => {
					throw new Error("not allowed");
				},
			},
			execCopy: () => false,
			select: (text) => selected.push(text),
			announce: (message) => said.push(message),
		});
		expect(outcome).toBe("selected");
		expect(selected).toEqual(["make install-cli"]);
		expect(said).toEqual([COPY_FALLBACK_MESSAGE]);
	});

	it("takes the last way out when the copy command throws", async () => {
		reset();
		const outcome = await copyText("make install-cli", {
			execCopy: () => {
				throw new Error("no such command");
			},
			select: (text) => selected.push(text),
			announce: (message) => said.push(message),
		});
		expect(outcome).toBe("selected");
		expect(selected).toEqual(["make install-cli"]);
		expect(said).toEqual([COPY_FALLBACK_MESSAGE]);
	});
});

describe("the limits the errors page names", () => {
	it("names the numbers of the running configuration, whole or a fraction", () => {
		expect(uploadLimitText({ maxUploadMb: 7, rateLimitPerMinute: 42 })).toBe(
			"The file, page or text is over 7 MB.",
		);
		expect(uploadLimitText({ maxUploadMb: 12.5, rateLimitPerMinute: 42 })).toBe(
			"The file, page or text is over 12.5 MB.",
		);
		expect(rateLimitText({ maxUploadMb: 7, rateLimitPerMinute: 42 })).toBe(
			"The key made over 42 requests in a minute.",
		);
	});

	it("names no number without them", () => {
		expect(uploadLimitText(null)).toBe("The file, page or text is over the upload limit.");
		expect(rateLimitText(null)).toBe("The key made too many requests in a minute.");
	});

	it("says the rate limit is off when the service sets it to zero", () => {
		// "0 requests in a minute" would be a claim the service does not make, and so would
		// "too many requests", which a service with the limit off cannot answer.
		expect(rateLimitText({ maxUploadMb: 7, rateLimitPerMinute: 0 })).toBe(
			"The rate limit is off in this service.",
		);
		expect(rateLimitText({ maxUploadMb: 12.5, rateLimitPerMinute: 0 })).toBe(
			"The rate limit is off in this service.",
		);
		// The upload limit says its own number, a fraction or not, whatever the rate limit is.
		expect(uploadLimitText({ maxUploadMb: 12.5, rateLimitPerMinute: 0 })).toBe(
			"The file, page or text is over 12.5 MB.",
		);
	});
});

// --- The commands of the pages, as the pages render them --------------------------------------

const json = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** The module loaded at run time: the root tsconfig has no jsx for the panel's files. */
const load = (path: string): Promise<any> => import(path);

/** The panel mounted on the minimal DOM, for the commands the pages render. */
async function mountPage(
	hash: string,
	handle: (path: string) => Response | undefined,
): Promise<{ container: FakeNode; unmount(): Promise<void> }> {
	const { document } = installFakeDom(hash);
	vi.stubGlobal("fetch", async (url: string) => {
		const path = url.replace("/admin/api", "");
		const own = handle(path);
		if (own) return own;
		if (path === "/session") return new Response(null, { status: 204 });
		if (path === "/tenants") return json({ tenants: [{ tenant_id: "t-a", document_count: 0 }] });
		return json({ error: { code: "unexpected", message: `unexpected ${path}` } }, 500);
	});
	const { createElement } = await load("react");
	const { createRoot } = await load("react-dom/client");
	const { App } = await load("../../admin/src/App.tsx");
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	root.render(createElement(App));
	await tick(60);
	return {
		container,
		unmount: async () => {
			root.unmount();
			await tick();
		},
	};
}

/**
 * Every `fullrag ...` and `make ...` of the new pages, as the pages render them: the keys page
 * with no keys at all, the screen of no tenants, and the four sections of the help. The commands
 * of a page live in its code and pre elements, the prose and the blocks alike — `Keys.tsx`
 * included — so the test reads what the page shows, and not only what the pure modules hold.
 */
describe("the commands and the make targets the new pages name", () => {
	let mounted: { container: FakeNode; unmount(): Promise<void> } | null = null;

	afterEach(async () => {
		await mounted?.unmount();
		mounted = null;
		vi.unstubAllGlobals();
	});

	it("names commands that exist, and make targets that are in the Makefile", async () => {
		const pages: Array<[string, (path: string) => Response | undefined]> = [
			["#/keys", (path) => (path === "/keys" ? json({ keys: [] }) : undefined)],
			["#", (path) => (path === "/tenants" ? json({ tenants: [] }) : undefined)],
			["#/help", () => undefined],
			["#/help/command", () => undefined],
			["#/help/application", () => undefined],
			["#/help/errors", () => undefined],
		];
		const commands: string[] = [];
		const makes: string[] = [];
		for (const [hash, handle] of pages) {
			await mounted?.unmount();
			mounted = await mountPage(hash, handle);
			for (const element of allElements(
				mounted.container,
				(e) => e.localName === "code" || e.localName === "pre",
			)) {
				for (const line of element.textContent.split("\n")) {
					const text = line.trim();
					if (text === "fullrag" || text.startsWith("fullrag ")) commands.push(text);
					else if (text.startsWith("make ")) makes.push(text);
				}
			}
		}
		await mounted?.unmount();
		mounted = null;
		// The extraction is there: the pages name these, and more.
		expect(commands).toContain("fullrag keys create");
		expect(commands).toContain("fullrag keys create --tenant my-app");
		expect(makes).toContain("make install-cli");
		expect(makes).toContain("make up");
		expect(commands.length + makes.length).toBeGreaterThanOrEqual(8);

		// Each command: the program answers the help of the path it knows, or refuses with a
		// usage error — a command a page invented fails here.
		const h = await harness();
		try {
			for (const command of commands) {
				const tokens = command.split(" ").slice(1);
				expect(await runCli([...tokens, "--help"], h.deps), command).toBe(0);
			}
		} finally {
			await cleanHarness(h);
		}

		// Each make target: it is a target of the Makefile.
		const makefile = await readFile(new URL("../../Makefile", import.meta.url), "utf8");
		const targets = new Set<string>();
		for (const match of makefile.matchAll(/^([a-zA-Z][a-zA-Z0-9_-]*):(?!=)/gm)) {
			if (match[1] !== undefined) targets.add(match[1]);
		}
		expect(targets.has("install-cli")).toBe(true);
		for (const command of makes) {
			const target = command.split(" ")[1] ?? "";
			expect(targets, command).toContain(target);
		}
	});
});
