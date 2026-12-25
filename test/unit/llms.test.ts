import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import type { VectorStore } from "../../src/services/vector-store.js";
import { VERSION } from "../../src/version.js";
import { FakeEmbeddingProvider } from "../helpers/fixtures.js";

const KEYS = { a: "key-of-tenant-a-0001", b: "key-of-tenant-b-0002" };
const baseEnv = {
	API_KEYS: `${KEYS.a}:tenant-a,${KEYS.b}:tenant-b`,
	EMBEDDING_BASE_URL: "http://unused.test",
	LOG_LEVEL: "silent",
	CHUNK_MAX_CHARS: "100",
	CHUNK_OVERLAP_CHARS: "20",
};

function stubStore(): VectorStore {
	return {
		listDocuments: async () => ({ documents: [], nextCursor: null }),
		search: async () => [],
		isReady: async () => true,
	} as unknown as VectorStore;
}

async function build(overrides: Record<string, string> = {}): Promise<FastifyInstance> {
	const config = loadConfig({ ...baseEnv, ...overrides });
	return buildApp({ config, store: stubStore(), embeddings: new FakeEmbeddingProvider() });
}

// --- Reading the OpenAPI document -------------------------------------------------------------

type LooseSchema = {
	minLength?: number;
	maxLength?: number;
	minimum?: number;
	maximum?: number;
	default?: unknown;
	properties?: Record<string, LooseSchema>;
	required?: string[];
};
type LooseParameter = { in?: string; name?: string; required?: boolean; schema?: LooseSchema };
type LooseOperation = {
	parameters?: LooseParameter[];
	requestBody?: { content?: Record<string, { schema?: LooseSchema }> };
};
type FieldInfo = { required: boolean; min: number | null; max: number | null; def: unknown };

const METHODS = new Set(["get", "post", "put", "delete", "patch", "options", "head"]);

/** OpenAPI writes path parameters as `{doc_id}`; the guide writes them as `:doc_id`. */
function normalizePath(path: string): string {
	return path.replace(/\{([^}]+)\}/g, ":$1");
}

function bodySchemaOf(op: LooseOperation): LooseSchema | undefined {
	const content = op.requestBody?.content;
	if (content === undefined) return undefined;
	const media = content["application/json"] ?? content["multipart/form-data"];
	return media?.schema;
}

function fieldInfo(schema: LooseSchema, required: boolean): FieldInfo {
	return {
		required,
		min: schema.minLength ?? schema.minimum ?? null,
		max: schema.maxLength ?? schema.maximum ?? null,
		def: schema.default ?? null,
	};
}

/** Every /v1 operation of the document, as route -> field name -> its limits. */
function openapiRoutes(doc: {
	paths?: Record<string, Record<string, unknown>>;
}): Map<string, Map<string, FieldInfo>> {
	const routes = new Map<string, Map<string, FieldInfo>>();
	for (const [rawPath, pathItem] of Object.entries(doc.paths ?? {})) {
		if (!rawPath.startsWith("/v1/")) continue;
		const path = normalizePath(rawPath);
		for (const [method, opValue] of Object.entries(pathItem)) {
			if (!METHODS.has(method.toLowerCase())) continue;
			if (typeof opValue !== "object" || opValue === null) continue;
			const op = opValue as LooseOperation;
			const fields = new Map<string, FieldInfo>();
			const bodySchema = bodySchemaOf(op);
			const requiredNames = new Set(bodySchema?.required ?? []);
			for (const [name, schema] of Object.entries(bodySchema?.properties ?? {})) {
				fields.set(name, fieldInfo(schema, requiredNames.has(name)));
			}
			for (const param of op.parameters ?? []) {
				if ((param.in !== "query" && param.in !== "path") || param.name === undefined) continue;
				fields.set(param.name, fieldInfo(param.schema ?? {}, param.required === true));
			}
			routes.set(`${method.toUpperCase()} ${path}`, fields);
		}
	}
	return routes;
}

// --- Reading the guide itself ------------------------------------------------------------------

type GuideField = {
	in: string;
	required: boolean;
	min: number | null;
	max: number | null;
	def: unknown;
};

