import { useEffect, useRef, useState } from "react";
import { type ApiClient, errorMessage, isAborted } from "../lib/api.js";
import { isShortPage, revisionChanged } from "../lib/chunks.js";
import { consumeHeadingFocus, requestHeadingFocus } from "../lib/focus.js";
import { formatCount, formatUtcTimestamp } from "../lib/format.js";
import { buildHash } from "../lib/route.js";
import type { ChunkRow, DocumentWithRevision } from "../lib/types.js";
import { DeleteDialog } from "./DeleteDialog.js";

interface DocumentProps {
	api: ApiClient;
	tenant: string;
	docId: string;
	/** Raised after a delete, so the frame tells the count of this tenant again. */
	onTenantsChanged(): void;
}

/** The page size of the chunks, the default of the API's own. */
const CHUNKS_LIMIT = 20;

interface ChunksData {
	document: DocumentWithRevision;
	chunks: ChunkRow[];
	nextFrom: number | null;
	/** The page came back short of what it should hold: the document is being updated. */
	short: boolean;
}

type State =
	{ kind: "loading" } | { kind: "ready"; data: ChunksData } | { kind: "error"; message: string };

interface DeleteTarget {
	title: string;
	chunkCount: number;
}

/**
 * The chunks of one document, in pages. The revision is compared on every page: if the document was
 * updated under way, the chunks shown are of a revision that is gone, so the reading starts again
 * from 0. A page that is short of what it should hold is not the end — it says the document is
 * being updated, and offers a Reload. After a delete the list of the tenant is next, and the focus
 * lands on its heading; a delete answered after the page was left navigates nowhere, and only tells
 * the count again.
 */
