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
	// A refusal is remembered, never thrown inside the loop: the parts after it must
	// still be read, or busboy stops under backpressure on an unread file part, the
	// request never ends and the connection stays stuck. What comes after a refusal is
	// dropped: files are read and discarded, field values are not kept.
	let refusal: AppError | null = null;
	try {
		for await (const part of request.parts()) {
			if (part.type === "field") {
				// busboy cuts a field value over `fieldSize` and reports it truncated;
				// taking the cut value would index a fragment of the document and answer
				// 201. Refuse instead, with the same 413 the file limit gives. The
				// installed busboy reports `fieldnameTruncated` false even when its 80 KB
				// header limit cuts a name; the check still refuses the shortened name
				// should the flag ever arrive true.
				if (part.valueTruncated || part.fieldnameTruncated) {
					refusal ??= new AppError(413, "payload_too_large", "The form field is too large.");
					continue;
				}
				if (!refusal) fields[part.fieldname] = part.value;
				continue;
			}
			if (refusal) {
				// Read and drop, so the rest of the body is consumed.
				part.file.resume();
				continue;
			}
			if (part.fieldname !== "file") {
				refusal ??= new AppError(400, "validation_error", 'The file must be in the "file" field.');
				part.file.resume();
				continue;
			}
			request.upload = {
				kind: "file",
				data: await part.toBuffer(),
				filename: part.filename || "upload",
				mimeType: part.mimetype,
			};
		}
	} catch (error) {
		// The parser stopped mid-body. Read and drop what is left of it, so that no
		// error of the plugin leaves a connection stuck: bytes nobody reads hold the
		// request open, and app.close() waits for every connection.
		request.raw.unpipe();
		request.raw.resume();
		// A refusal noted before the error wins: the caller already knows what is
		// wrong with the form; the parser complaining about what follows is noise.
		if (refusal) throw refusal;
		// Errors with a status code are refusals the parser itself raises, like a
		// file over the limit; they go on as they are. A parser error without one
		// (no boundary, a body that ends too early) is a mistake of the caller, not
		// a 500: answer 400 with a fixed message, the original kept only as `cause`.
		if (
			error instanceof Error &&
			typeof (error as Error & { statusCode?: unknown }).statusCode === "number"
		) {
			throw error;
		}
		throw new AppError(400, "bad_request", "The form could not be read.", undefined, {
			cause: error,
		});
	}
	if (refusal) throw refusal;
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
