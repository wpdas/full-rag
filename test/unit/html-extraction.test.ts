import { describe, expect, it, vi } from "vitest";
import {
	extractHtml,
	htmlExtractor,
	liveHtmlWorkerCount,
	terminateHtmlWorkers,
} from "../../src/extractors/html.js";
import { cleanText } from "../../src/utils/clean-text.js";

const PARAGRAPH = "<p>ok</p>";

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
