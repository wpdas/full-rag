/**
 * The only module of the panel that calls fetch. Every URL is relative, so the panel works behind
 * any host or proxy; the key travels only in a JSON body, never in a URL or in a storage; the
 * credentials are the ones of the origin. Every failure becomes an ApiError, readable and with the
 * seconds to wait of a 429. Every answer that reads JSON goes through one helper, so a body that is
 * not JSON becomes the same `bad_response` anywhere, and a request the page already left is
 * cancelled with its AbortSignal instead of updating the screen. The pages pass the signal to their
 * reads only: a write (POST, PUT, DELETE) is never cancelled — leaving the page lets it settle, and
 * its late answer changes nothing on the screen.
 */

import type { ChunksPage, DocumentRow, DocumentsPage, SearchResult } from "./types.js";

/** The shape of every error of the panel: what happened, and when to try again. */
export interface ApiError {
	status: number;
	code: string;
	message: string;
	/** Seconds to wait, from the `retry-after` header; only on a 429. */
	retryAfter?: number;
}

/** One tenant of the list, with the names of TypeScript, not of the payload. */
export interface Tenant {
	tenantId: string;
	documentCount: number;
}

/** One API key as the panel lists it: the grants and the dates, never the key itself. */
export interface ApiKeyRow {
	name: string;
	/** The ids of the tenants, or `"*"` for a key of every tenant. */
	tenants: string[] | "*";
	access: "read" | "write";
	origin: "env" | "file";
	/** True while a rotation is pending: the old value still works. */
	rotating: boolean;
	/** The date of the key, or null for an entry of API_KEYS, which has none. */
	createdAt: string | null;
}

/** The two limits of the running configuration, as the panel names them. */
export interface PanelLimits {
	maxUploadMb: number;
	rateLimitPerMinute: number;
}

/** What the add and replace pages send: a file, one URL, or text. */
export type DocumentInput =
	{ kind: "file"; file: File } | { kind: "url"; url: string } | { kind: "text"; text: string };

/** The title and source of one document; the service fills what is missing. */
export interface DocumentMeta {
	title?: string;
	source?: string;
}

export interface ApiClientOptions {
	/**
	 * Called when a call outside the login gets a 401: the session ended, and the panel goes back
	 * to the login, which clears the data in memory. The session check and the sign-in are the
	 * login itself: a 401 there is the answer they expect, not the end of a session.
	 */
	onUnauthorized?: () => void;
}

export interface ApiClient {
	/** True when the session cookie is valid; false on 401; anything else throws. */
	isSignedIn(): Promise<boolean>;
	signIn(key: string): Promise<void>;
	signOut(): Promise<void>;
	listTenants(): Promise<Tenant[]>;
	/** The API keys, the entries of API_KEYS first; a read of the session like the others. */
	listKeys(signal?: AbortSignal): Promise<ApiKeyRow[]>;
	/** The two limits of the running configuration, and nothing else of them. */
	getLimits(signal?: AbortSignal): Promise<PanelLimits>;
	listDocuments(
		tenantId: string,
		page?: { cursor?: string; limit?: number },
		signal?: AbortSignal,
	): Promise<DocumentsPage>;
	listChunks(
		tenantId: string,
		docId: string,
		page: { from: number; limit: number },
		signal?: AbortSignal,
	): Promise<ChunksPage>;
	createDocument(
		tenantId: string,
		input: DocumentInput,
		meta?: DocumentMeta,
		signal?: AbortSignal,
	): Promise<DocumentRow>;
	replaceDocument(
		tenantId: string,
		docId: string,
		input: DocumentInput,
		meta?: DocumentMeta,
		signal?: AbortSignal,
	): Promise<DocumentRow>;
	deleteDocument(tenantId: string, docId: string, signal?: AbortSignal): Promise<void>;
	search(
		tenantId: string,
		query: { query: string; topK: number; scoreThreshold: number },
		signal?: AbortSignal,
	): Promise<SearchResult[]>;
}

const API_BASE = "/admin/api";