function splitRow(line: string): string[] | null {
	const trimmed = line.trim();
	if (!trimmed.startsWith("|")) return null;
	const parts = trimmed.split("|").map((cell) => cell.trim());
	if (parts.length > 0 && parts[0] === "") parts.shift();
	if (parts.length > 0 && parts[parts.length - 1] === "") parts.pop();
	return parts;
}

/** "—" (and "-" and empty) mean "no limit here"; a number is the limit. */
function parseNum(cell: string | undefined): number | null {
	if (cell === undefined) return null;
	const text = cell.trim();
	if (text === "" || text === "—" || text === "-") return null;
	const value = Number(text);
	return Number.isNaN(value) ? null : value;
}

const parseDefault = parseNum;

/** The guide's own route headings and their field tables, route -> field name -> its limits. */
function parseGuide(guide: string): Map<string, Map<string, GuideField>> {
	const routes = new Map<string, Map<string, GuideField>>();
	const routeHeading = /^###\s+(GET|POST|PUT|DELETE)\s+(\/v1\/\S+)\s*$/;
	let routeKey: string | null = null;
	let fields: Map<string, GuideField> | null = null;
	let header: string[] | null = null;

	const save = () => {
		if (routeKey !== null && fields !== null) routes.set(routeKey, fields);
	};

	for (const line of guide.split("\n")) {
		const routeMatch = routeHeading.exec(line);
		if (routeMatch !== null) {
			save();
			const [, method, path] = routeMatch;
			routeKey =
				method !== undefined && path !== undefined ? `${method} ${normalizePath(path)}` : null;
			fields = new Map();
			header = null;
			continue;
		}
		// Any other heading ends the route section, so its table is not read as a route's.
		if (/^#{1,6}\s/.test(line)) {
			save();
			routeKey = null;
			fields = null;
			header = null;
			continue;
		}
		if (fields === null || !line.trimStart().startsWith("|")) continue;
		const cells = splitRow(line);
		if (cells === null) continue;
		if (header === null) {
			header = cells;
			continue;
		}
		if (cells.every((cell) => /^-+$/.test(cell))) continue;
		if (cells.length !== header.length) continue;
		const row: Record<string, string> = {};
		for (let i = 0; i < header.length; i++) {
			const key = header[i];
			const value = cells[i];
			if (key !== undefined && value !== undefined) row[key] = value;
		}
		const name = row.field;
		if (!name) continue;
		fields.set(name, {
			in: row.in ?? "",
			required: row.required === "yes",
			min: parseNum(row.min),
			max: parseNum(row.max),
			def: parseDefault(row.default),
		});
	}
	save();
	return routes;
}

// --- The tests ----------------------------------------------------------------------------------

