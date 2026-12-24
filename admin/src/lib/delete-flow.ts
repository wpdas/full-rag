/**
 * The decisions of the delete confirmation that do not need the DOM: when Esc or "Keep it" may
 * close the dialog. Pure module: no DOM, no React, tested with vitest.
 */

/**
 * Whether Esc or "Keep it" closes the dialog: never while the delete is in flight — the operator
 * cannot keep a document that is already being removed.
 */
export function closesOnCancel(pending: boolean): boolean {
	return !pending;
}
