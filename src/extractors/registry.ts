import { extname } from "node:path";
import { AppError } from "../utils/errors.js";
import { createHtmlExtractor, type HtmlWorkerPool } from "./html.js";
import { pdfExtractor } from "./pdf.js";
import { textExtractor } from "./text.js";
import type { Extractor } from "./types.js";

/** Finds the extractor for a file by its MIME type and, failing that, by its extension. */
export class ExtractorRegistry {
	private readonly byMimeType = new Map<string, Extractor>();
	private readonly byExtension = new Map<string, Extractor>();

	register(extractor: Extractor): this {
		for (const mimeType of extractor.mimeTypes) this.byMimeType.set(mimeType, extractor);
		for (const extension of extractor.extensions) this.byExtension.set(extension, extractor);
		return this;
	}

	resolve(file: { mimeType?: string | undefined; filename?: string | undefined }): Extractor {
		const mimeType = file.mimeType?.split(";")[0]?.trim().toLowerCase() ?? "";
		const extension = extname(file.filename ?? "").toLowerCase();
		// Clients often send Markdown as application/octet-stream, hence the extension fallback.
		const extractor = this.byMimeType.get(mimeType) ?? this.byExtension.get(extension);
		if (!extractor) {
			throw new AppError(415, "unsupported_media_type", "This file type is not supported.", {
				mime_type: mimeType || null,
				extension: extension || null,
				supported_extensions: [...this.byExtension.keys()],
			});
		}
		return extractor;
	}
}

export function createDefaultRegistry(htmlPool?: HtmlWorkerPool): ExtractorRegistry {
	return (
		new ExtractorRegistry()
			.register(pdfExtractor)
			// The HTML extractor reads with the pool of the app: closing the app ends only its own
			// workers. Without a pool it uses the one of the module (tests, standalone use).
			.register(createHtmlExtractor(htmlPool))
			.register(textExtractor)
	);
}
