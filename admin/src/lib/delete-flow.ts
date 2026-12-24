/**
 * The decisions of the delete confirmation that do not need the DOM: when Esc or "Keep it" may
 * close the dialog, and what a delete answered after the page was left does. Pure module: no DOM,
 * no React, tested with vitest.
 */

/**
 * Whether Esc or "Keep it" closes the dialog: never while the delete is in flight — the operator
 * cannot keep a document that is already being removed.
 */
export function closesOnCancel(pending: boolean): boolean {
	return !pending;
}

/**
 * Whether a delete navigates to the documents list: only while the page is still the one the
 * delete was opened from. A page that was left keeps the operator where they are — the late answer
 * changes nothing on the screen — and only the count of the tenant is told again.
 */
export function navigatesAfterDelete(currentHash: string, pageHash: string): boolean {
	return currentHash === pageHash;
}
