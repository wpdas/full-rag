/**
 * The queue of the add page when several URLs are sent: one at a time, each with its own result, so
 * a failure names its URL and does not stop the others. A 401 ends the queue at once: the session
 * is gone, and no further URL is sent. Leaving the page stops the queue after the request under
 * way: that request is a write, so it is never cancelled — it settles on its own, and its late
 * answer changes nothing on the page; no next URL starts. Pure module (async, but no DOM, no fetch
 * of its own — the caller supplies `send`): tested with vitest.
 */

import { errorMessage, isApiError } from "./api.js";

/** The result of sending one URL: added, or the readable error of why not. */
export interface UrlResult {
	url: string;
	ok: boolean;
	error?: string;
}

/** The message of a write that got no answer: it may have been added all the same. */
const NO_ANSWER_MESSAGE = "No answer: it may have been added. Check the list before trying again.";

/**
 * Whether a write got no answer: a network error or a 504 left it without one, and the document
 * may have been added all the same.
 */
export function gotNoAnswer(error: unknown): boolean {
	return isApiError(error) && (error.status === 504 || error.code === "network_error");
}

/**
 * The text shown for a URL that failed: a network error or a 504 left the write without an answer,
 * and the document may exist for all the operator knows, so the message says to check the list
 * before trying again. Anything else keeps the error's own message.
 */
export function queueErrorText(error: unknown): string {
	return gotNoAnswer(error) ? NO_ANSWER_MESSAGE : errorMessage(error);
}

/** Whether a 401 ended the session: no further URL of the queue may be sent. */
function isUnauthorized(error: unknown): boolean {
	return isApiError(error) && error.status === 401;
}

/**
 * Sends `urls` one at a time with `send`, in order. Before each one it checks `signal`: once the
 * signal is aborted — the page was left, or the operator stopped the queue — the request under way
 * settles (it is a write, never cancelled) and the queue stops, so no next URL is sent. A 401 ends
 * the queue at once. Every URL gets its own result; a failure that is not a 401 does not stop the
 * others.
 */
export async function runUrlQueue(
	urls: string[],
	send: (url: string, signal: AbortSignal) => Promise<void>,
	signal: AbortSignal,
): Promise<UrlResult[]> {
	const results: UrlResult[] = [];
	for (const url of urls) {
		if (signal.aborted) break;
		try {
			await send(url, signal);
			results.push({ url, ok: true });
		} catch (error) {
			results.push({ url, ok: false, error: queueErrorText(error) });
			if (isUnauthorized(error)) break;
		}
	}
	return results;
}

/** The URLs that failed, in order: the ones that stay in the field to try again. */
export function failedUrls(results: UrlResult[]): string[] {
	return results.filter((result) => !result.ok).map((result) => result.url);
}

/**
 * The URLs that stay in the field after the queue settled: the ones that failed and the ones never
 * sent — a queue stopped after the request under way leaves the rest unsent, and both groups are
 * tried again as they are. `urls` is the order they were queued in; the field keeps that order.
 */
export function remainingUrls(urls: string[], results: UrlResult[]): string[] {
	const failed = new Set(failedUrls(results));
	const settled = new Set(results.map((result) => result.url));
	return urls.filter((url) => failed.has(url) || !settled.has(url));
}
