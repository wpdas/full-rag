import type { EmbeddingProvider } from "../../src/providers/embedding.js";
import { AppError } from "../../src/utils/errors.js";

/**
 * Deterministic embeddings without a model: each word adds 1 to a position chosen by its hash. Texts
 * that share words are similar, which is enough to test everything around the model.
 */
export class FakeEmbeddingProvider implements EmbeddingProvider {
	readonly model = "fake";
	failing = false;
	calls = 0;

	constructor(readonly dimensions = 256) {}

	async embedDocuments(texts: string[]): Promise<number[][]> {
		this.calls++;
		if (this.failing) throw new AppError(502, "embedding_provider_error", "The provider is down.");
		return texts.map((text) => this.vector(text));
	}

	async embedQuery(text: string): Promise<number[]> {
		return (await this.embedDocuments([text]))[0] as number[];
	}

	private vector(text: string): number[] {
		const vector = new Array<number>(this.dimensions).fill(0);
		for (const word of text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) {
			let hash = 7;
			for (const char of word) hash = (hash * 31 + (char.codePointAt(0) ?? 0)) >>> 0;
			const position = hash % this.dimensions;
			vector[position] = (vector[position] ?? 0) + 1;
		}
		return vector;
	}
}

/** A minimal PDF with one text line per entry; no lines gives a page without text, like a scan. */
export function makePdf(lines: string[]): Buffer {
	const escaped = lines.map((line) => line.replace(/[\\()]/g, "\\$&"));
	const stream = `BT /F1 12 Tf 50 750 Td 16 TL ${escaped.map((l) => `(${l}) Tj T*`).join(" ")} ET`;
	const objects = [
		"<< /Type /Catalog /Pages 2 0 R >>",
		"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
		"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
		`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
		"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
	];
	let pdf = "%PDF-1.4\n";
	const offsets = objects.map((body, i) => {
		const offset = pdf.length;
		pdf += `${i + 1} 0 obj\n${body}\nendobj\n`;
		return offset;
	});
	const xref = pdf.length;
	pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
	pdf += offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("");
	pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
	return Buffer.from(pdf, "latin1");
}
