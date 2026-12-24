// The worker queue: a third worker never runs when a document arrives as a slot is released,
// and no worker starts for a waiting document after the shutdown. A fake Worker makes the order
// exact.
import { setImmediate as tick } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => {
	const workers: FakeWorker[] = [];
	const count = { alive: 0, max: 0 };
	class FakeWorker {
		private listeners: Record<string, (value?: unknown) => void> = {};
		private dead = false;
		/** When set, terminate() waits for `die()`; the test decides when. */
		die: () => void = () => {};
		hold = false;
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
			if (!this.hold) {
				queueMicrotask(end);
				return Promise.resolve(0);
			}
			return new Promise<number>((resolve) => {
				this.die = () => {
					end();
					resolve(0);
				};
			});
		}
	}
	return { workers, count, FakeWorker };
});

vi.mock("node:worker_threads", () => ({ Worker: fake.FakeWorker }));

const { htmlExtractor, terminateHtmlWorkers } = await import("../../src/extractors/html.js");

const extract = () => htmlExtractor.extract({ data: Buffer.from("<p>a</p>") }).catch(() => null);

/** Answers and ends everything, so one test does not leave the queue busy for the next. */
async function drain() {
	for (let round = 0; round < 10; round++) {
		for (const worker of fake.workers) {
			worker.answer();
			worker.die();
		}
		await tick();
	}
	fake.workers.length = 0;
	fake.count.alive = 0;
	fake.count.max = 0;
}

describe("worker queue", () => {
	it("never has a third worker when a document arrives as a slot is released", async () => {
		const all = [extract(), extract(), extract()]; // two run, one waits
		await tick();
		expect(fake.workers).toHaveLength(2);

		const first = fake.workers[0];
		if (!first) throw new Error("no worker");
		first.hold = true;
		first.answer();
		await tick();
		first.die(); // the slot is released in the next microtask...
		queueMicrotask(() => all.push(extract())); // ...and a document arrives right after it
		await tick();

		const max = fake.count.max;
		await drain();
		await Promise.all(all);
		expect(max).toBe(2);
	});

	it("starts no worker for a waiting document after the shutdown", async () => {
		const all = [extract(), extract(), extract(), extract()];
		await tick();
		expect(fake.workers).toHaveLength(2);

		terminateHtmlWorkers(); // what app.close() calls
		await tick();
		await tick();

		const started = fake.workers.length;
		await drain();
		await Promise.all(all);
		expect(started).toBe(2);
	});
});
