import { afterEach, describe, expect, it, vi } from "vitest";
import {
	type ApiClient,
	createApiClient,
	errorMessage,
	isApiError,
} from "../../admin/src/lib/api.js";

interface FetchCall {
	url: string;
	init?: RequestInit;
}

/** Stubs the global fetch: every call is recorded, and the behavior answers or throws. */
function stubFetch(behavior: (call: FetchCall, index: number) => Response | Error): {
	calls: FetchCall[];
} {
	const calls: FetchCall[] = [];
	const stub = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
		const call: FetchCall = { url: String(input), init };
		calls.push(call);
		const result = behavior(call, calls.length - 1);
		if (result instanceof Error) throw result;
		return result;
	});
	vi.stubGlobal("fetch", stub);
	return { calls };
}

const jsonResponse = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
	new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json", ...headers },
	});

const noContent = () => new Response(null, { status: 204 });

/** The error a rejected call threw, narrowed: the tests below all expect an ApiError. */
async function thrownError(call: Promise<unknown>): Promise<unknown> {
	const error = await call.then(
		() => null,
		(caught: unknown) => caught,
	);
	expect(isApiError(error)).toBe(true);
	return error;
}

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe("admin panel api client", () => {
	it("calls relative URLs, with the credentials of the origin", async () => {
		const { calls } = stubFetch((call) =>
			call.url === "/admin/api/tenants" ? jsonResponse({ tenants: [] }) : noContent(),
		);
		const api: ApiClient = createApiClient();
		await api.isSignedIn();
		await api.signIn("the-key");
		await api.signOut();
		await api.listTenants();
		expect(calls.map((call) => call.url)).toEqual([
			"/admin/api/session",
			"/admin/api/session",
			"/admin/api/session",
			"/admin/api/tenants",
		]);
		for (const call of calls) {
			// Relative: no host in the URL, whatever the page was reached on.
			expect(call.url.startsWith("http")).toBe(false);
			expect(call.init?.credentials).toBe("same-origin");
		}
	});

	it("sends the key as a JSON body, and never in the URL", async () => {
		const { calls } = stubFetch(() => noContent());
		const api = createApiClient();
		await api.signIn("secret-key");
		const call = calls[0];
		expect(call?.init?.method).toBe("POST");
		expect(call?.init?.body).toBe(JSON.stringify({ key: "secret-key" }));
		expect(call?.url).not.toContain("secret-key");
		const headers = call?.init?.headers as Record<string, string> | undefined;
		expect(headers?.["content-type"]).toBe("application/json");
	});

	it("tells a valid session from an expired one", async () => {
		let signedIn = true;
		stubFetch(() =>
			signedIn
				? noContent()
				: jsonResponse({ error: { code: "unauthorized", message: "Sign in." } }, 401),
		);
		const api = createApiClient();
		expect(await api.isSignedIn()).toBe(true);
		signedIn = false;
		expect(await api.isSignedIn()).toBe(false);
	});

	it("reads the error of the service from its JSON body", async () => {
		stubFetch(() =>
			jsonResponse(
				{ error: { code: "unauthorized", message: "The admin key is not valid." } },
				401,
			),
		);
		const api = createApiClient();
		const error = await thrownError(api.signIn("wrong-key"));
		expect(error).toMatchObject({
			status: 401,
			code: "unauthorized",
			message: "The admin key is not valid.",
		});
	});

	it("keeps the retry-after seconds of a 429", async () => {
		stubFetch(() =>
			jsonResponse(
				{
					error: {
						code: "rate_limited",
						message: "Too many login attempts. Try again in 30 seconds.",
					},
				},
				429,
				{ "retry-after": "30" },
			),
		);
		const api = createApiClient();
		const error = await thrownError(api.signIn("wrong-key"));
		expect(error).toMatchObject({ status: 429, code: "rate_limited", retryAfter: 30 });
	});

	it("reads a fallback message when the error body is not JSON", async () => {
		stubFetch(() => new Response("<html>bad gateway</html>", { status: 502 }));
		const api = createApiClient();
		const error = await thrownError(api.listTenants());
		expect(error).toMatchObject({ status: 502 });
		expect(errorMessage(error)).not.toBe("");
		expect(errorMessage(error)).not.toBe("Something went wrong. Try again.");
	});

	it("turns a network failure into a readable ApiError", async () => {
		stubFetch(() => new TypeError("fetch failed"));
		const api = createApiClient();
		const error = await thrownError(api.listTenants());
		expect(error).toMatchObject({
			status: 0,
			code: "network_error",
			message: "Could not reach the service. Check the connection and try again.",
		});
	});

	it("calls the callback on the 401 outside the login, and never for the login itself", async () => {
		let unauthorized = 0;
		stubFetch(() => jsonResponse({ error: { code: "unauthorized", message: "Sign in." } }, 401));
		const api = createApiClient({ onUnauthorized: () => unauthorized++ });
		// The session check and the sign-in are the login: a 401 there is the answer they expect.
		expect(await api.isSignedIn()).toBe(false);
		expect(unauthorized).toBe(0);
		await thrownError(api.signIn("wrong-key"));
		expect(unauthorized).toBe(0);
		// Outside the login, the 401 ends the session: the callback fires, once per call.
		await thrownError(api.listTenants());
		expect(unauthorized).toBe(1);
		await thrownError(api.signOut());
		expect(unauthorized).toBe(2);
	});

	it("maps the tenants of the service to the names of TypeScript", async () => {
		stubFetch(() =>
			jsonResponse({
				tenants: [
					{ tenant_id: "app-help", document_count: 38 },
					{ tenant_id: "sandbox", document_count: 0 },
				],
			}),
		);
		const api = createApiClient();
		expect(await api.listTenants()).toEqual([
			{ tenantId: "app-help", documentCount: 38 },
			{ tenantId: "sandbox", documentCount: 0 },
		]);
	});

	it("answers a readable error when the answer is not the expected shape", async () => {
		stubFetch(() => jsonResponse({ tenants: "no" }));
		const api = createApiClient();
		const error = await thrownError(api.listTenants());
		expect(error).toMatchObject({ code: "bad_response" });
		expect(errorMessage(error)).toBe("The service answered something unexpected.");
	});

	it("answers a bad_response when a 200 holds a body that is not JSON", async () => {
		// A SyntaxError here would crash the page: the bad answer becomes an ApiError.
		stubFetch(() => new Response("<html>not json</html>", { status: 200 }));
		const api = createApiClient();
		const error = await thrownError(api.listTenants());
		expect(error).toMatchObject({
			status: 0,
			code: "bad_response",
			message: "The service answered something unexpected.",
		});
	});

	it("shows a generic message for what is not an error of the panel", () => {
		expect(errorMessage(new Error("boom"))).toBe("Something went wrong. Try again.");
		expect(errorMessage(undefined)).toBe("Something went wrong. Try again.");
		expect(errorMessage({ status: 500 })).toBe("Something went wrong. Try again.");
	});
});

