import { type FormEvent, useEffect, useRef, useState } from "react";
import { type AddKind, cancelMode, fileAfterKindChange } from "../lib/add-flow.js";
import { type ApiClient, type DocumentInput, errorMessage, isAborted } from "../lib/api.js";
import { buildHash } from "../lib/route.js";
import {
	gotNoAnswer,
	queueErrorText,
	remainingUrls,
	runUrlQueue,
	type UrlResult,
} from "../lib/url-queue.js";
import { parseUrls } from "../lib/urls.js";

interface AddBaseProps {
	api: ApiClient;
	tenant: string;
	onTenantsChanged(): void;
}

/** Adding takes no document; replacing takes exactly the one it names. */
export type AddProps = AddBaseProps &
	({ mode: "add"; docId?: undefined } | { mode: "replace"; docId: string });

/** What the replace page read about the document it overwrites. */
type TargetState =
	| { kind: "loading" }
	| { kind: "ready"; title: string; docId: string }
	| { kind: "error"; message: string };

const KINDS: { id: AddKind; label: string }[] = [
	{ id: "file", label: "File" },
	{ id: "url", label: "URL" },
	{ id: "text", label: "Text" },
];

/**
 * Add or replace a document: a file, one or several URLs, or text. Several URLs are sent one at a
 * time, each with its own result, and the ones that fail — and the ones a stopped queue never sent
 * — stay in the field to try again. The replace page names the document it overwrites, read with
 * the lightest read of it, and keeps its button off until the read settles; a document that does
 * not exist shows the error and no form. A write is never cancelled: leaving the page stops the
 * queue after the request under way, whose late answer changes nothing here. The title and source
 * are only for a single document, and replacing takes exactly one. Every field is off while the
 * send is in flight, so nothing is sent twice.
 */