describe("llms.txt", () => {
	let app: FastifyInstance;
	beforeEach(async () => {
		app = await build();
	});
	afterEach(async () => {
		await app.close();
	});

	const guide = async (instance: FastifyInstance) =>
		(await instance.inject({ method: "GET", url: "/llms.txt" })).body;

	it("answers 200 without a key, as UTF-8 plain-text Markdown", async () => {
		const response = await app.inject({ method: "GET", url: "/llms.txt" });
		expect(response.statusCode).toBe(200);
		const contentType = String(response.headers["content-type"] ?? "");
		expect(contentType).toContain("text/plain");
		expect(contentType.toLowerCase()).toContain("utf-8");
		expect(response.body.startsWith("# ")).toBe(true);
	});

	it("is off when the docs are off", async () => {
		const noDocs = await build({ ENABLE_API_DOCS: "false" });
		try {
			expect((await noDocs.inject({ method: "GET", url: "/llms.txt" })).statusCode).toBe(404);
		} finally {
			await noDocs.close();
		}
	});

	it("states the limits that are running", async () => {
		const tuned = await build({
			RATE_LIMIT_PER_MINUTE: "123",
			MAX_UPLOAD_MB: "7",
			CHUNK_MAX_CHARS: "500",
			CHUNK_OVERLAP_CHARS: "100",
		});
		try {
			const body = await guide(tuned);
			expect(body).toContain("123 requests per minute");
			expect(body).toContain("over 7 MB");
			expect(body).toContain("up to 500 characters");
			expect(body).toContain("100 characters of overlap");
		} finally {
			await tuned.close();
		}
	});

	it("says there is no limit when the rate limit is 0", async () => {
		const unlimited = await build({ RATE_LIMIT_PER_MINUTE: "0" });
		try {
			const body = await guide(unlimited);
			expect(body).toContain("There is no rate limit");
			expect(body).not.toContain("0 requests per minute");
		} finally {
			await unlimited.close();
		}
	});

	it("links to the full reference of the same version", async () => {
		const body = await guide(app);
		expect(body).toContain(
			`https://raw.githubusercontent.com/wpdas/full-rag/v${VERSION}/docs/API_REFERENCE.md`,
		);
	});

	it("leaks no key, tenant, internal address, or the panel", async () => {
		const secret = await build({
			API_KEYS: "alpha-secret-key-0001:tenant-alpha,bravo-secret-key-0002:tenant-beta",
			EMBEDDING_BASE_URL: "http://private-embed.test:9999/v1",
			QDRANT_URL: "http://private-qdrant.test:6333",
		});
		try {
			const body = await guide(secret);
			expect(body).not.toContain("alpha-secret-key-0001");
			expect(body).not.toContain("bravo-secret-key-0002");
			expect(body).not.toContain("tenant-alpha");
			expect(body).not.toContain("tenant-beta");
			expect(body).not.toContain("private-embed");
			expect(body).not.toContain("9999");
			expect(body).not.toContain("private-qdrant");
			expect(body).not.toContain("6333");
			expect(body.toLowerCase()).not.toContain("admin");
			expect(body.toLowerCase()).not.toContain("panel");
		} finally {
			await secret.close();
		}
	});

	it("covers the topics an integrator needs", async () => {
		const body = await guide(app);
		expect(body).toContain("x-api-key");
		expect(body).toContain("exactly one of");
		expect(body).toContain("unknown field");
		expect(body).toContain("duplicates");
		expect(body).toContain("PUT /v1/documents/:doc_id");
		expect(body).toContain("Chunking is automatic");
		expect(body).toContain("ready-made chunks");
		expect(body).toContain("results: []");
		expect(body).toContain("score_threshold");
		expect(body).toContain("retry-after");
		expect(body).toContain("extractor_busy");
		expect(body).toContain("embedding_provider_mismatch");
		expect(body).toContain("timeout");
	});

	it("keeps the guide and the OpenAPI document in step", async () => {
		await app.ready();
		const doc = app.swagger() as unknown as { paths?: Record<string, Record<string, unknown>> };
		// The guide route is hidden from the OpenAPI document.
		expect(Object.keys(doc.paths ?? {}).some((path) => path.includes("llms"))).toBe(false);

		const openapi = openapiRoutes(doc);
		const fromGuide = parseGuide(await guide(app));

		// There is a section for every /v1 route, and no extra one.
		expect(openapi.size).toBeGreaterThan(0);
		expect([...fromGuide.keys()].sort()).toEqual([...openapi.keys()].sort());

		for (const [route, openapiFields] of openapi) {
			const guideFields = fromGuide.get(route);
			expect(guideFields, `the guide has no section for ${route}`).toBeDefined();
			if (guideFields === undefined) continue;
			for (const [name, info] of openapiFields) {
				const found = guideFields.get(name);
				expect(found, `${route} does not document the field ${name}`).toBeDefined();
				if (found === undefined) continue;
				expect(found.required, `${route}.${name} required`).toBe(info.required);
				expect(found.min, `${route}.${name} min`).toBe(info.min);
				expect(found.max, `${route}.${name} max`).toBe(info.max);
				expect(found.def, `${route}.${name} default`).toEqual(info.def);
			}
			for (const name of guideFields.keys()) {
				// The multipart `file` field is the one field the OpenAPI body does not list.
				if (name === "file") continue;
				expect(
					openapiFields.has(name),
					`${route} documents ${name} but the OpenAPI document does not`,
				).toBe(true);
			}
		}
	});
});