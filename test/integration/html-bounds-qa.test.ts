// The bound on the Markdown, with a real worker: a page whose Markdown passes the limit is
// refused, one under it is read. It is not in the unit suite: a real worker with a document of
// some millions of characters is slow, and the integration suite runs it.
import { expect, it } from "vitest";
import { createHtmlPool, extractHtml, MAX_MARKDOWN_CHARS } from "../../src/extractors/html.js";

const nested = (depth: number, items: number) =>
	Buffer.from(
		`${"<ul><li>".repeat(depth)}<ul>${"<li>x</li>".repeat(items)}</ul>${"</li></ul>".repeat(depth)}`,
	);

it("refuses a small page whose Markdown passes 20,000,000 characters, reads one under it", async () => {
	const depth = 100;
	const length = (items: number) => extractHtml({ data: nested(depth, items) }).text.length;
	const perItem = (length(1_001) - length(1)) / 1_000;
	const pool = createHtmlPool({ timeoutMs: 120_000 });
	const under = nested(depth, Math.floor((MAX_MARKDOWN_CHARS * 0.9) / perItem));
	const over = nested(depth, Math.ceil((MAX_MARKDOWN_CHARS * 1.1) / perItem));
	const read = await pool.extract({ data: under });
	expect(read.text.length).toBeGreaterThan(15_000_000);
	expect(read.text.length).toBeLessThanOrEqual(MAX_MARKDOWN_CHARS);
	await expect(pool.extract({ data: over })).rejects.toMatchObject({
		statusCode: 422,
		code: "document_too_complex",
	});
	expect(pool.liveCount()).toBe(0);
	await pool.close();
}, 300_000);
