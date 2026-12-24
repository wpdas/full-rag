import { type FormEvent, useEffect, useRef, useState } from "react";
import { type ApiClient, type DocumentInput, errorMessage, isAborted } from "../lib/api.js";
import { buildHash } from "../lib/route.js";
import { failedUrls, runUrlQueue, type UrlResult } from "../lib/url-queue.js";
import { parseUrls } from "../lib/urls.js";

interface AddBaseProps {
	api: ApiClient;
	tenant: string;
	onTenantsChanged(): void;
}

/** Adding takes no document; replacing takes exactly the one it names. */
export type AddProps = AddBaseProps &
	({ mode: "add"; docId?: undefined } | { mode: "replace"; docId: string });

type Kind = "file" | "url" | "text";

const KINDS: { id: Kind; label: string }[] = [
	{ id: "file", label: "File" },
	{ id: "url", label: "URL" },
	{ id: "text", label: "Text" },
];

/**
 * Add or replace a document: a file, one or several URLs, or text. Several URLs are sent one at a
 * time, each with its own result, and the ones that fail stay in the field to try again; leaving the
 * page stops the queue after the request under way. The title and source are only for a single
 * document, and replacing takes exactly one. The button is off while the send is in flight, so
 * nothing is sent twice.
 */
export function Add({ api, tenant, onTenantsChanged, mode, docId }: AddProps) {
	const [kind, setKind] = useState<Kind>("url");
	const [file, setFile] = useState<File | null>(null);
	const [urls, setUrls] = useState("");
	const [text, setText] = useState("");
	const [title, setTitle] = useState("");
	const [source, setSource] = useState("");
	const [error, setError] = useState<string | null>(null);
	const [invalidLines, setInvalidLines] = useState<string[]>([]);
	const [results, setResults] = useState<UrlResult[] | null>(null);
	const [sending, setSending] = useState(false);
	const queueController = useRef<AbortController | null>(null);

	// Leaving the page stops the queue: the request under way is cancelled.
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
		const controller = new AbortController();
		queueController.current = controller;
		const meta = single ? { title: title.trim(), source: source.trim() } : undefined;

		try {
			if (many) {
				// One at a time, each with its own result; the failed ones stay in the field.
				const outcomes = await runUrlQueue(
					parsed.valid,
					async (url, signal) => {
						await api.createDocument(tenant, { kind: "url", url }, undefined, signal);
					},
					controller.signal,
				);
				if (controller.signal.aborted) return;
				setResults(outcomes);
				setUrls(failedUrls(outcomes).join("\n"));
				onTenantsChanged();
			} else {
				const input: DocumentInput =
					kind === "file" && file !== null
						? { kind: "file", file }
						: kind === "url"
							? { kind: "url", url: parsed.valid[0] ?? "" }
							: { kind: "text", text };
				const created =
					mode === "replace" && docId !== undefined
						? await api.replaceDocument(tenant, docId, input, meta, controller.signal)
						: await api.createDocument(tenant, input, meta, controller.signal);
				if (controller.signal.aborted) return;
				onTenantsChanged();
				window.location.hash = buildHash({ kind: "document", tenant, docId: created.docId });
			}
		} catch (caught) {
			if (!isAborted(caught) && !controller.signal.aborted) setError(errorMessage(caught));
		} finally {
			if (!controller.signal.aborted) setSending(false);
		}
	};

	return (
		<div className="add-page">
			<section
				className="add-card"
				aria-label={mode === "replace" ? "Replace document" : "Add document"}
			>
				<h1 className="dialog-title">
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
									onChange={() => setKind(option.id)}
								/>
								{option.label}
							</label>
						))}
					</fieldset>
					{kind === "file" && (
						<div className="field">
							<label htmlFor="add-file">File</label>
							<input
								id="add-file"
								name="add-file"
								type="file"
								onChange={(event) => setFile(event.target.files?.[0] ?? null)}
							/>
							<div className="hint">PDF, HTML, Markdown or text, up to 20 MB.</div>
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
						<a className="button button-secondary" href={cancelHref}>
							Cancel
						</a>
						<button type="submit" className="button button-primary" disabled={sending}>
							{sending ? "Sending…" : actionLabel}
						</button>
					</div>
				</form>
			</section>
		</div>
	);
}
