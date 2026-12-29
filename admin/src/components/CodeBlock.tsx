import { type Ref, useCallback, useEffect, useRef, useState } from "react";
import { COPY_FALLBACK_MESSAGE, copyText } from "../lib/clipboard.js";

interface CodeBlockProps {
	caption: string;
	text: string;
	/** The page's live region reads the outcome of a copy from it: "Copied", or the way out. */
	onNotice(message: string): void;
}

/** How long the button says "Copied" before it says "Copy" again. */
const COPIED_MS = 2_000;

/**
 * Selects the text of an element, the last way out of a copy that did not go through. The DOM
 * pieces are guarded: an environment without a selection simply keeps the text on the screen, and
 * the notice says the copy did not go through.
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
 * The way out over plain http, where the clipboard of the page does not exist: a hidden textarea
 * with the text, selected, and the copy command of the browser. False when the browser has no such
 * command or it refuses — the caller then takes the last way out, the selection.
 *
 * The focus: selecting the hidden textarea takes the focus from whatever held it, and removing the
 * textarea drops it on the body — the keyboard would lose the Copy button it is on. The element
 * that held the focus is kept before the selection, and takes it back after the textarea is gone,
 * without the page scrolling to it, before the last way out is taken.
 */
function execCopy(text: string): boolean {
	const active = document.activeElement;
	const area = document.createElement("textarea");
	area.className = "copy-fallback";
	area.value = text;
	area.setAttribute("aria-hidden", "true");
	document.body.appendChild(area);
	if (typeof area.select === "function") area.select();
	let copied = false;
	try {
		copied = typeof document.execCommand === "function" && document.execCommand("copy");
	} catch {
		// The command exists but refuses: false, and the caller takes the last way out.
	}
	area.parentNode?.removeChild(area);
	// The cast: `activeElement` types `Element`, and what held it in the panel is the Copy button,
	// an HTMLElement with `focus`.
	const focused = active as HTMLElement | null;
	if (focused !== null && typeof focused.focus === "function") {
		focused.focus({ preventScroll: true });
	}
	return copied;
}

/**
 * A code block, as the design's: the caption with its Copy button over the mono text. The copy
 * goes through the ways the browser gives — the clipboard of the page, the copy command over a
 * hidden textarea — and the button says "Copied" for two seconds when it goes through, at the same
 * width, then "Copy" again. When none of them goes through, the text is selected, the block shows
 * the way out right under it, and the page's live region tells the outcome to the readers.
 */
export function CodeBlock({ caption, text, onNotice }: CodeBlockProps) {
	const preRef = useRef<HTMLPreElement>(null);
	const [label, setLabel] = useState("Copy");
	const [failed, setFailed] = useState(false);
	const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
	// The timer does not outlive the block: an unmounted block sets no label on nothing.
	useEffect(
		() => () => {
			if (timer.current !== null) clearTimeout(timer.current);
		},
		[],
	);
	const copy = () => {
		setFailed(false);
		void copyText(text, {
			clipboard: navigator.clipboard,
			execCopy,
			select: () => selectNode(preRef.current),
			announce: onNotice,
		}).then((outcome) => {
			if (outcome !== "copied") {
				// The way out: the block shows it right under itself, and the label is back.
				if (timer.current !== null) clearTimeout(timer.current);
				setLabel("Copy");
				setFailed(true);
				return;
			}
			setLabel("Copied");
			if (timer.current !== null) clearTimeout(timer.current);
			timer.current = setTimeout(() => setLabel("Copy"), COPIED_MS);
		});
	};
	return (
		<>
			<figure className="code-block">
				<figcaption className="code-caption">
					<span>{caption}</span>
					<button
						type="button"
						className="button button-secondary"
						aria-label={`Copy: ${caption}`}
						onClick={copy}
					>
						{label}
					</button>
				</figcaption>
				<pre className="code-text" ref={preRef}>
					{text}
				</pre>
			</figure>
			{failed && <p className="error">{COPY_FALLBACK_MESSAGE}</p>}
		</>
	);
}

/**
 * The live region of a page: the readers hear the outcome of a copy from it, and the eyes see the
 * way out under the block that failed. It is always in the document, visually hidden, so the
 * announcement is read and the empty line takes no space.
 *
 * The announcement goes through the node itself, not through the tree: a live region speaks only
 * when its content changes, and React writes nothing when the message is the same — a second copy,
 * or a second failure, would be silent. The page keeps the ref and the writer below, and writes
 * the node on every outcome, so every copy and every failure is announced, the same one twice.
 */
export function useCopyNotice() {
	const noticeRef = useRef<HTMLParagraphElement>(null);
	const onNotice = useCallback((message: string) => {
		const node = noticeRef.current;
		if (node !== null) node.textContent = message;
	}, []);
	return { noticeRef, onNotice };
}

/** The live region the page writes through the ref of `useCopyNotice`. */
export function CopyNotice({ noticeRef }: { noticeRef: Ref<HTMLParagraphElement> }) {
	return <p className="visually-hidden" role="status" ref={noticeRef} />;
}
