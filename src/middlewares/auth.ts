import { createHash, timingSafeEqual } from "node:crypto";
import type { FastifyRequest, onRequestHookHandler } from "fastify";
import type { ApiKey, TenantGrant } from "../config.js";
import { AppError } from "../utils/errors.js";
import type { AuthorizedTenant } from "../utils/tenant.js";

declare module "fastify" {
	interface FastifyRequest {
		tenantGrant: TenantGrant | null;
		/** What counts the requests in the rate limit. Never the key or a part of it. */
		rateLimitId: string;
	}
}

const digest = (value: string) => createHash("sha256").update(value).digest();

/**
 * First of the three onRequest hooks of /v1: identifies the key without rejecting anything.
 *
 * Every unknown key shares one counter (`invalid`), so a random key cannot create counters and
 * cannot use up the budget of a valid key. The id of a valid key is its position in `API_KEYS`, so
 * the key itself never reaches the counters or the logs.
 */
export function createIdentifyHook(apiKeys: ApiKey[]): onRequestHookHandler {
	const known = apiKeys.map(({ key, tenants }) => ({ hash: digest(key), tenants }));

	return async (request) => {
		const header = request.headers["x-api-key"];
		const candidate = digest(typeof header === "string" ? header : "");
		// Hashes have the same length and all are compared, so the time tells nothing about the keys.
		let grant: TenantGrant | null = null;
		let id = "invalid";
		for (const [index, { hash, tenants }] of known.entries()) {
			if (timingSafeEqual(hash, candidate)) {
				grant = tenants;
				id = `key-${index}`;
			}
		}
		request.tenantGrant = grant;
		request.rateLimitId = id;
	};
}

/** Last of the three onRequest hooks of /v1: the identified key must be a known one. */
export function createRequireHook(): onRequestHookHandler {
	return async (request) => {
		if (!request.tenantGrant) {
			throw new AppError(401, "unauthorized", "The x-api-key header is missing or invalid.");
		}
	};
}

/**
 * Authorization of /v1: may this API key use this tenant? One of the two functions that produce
 * an `AuthorizedTenant`, one per kind of caller; the other is `authorizeAdminTenant`.
 */
export function authorizeTenant(request: FastifyRequest, tenantId: string): AuthorizedTenant {
	const grant = request.tenantGrant;
	if (grant !== "*" && !grant?.has(tenantId)) {
		throw new AppError(403, "tenant_forbidden", "This API key has no access to this tenant.");
	}
	return tenantId as AuthorizedTenant;
}

/**
 * Authorization of the admin panel: may this session use this tenant? The second of the two
 * functions that produce an `AuthorizedTenant`, one per kind of caller: the API keys of /v1 and
 * the sessions of /admin.
 */
export function authorizeAdminTenant(request: FastifyRequest, tenantId: string): AuthorizedTenant {
	if (request.adminSession !== true) {
		throw new AppError(401, "unauthorized", "Sign in to the admin panel.");
	}
	return tenantId as AuthorizedTenant;
}
