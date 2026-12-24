/**
 * The queue of the add page when several URLs are sent: one at a time, each with its own result, so
 * a failure names its URL and does not stop the others. Leaving the page stops the queue: the
 * request under way is aborted and no next one starts. Pure module (async, but no DOM, no fetch of
 * its own — the caller supplies `send`): tested with vitest.
 */

import { errorMessage } from "./api.js";

/** The result of sending one URL: added, or the readable error of why not. */
export interface UrlResult {
	url: string;
	ok: boolean;
	error?: string;
}

/**
 * Sends `urls` one at a time with `send`, in order. Before each one it checks `signal`: once the
 * signal is aborted — the page was left — the request under way settles and the queue stops, so no
 * next URL is sent. Every URL gets its own result; one that fails does not stop the others.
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
			results.push({ url, ok: false, error: errorMessage(error) });
		}
	}
	return results;
}

/** The URLs that failed, in order: the ones that stay in the field to try again. */
export function failedUrls(results: UrlResult[]): string[] {
	return results.filter((result) => !result.ok).map((result) => result.url);
}
