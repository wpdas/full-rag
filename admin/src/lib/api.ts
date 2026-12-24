/**
 * The only module of the panel that calls fetch. Every URL is relative, so the panel works behind
 * any host or proxy; the key travels only in a JSON body, never in a URL or in a storage; the
 * credentials are the ones of the origin. Every failure becomes an ApiError, readable and with the
 * seconds to wait of a 429.
 */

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
}

const API_BASE = "/admin/api";

const GENERIC_ERROR = "Something went wrong. Try again.";
const NETWORK_ERROR_MESSAGE = "Could not reach the service. Check the connection and try again.";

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

export function createApiClient(options: ApiClientOptions = {}): ApiClient {
	const { onUnauthorized } = options;

	const call = async (
		method: string,
		path: string,
		callOptions: { body?: unknown; endsSession?: boolean } = {},
	): Promise<Response> => {
		let response: Response;
		try {
			response = await fetch(`${API_BASE}${path}`, {
				method,
				credentials: "same-origin",
				headers: callOptions.body === undefined ? {} : { "content-type": "application/json" },
				body: callOptions.body === undefined ? undefined : JSON.stringify(callOptions.body),
			});
		} catch {
			// A network failure has no status: it becomes a readable ApiError like any other.
			throw {
				status: 0,
				code: "network_error",
				message: NETWORK_ERROR_MESSAGE,
			} satisfies ApiError;
		}
		if (response.ok) return response;
		const error = await toApiError(response);
		if (error.status === 401 && callOptions.endsSession === true && onUnauthorized !== undefined) {
			onUnauthorized();
		}
		throw error;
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
			let body: unknown;
			try {
				body = await response.json();
			} catch {
				// A 200 whose body is not JSON is a bad answer like any other: the page shows
				// a readable error, not a SyntaxError that crashes the script.
				throw badResponse();
			}
			if (!isRecord(body) || !Array.isArray(body.tenants)) throw badResponse();
			return body.tenants.map((item) => {
				if (
					!isRecord(item) ||
					typeof item.tenant_id !== "string" ||
					typeof item.document_count !== "number"
				) {
					throw badResponse();
				}
				return { tenantId: item.tenant_id, documentCount: item.document_count };
			});
		},
	};
}
