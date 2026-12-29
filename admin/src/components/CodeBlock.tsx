import { useRef } from "react";
import { copyText } from "../lib/clipboard.js";

interface CodeBlockProps {
	caption: string;
	text: string;
	/** The page's live region reads the outcome of a copy from it: "Copied", or the way out. */
	onNotice(message: string): void;
}

/**
 * Selects the text of an element, the way out of a copy that did not go through. The DOM pieces are
 * guarded: an environment without a selection simply keeps the text on the screen, and the notice
 * says the copy did not go through.
 */
function selectNode(node: HTMLElement | null): void {
	if (node === null) return;
	const selection = window.getSelection?.() ?? null;
	if (selection === null || typeof document.createRange !== "function") return;
	const range = document.createRange();
	range.selectNodeContents(node);
	selection.removeAllRanges();
	selection.addRange(range);
}

/**
 * A code block, as the design's: the caption with its Copy button over the mono text. The copy
 * goes through the clipboard of the page when it exists — over plain http on other addresses it
 * does not — and otherwise the text is selected and the page says so, to the eyes and to the
 * readers through the notice of the page.
 */
export function CodeBlock({ caption, text, onNotice }: CodeBlockProps) {
	const preRef = useRef<HTMLPreElement>(null);
	const copy = () => {
		void copyText(text, {
			clipboard: navigator.clipboard,
			select: () => selectNode(preRef.current),
			announce: onNotice,
		});
	};
	return (
		<figure className="code-block">
			<figcaption className="code-caption">
				<span>{caption}</span>
				<button
					type="button"
					className="button button-secondary"
					aria-label={`Copy: ${caption}`}
					onClick={copy}
				>
					Copy
				</button>
			</figcaption>
			<pre className="code-text" ref={preRef}>
				{text}
			</pre>
		</figure>
	);
}

/**
 * The live region of a page: the readers hear the outcome of a copy from it, and the eyes see the
 * way out when the clipboard is not there. Empty while nothing happened — the region is in the
 * document before the change, so the announcement is read.
 */
export function CopyNotice({ message }: { message: string }) {
	return (
		<p className="hint copy-notice" role="status">
			{message}
		</p>
	);
}
