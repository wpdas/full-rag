import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { authorizeTenant } from "../middlewares/auth.js";
import type { RetrievalService } from "../services/retrieval.js";
import { errors, retrieveBody, retrieveResponse } from "./schemas.js";

export const retrieveRoutes: FastifyPluginAsyncZod<{ retrieval: RetrievalService }> = async (
	app,
	{ retrieval },
) => {
	app.post(
		"/retrieve",
		{
			config: { access: "read" },
			schema: {
				tags: ["retrieval"],
				summary: "Find the chunks that best match a question",
				body: retrieveBody,
				response: { 200: retrieveResponse, ...errors(400, 401, 403, 429, 502, 503) },
			},
		},
		async (request) => {
			const { tenant_id, query, top_k, score_threshold } = request.body;
			const tenant = authorizeTenant(request, tenant_id);
			const results = await retrieval.retrieve(tenant, {
				query,
				topK: top_k,
				scoreThreshold: score_threshold,
			});
			return { results };
		},
	);
};
