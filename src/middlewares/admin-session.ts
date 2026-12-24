import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { onRequestHookHandler } from "fastify";
import { AppError } from "../utils/errors.js";

declare module "fastify" {
	interface FastifyRequest {
		/** True when the request carries a cookie with a valid admin session. */
		adminSession: boolean;
	}
}

const COOKIE_NAME = "full_rag_admin";
/** 8 hours from the login, fixed: using the session does not extend it. */
const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
/** Failed logins tolerated inside the window before the answers turn to 429. */
const MAX_FAILED_LOGINS = 10;
const FAILURE_WINDOW_MS = 60_000;

const digest = (value: string) => createHash("sha256").update(value).digest();
const tokenHash = (token: string) => digest(token).toString("hex");

/**
 * The 429 of a login. It carries the seconds to wait as a field so the route can set `retry-after`;
 * the message repeats the number, so the caller that reads the body sees it too.
 */
export class LoginRateLimitedError extends AppError {
	constructor(readonly retryAfterSeconds: number) {
		super(
			429,
			"rate_limited",
			`Too many login attempts. Try again in ${retryAfterSeconds} seconds.`,
		);
	}
}

/**
 * The admin sessions, in memory. This class keeps only SHA-256 digests, of the admin key and of
 * each token; the service holds no copy of a token as it is. A restart ends every session, which
 * is what the panel promises.
 */
export class AdminSessions {
	private readonly keyDigest: Buffer;
	/** SHA-256 of each token -> when it expires. The token itself is never kept. */
	private readonly sessions = new Map<string, number>();
	private failures: number[] = [];

	constructor(adminKey: string) {
		this.keyDigest = digest(adminKey);
	}

	/**
	 * Exchanges the admin key for a session token, or `null` when the key is wrong.
	 *
	 * The rate limit is checked before the comparison: after 10 failures the window keeps
	 * closing even with the right key, so a guess cannot go on. Successful logins do not count
	 * as failures and do not end existing sessions.
	 */
	login(candidate: string): string | null {
		const now = Date.now();
		this.removeExpired(now);
		this.failures = this.failures.filter((at) => now - at < FAILURE_WINDOW_MS);
		if (this.failures.length >= MAX_FAILED_LOGINS) {
			// Seconds until the oldest failure leaves the window, never below 1.
			const oldest = this.failures[0] ?? now;
			throw new LoginRateLimitedError(
				Math.max(1, Math.ceil((oldest + FAILURE_WINDOW_MS - now) / 1000)),
			);
		}
		// Both digests have the same length and all are compared, so the time tells nothing
		// about the key.
		if (!timingSafeEqual(this.keyDigest, digest(candidate))) {
			this.failures.push(now);
			return null;
		}
		const token = randomBytes(32).toString("base64url");
		this.sessions.set(tokenHash(token), now + SESSION_TTL_MS);
		return token;
	}

	isValid(token: string | undefined): boolean {
		if (token === undefined) return false;
		const expiresAt = this.sessions.get(tokenHash(token));
		return expiresAt !== undefined && expiresAt > Date.now();
	}

	logout(token: string | undefined): void {
		if (token !== undefined) this.sessions.delete(tokenHash(token));
	}

	private removeExpired(now: number): void {
		for (const [hash, expiresAt] of this.sessions) {
			if (expiresAt <= now) this.sessions.delete(hash);
		}
	}
}

/**
 * The cookie of the panel, as it is set after a login. `Secure` is decided by the caller from
 * the scheme of the Origin header: TLS usually ends at a proxy, so the service itself sees http
 * even when the panel is opened over https.
 *
 * No `Domain` attribute, on purpose: without it the cookie is host-only and only this host
 * receives it. With `Domain=example.com` the browser would send the session to every subdomain
 * of example.com, so any app on a sibling subdomain would receive it too.
 */
