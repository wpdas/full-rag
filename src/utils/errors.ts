/**
 * An error the API is allowed to show to its caller. Anything else that is thrown becomes an opaque
 * 500 in the error handler, so internal details never leak.
 */
export class AppError extends Error {
	/**
	 * Response headers sent with the error's answer, for example `{ "retry-after": "10" }`. The
	 * error handler sets them on the reply. Set after construction; most errors do not need one.
	 */
	headers?: Record<string, string>;

	constructor(
		readonly statusCode: number,
		readonly code: string,
		message: string,
		readonly details?: unknown,
		options?: ErrorOptions,
	) {
		super(message, options);
		this.name = "AppError";
	}
}

export const documentNotFound = (docId: string) =>
	new AppError(404, "document_not_found", `Document ${docId} was not found in this tenant.`);
