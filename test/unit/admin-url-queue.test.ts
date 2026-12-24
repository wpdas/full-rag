import { describe, expect, it, vi } from "vitest";
import { failedUrls, runUrlQueue, type UrlResult } from "../../admin/src/lib/url-queue.js";

const tick = () => new Promise((resolve) => setTimeout(resolve, 1));

describe("runUrlQueue", () => {
	it("sends one at a time, in order", async () => {
		const controller = new AbortController();
		const order: string[] = [];
		let concurrent = 0;
		let peak = 0;
		const send = async (url: string) => {
			concurrent += 1;
			peak = Math.max(peak, concurrent);
			order.push(url);
			await tick();
			concurrent -= 1;
		};
		const results = await runUrlQueue(["a", "b", "c"], send, controller.signal);
		// One at a time: the second never starts before the first has finished.
		expect(peak).toBe(1);
		expect(order).toEqual(["a", "b", "c"]);
		expect(results.map((r) => r.url)).toEqual(["a", "b", "c"]);
		expect(results.every((r) => r.ok)).toBe(true);
	});

	it("gives each URL its own result, and a failure does not stop the others", async () => {
		const controller = new AbortController();
		const send = async (url: string) => {
			if (url === "b") throw { status: 502, code: "x", message: "the page could not be fetched" };
		};
		const results = await runUrlQueue(["a", "b", "c"], send, controller.signal);
		expect(results).toEqual([
			{ url: "a", ok: true },
			{ url: "b", ok: false, error: "the page could not be fetched" },
			{ url: "c", ok: true },
		]);
	});

	it("stops after the request under way when the page is left", async () => {
		const controller = new AbortController();
		const sent: string[] = [];
		const send = async (url: string) => {
			sent.push(url);
			if (url === "a") controller.abort(); // the operator leaves during the first
			await tick();
		};
		const results = await runUrlQueue(["a", "b", "c"], send, controller.signal);
		// The first is processed, then the queue stops: the next two are never sent.
		expect(sent).toEqual(["a"]);
		expect(results.map((r) => r.url)).toEqual(["a"]);
	});

	it("sends nothing when the page was left before the queue started", async () => {
		const controller = new AbortController();
		controller.abort();
		const send = vi.fn(async () => {});
		const results = await runUrlQueue(["a", "b"], send, controller.signal);
		expect(send).not.toHaveBeenCalled();
		expect(results).toEqual([]);
	});
});

describe("failedUrls", () => {
	it("lists the URLs that failed, in order, to stay in the field", () => {
		const results: UrlResult[] = [
			{ url: "a", ok: true },
			{ url: "b", ok: false, error: "x" },
			{ url: "c", ok: true },
			{ url: "d", ok: false },
		];
		expect(failedUrls(results)).toEqual(["b", "d"]);
	});

	it("reads a queue with no failure as nothing to keep", () => {
		expect(failedUrls([{ url: "a", ok: true }])).toEqual([]);
	});
});