const GENERIC_ERROR = "Something went wrong. Try again.";
const NETWORK_ERROR_MESSAGE = "Could not reach the service. Check the connection and try again.";
const ABORTED_MESSAGE = "The request was cancelled.";

/** The page size of the documents list, the default of the API's own. */
const DOCUMENTS_PAGE_SIZE = 50;

/** The message of an error the service did not describe, per status. */
const FALLBACK_MESSAGES: Record<number, string> = {
	401: "The session ended. Sign in again.",
	403: "This action is not allowed from this page.",
	404: "The answer was not found.",
	429: "Too many requests. Wait and try again.",
};

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

/** Narrows an unknown value to an ApiError, so the page can read its fields safely. */
export function isApiError(value: unknown): value is ApiError {
	return (
		isRecord(value) &&
		typeof value.status === "number" &&
		typeof value.code === "string" &&
		typeof value.message === "string"
	);
}

/** The message to show for an error: the error's own, or a generic one. */
export function errorMessage(error: unknown): string {
	return isApiError(error) && error.message !== "" ? error.message : GENERIC_ERROR;
}

/**
 * Whether an error is a request the page already left: its AbortSignal fired, so the answer is late
 * and ignored, not a failure to show. The pages check this before they put an error on the screen.
 */
export function isAborted(error: unknown): boolean {
	return isApiError(error) && error.code === "aborted";
}

function parseRetryAfter(value: string | null): number | undefined {
	if (value === null) return undefined;
	const seconds = Number(value);
	return Number.isInteger(seconds) && seconds >= 0 ? seconds : undefined;
}

async function toApiError(response: Response): Promise<ApiError> {
	let code = `http_${response.status}`;
	let message = FALLBACK_MESSAGES[response.status] ?? `The service answered ${response.status}.`;
	try {
		const body: unknown = await response.json();
		if (isRecord(body) && isRecord(body.error)) {
			if (typeof body.error.code === "string") code = body.error.code;
			if (typeof body.error.message === "string" && body.error.message !== "") {
				message = body.error.message;
			}
		}
	} catch {
		// The body is not JSON: the fallback stays, and the page shows something readable.
	}
	const error: ApiError = { status: response.status, code, message };
	const retryAfter = parseRetryAfter(response.headers.get("retry-after"));
	if (retryAfter !== undefined) error.retryAfter = retryAfter;
	return error;
}

const badResponse = (): ApiError => ({
	status: 0,
	code: "bad_response",
	message: "The service answered something unexpected.",
});

/**
 * The one reader of a JSON body: a 200 whose body is not JSON is a bad answer like any other, so
 * it becomes `bad_response` and the page shows a readable error, not a SyntaxError that crashes the
 * script. Every method that reads an answer goes through here; none repeats its own try/catch.
 */
async function readJson(response: Response): Promise<unknown> {
	try {
		return await response.json();
	} catch {
		throw badResponse();
	}
}

// The readers of the fields of an answer: a field that is not the shape the API promises is a bad
// answer, so the page shows a readable error instead of reading `undefined` further on.
function requireRecord(value: unknown): Record<string, unknown> {
	if (!isRecord(value)) throw badResponse();
	return value;
}

function requireArray(value: unknown): unknown[] {
	if (!Array.isArray(value)) throw badResponse();
	return value;
}

function requireString(record: Record<string, unknown>, key: string): string {
	const value = record[key];
	if (typeof value !== "string") throw badResponse();
	return value;
}

function requireNumber(record: Record<string, unknown>, key: string): number {
	const value = record[key];
	if (typeof value !== "number" || !Number.isFinite(value)) throw badResponse();
	return value;
}

/** One of the values the API promises for a field: anything else is a bad answer. */
function requireOneOf<T extends string>(
	record: Record<string, unknown>,
	key: string,
	values: readonly [T, ...T[]],
): T {
	const value = record[key];
	for (const option of values) {
		if (value === option) return option;
	}
	throw badResponse();
}

/** A nullable field: null or the type, and nothing else. */
function requireNullable<T>(value: unknown, check: (item: unknown) => item is T): T | null {
	if (value === null) return null;
	if (!check(value)) throw badResponse();
	return value;
}

const isString = (value: unknown): value is string => typeof value === "string";

