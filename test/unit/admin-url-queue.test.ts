import { describe, expect, it, vi } from "vitest";
import {
	failedUrls,
	remainingUrls,
	runUrlQueue,
	type UrlResult,
} from "../../admin/src/lib/url-queue.js";

const tick = () => new Promise((resolve) => setTimeout(resolve, 1));
const NO_ANSWER = "No answer: it may have been added. Check the list before trying again.";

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

	it("stops at once on a 401: no further URL is sent", async () => {
		const controller = new AbortController();
		const sent: string[] = [];
		const send = async (url: string) => {
			sent.push(url);
			if (url === "b") throw { status: 401, code: "unauthorized", message: "no" };
		};
		const results = await runUrlQueue(["a", "b", "c"], send, controller.signal);
		// The session ended at b: c is never sent, and b keeps its own error.
		expect(sent).toEqual(["a", "b"]);
		expect(results.map((r) => r.url)).toEqual(["a", "b"]);
		expect(results[1]).toEqual({ url: "b", ok: false, error: "no" });
	});

	it("reads a network error and a 504 as a write that may have been added", async () => {
		const controller = new AbortController();
		const send = async (url: string) => {
			if (url === "a") throw { status: 0, code: "network_error", message: "the network failed" };
			if (url === "b") throw { status: 504, code: "http_504", message: "gateway timeout" };
			if (url === "c") throw { status: 502, code: "x", message: "the page could not be fetched" };
		};
		const results = await runUrlQueue(["a", "b", "c"], send, controller.signal);
		expect(results[0]).toEqual({ url: "a", ok: false, error: NO_ANSWER });
		expect(results[1]).toEqual({ url: "b", ok: false, error: NO_ANSWER });
		// Any other failure keeps the error's own message.
		expect(results[2]).toEqual({ url: "c", ok: false, error: "the page could not be fetched" });
	});
});

describe("remainingUrls", () => {
	it("keeps the failed and the never sent, in the order they were queued in", () => {
		const results: UrlResult[] = [
			{ url: "a", ok: true },
			{ url: "b", ok: false, error: "x" },
		];
		// a settled well; b failed; c and d were never sent — all of b, c, d stay in the field.
		expect(remainingUrls(["a", "b", "c", "d"], results)).toEqual(["b", "c", "d"]);
	});

	it("keeps nothing when every URL settled well", () => {
		const results: UrlResult[] = [
			{ url: "a", ok: true },
			{ url: "b", ok: true },
		];
		expect(remainingUrls(["a", "b"], results)).toEqual([]);
	});

	it("keeps everything when the queue stopped before sending anything", () => {
		expect(remainingUrls(["a", "b"], [])).toEqual(["a", "b"]);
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
