import type { RateLimitPluginOptions } from "@fastify/rate-limit";
import { AppError } from "../utils/errors.js";

/**
 * Options of `@fastify/rate-limit` for the /v1 scope.
 *
 * The counter is the API key, never the IP: behind a proxy every request comes from the same IP.
 * Unknown keys share the id `invalid`, so they cannot use up the budget of a known key.
 */
export function rateLimitOptions(max: number): RateLimitPluginOptions {
	return {
		global: false,
		max,
		timeWindow: 60_000,
		keyGenerator: (request) => request.rateLimitId,
		// The plugin raises the error of this function; the error handler gives it the usual shape.
		errorResponseBuilder: (_request, context) =>
			new AppError(
				429,
				"rate_limited",
				`Too many requests. Try again in ${Math.ceil(context.ttl / 1000)} seconds.`,
			),
	};
}