describe("admin panel data api", () => {
	const CREATED = "2026-01-01T00:00:00.000Z";
	const UPDATED = "2026-01-02T00:00:00.000Z";
	const docPayload = (docId: string) => ({
		doc_id: docId,
		tenant_id: "t",
		title: `Title ${docId}`,
		source: "s",
		chunk_count: 2,
		created_at: CREATED,
		updated_at: UPDATED,
	});
	const docRow = (docId: string) => ({
		docId,
		title: `Title ${docId}`,
		source: "s",
		chunkCount: 2,
		createdAt: CREATED,
		updatedAt: UPDATED,
	});
	const headersOf = (call: FetchCall | undefined) =>
		call?.init?.headers as Record<string, string> | undefined;

	it("calls a data route with a relative URL and the credentials of the origin", async () => {
		const { calls } = stubFetch(() => jsonResponse({ documents: [], next_cursor: null }));
		await createApiClient().listDocuments("app-help");
		expect(calls[0]?.url.startsWith("http")).toBe(false);
		expect(calls[0]?.init?.credentials).toBe("same-origin");
	});

	it("reads a page of documents, with the cursor of the next", async () => {
		const { calls } = stubFetch(() =>
			jsonResponse({ documents: [docPayload("a")], next_cursor: "cur1" }),
		);
		const page = await createApiClient().listDocuments("app-help");
		expect(calls[0]?.url).toBe("/admin/api/documents?tenant_id=app-help&limit=50");
		expect(page).toEqual({ documents: [docRow("a")], nextCursor: "cur1" });
	});

	it("sends the limit and the encoded cursor of the next page", async () => {
		const { calls } = stubFetch(() => jsonResponse({ documents: [], next_cursor: null }));
		await createApiClient().listDocuments("app-help", { cursor: "cur 1", limit: 10 });
		expect(calls[0]?.url).toBe("/admin/api/documents?tenant_id=app-help&limit=10&cursor=cur%201");
	});

	it("encodes every value that goes into a URL", async () => {
		const { calls } = stubFetch((call) =>
			call.url.includes("/chunks")
				? jsonResponse({
						document: { ...docPayload("d"), revision: "r1" },
						chunks: [],
						next_from: null,
					})
				: jsonResponse({ documents: [], next_cursor: null }),
		);
		const api = createApiClient();
		await api.listDocuments("a b/c");
		expect(calls[0]?.url).toBe("/admin/api/documents?tenant_id=a%20b%2Fc&limit=50");
		await api.listChunks("t", "a b", { from: 0, limit: 2 });
		expect(calls[1]?.url).toBe("/admin/api/documents/a%20b/chunks?tenant_id=t&from=0&limit=2");
	});

	it("reads a page of chunks, with the revision and the next from", async () => {
		stubFetch(() =>
			jsonResponse({
				document: { ...docPayload("d"), revision: "r1" },
				chunks: [
					{ chunk_index: 0, text: "zero" },
					{ chunk_index: 1, text: "one" },
				],
				next_from: 2,
			}),
		);
		const page = await createApiClient().listChunks("t", "d", { from: 0, limit: 2 });
		expect(page.document.docId).toBe("d");
		expect(page.document.revision).toBe("r1");
		expect(page.chunks).toEqual([
			{ chunkIndex: 0, text: "zero" },
			{ chunkIndex: 1, text: "one" },
		]);
		expect(page.nextFrom).toBe(2);
	});

	it("reads the last page of chunks as nextFrom null", async () => {
		stubFetch(() =>
			jsonResponse({
				document: { ...docPayload("d"), revision: "r1" },
				chunks: [],
				next_from: null,
			}),
		);
		const page = await createApiClient().listChunks("t", "d", { from: 2, limit: 2 });
		expect(page.nextFrom).toBeNull();
	});

	it("sends text as a JSON body, with the title and source when given", async () => {
		const { calls } = stubFetch(() => jsonResponse(docPayload("new")));
		const created = await createApiClient().createDocument(
			"t",
			{ kind: "text", text: "hello" },
			{ title: "T", source: "S" },
		);
		expect(calls[0]?.url).toBe("/admin/api/documents");
		expect(calls[0]?.init?.method).toBe("POST");
		expect(calls[0]?.init?.body).toBe(
			JSON.stringify({ tenant_id: "t", content: "hello", title: "T", source: "S" }),
		);
		expect(headersOf(calls[0])?.["content-type"]).toBe("application/json");
		expect(created.docId).toBe("new");
	});

	it("sends one URL as a JSON body", async () => {
		const { calls } = stubFetch(() => jsonResponse(docPayload("new")));
		await createApiClient().createDocument("t", { kind: "url", url: "https://a.com" });
		expect(calls[0]?.init?.body).toBe(JSON.stringify({ tenant_id: "t", url: "https://a.com" }));
	});

	it("omits an empty title or source", async () => {
		const { calls } = stubFetch(() => jsonResponse(docPayload("new")));
		await createApiClient().createDocument(
			"t",
			{ kind: "text", text: "hello" },
			{ title: "", source: "" },
		);
		expect(calls[0]?.init?.body).toBe(JSON.stringify({ tenant_id: "t", content: "hello" }));
	});

	it("sends a file as multipart, without a JSON content type", async () => {
		const { calls } = stubFetch(() => jsonResponse(docPayload("new")));
		const file = new File(["hello"], "note.txt", { type: "text/plain" });
		await createApiClient().createDocument("t", { kind: "file", file }, { title: "Note" });
		const call = calls[0];
		expect(call?.init?.method).toBe("POST");
		expect(call?.init?.body).toBeInstanceOf(FormData);
		expect(headersOf(call)?.["content-type"]).toBeUndefined();
		const form = call?.init?.body as FormData;
		expect(form.get("tenant_id")).toBe("t");
		expect(form.get("title")).toBe("Note");
		expect(form.get("file")).not.toBeNull();
	});

	it("replaces a document with a PUT to its id", async () => {
		const { calls } = stubFetch(() => jsonResponse(docPayload("d")));
		await createApiClient().replaceDocument("t", "d", { kind: "text", text: "new" });
		expect(calls[0]?.url).toBe("/admin/api/documents/d");
		expect(calls[0]?.init?.method).toBe("PUT");
		expect(calls[0]?.init?.body).toBe(JSON.stringify({ tenant_id: "t", content: "new" }));
	});

	it("deletes a document with the tenant in the query, and reads no body", async () => {
		const { calls } = stubFetch(() => new Response(null, { status: 200 }));
		await createApiClient().deleteDocument("t", "d");
		expect(calls[0]?.url).toBe("/admin/api/documents/d?tenant_id=t");
		expect(calls[0]?.init?.method).toBe("DELETE");
	});

	it("sends the question, top_k and the no-cut threshold, and maps the results", async () => {
		const { calls } = stubFetch(() =>
			jsonResponse({
				results: [{ text: "t", score: 0.78, doc_id: "d", title: "A", source: "s", chunk_index: 3 }],
			}),
		);
		const results = await createApiClient().search("t", {
			query: "q",
			topK: 5,
			scoreThreshold: -1,
		});
		expect(calls[0]?.url).toBe("/admin/api/search");
		expect(calls[0]?.init?.method).toBe("POST");
		expect(calls[0]?.init?.body).toBe(
			JSON.stringify({ tenant_id: "t", query: "q", top_k: 5, score_threshold: -1 }),
		);
		expect(results).toEqual([
			{ text: "t", score: 0.78, docId: "d", title: "A", source: "s", chunkIndex: 3 },
		]);
	});

	it("answers bad_response when a data answer is not JSON", async () => {
		stubFetch(() => new Response("<html>", { status: 200 }));
		const error = await thrownError(createApiClient().listDocuments("t"));
		expect(error).toMatchObject({ code: "bad_response" });
	});

	it("answers bad_response when a document is missing a field", async () => {
		stubFetch(() => jsonResponse({ documents: [{ doc_id: "a" }], next_cursor: null }));
		const error = await thrownError(createApiClient().listDocuments("t"));
		expect(error).toMatchObject({ code: "bad_response" });
	});

	it("calls the callback on a 401 from a data route", async () => {
		let unauthorized = 0;
		stubFetch(() => jsonResponse({ error: { code: "unauthorized", message: "Sign in." } }, 401));
		const api = createApiClient({ onUnauthorized: () => unauthorized++ });
		await thrownError(api.listDocuments("t"));
		expect(unauthorized).toBe(1);
		await thrownError(api.search("t", { query: "q", topK: 5, scoreThreshold: -1 }));
		expect(unauthorized).toBe(2);
	});

	it("turns a request the page left into an aborted error, not a network failure", async () => {
		const controller = new AbortController();
		controller.abort();
		stubFetch((call) => {
			if (call.init?.signal?.aborted) return new Error("aborted");
			return jsonResponse({ documents: [], next_cursor: null });
		});
		const error = await thrownError(createApiClient().listDocuments("t", {}, controller.signal));
		expect(error).toMatchObject({ status: 0, code: "aborted" });
	});
});