function toDocumentRow(value: unknown): DocumentRow {
	const record = requireRecord(value);
	return {
		docId: requireString(record, "doc_id"),
		title: requireString(record, "title"),
		source: requireString(record, "source"),
		chunkCount: requireNumber(record, "chunk_count"),
		createdAt: requireString(record, "created_at"),
		updatedAt: requireString(record, "updated_at"),
	};
}

function toDocumentsPage(value: unknown): DocumentsPage {
	const record = requireRecord(value);
	return {
		documents: requireArray(record.documents).map(toDocumentRow),
		nextCursor: requireNullable(record.next_cursor, isString),
	};
}

function toApiKeyRow(value: unknown): ApiKeyRow {
	const record = requireRecord(value);
	const { name, tenants, rotating, created_at: createdAt } = record;
	if (typeof name !== "string") throw badResponse();
	let tenantIds: string[] | "*";
	if (tenants === "*") tenantIds = "*";
	else {
		tenantIds = requireArray(tenants).map((item) => {
			if (typeof item !== "string") throw badResponse();
			return item;
		});
	}
	if (typeof rotating !== "boolean") throw badResponse();
	return {
		name,
		tenants: tenantIds,
		access: requireOneOf(record, "access", ["read", "write"]),
		origin: requireOneOf(record, "origin", ["env", "file"]),
		rotating,
		createdAt: requireNullable(createdAt, isString),
	};
}

function toPanelLimits(value: unknown): PanelLimits {
	const record = requireRecord(value);
	return {
		maxUploadMb: requireNumber(record, "max_upload_mb"),
		rateLimitPerMinute: requireNumber(record, "rate_limit_per_minute"),
	};
}

function toChunksPage(value: unknown): ChunksPage {
	const record = requireRecord(value);
	const document = requireRecord(record.document);
	return {
		document: { ...toDocumentRow(document), revision: requireString(document, "revision") },
		chunks: requireArray(record.chunks).map((chunk) => {
			const chunkRecord = requireRecord(chunk);
			return {
				chunkIndex: requireNumber(chunkRecord, "chunk_index"),
				text: requireString(chunkRecord, "text"),
			};
		}),
		nextFrom: requireNullable(record.next_from, (item): item is number => typeof item === "number"),
	};
}

function toSearchResults(value: unknown): SearchResult[] {
	const record = requireRecord(value);
	return requireArray(record.results).map((result) => {
		const resultRecord = requireRecord(result);
		return {
			text: requireString(resultRecord, "text"),
			score: requireNumber(resultRecord, "score"),
			docId: requireString(resultRecord, "doc_id"),
			title: requireString(resultRecord, "title"),
			source: requireString(resultRecord, "source"),
			chunkIndex: requireNumber(resultRecord, "chunk_index"),
		};
	});
}

