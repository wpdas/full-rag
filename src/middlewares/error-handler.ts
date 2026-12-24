import type { FastifyError, FastifyInstance } from "fastify";
import {
	hasZodFastifySchemaValidationErrors,
	isResponseSerializationError,
} from "fastify-type-provider-zod";
import { AppError } from "../utils/errors.js";

const CODES: Record<number, string> = {
	400: "bad_request",
	404: "route_not_found",
	413: "payload_too_large",
	415: "unsupported_media_type",
};

/** Gives every error the same shape: `{ error: { code, message, details? } }`. */
export function registerErrorHandler(app: FastifyInstance): void {
	app.setNotFoundHandler((request, reply) => {
		reply.status(404).send({
			error: {
				code: "route_not_found",
				message: `${request.method} ${request.url.split("?")[0]} does not exist.`,
			},
		});
	});

	app.setErrorHandler((error: FastifyError | AppError, request, reply) => {
		if (error instanceof AppError) {
			if (error.statusCode >= 500) request.log.error({ err: error }, error.message);
			const { code, message, details } = error;
			// Some errors carry a header the caller needs, e.g. `retry-after` on 503.
			if (error.headers) reply.headers(error.headers);
			return reply.status(error.statusCode).send({ error: { code, message, details } });
		}
		if (hasZodFastifySchemaValidationErrors(error)) {
			const details = error.validation.map(({ instancePath, message }) => ({
				path: instancePath.split("/").filter(Boolean).join("."),
				message,
			}));
			return reply.status(400).send({
				error: { code: "validation_error", message: "The request is not valid.", details },
			});
		}
		// Errors Fastify and its plugins raise about the request, such as a body over the limit.
		const status = error.statusCode ?? 500;
		if (status >= 400 && status < 500 && !isResponseSerializationError(error)) {
			return reply
				.status(status)
				.send({ error: { code: CODES[status] ?? "bad_request", message: error.message } });
		}
		request.log.error({ err: error }, "Unexpected error");
		return reply.status(500).send({
			error: { code: "internal_error", message: "An unexpected error happened." },
		});
	});
}
