/**
 * What a sign-out leaves the panel: the login, or the frame with the failure shown. Pure module:
 * no DOM, no React, tested with vitest.
 */

import { isApiError } from "./api.js";

/**
 * `signed_out`: the session is gone and the login is next. `still_signed_in`: the operator stays
 * in the frame, which says the sign out failed and invites a try again.
 */
export type SignOutOutcome = "signed_out" | "still_signed_in";

/** The message of a sign-out that did not end the session. */
export const SIGN_OUT_FAILED_MESSAGE = "You are still signed in. Sign out failed, try again.";

/**
 * The outcome of a sign-out request: its success, and a 401 — the session was already gone, so
 * there is nothing left to keep — both end at the login. Any other failure leaves the operator
 * signed in: showing the login would claim a session that is still there.
 */
export function signOutOutcome(error: unknown): SignOutOutcome {
	if (error === undefined || error === null) return "signed_out";
	if (isApiError(error) && error.status === 401) return "signed_out";
	return "still_signed_in";
}