export function createApiClient(options: ApiClientOptions = {}): ApiClient {
	const { onUnauthorized } = options;

	const call = async (
		method: string,
		path: string,
		callOptions: { body?: unknown; endsSession?: boolean; signal?: AbortSignal } = {},
	): Promise<Response> => {
		const { signal } = callOptions;
		const body = callOptions.body;
		let response: Response;
		try {
			response = await fetch(`${API_BASE}${path}`, {
				method,
				credentials: "same-origin",
				...(signal !== undefined && { signal }),
				// A FormData brings its own content type, with the boundary; only a JSON body sets one.
				headers:
					body instanceof FormData || body === undefined
						? {}
						: { "content-type": "application/json" },
				body:
					body instanceof FormData ? body : body === undefined ? undefined : JSON.stringify(body),
			});
		} catch {
			// A request the page already left is not a failure to reach the service: it is
			// cancelled, and the page ignores it. Anything else is a network failure.
			throw (
				signal?.aborted === true
					? { status: 0, code: "aborted", message: ABORTED_MESSAGE }
					: { status: 0, code: "network_error", message: NETWORK_ERROR_MESSAGE }
			) satisfies ApiError;
		}
		if (response.ok) return response;
		const error = await toApiError(response);
		if (error.status === 401 && callOptions.endsSession === true && onUnauthorized !== undefined) {
			onUnauthorized();
		}
		throw error;
	};

	/** The body of a create or replace: a file goes as multipart, a URL or text as JSON. */
	const documentBody = (tenantId: string, input: DocumentInput, meta: DocumentMeta | undefined) => {
		const title = meta?.title;
		const source = meta?.source;
		if (input.kind === "file") {
			const form = new FormData();
			form.append("tenant_id", tenantId);
			form.append("file", input.file, input.file.name);
			if (title !== undefined && title !== "") form.append("title", title);
			if (source !== undefined && source !== "") form.append("source", source);
			return form;
		}
		const payload: Record<string, unknown> = { tenant_id: tenantId };
		if (input.kind === "url") payload.url = input.url;
		else payload.content = input.text;
		if (title !== undefined && title !== "") payload.title = title;
		if (source !== undefined && source !== "") payload.source = source;
		return payload;
	};

	return {
		async isSignedIn() {
			try {
				const response = await call("GET", "/session");
				return response.status === 204;
			} catch (error) {
				if (isApiError(error) && error.status === 401) return false;
				throw error;
			}
		},
		async signIn(key: string) {
			await call("POST", "/session", { body: { key } });
		},
		async signOut() {
			await call("DELETE", "/session", { endsSession: true });
		},
		async listTenants() {
			const response = await call("GET", "/tenants", { endsSession: true });
			const body = await readJson(response);
			if (!isRecord(body)) throw badResponse();
			return requireArray(body.tenants).map((item) => {
				const record = requireRecord(item);
				return {
					tenantId: requireString(record, "tenant_id"),
					documentCount: requireNumber(record, "document_count"),
				};
			});
		},
		async listKeys(signal) {
			const response = await call("GET", "/keys", { endsSession: true, signal });
			const body = await readJson(response);
			if (!isRecord(body)) throw badResponse();
			return requireArray(body.keys).map(toApiKeyRow);
		},
		async getLimits(signal) {
			const response = await call("GET", "/limits", { endsSession: true, signal });
			return toPanelLimits(await readJson(response));
		},
		async listDocuments(tenantId, page = {}, signal) {
			const limit = page.limit ?? DOCUMENTS_PAGE_SIZE;
			let path = `/documents?tenant_id=${encodeURIComponent(tenantId)}&limit=${limit}`;
			if (page.cursor !== undefined && page.cursor !== "") {
				path += `&cursor=${encodeURIComponent(page.cursor)}`;
			}
			const response = await call("GET", path, { endsSession: true, signal });
			return toDocumentsPage(await readJson(response));
		},
		async listChunks(tenantId, docId, page, signal) {
			const path =
				`/documents/${encodeURIComponent(docId)}/chunks` +
				`?tenant_id=${encodeURIComponent(tenantId)}&from=${page.from}&limit=${page.limit}`;
			const response = await call("GET", path, { endsSession: true, signal });
			return toChunksPage(await readJson(response));
		},
		async createDocument(tenantId, input, meta, signal) {
			const response = await call("POST", "/documents", {
				body: documentBody(tenantId, input, meta),
				endsSession: true,
				signal,
			});
			return toDocumentRow(await readJson(response));
		},
		async replaceDocument(tenantId, docId, input, meta, signal) {
			const response = await call("PUT", `/documents/${encodeURIComponent(docId)}`, {
				body: documentBody(tenantId, input, meta),
				endsSession: true,
				signal,
			});
			return toDocumentRow(await readJson(response));
		},
		async deleteDocument(tenantId, docId, signal) {
			await call(
				"DELETE",
				`/documents/${encodeURIComponent(docId)}?tenant_id=${encodeURIComponent(tenantId)}`,
				{
					endsSession: true,
					signal,
				},
			);
		},
		async search(tenantId, query, signal) {
			const response = await call("POST", "/search", {
				body: {
					tenant_id: tenantId,
					query: query.query,
					top_k: query.topK,
					score_threshold: query.scoreThreshold,
				},
				endsSession: true,
				signal,
			});
			return toSearchResults(await readJson(response));
		},
	};
}
