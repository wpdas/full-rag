/**
 * The decisions of the add and replace page that do not need the DOM: what the file state becomes
 * when the kind changes, and what the Cancel control becomes while the send is in flight. Pure
 * module: no DOM, no React, tested with vitest.
 */

/** The kind of input the add page takes: a file, one or several URLs, or text. */
export type AddKind = "file" | "url" | "text";

/**
 * The file state after the kind changes: a file chosen under another kind is gone, because the
 * file input cannot be refilled by code — once the kind moved away and back, the input shows "No
 * file chosen", and the state must be only what the page shows, never a file it no longer shows.
 */
export function fileAfterKindChange(file: File | null, nextKind: AddKind): File | null {
	return nextKind === "file" ? file : null;
}

/**
 * What the Cancel control becomes: the link to leave the page while nothing is sent; off while a
 * single document is sent, because the service finishes the work anyway and there is no queue to
 * stop; or "Stop after this one" while a queue of URLs is sent — the request under way finishes,
 * no next one starts, and the results are shown.
 */
export type CancelMode = "cancel" | "disabled" | "stop";

export function cancelMode(sending: boolean, many: boolean): CancelMode {
	if (!sending) return "cancel";
	return many ? "stop" : "disabled";
}
