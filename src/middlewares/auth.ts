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
 * cannot use up the budget of a valid key. The position in `API_KEYS` is the id of a valid key:
 * a key that comes and goes keeps only its own budget, and logs never see the key itself.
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

/** Authorization: may this key use this tenant? The only way to get an `AuthorizedTenant`. */
export function authorizeTenant(request: FastifyRequest, tenantId: string): AuthorizedTenant {
	const grant = request.tenantGrant;
	if (grant !== "*" && !grant?.has(tenantId)) {
		throw new AppError(403, "tenant_forbidden", "This API key has no access to this tenant.");
	}
	return tenantId as AuthorizedTenant;
}
