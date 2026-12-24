import type { FastifySchema } from "fastify";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import {
	type AdminSessions,
	adminCookie,
	clearedAdminCookie,
	createAdminSessionHook,
	createSameOriginHook,
	LoginRateLimitedError,
	originIsSecure,
	readAdminCookies,
} from "../middlewares/admin-session.js";
import type { IngestionService } from "../services/ingestion.js";
import type { RetrievalService } from "../services/retrieval.js";
import type { VectorStore } from "../services/vector-store.js";
import { AppError } from "../utils/errors.js";
import { adminDataRoutes } from "./admin-data.js";

const loginBody = z.strictObject({ key: z.string().min(1).max(500) });

/**
 * The routes of the panel, registered under /admin/api only when ENABLE_ADMIN is true.
 *
 * Everything here answers with tenant data or a session cookie: the whole plugin refuses
 * foreign origins on state-changing methods, no layer may cache the answers, and every route
 * stays out of the OpenAPI document.
 */
export const adminRoutes: FastifyPluginAsyncZod<{
	sessions: AdminSessions;
	ingestion: IngestionService;
	retrieval: RetrievalService;
	store: VectorStore;
	tenantNames: string[];
}> = async (app, { sessions, ingestion, retrieval, store, tenantNames }) => {
	app.decorateRequest("adminSession", false);
	// Hide every panel route from the OpenAPI document at once, before any is registered:
	// the panel is not a public API and may change without notice. `hide` is the flag
	// fastify-type-provider-zod reads; fastify's own schema type does not have it.
	app.addHook("onRoute", (routeOptions) => {
		const schema = (routeOptions.schema ?? {}) as FastifySchema & { hide?: boolean };
		schema.hide = true;
		routeOptions.schema = schema;
	});
	app.addHook("onRequest", createSameOriginHook());
	app.addHook("onSend", async (_request, reply) => {
		reply.header("cache-control", "no-store");
	});

	app.post(
		"/session",
		{
			// The body is one short string; a small limit turns an oversized body away early.
			bodyLimit: 4096,
			schema: { body: loginBody },
		},
		async (request, reply) => {
			let token: string | null;
			try {
				token = sessions.login(request.body.key);
			} catch (error) {
				// The error handler builds the 429 body; the route adds the seconds to wait.
				if (error instanceof LoginRateLimitedError) {
					reply.header("retry-after", String(error.retryAfterSeconds));
				}
				throw error;
			}
			if (token === null) {
				throw new AppError(401, "unauthorized", "The admin key is not valid.");
			}
			reply.header("set-cookie", adminCookie(token, originIsSecure(request.headers.origin)));
			return reply.code(204).send();
		},
	);

	// The inner scope: every route below it requires a session. The data routes of the panel are
	// registered here, so none of them can be left without one.
	await app.register(async (admin) => {
		admin.addHook("onRequest", createAdminSessionHook(sessions));

		admin.get("/session", async (_request, reply) => reply.code(204).send());

		admin.delete("/session", async (request, reply) => {
			// A sibling subdomain may have planted a cookie of the same name: end every session
			// the request named, not only the first one.
			for (const token of readAdminCookies(request.headers.cookie)) sessions.logout(token);
			reply.header("set-cookie", clearedAdminCookie(originIsSecure(request.headers.origin)));
			return reply.code(204).send();
		});

		await admin.register(adminDataRoutes, { ingestion, retrieval, store, tenantNames });
	});
};
