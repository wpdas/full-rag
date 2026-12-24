import { describe, expect, it, vi } from "vitest";
import {
	extractHtml,
	htmlExtractor,
	liveHtmlWorkerCount,
	terminateHtmlWorkers,
} from "../../src/extractors/html.js";
import type { ExtractionResult } from "../../src/extractors/types.js";
import { cleanText } from "../../src/utils/clean-text.js";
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

describe("html noise removal", () => {
	it("drops the noise the same way when the root itself matches it", async () => {
		// No <main> and no single <article>, so <body> is the root; [aria-hidden=true] is NOISE.
		const data = Buffer.from(
			`<html><head><title>Tarifas</title></head><body aria-hidden="true">` +
				`<p>Valor: R$ 10.</p><nav>Menu do site</nav></body></html>`,
		);
		const { text } = await htmlExtractor.extract({ data });
		const cleaned = cleanText(text);
		expect(cleaned).toContain("Valor: R$ 10.");
		expect(cleaned).not.toContain("Menu do site");
	});

	it("drops the noise the same way when an ancestor of the root matches it", async () => {
		// <main> is the root; the [hidden] wrapper around it matches NOISE and goes with it.
		const data = Buffer.from(
			`<html><body><div hidden><main><h1>Fatura</h1><p>Valor: R$ 10.</p>` +
				`<script>alert(1)</script></main></div><footer>Rodapé</footer></body></html>`,
		);
		const { text } = await htmlExtractor.extract({ data });
		const cleaned = cleanText(text);
		expect(cleaned).toContain("# Fatura");
		expect(cleaned).toContain("Valor: R$ 10.");
		expect(cleaned).not.toMatch(/alert|Rodapé/);
	});
});

describe("html worker", () => {
	it("gives the same text through the worker and the pure function", async () => {
		const data = Buffer.from(
			`<html><head><title>Cartão</title></head><body><main><h1>Limite</h1>` +
				`<p>O saque custa R$ 25,00.</p></main></body></html>`,
		);
		const pure = extractHtml({ data });
		const viaWorker = await htmlExtractor.extract({ data });
		expect(viaWorker).toEqual(pure);
		expect(viaWorker.title).toBe("Cartão");
		expect(cleanText(viaWorker.text)).toContain("O saque custa R$ 25,00.");
	});

	it("leaves no worker behind after a request or a shutdown", async () => {
		await htmlExtractor.extract({ data: Buffer.from("<p>ok</p>") });
		expect(liveHtmlWorkerCount()).toBe(0);

		// A document big enough to still be parsing when the shutdown arrives.
		const pending = htmlExtractor.extract({ data: Buffer.from(PARAGRAPH.repeat(200_000)) });
		await vi.waitFor(() => expect(liveHtmlWorkerCount()).toBe(1), { timeout: 5_000 });
		terminateHtmlWorkers();
		await expect(pending).rejects.toThrow(/ended before answering/);
		expect(liveHtmlWorkerCount()).toBe(0);
	}, 30_000);

	it("runs at most two workers at the same time", async () => {
		const data = Buffer.from(PARAGRAPH.repeat(100_000));
		let maxRunning = 0;
		const poll = setInterval(() => {
			maxRunning = Math.max(maxRunning, liveHtmlWorkerCount());
		}, 10);
		try {
			const results = await Promise.all(
				Array.from({ length: 5 }, () => htmlExtractor.extract({ data })),
			);
			expect(results).toHaveLength(5);
			expect(results.every((result) => result.text.length > 0)).toBe(true);
		} finally {
			clearInterval(poll);
		}
		expect(maxRunning).toBeGreaterThan(0);
		expect(maxRunning).toBeLessThanOrEqual(2);
	}, 30_000);
});

describe("html hostile documents", () => {
	it("indexes 100,000 paragraphs in under 3 s", async () => {
		const data = Buffer.from(PARAGRAPH.repeat(100_000));
		const started = performance.now();
		const { text } = await htmlExtractor.extract({ data });
		const elapsed = performance.now() - started;
		expect(elapsed).toBeLessThan(3_000);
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
