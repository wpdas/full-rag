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
