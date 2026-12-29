import { createHash, timingSafeEqual } from "node:crypto";
import type { FastifyRequest, onRequestHookHandler, onRouteHookHandler } from "fastify";
import type { ApiKey, KeyAccess, TenantGrant } from "../config.js";
import type { KeyFileCache } from "../services/key-store.js";
import { AppError } from "../utils/errors.js";
import type { AuthorizedTenant } from "../utils/tenant.js";

declare module "fastify" {
	interface FastifyRequest {
		tenantGrant: TenantGrant | null;
		/** What the identified key may do. Null until the identify hook sets it. */
		keyAccess: KeyAccess | null;
		/** What counts the requests in the rate limit. Never the key or a part of it. */
		rateLimitId: string;
	}
	interface FastifyContextConfig {
		/** What a /v1 route needs of the key. Every /v1 route declares it in its `config`. */
		access?: KeyAccess;
	}
}

const digest = (value: string) => createHash("sha256").update(value).digest();

/**
 * First of the onRequest hooks of /v1: identifies the key without rejecting anything.
 *
 * Every unknown key shares one counter (`invalid`), so a random key cannot create counters and
 * cannot use up the budget of a valid key. The id of a valid env key is its position in
 * `API_KEYS`; the id of a stored key is `stored-` plus the id of its record, and the two values
 * of a rotating key share it, so the key itself never reaches the counters or the logs.
 */
export function createIdentifyHook(
	apiKeys: ApiKey[],
	storedKeys?: KeyFileCache,
): onRequestHookHandler {
	const known = apiKeys.map(({ key, tenants, access }) => ({ hash: digest(key), tenants, access }));

	return async (request) => {
		// The stored keys are read from the file, at most once per second, before comparing.
		await storedKeys?.refresh();
		const header = request.headers["x-api-key"];
		const candidate = digest(typeof header === "string" ? header : "");
		// Hashes have the same length and all are compared, so the time tells nothing about the keys.
		let grant: TenantGrant | null = null;
		let access: KeyAccess | null = null;
		let id = "invalid";
		for (const [index, { hash, tenants, access: keyAccess }] of known.entries()) {
			if (timingSafeEqual(hash, candidate)) {
				grant = tenants;
				access = keyAccess;
				id = `key-${index}`;
			}
		}
		for (const record of storedKeys?.keys ?? []) {
			const same = (value: string) => timingSafeEqual(Buffer.from(value, "hex"), candidate);
			// Both values of a rotating key are compared, and they share the id of the record.
			const current = same(record.hash);
			const pending = record.previous_hash === undefined ? false : same(record.previous_hash);
			if (current || pending) {
				grant = new Set(record.tenants);
				access = record.access;
				id = `stored-${record.id}`;
			}
		}
		request.tenantGrant = grant;
		request.keyAccess = access;
		request.rateLimitId = id;
	};
}

/**
 * The onRoute hook of the /v1 scope: every route must declare the access it needs in its
 * `config`, so a new route cannot be left without a permission check. It runs when the route is
 * registered: the service does not start with an undeclared route. The HEAD route that Fastify
 * adds for a GET carries the same `config`, so it inherits the declaration.
 */
export function createAccessDeclarationHook(): onRouteHookHandler {
	return (route) => {
		const declared = route.config?.access;
		if (declared !== "read" && declared !== "write") {
			throw new Error(
				`route ${route.method} ${route.url} declares no access; every /v1 route needs config: { access: "read" | "write" }`,
			);
		}
	};
}

/** After identify and the rate limit: the identified key must be a known one. */
export function createRequireHook(): onRequestHookHandler {
	return async (request) => {
		if (!request.tenantGrant) {
			throw new AppError(401, "unauthorized", "The x-api-key header is missing or invalid.");
		}
	};
}

/**
 * Last of the onRequest hooks of /v1: a route that declares `write` needs a key that writes.
 *
 * It runs after the rate limit, so a refused call still counts toward the budget of its key, and
 * before the body is read, so a refused write never parses a byte. It answers before the tenant
 * check: a read-only key writing to any tenant gets `read_only_key`; reading another tenant still
 * gets `tenant_forbidden`.
 */
export function createAccessHook(): onRequestHookHandler {
	return async (request) => {
		const declared = request.routeOptions.config.access;
		if (declared !== "read" && declared !== "write") {
			// Fail closed: the onRoute hook refuses an undeclared route at boot, so a request
			// that arrives without one meets a bug of the service, not of the caller. A plain
			// error becomes an opaque 500, and the message stays in the logs.
			throw new Error(`route ${request.method} ${request.url} has no access declaration`);
		}
		if (declared === "write" && request.keyAccess !== "write") {
			throw new AppError(
				403,
				"read_only_key",
				"This API key may only read: it cannot add, replace or delete.",
			);
		}
	};
}

/**
 * Authorization of /v1: may this API key use this tenant? One of the three functions that
 * produce an `AuthorizedTenant`, one per kind of caller; the others are `authorizeAdminTenant`
 * and `authorizeOperator`.
 */
export function authorizeTenant(request: FastifyRequest, tenantId: string): AuthorizedTenant {
	const grant = request.tenantGrant;
	if (grant !== "*" && !grant?.has(tenantId)) {
		throw new AppError(403, "tenant_forbidden", "This API key has no access to this tenant.");
	}
	return tenantId as AuthorizedTenant;
}

/**
 * Authorization of the admin panel: may this session use this tenant? One of the three
 * functions that produce an `AuthorizedTenant`, one per kind of caller: the API keys of /v1,
 * the sessions of /admin, and the `fullrag` command (`authorizeOperator`).
 */
export function authorizeAdminTenant(request: FastifyRequest, tenantId: string): AuthorizedTenant {
	if (request.adminSession !== true) {
		throw new AppError(401, "unauthorized", "Sign in to the admin panel.");
	}
	return tenantId as AuthorizedTenant;
}

/**
 * Authorization of the `fullrag` command: it runs on the machine that runs the service, with
 * the keys file and the data of the service, so every tenant is the operator's to see. The
 * third function that produces an `AuthorizedTenant`, and the only one that is not an HTTP
 * route: no route in src/routes or src/app.ts may import it, and a test checks that.
 */
export function authorizeOperator(tenantId: string): AuthorizedTenant {
	return tenantId as AuthorizedTenant;
}
