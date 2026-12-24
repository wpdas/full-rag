/**
 * The cut of the search test. The service is asked once with no cut, so it returns the best
 * passages whatever their score; the operator's `score_threshold` then marks, on the spot, which of
 * those the application would receive. Moving the threshold therefore needs no new request. Pure
 * module: no DOM, no React, tested with vitest.
 */

/**
 * The `score_threshold` the search always sends: the minimum of the API, which cuts nothing. The
 * operator's chosen threshold is applied here, on the results, never in the request.
 */
export const SEARCH_NO_CUT = -1;

/** Whether a passage passes the operator's cut: its score is at or above the threshold. */
export function passesCut(score: number, threshold: number): boolean {
	return score >= threshold;
}

/** The summary line under the threshold: how many of the passages would be returned. */
export function searchSummary(kept: number, total: number): string {
	return (
		`${kept} of ${total} passages would be returned to the application. ` +
		"The others are shown here only to help you choose the value."
	);
}