export function adminCookie(token: string, secure: boolean): string {
	return `${COOKIE_NAME}=${token}; Path=/admin; HttpOnly; SameSite=Strict; Max-Age=${SESSION_TTL_MS / 1000}${secure ? "; Secure" : ""}`;
}

/** The same attributes with an empty value and Max-Age=0: the browser forgets the session. */
export function clearedAdminCookie(secure: boolean): string {
	return `${COOKIE_NAME}=; Path=/admin; HttpOnly; SameSite=Strict; Max-Age=0${secure ? "; Secure" : ""}`;
}

/**
 * Reads every panel cookie from a Cookie header, by hand: the panel adds no dependency.
 *
 * There can be more than one: an app on a sibling subdomain can plant a cookie with our name
 * for the whole parent domain, and the browser then sends both, in an order we do not control.
 * The caller decides what to do with them: the session is valid when any of them is, and a
 * logout ends every one of them.
 */
export function readAdminCookies(header: string | undefined): string[] {
	if (header === undefined) return [];
	const values: string[] = [];
	for (const pair of header.split(";")) {
		const separator = pair.indexOf("=");
		if (separator === -1) continue;
		if (pair.slice(0, separator).trim() !== COOKIE_NAME) continue;
		const value = pair.slice(separator + 1).trim();
		if (value !== "") values.push(value);
	}
	return values;
}

const originNotAllowed = () =>
	new AppError(
		403,
		"origin_not_allowed",
		"Only requests from the same origin as the service are allowed.",
	);

/**
 * Refuses a state-changing request whose Origin is not the host the browser reached: a page of
 * another origin must not drive the panel through the visitor's cookie. A `sec-fetch-site` that a
 * browser sends must also say same-origin; see the comment in the hook for why.
 *
 * When the panel runs on a subdomain, `SameSite` protects nothing: subdomains of one domain are
 * the SAME site, so the cookie travels to every sibling subdomain, and a browser marks a request
 * of one as `same-site`, not cross-site. What keeps the session apart is the Origin comparison
 * below: only the exact host of the service is allowed, a sibling subdomain or the parent
 * domain included.
 */
export function createSameOriginHook(): onRequestHookHandler {
	return async (request) => {
		if (request.method === "GET" || request.method === "HEAD") return;
		const { origin, host, "sec-fetch-site": secFetchSite } = request.headers;
		if (typeof origin !== "string" || typeof host !== "string") throw originNotAllowed();
		let originHost: string;
		try {
			// An Origin that does not parse, "null" included, is not a same-origin page.
			originHost = new URL(origin).host;
		} catch {
			throw originNotAllowed();
		}
		if (originHost !== host) throw originNotAllowed();
		// The Host header has no scheme, so the comparison above cannot tell an http page from an
		// https page of the same host: they look equal. `sec-fetch-site`, when a browser sends it,
		// says whether the request is truly same-origin, so same-site and cross-site are refused.
		// Its absence stays allowed: browsers do not send it over plain http.
		if (secFetchSite !== undefined && secFetchSite !== "same-origin") throw originNotAllowed();
	};
}

/** Hook of the inner scope of the panel: every route below it requires a valid session. */
export function createAdminSessionHook(sessions: AdminSessions): onRequestHookHandler {
	return async (request) => {
		// A sibling subdomain may plant a cookie of the same name ahead of ours: the session is
		// valid when any of them is, and an unknown token never becomes one.
		if (readAdminCookies(request.headers.cookie).some((token) => sessions.isValid(token))) {
			request.adminSession = true;
			return;
		}
		throw new AppError(401, "unauthorized", "Sign in to the admin panel.");
	};
}

/**
 * Whether the cookie must carry `Secure`: the scheme of the Origin header, not of the request.
 * TLS usually ends at a proxy, so the service sees http while the browser is on https.
 */
export function originIsSecure(origin: string | undefined): boolean {
	if (origin === undefined) return false;
	try {
		return new URL(origin).protocol === "https:";
	} catch {
		return false;
	}
}
