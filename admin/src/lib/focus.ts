/**
 * Where the focus goes when the page under the operator changes on its own — after a delete, the
 * chunk page lands on the documents list, a link opens a page whose heading arrives late — so the
 * focus lands on the heading of the new page instead of falling on the body. A one-shot request the
 * new page takes when it has the heading. Pure module: no DOM, tested with vitest.
 */

let pending = false;

/** Asks the page that mounts next to put the focus on its heading, once. */
export function requestHeadingFocus(): void {
	pending = true;
}

/**
 * Takes the pending request: true the first time after a request, false after — the focus is asked
 * for once, and a page mounting later keeps the focus where it is.
 */
export function consumeHeadingFocus(): boolean {
	const value = pending;
	pending = false;
	return value;
}

/**
 * Clears a pending request without taking it: a change of page starts from none, so a request left
 * by a page that never took it cannot move the focus of a later one.
 */
export function clearHeadingFocus(): void {
	pending = false;
}
