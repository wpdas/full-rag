import { describe, expect, it } from "vitest";
import { htmlExtractor } from "../../src/extractors/html.js";
import { joinHyphenatedWords, pdfExtractor } from "../../src/extractors/pdf.js";
import { createDefaultRegistry } from "../../src/extractors/registry.js";
import { textExtractor } from "../../src/extractors/text.js";
import { cleanText } from "../../src/utils/clean-text.js";
import { makePdf } from "../helpers/fixtures.js";

describe("registry", () => {
	const registry = createDefaultRegistry();
	it("uses the MIME type, then the extension", () => {
		expect(registry.resolve({ mimeType: "text/html; charset=utf-8" }).name).toBe("html");
		expect(
			registry.resolve({ mimeType: "application/octet-stream", filename: "NOTES.MD" }).name,
		).toBe("text");
	});
	it("refuses unknown types", () => {
		expect(() => registry.resolve({ mimeType: "image/png", filename: "a.png" })).toThrow(
			expect.objectContaining({ statusCode: 415 }),
		);
	});
});

describe("text", () => {
	it("reads UTF-8 and falls back to Windows-1252", async () => {
		const utf8 = await textExtractor.extract({ data: Buffer.from("\ufeffcartão") });
		const latin = await textExtractor.extract({ data: Buffer.from("cartão", "latin1") });
		expect([utf8.text, latin.text]).toEqual(["cartão", "cartão"]);
	});
	it("refuses binary data", async () => {
		await expect(textExtractor.extract({ data: Buffer.from([1, 0, 2]) })).rejects.toMatchObject({
			statusCode: 422,
		});
	});
});

describe("html", () => {
	const html = `<html><head><title>Tarifas</title><style>p{}</style></head><body>
		<header>Logo do site</header><nav>Menu</nav>
		<main><h1>Tarifas</h1><p>Veja o <a href="https://x.test/long">guia</a>.</p>
		<table><tr><th>Plano</th><th>Preço</th></tr><tr><td>Básico</td><td>R$ 10</td></tr></table>
		<script>alert(1)</script></main><footer>Rodapé</footer></body></html>`;

	it("keeps the content as Markdown and drops the rest of the page", async () => {
		const { text, title } = await htmlExtractor.extract({ data: Buffer.from(html) });
		const cleaned = cleanText(text);
		expect(title).toBe("Tarifas");
		expect(cleaned).toContain("# Tarifas");
		expect(cleaned).toContain("Veja o guia.");
		expect(cleaned).toContain("Plano | Preço\nBásico | R$ 10");
		expect(cleaned).not.toMatch(/Menu|Rodapé|Logo|alert|x\.test/);
	});
	it("honors the charset of the page", async () => {
		const page = `<html><head><meta charset="iso-8859-1"></head><body><p>ação</p></body></html>`;
		const { text } = await htmlExtractor.extract({ data: Buffer.from(page, "latin1") });
		expect(text).toBe("ação");
	});
});

describe("pdf", () => {
	it("extracts text without page markers", async () => {
		const { text } = await pdfExtractor.extract({ data: makePdf(["Olá, cartão", "Limite: 500"]) });
		expect(cleanText(text)).toBe("Olá, cartão\nLimite: 500");
	});
	it("returns no text for a page without any", async () => {
		const { text } = await pdfExtractor.extract({ data: makePdf([]) });
		expect(cleanText(text)).toBe("");
	});
	it("refuses a file that is not a PDF", async () => {
		await expect(pdfExtractor.extract({ data: Buffer.from("nope") })).rejects.toMatchObject({
			code: "extraction_failed",
		});
	});
	it("rejoins words broken at the end of a line", () => {
		expect(joinHyphenatedWords("finan-\nceiro em 2024-\n2025")).toBe("financeiro em 2024-\n2025");
	});
});

it("cleanText normalizes without touching the structure", () => {
	expect(cleanText("a\u0303\u00a0 b\u200b \r\n\r\n\r\n\r\n- x\n  - y  👩‍💻\u0000")).toBe(
		"ã b\n\n- x\n  - y 👩‍💻",
	);
});
