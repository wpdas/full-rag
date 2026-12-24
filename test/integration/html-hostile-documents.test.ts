// Hostile documents at the extractor level, with real workers: each is indexed or refused in
// bounded time, no worker is left behind, and the 100,000 paragraphs go through whole. The API
// suite (html-hostile.test.ts) proves the same documents through the whole service. These are
// the slow ones; they use generous limits so they do not fail on a slow machine.
import { describe, expect, it } from "vitest";
import { htmlExtractor, liveHtmlWorkerCount } from "../../src/extractors/html.js";
import type { ExtractionResult } from "../../src/extractors/types.js";
import { AppError } from "../../src/utils/errors.js";

const PARAGRAPH = "<p>ok</p>";

/** An extraction may index the document or refuse it; this keeps both outcomes. */
async function attempt(promise: Promise<ExtractionResult>) {
	try {
		return { indexed: true as const, result: await promise };
	} catch (error) {
		return { indexed: false as const, error };
	}
}

const isRefusal = (error: unknown) =>
	error instanceof AppError && error.statusCode === 422 && error.code === "document_too_complex";

describe("html hostile documents", () => {
	it("indexes 100,000 paragraphs well before the time limit", async () => {
		const data = Buffer.from(PARAGRAPH.repeat(100_000));
		const started = performance.now();
		const { text } = await htmlExtractor.extract({ data });
		const elapsed = performance.now() - started;
		expect(elapsed).toBeLessThan(8_000); // about 1 s alone; 15 s before the fix
		// Every paragraph went through: none was dropped or truncated.
		expect((text.match(/ok/g) ?? []).length).toBe(100_000);
		expect(liveHtmlWorkerCount()).toBe(0);
	}, 20_000);

	// Each of these may index or be refused; what matters is that both happen in bounded
	// time and the process keeps answering. The refusal is always 422 document_too_complex.
	it.each([
		["50,000 nested <div>", `<div>${"<div>".repeat(50_000)}x${"</div>".repeat(50_000)}</div>`],
		[
			"50,000 attributes on one element",
			`<main><div${Array.from({ length: 50_000 }, (_, i) => ` a${i}="1"`).join("")}>conteúdo</div></main>`,
		],
		["500,000 paragraphs", PARAGRAPH.repeat(500_000)],
		["20,000 nested <b>", `<b>${"<b>".repeat(20_000)}x${"</b>".repeat(20_000)}</b>`],
	])(
		"indexes or refuses %s in under 15 s",
		async (_name, html) => {
			const data = Buffer.from(html);
			const started = performance.now();
			const outcome = await attempt(htmlExtractor.extract({ data }));
			expect(performance.now() - started).toBeLessThan(15_000);
			if (!outcome.indexed) expect(isRefusal(outcome.error)).toBe(true);
			expect(liveHtmlWorkerCount()).toBe(0);
		},
		20_000,
	);
});
