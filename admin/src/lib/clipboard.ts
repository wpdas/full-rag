/**
 * Copying a text with the clipboard of the page, and the way out when it is not there: the panel
 * opens over plain http on other addresses, where `navigator.clipboard` does not exist, and a copy
 * can be refused even where it exists. The outcome is announced either way, so the screen readers
 * hear it too. Pure module: the browser pieces are parameters, tested with vitest.
 */

/** The message the readers hear when the text went to the clipboard. */
export const COPIED_MESSAGE = "Copied";

/** The message of a copy that did not go through: the text is selected, and the operator copies. */
export const COPY_FALLBACK_MESSAGE =
	"Could not copy the text: it is selected. Copy it with the keyboard.";

/** What a copy needs from the browser; the tests replace the pieces. */
export interface ClipboardDeps {
	/** The clipboard of the page, when it exists; absent over plain http on other addresses. */
	clipboard?: { writeText(text: string): Promise<void> };
	/** Selects the text that did not go through, so the operator can copy it. */
	select(text: string): void;
	/** Puts the outcome on the screen, through the live region of the page. */
	announce(message: string): void;
}

/** The outcome of a copy: the text went through, or it was selected for the operator to copy. */
export type CopyOutcome = "copied" | "selected";

/**
 * Copies `text`: the clipboard when it is there, and its absence or its refusal takes the way out —
 * the text is selected and the page says so. The outcome is announced either way.
 */
export async function copyText(text: string, deps: ClipboardDeps): Promise<CopyOutcome> {
	const { clipboard } = deps;
	if (clipboard !== undefined) {
		try {
			await clipboard.writeText(text);
			deps.announce(COPIED_MESSAGE);
			return "copied";
		} catch {
			// A refusal — a permission, or a rule of the context: the way out below.
		}
	}
	deps.select(text);
	deps.announce(COPY_FALLBACK_MESSAGE);
	return "selected";
}
