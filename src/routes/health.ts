import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import type { VectorStore } from "../services/vector-store.js";

const status = <T extends string>(value: T) => z.object({ status: z.literal(value) });

export const healthRoutes: FastifyPluginAsyncZod<{ store: VectorStore }> = async (
	app,
	{ store },
) => {
	app.get(
		"/health",
		{
			schema: { tags: ["health"], summary: "Is the process up?", response: { 200: status("ok") } },
		},
		async () => ({ status: "ok" as const }),
	);

	app.get(
		"/ready",
		{
			schema: {
				tags: ["health"],
				summary: "Can it serve requests? Checks Qdrant, not the embedding provider.",
				response: { 200: status("ready"), 503: status("unavailable") },
			},
		},
		async (_request, reply) => {
			if (await store.isReady()) return { status: "ready" as const };
			return reply.status(503).send({ status: "unavailable" as const });
		},
	);
};
