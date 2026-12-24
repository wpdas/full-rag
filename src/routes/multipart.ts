import type { FastifyRequest, preValidationHookHandler } from "fastify";
import type { z } from "zod";
import type { DocumentInput } from "../services/ingestion.js";
import { AppError } from "../utils/errors.js";
import type { documentBody } from "./schemas.js";

/**
 * The multipart reading shared by the /v1 routes and the panel routes: the same file field, the
 * same body, the same errors. Each scope that uses these must `decorateRequest("upload", null)`:
 * a request that is not multipart keeps `upload` null, and `toInput` reads it.
 */

declare module "fastify" {
	interface FastifyRequest {
		upload: Extract<DocumentInput, { kind: "file" }> | null;
	}
}

export const CONSUMES = ["application/json", "multipart/form-data"];
export const BODY_HELP =
	"Send exactly one of: `content` or `url` as JSON, or a `file` (PDF, TXT, MD, HTML) as " +
	"multipart/form-data together with the other fields.";

/** Turns a multipart request into the same body a JSON one has, plus `request.upload`. */
export const readMultipart: preValidationHookHandler = async (request) => {
	if (!request.isMultipart()) return;

	const fields: Record<string, unknown> = {};
	for await (const part of request.parts()) {
		if (part.type === "field") {
			fields[part.fieldname] = part.value;
			continue;
		}
		if (part.fieldname !== "file") {
			throw new AppError(400, "validation_error", 'The file must be in the "file" field.');
		}
		request.upload = {
			kind: "file",
			data: await part.toBuffer(),
			filename: part.filename || "upload",
			mimeType: part.mimetype,
		};
	}
	request.body = fields;
};

export function toInput(
	request: Pick<FastifyRequest, "upload"> & { body: z.output<typeof documentBody> },
): DocumentInput {
	const { content, url } = request.body;
	const inputs: DocumentInput[] = [];
	if (request.upload) inputs.push(request.upload);
	if (content !== undefined) inputs.push({ kind: "content", content });
	if (url !== undefined) inputs.push({ kind: "url", url });

	const [input, extra] = inputs;
	if (!input || extra) {
		throw new AppError(400, "validation_error", "Send exactly one of `content`, `url` or `file`.");
	}
	return input;
}