export function Add({ api, tenant, onTenantsChanged, mode, docId }: AddProps) {
	const [kind, setKind] = useState<AddKind>("url");
	const [file, setFile] = useState<File | null>(null);
	const [urls, setUrls] = useState("");
	const [text, setText] = useState("");
	const [title, setTitle] = useState("");
	const [source, setSource] = useState("");
	const [error, setError] = useState<string | null>(null);
	const [invalidLines, setInvalidLines] = useState<string[]>([]);
	const [results, setResults] = useState<UrlResult[] | null>(null);
	const [sending, setSending] = useState(false);
	const [target, setTarget] = useState<TargetState | null>(
		mode === "replace" ? { kind: "loading" } : null,
	);
	const queueController = useRef<AbortController | null>(null);
	// Whether the operator stopped the queue: the results are still shown, on a page that is there.
	const stopped = useRef(false);

	// The replace page names the document it overwrites (rule 5): the lightest read that answers
	// with the document is the chunks route with limit one. The button stays off until it settles.
	useEffect(() => {
		if (mode !== "replace" || docId === undefined) return;
		const controller = new AbortController();
		let alive = true;
		const load = async () => {
			try {
				const page = await api.listChunks(tenant, docId, { from: 0, limit: 1 }, controller.signal);
				if (alive) {
					setTarget({
						kind: "ready",
						title: page.document.title,
						docId: page.document.docId,
					});
				}
			} catch (caught) {
				if (alive && !isAborted(caught))
					setTarget({ kind: "error", message: errorMessage(caught) });
			}
		};
		void load();
		return () => {
			alive = false;
			controller.abort();
		};
	}, [api, tenant, docId, mode]);

	// Leaving the page stops the queue: no next URL starts. The request under way is a write, never
	// cancelled; it settles on its own, and its late answer changes nothing on this page.
	useEffect(() => () => queueController.current?.abort(), []);

	const parsed = parseUrls(urls);
	const many = mode === "add" && kind === "url" && parsed.valid.length > 1;
	const single = !many;
	const actionLabel = many
		? `Add ${parsed.valid.length} documents`
		: mode === "replace"
			? "Replace document"
			: "Add document";
	const cancelHref =
		mode === "replace" && docId !== undefined
			? buildHash({ kind: "document", tenant, docId })
			: buildHash({ kind: "documents", tenant });
	// While the send is in flight every field is off, and the Cancel control follows the send: off
	// for a single document the service finishes anyway, "Stop after this one" for a queue of URLs.
	const cancel = cancelMode(sending, many);
	const replaceReady = mode !== "replace" || target?.kind === "ready";

	const stopAfterThisOne = () => {
		stopped.current = true;
		queueController.current?.abort();
	};

	const submit = async (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		if (sending) return;
		setError(null);
		setInvalidLines([]);
		setResults(null);

		// The invalid lines are shown before anything is sent; a replace takes exactly one URL.
		if (kind === "url") {
			if (parsed.invalid.length > 0) {
				setInvalidLines(parsed.invalid);
				return;
			}
			if (parsed.valid.length === 0) {
				setError("Type at least one URL.");
				return;
			}
			if (mode === "replace" && parsed.valid.length !== 1) {
				setError("Replace takes exactly one URL.");
				return;
			}
		} else if (kind === "file" && file === null) {
			setError("Choose a file.");
			return;
		} else if (kind === "text" && text.trim() === "") {
			setError("Type the text to index.");
			return;
		}

		setSending(true);
		stopped.current = false;
		const controller = new AbortController();
		queueController.current = controller;
		const meta = single ? { title: title.trim(), source: source.trim() } : undefined;

		try {
			if (many) {
				// One at a time, each with its own result. No signal goes to the write: the request
				// under way settles even when the page was left or the queue stopped.
				const outcomes = await runUrlQueue(
					parsed.valid,
					async (url) => {
						await api.createDocument(tenant, { kind: "url", url });
					},
					controller.signal,
				);
				// Anything was sent: a write that got no answer may have been added all the same,
				// so the count of the tenant is told again — even when the page was left mid-way.
				if (outcomes.length > 0) onTenantsChanged();
				// The results and the field are shown only on a page that is there: the failed and
				// the unsent URLs stay in the field, in the order they were queued in.
				if (!controller.signal.aborted || stopped.current) {
					if (outcomes.length > 0) setResults(outcomes);
					setUrls(remainingUrls(parsed.valid, outcomes).join("\n"));
				}
			} else {
				const input: DocumentInput =
					kind === "file" && file !== null
						? { kind: "file", file }
						: kind === "url"
							? { kind: "url", url: parsed.valid[0] ?? "" }
							: { kind: "text", text };
				// A write is never cancelled: no signal goes to it, whatever the page does.
				const created =
					mode === "replace" && docId !== undefined
						? await api.replaceDocument(tenant, docId, input, meta)
						: await api.createDocument(tenant, input, meta);
				// Even when the page was left mid-way, the count of what was added is told again.
				onTenantsChanged();
				if (controller.signal.aborted) return; // the page is gone: it does not navigate
				window.location.hash = buildHash({ kind: "document", tenant, docId: created.docId });
			}
		} catch (caught) {
			// A single add that got no answer may have been added all the same: it says so, as the
			// queue does, and the count of the tenant is told again. A replace keeps its own
			// message: overwriting changes no count.
			if (mode === "add" && gotNoAnswer(caught)) onTenantsChanged();
			if (!isAborted(caught) && !controller.signal.aborted)
				setError(mode === "add" ? queueErrorText(caught) : errorMessage(caught));
		} finally {
			if (!controller.signal.aborted || stopped.current) setSending(false);
		}
	};

	// A document that does not exist shows the error and no form: there is nothing to replace.
	if (target?.kind === "error") {
		return (
			<div className="add-page">
				<section className="add-card" aria-label="Replace document">
					<h1 className="dialog-title" tabIndex={-1}>
						Replace document in <span className="mono">{tenant}</span>
					</h1>
					<div className="error" role="alert">
						{target.message}
					</div>
					<a className="button button-secondary" href={cancelHref}>
						Cancel
					</a>
				</section>
			</div>
		);
	}

	return (
		<div className="add-page">
			<section
				className="add-card"
				aria-label={mode === "replace" ? "Replace document" : "Add document"}
			>
				<h1 className="dialog-title" tabIndex={-1}>
					{mode === "replace" ? "Replace document in " : "Add document to "}
					<span className="mono">{tenant}</span>
				</h1>
				<form onSubmit={(event) => void submit(event)} className="add-form">
					<fieldset className="kinds">
						<legend>From</legend>
						{KINDS.map((option) => (
							<label className="kind-option" key={option.id}>
								<input
									type="radio"
									name="kind"
									value={option.id}
									checked={kind === option.id}
									disabled={sending}
									onChange={() => {
										setKind(option.id);
										// The file input cannot be refilled by code: the state follows
										// what the page shows, so a file chosen under another kind is
										// never sent.
										setFile(fileAfterKindChange(file, option.id));
									}}
								/>
								{option.label}
							</label>
						))}
					</fieldset>
					{mode === "replace" && target?.kind === "loading" && (
						<p className="status">Loading the document…</p>
					)}
					{mode === "replace" && target?.kind === "ready" && (
						<p className="dialog-text">
							Overwrites <strong>{target.title}</strong>{" "}
							<span className="mono">{target.docId}</span>
						</p>
					)}
					{kind === "file" && (
						<div className="field">
							<label htmlFor="add-file">File</label>
							<input
								id="add-file"
								name="add-file"
								type="file"
								disabled={sending}
								onChange={(event) => setFile(event.target.files?.[0] ?? null)}
							/>
							<div className="hint">
								PDF, HTML, Markdown or text, up to the size limit of the server.
							</div>
						</div>
					)}
					{kind === "url" && (
						<div className="field">
							<label htmlFor="add-urls">URLs, one per line</label>
							<textarea
								id="add-urls"
								name="add-urls"
								rows={5}
								value={urls}
								disabled={sending}
								onChange={(event) => setUrls(event.target.value)}
							/>
							<div className="hint">
								Each URL becomes its own document. The service downloads the page once and does not
								follow later changes.
							</div>
						</div>
					)}
					{kind === "text" && (
						<div className="field">
							<label htmlFor="add-text">Text or Markdown</label>
							<textarea
								id="add-text"
								name="add-text"
								rows={7}
								value={text}
								disabled={sending}
								onChange={(event) => setText(event.target.value)}
							/>
						</div>
					)}
					{single && (
						<>
							<div className="field">
								<label htmlFor="add-title">Title (optional)</label>
								<input
									id="add-title"
									name="add-title"
									value={title}
									disabled={sending}
									onChange={(event) => setTitle(event.target.value)}
								/>
								<div className="hint">
									Left empty, it comes from the page title, the file name or the URL.
								</div>
							</div>
							<div className="field">
								<label htmlFor="add-source">Source (optional)</label>
								<input
									id="add-source"
									name="add-source"
									value={source}
									disabled={sending}
									onChange={(event) => setSource(event.target.value)}
								/>
								<div className="hint">Applications show it as the origin of the passage.</div>
							</div>
						</>
					)}
					{many && (
						<p className="hint">
							Titles come from each page. If one URL fails, the others are still added and you see
							which one failed.
						</p>
					)}
					{invalidLines.length > 0 && (
						<div className="error" role="alert">
							<p>These lines are not http or https URLs:</p>
							<ul className="invalid-lines">
								{invalidLines.map((line) => (
									<li key={line}>{line}</li>
								))}
							</ul>
						</div>
					)}
					{results !== null && (
						<div className="url-results">
							{results.map((outcome) => (
								<p key={outcome.url} className={outcome.ok ? "url-result-ok" : "url-result-error"}>
									{outcome.url} — {outcome.ok ? "added" : outcome.error}
								</p>
							))}
						</div>
					)}
					{error !== null && (
						<div className="error" role="alert">
							{error}
						</div>
					)}
					<div className="dialog-actions">
						{cancel === "cancel" && (
							<a className="button button-secondary" href={cancelHref}>
								Cancel
							</a>
						)}
						{cancel === "disabled" && (
							<button type="button" className="button button-secondary" disabled>
								Cancel
							</button>
						)}
						{cancel === "stop" && (
							<button type="button" className="button button-secondary" onClick={stopAfterThisOne}>
								Stop after this one
							</button>
						)}
						<button
							type="submit"
							className="button button-primary"
							disabled={sending || !replaceReady}
						>
							{sending ? "Sending…" : actionLabel}
						</button>
					</div>
				</form>
			</section>
		</div>
	);
}