export function Document({ api, tenant, docId, onTenantsChanged }: DocumentProps) {
	const [state, setState] = useState<State>({ kind: "loading" });
	const [loadingMore, setLoadingMore] = useState(false);
	const [moreError, setMoreError] = useState<string | null>(null);
	const [deleteTarget, setDeleteTarget] = useState<DeleteTarget | null>(null);
	const [reload, setReload] = useState(0);
	const moreController = useRef<AbortController | null>(null);
	const deleteButtonRef = useRef<HTMLButtonElement>(null);
	const headingRef = useRef<HTMLHeadingElement>(null);
	const errorHeadingRef = useRef<HTMLHeadingElement>(null);
	// Whether this page is still the one on screen: a delete answered after the page was left does
	// not navigate, it only tells the count of the tenant again. The hash alone cannot tell it —
	// Back and Forward can land on the same hash — so the mount itself is the mark.
	const mounted = useRef(true);
	useEffect(() => {
		mounted.current = true;
		return () => {
			mounted.current = false;
		};
	}, []);

	// The first page, read once per document and per reload; a late answer is ignored.
	// biome-ignore lint/correctness/useExhaustiveDependencies: reload is only a trigger: raising it reads the first page again
	useEffect(() => {
		const controller = new AbortController();
		let alive = true;
		setState({ kind: "loading" });
		setMoreError(null);
		const load = async () => {
			try {
				const page = await api.listChunks(
					tenant,
					docId,
					{ from: 0, limit: CHUNKS_LIMIT },
					controller.signal,
				);
				if (!alive) return;
				setState({
					kind: "ready",
					data: {
						document: page.document,
						chunks: page.chunks,
						nextFrom: page.nextFrom,
						short: isShortPage(page.chunks.length, CHUNKS_LIMIT, page.document.chunkCount, 0),
					},
				});
			} catch (error) {
				if (alive && !isAborted(error)) setState({ kind: "error", message: errorMessage(error) });
			}
		};
		void load();
		return () => {
			alive = false;
			controller.abort();
		};
	}, [api, tenant, docId, reload]);

	// A load more under way is cancelled when the page is left.
	useEffect(() => () => moreController.current?.abort(), []);

	// The heading when it arrives: a change of page asked for the focus while the document was
	// loading and had no heading to take it. The request ends on the heading of the page — the one
	// of the document that arrived, or the one of the error state, so a document that fails to load
	// ends the request where it fails, and it does not linger to move the focus of a later page.
	// It goes to the heading only while the focus is still on the body — the operator has not moved
	// it to a control of their own — and never twice.
	useEffect(() => {
		if (state.kind !== "ready" && state.kind !== "error") return;
		if (!consumeHeadingFocus()) return;
		if (document.activeElement !== document.body) return;
		const heading = state.kind === "ready" ? headingRef.current : errorHeadingRef.current;
		heading?.focus();
	}, [state.kind]);

	const loadMore = async () => {
		if (state.kind !== "ready" || state.data.nextFrom === null || loadingMore) return;
		setLoadingMore(true);
		setMoreError(null);
		const controller = new AbortController();
		moreController.current = controller;
		const from = state.data.nextFrom;
		const baseline = state.data.document.revision;
		try {
			const page = await api.listChunks(
				tenant,
				docId,
				{ from, limit: CHUNKS_LIMIT },
				controller.signal,
			);
			if (controller.signal.aborted) return;
			if (revisionChanged(baseline, page.document.revision)) {
				// Updated under way: start again from 0, by reading the first page afresh.
				setReload((count) => count + 1);
				return;
			}
			setState((current) =>
				current.kind === "ready"
					? {
							kind: "ready",
							data: {
								document: current.data.document,
								chunks: [...current.data.chunks, ...page.chunks],
								nextFrom: page.nextFrom,
								short: isShortPage(
									page.chunks.length,
									CHUNKS_LIMIT,
									page.document.chunkCount,
									from,
								),
							},
						}
					: current,
			);
		} catch (error) {
			if (!isAborted(error)) setMoreError(errorMessage(error));
		} finally {
			setLoadingMore(false);
			moreController.current = null;
		}
	};

	const handleDeleted = () => {
		setDeleteTarget(null);
		// A write is never cancelled: the count of the tenant is told again whatever the page.
		onTenantsChanged();
		// A page that was left keeps the operator where they are; this one goes to the list,
		// which takes the focus on its heading.
		if (mounted.current) {
			requestHeadingFocus();
			window.location.hash = buildHash({ kind: "documents", tenant });
		}
	};

	const metadata: [string, string][] =
		state.kind === "ready"
			? [
					["Tenant", tenant],
					["Source", state.data.document.source],
					["Document id", docId],
					["Revision", state.data.document.revision],
					["Created (UTC)", formatUtcTimestamp(state.data.document.createdAt)],
					["Updated (UTC)", formatUtcTimestamp(state.data.document.updatedAt)],
				]
			: [];

	return (
		<>
			<a className="back-link" href={buildHash({ kind: "documents", tenant })}>
				Back to {tenant}
			</a>
			{state.kind === "loading" && <p className="status">Loading the document…</p>}
			{state.kind === "error" && (
				<div className="state">
					{/* The heading of the error state: a document that fails to load has a page with a
					    heading like every other, and the focus request of a change of page ends here. */}
					<h1 className="state-title" tabIndex={-1} ref={errorHeadingRef}>
						The document could not be read
					</h1>
					<p className="error">{state.message}</p>
					<a className="button button-secondary" href={buildHash({ kind: "documents", tenant })}>
						Back to {tenant}
					</a>
				</div>
			)}
			{state.kind === "ready" && (
				<>
					<header className="content-header">
						<h1 className="document-title-page" ref={headingRef} tabIndex={-1}>
							{state.data.document.title}
						</h1>
						<div className="row-actions">
							<a
								className="button button-secondary"
								href={buildHash({ kind: "replace", tenant, docId })}
							>
								Replace
							</a>
							<button
								type="button"
								className="button button-danger-outline"
								ref={deleteButtonRef}
								onClick={() =>
									setDeleteTarget({
										title: state.data.document.title,
										chunkCount: state.data.document.chunkCount,
									})
								}
							>
								Delete
							</button>
						</div>
					</header>
					<dl className="metadata">
						{metadata.map(([label, value]) => (
							<div key={label}>
								<dt>{label}</dt>
								<dd>{value}</dd>
							</div>
						))}
					</dl>
					<h2 className="chunks-title">{formatCount(state.data.document.chunkCount, "chunk")}</h2>
					{state.data.chunks.map((chunk) => (
						<article className="chunk" key={chunk.chunkIndex}>
							<header className="chunk-header">
								<strong>Chunk {chunk.chunkIndex}</strong>
								<span>{chunk.text.length} characters</span>
							</header>
							<p className="chunk-text">{chunk.text}</p>
						</article>
					))}
					<div className="chunks-footer">
						{state.data.short ? (
							<>
								<p className="status">This document is being updated</p>
								<button
									type="button"
									className="button button-secondary"
									onClick={() => setReload((count) => count + 1)}
								>
									Reload
								</button>
							</>
						) : (
							state.data.nextFrom !== null && (
								<button
									type="button"
									className="button button-secondary"
									onClick={() => void loadMore()}
									disabled={loadingMore}
								>
									{loadingMore ? "Loading…" : "Load more chunks"}
								</button>
							)
						)}
					</div>
					{moreError !== null && (
						<div className="error" role="alert">
							{moreError}
						</div>
					)}
				</>
			)}
			{deleteTarget !== null && (
				<DeleteDialog
					tenant={tenant}
					docId={docId}
					title={deleteTarget.title}
					chunkCount={deleteTarget.chunkCount}
					api={api}
					onDeleted={handleDeleted}
					onClose={() => setDeleteTarget(null)}
					returnFocusRef={deleteButtonRef}
				/>
			)}
		</>
	);
}
