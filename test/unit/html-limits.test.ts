// With a real worker, a document that overflows the stack is refused and
// a huge document is handled without taking the process down. These are the slow ones; they use
// generous limits so they do not fail on a slow machine.
import { describe, expect, it } from "vitest";
import { createHtmlPool } from "../../src/extractors/html.js";
import { AppError } from "../../src/utils/errors.js";

const isTooComplex = (error: unknown) =>
	error instanceof AppError && error.statusCode === 422 && error.code === "document_too_complex";

describe("refusals with a real worker", () => {
	it("refuses a deeply nested document by the stack, not by time", async () => {
		// A generous time limit: only the stack overflow (RangeError) can refuse this, so the
		// refusal proves the stack limit, not the time limit. The text of the title is read by a
		// recursive function, and inside <svg> a <title> can hold nested elements.
		const pool = createHtmlPool({ timeoutMs: 60_000 });
		const html = `<svg><title>${"<g>".repeat(20_000)}x</title></svg><p>ok</p>`;
		const error = await pool.extract({ data: Buffer.from(html) }).then(
			() => null,
			(e: unknown) => e,
		);
		expect(isTooComplex(error)).toBe(true);
		expect(pool.liveCount()).toBe(0);
		await pool.close();
	}, 65_000);

	it("reads 20,000 nested <b>", async () => {
		const pool = createHtmlPool({ timeoutMs: 60_000 });
		const html = `${"<b>".repeat(20_000)}x`;
		expect((await pool.extract({ data: Buffer.from(html) })).text).toContain("x");
		expect(pool.liveCount()).toBe(0);
		await pool.close();
	}, 65_000);

	it("handles a 20 MB document and keeps the process alive", async () => {
		// The largest document an upload allows (MAX_UPLOAD_MB). It is refused or indexed and the
		// process keeps serving: the worker is isolated, so whatever happens to it, the next
		// document is read. A bounded time limit keeps the test quick; the refusal is the point.
		const data = Buffer.from("<p>ok</p>".repeat(2_330_169)); // ~20 MB, the most an upload allows
		expect(data.length).toBeGreaterThan(19 * 1024 * 1024);
		const pool = createHtmlPool({ timeoutMs: 2_000 });
		const outcome = await pool.extract({ data }).then(
			(result) => ({ indexed: true as const, result }),
			(error: unknown) => ({ indexed: false as const, error }),
		);
		// Refused (by the limit or by memory) or indexed; either way the process lives.
		if (!outcome.indexed) expect(isTooComplex(outcome.error)).toBe(true);
		expect(pool.liveCount()).toBe(0);
		await pool.close();
		// The process is still serving.
		const after = await createHtmlPool().extract({ data: Buffer.from("<p>ok</p>") });
		expect(after.text).toContain("ok");
	}, 30_000);
});
