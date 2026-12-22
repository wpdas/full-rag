/**
 * An error the API is allowed to show to its caller. Anything else that is thrown becomes an opaque
 * 500 in the error handler, so internal details never leak.
 */
export class AppError extends Error {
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
