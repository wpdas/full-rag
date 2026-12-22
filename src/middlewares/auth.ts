import { createHash, timingSafeEqual } from "node:crypto";
import type { FastifyRequest, onRequestHookHandler } from "fastify";
import type { ApiKey, TenantGrant } from "../config.js";
import { AppError } from "../utils/errors.js";
import type { AuthorizedTenant } from "../utils/tenant.js";

declare module "fastify" {
	interface FastifyRequest {
		tenantGrant: TenantGrant | null;
	}
}

const digest = (value: string) => createHash("sha256").update(value).digest();

/** Authentication: is this key known? Runs before the body is read. */
export function createApiKeyHook(apiKeys: ApiKey[]): onRequestHookHandler {
	const known = apiKeys.map(({ key, tenants }) => ({ hash: digest(key), tenants }));

	return async (request) => {
		const header = request.headers["x-api-key"];
		const candidate = digest(typeof header === "string" ? header : "");
		// Hashes have the same length and all are compared, so the time tells nothing about the keys.
		let grant: TenantGrant | null = null;
		for (const { hash, tenants } of known) {
			if (timingSafeEqual(hash, candidate)) grant = tenants;
		}
		if (!grant) {
			throw new AppError(401, "unauthorized", "The x-api-key header is missing or invalid.");
		}
		request.tenantGrant = grant;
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
