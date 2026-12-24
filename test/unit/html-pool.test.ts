// The pool's limits — the time limit refuses a document, the wait in line does
// not count against it, and the line is bounded. A fake worker makes the timing exact and the
// tests fast; the real worker is proven in html-extraction.test.ts and the integration suite.
import { setImmediate as tick } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import { AppError } from "../../src/utils/errors.js";

const fake = vi.hoisted(() => {
	const workers: FakeWorker[] = [];
	const count = { alive: 0, max: 0 };
	class FakeWorker {
		private listeners: Record<string, (value?: unknown) => void> = {};
		private dead = false;
		constructor() {
			workers.push(this);
			count.alive++;
			count.max = Math.max(count.max, count.alive);
		}
		once(event: string, listener: (value?: unknown) => void) {
			this.listeners[event] = listener;
		}
		postMessage() {}
		answer() {
			this.listeners.message?.({ ok: true, text: "x" });
		}
		terminate(): Promise<number> {
			const end = () => {
				if (this.dead) return;
				this.dead = true;
				count.alive--;
				this.listeners.exit?.(1);
			};
			queueMicrotask(end);
			return Promise.resolve(0);
		}
	}
	return { workers, count, FakeWorker };
});

vi.mock("node:worker_threads", () => ({ Worker: fake.FakeWorker }));

const { createHtmlPool } = await import("../../src/extractors/html.js");

const doc = () => ({ data: Buffer.from("<p>ok</p>") });
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const isBusy = (error: unknown) =>
	error instanceof AppError && error.statusCode === 503 && error.code === "extractor_busy";
const isTooComplex = (error: unknown) =>
	error instanceof AppError && error.statusCode === 422 && error.code === "document_too_complex";
/** Turns an extraction into its outcome, with the handler attached so nothing is unhandled. */
const outcome = (promise: Promise<unknown>) =>
	promise.then(
		() => "indexed" as const,
		(error: unknown) => error,
	);

/** Answers and ends every worker and clears the counters, so one test does not leak into the next. */
async function drain() {
	for (let round = 0; round < 5; round++) {
		for (const worker of fake.workers) {
			worker.answer();
			worker.terminate();
		}
		await tick();
	}
	fake.workers.length = 0;
	fake.count.alive = 0;
	fake.count.max = 0;
}

describe("the time limit", () => {
	it("refuses a document whose worker does not answer in time", async () => {
		const pool = createHtmlPool({ timeoutMs: 120 });
		// The fake worker never answers, so the limit is what refuses the document.
		const error = await outcome(pool.extract(doc()));
		expect(isTooComplex(error)).toBe(true);
		expect(pool.liveCount()).toBe(0);
		await pool.close();
		await drain();
	});
});

describe("the wait in line", () => {
	it("does not count against the time limit of the document", async () => {
		// One worker at a time and a short limit. Three documents: the first two hold the worker
		// in turn and run out of their time; the third waits behind them for longer than the
		// limit. If its clock had started when it arrived, it would be refused at the limit
		// already, while it is still waiting.
		const pool = createHtmlPool({ maxConcurrent: 1, timeoutMs: 200 });
		let thirdSettled = false;
		const first = outcome(pool.extract(doc()));
		const second = outcome(pool.extract(doc()));
		const third = pool
			.extract(doc())
			.then(
				() => "indexed" as const,
				() => "refused" as const,
			)
			.finally(() => {
				thirdSettled = true;
			});
		await sleep(300); // the first was refused at 200 ms, the second holds the worker until 400 ms
		expect(thirdSettled).toBe(false); // the third is still waiting, not refused for the wait
		// The third takes the worker at 400 ms, after the second is refused; answer it before its
		// own clock runs out, so it is indexed: its wait was not counted against its time.
		await vi.waitFor(() => expect(fake.workers).toHaveLength(3), { timeout: 3_000 });
		fake.workers[2]?.answer();
		expect(await first).toBeInstanceOf(AppError);
		expect(await second).toBeInstanceOf(AppError);
		expect(await third).toBe("indexed");
		await pool.close();
		await drain();
	});
});

describe("the line limit", () => {
	it("refuses the document over the limit with extractor_busy and retry-after", async () => {
		// Two documents run, twenty wait in line (the default), and the next is refused.
		const pool = createHtmlPool({ timeoutMs: 5_000 });
		const running = [pool.extract(doc()), pool.extract(doc())];
		await tick();
		expect(fake.workers).toHaveLength(2);
		const waiting = Array.from({ length: 20 }, () => pool.extract(doc()));
		await tick();
		const over = outcome(pool.extract(doc()));
		await tick();
		const refused = await over;
		expect(isBusy(refused)).toBe(true);
		expect((refused as AppError).headers?.["retry-after"]).toBe("10");
		// The twenty in line are still waiting, not refused, and no third worker ran.
		expect(fake.workers).toHaveLength(2);
		expect(fake.count.max).toBe(2);
		const all = Promise.allSettled([...running, ...waiting]);
		await pool.close(); // refuses the line and ends the workers
		await all;
		await drain();
	});

	it("takes the size of the line from the pool", async () => {
		const pool = createHtmlPool({ maxConcurrent: 1, maxWaiting: 2, timeoutMs: 5_000 });
		const running = pool.extract(doc());
		await tick();
		const waiting = [pool.extract(doc()), pool.extract(doc())];
		await tick();
		const over = outcome(pool.extract(doc()));
		await tick();
		expect(isBusy(await over)).toBe(true);
		const all = Promise.allSettled([running, ...waiting]);
		await pool.close();
		await all;
		await drain();
	});
});

describe("a service that is stopping", () => {
	it("refuses the line and the documents that arrive later, and starts no worker for them", async () => {
		const pool = createHtmlPool({ maxConcurrent: 1 });
		const before = fake.workers.length;
		const running = outcome(pool.extract(doc()));
		const waiting = outcome(pool.extract(doc()));
		await tick();
		pool.refuseLine();
		const late = outcome(pool.extract(doc()));
		expect(await waiting).toSatisfy(isBusy);
		expect(await late).toSatisfy(isBusy);
		fake.workers[before]?.answer();
		expect(await running).toBe("indexed");
		expect(fake.workers.length).toBe(before + 1);
		await pool.close();
	});
});
