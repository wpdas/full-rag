import { useCallback, useEffect, useRef, useState } from "react";
import { type ApiClient, errorMessage, isAborted } from "../lib/api.js";
import { mergeDocuments } from "../lib/documents.js";
import { consumeHeadingFocus } from "../lib/focus.js";
import { formatCount, formatUtcTimestamp } from "../lib/format.js";
import { buildHash } from "../lib/route.js";
import type { DocumentRow } from "../lib/types.js";
import { DeleteDialog } from "./DeleteDialog.js";
import { TenantTabs } from "./TenantTabs.js";

interface DocumentsProps {
	api: ApiClient;
	tenant: string;
	/** Raised after a delete, so the frame tells the count of this tenant again. */
	onTenantsChanged(): void;
}

type ListState =
	| { kind: "loading" }
	| { kind: "ready"; documents: DocumentRow[]; nextCursor: string | null }
	| { kind: "error"; message: string };

/**
 * The documents of a tenant: the table of the design, with the title and source, the number of
 * chunks, the updated instant in UTC, and Replace and Delete. Every page is deduplicated, the
 * first one too: a `doc_id` seen twice is kept once with the later `updated_at`. Delete opens the
 * confirmation; after it the list and the count of the tenant are read again, and the focus lands
 * on the heading of the page — as it does when a delete on the document page lands here too.
 */
export function Documents({ api, tenant, onTenantsChanged }: DocumentsProps) {
	const [list, setList] = useState<ListState>({ kind: "loading" });
	const [loadingMore, setLoadingMore] = useState(false);
	const [moreError, setMoreError] = useState<string | null>(null);
	const [deleteTarget, setDeleteTarget] = useState<DocumentRow | null>(null);
	const [focusHeading, setFocusHeading] = useState(false);
	const [reload, setReload] = useState(0);
	const moreController = useRef<AbortController | null>(null);
	const headingRef = useRef<HTMLHeadingElement>(null);
	// The control that opened the dialog, to give the focus back when the operator keeps: the
	// Delete button of the row, taken from the map of the rows when the dialog opens.
	const returnFocusRef = useRef<HTMLElement | null>(null);
	const deleteButtons = useRef(new Map<string, HTMLButtonElement>());

	// The first page, read once per tenant and per reload; a late answer of one that was left is
	// ignored, with its request cancelled. The page is deduplicated like every other: a repeat
	// inside the one page keeps the row with the later `updated_at`.
	// biome-ignore lint/correctness/useExhaustiveDependencies: reload is only a trigger: raising it reads the first page again
	useEffect(() => {
		const controller = new AbortController();
		let alive = true;
		setList({ kind: "loading" });
		const load = async () => {
			try {
				const page = await api.listDocuments(tenant, {}, controller.signal);
				if (alive) {
					setList({
						kind: "ready",
						documents: mergeDocuments([], page.documents),
						nextCursor: page.nextCursor,
					});
				}
			} catch (error) {
				if (alive && !isAborted(error)) setList({ kind: "error", message: errorMessage(error) });
			}
		};
		void load();
		return () => {
			alive = false;
			controller.abort();
		};
	}, [api, tenant, reload]);

	// A load more under way is cancelled when the page is left.
	useEffect(() => () => moreController.current?.abort(), []);

	// The focus lands on the heading after a delete answered on this page, and on the page that a
	// delete on the document page landed here: never on the body.
	useEffect(() => {
		if (!focusHeading && !consumeHeadingFocus()) return;
		headingRef.current?.focus();
		setFocusHeading(false);
	}, [focusHeading]);

	const loadMore = async () => {
		if (list.kind !== "ready" || list.nextCursor === null || loadingMore) return;
		setLoadingMore(true);
		setMoreError(null);
		const controller = new AbortController();
		moreController.current = controller;
		try {
			const page = await api.listDocuments(tenant, { cursor: list.nextCursor }, controller.signal);
			setList((current) =>
				current.kind === "ready"
					? {
							kind: "ready",
							documents: mergeDocuments(current.documents, page.documents),
							nextCursor: page.nextCursor,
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

	const openDelete = (row: DocumentRow) => {
		returnFocusRef.current = deleteButtons.current.get(row.docId) ?? null;
		setDeleteTarget(row);
	};

	const handleDeleted = useCallback(() => {
		setDeleteTarget(null);
		setReload((count) => count + 1);
		setFocusHeading(true);
		onTenantsChanged();
	}, [onTenantsChanged]);

	const retry = () => setReload((count) => count + 1);

	return (
		<>
			<header className="content-header">
				<h1 className="tenant-title" ref={headingRef} tabIndex={-1}>
					{tenant}
				</h1>
				<a className="button button-primary" href={buildHash({ kind: "add", tenant })}>
					Add document
				</a>
			</header>
			<TenantTabs tenant={tenant} current="documents" />
			{list.kind === "loading" && <p className="status">Loading documents…</p>}
			{list.kind === "error" && (
				<div className="state">
					<p className="error">{list.message}</p>
					<button type="button" className="button button-secondary" onClick={retry}>
						Try again
					</button>
				</div>
			)}
			{list.kind === "ready" && list.documents.length === 0 && (
				<div className="state">
					<h2 className="state-title">No documents</h2>
					<p className="hint">This tenant has no documents yet.</p>
					<a className="button button-primary" href={buildHash({ kind: "add", tenant })}>
						Add document
					</a>
				</div>
			)}
			{list.kind === "ready" && list.documents.length > 0 && (
				<>
					<div className="table-scroll">
						{/* The markup stays a real table whatever the display: below 720 px each row and
						    cell of the body is a block, where some browsers drop the implicit table
						    roles, so the body carries them explicitly; the head keeps its display and
						    its implicit roles. The head is out of sight but kept for the screen
						    readers, and the bare cells name themselves there. */}
						<table className="documents-table">
							<thead>
								<tr>
									<th scope="col">Document</th>
									<th scope="col">Chunks</th>
									<th scope="col">Updated (UTC)</th>
									<th scope="col">Actions</th>
								</tr>
							</thead>
							<tbody>
								{list.documents.map((row) => (
									/* biome-ignore lint/a11y/noRedundantRoles: below 720 px the body rows and cells are blocks, where some browsers drop the implicit table roles */
									<tr key={row.docId} role="row">
										{/* biome-ignore lint/a11y/noRedundantRoles: below 720 px the body rows and cells are blocks, where some browsers drop the implicit table roles */}
										<th scope="row" role="rowheader">
											<a
												className="document-title"
												href={buildHash({ kind: "document", tenant, docId: row.docId })}
											>
												{row.title}
											</a>
											<div className="document-source">{row.source}</div>
										</th>
										{/* biome-ignore lint/a11y/noRedundantRoles: below 720 px the body rows and cells are blocks, where some browsers drop the implicit table roles */}
										<td role="cell">
											<span className="cell-label" aria-hidden="true">
												Chunks
											</span>
											<span className="num">{row.chunkCount}</span>
										</td>
										{/* biome-ignore lint/a11y/noRedundantRoles: below 720 px the body rows and cells are blocks, where some browsers drop the implicit table roles */}
										<td role="cell">
											<span className="cell-label" aria-hidden="true">
												Updated (UTC)
											</span>
											<span className="num date">{formatUtcTimestamp(row.updatedAt)}</span>
										</td>
										{/* biome-ignore lint/a11y/noRedundantRoles: below 720 px the body rows and cells are blocks, where some browsers drop the implicit table roles */}
										<td role="cell">
											<div className="row-actions">
												<a
													className="button button-secondary"
													href={buildHash({ kind: "replace", tenant, docId: row.docId })}
												>
													Replace
												</a>
												<button
													type="button"
													className="button button-danger-outline"
													ref={(element) => {
														if (element === null) deleteButtons.current.delete(row.docId);
														else deleteButtons.current.set(row.docId, element);
													}}
													onClick={() => openDelete(row)}
												>
													Delete
												</button>
											</div>
										</td>
									</tr>
								))}
							</tbody>
						</table>
					</div>
					<div className="list-footer">
						<span className="status">{formatCount(list.documents.length, "document")} shown</span>
						{list.nextCursor !== null && (
							<button
								type="button"
								className="button button-secondary"
								onClick={() => void loadMore()}
								disabled={loadingMore}
							>
								{loadingMore ? "Loading…" : "Load more"}
							</button>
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
					docId={deleteTarget.docId}
					title={deleteTarget.title}
					chunkCount={deleteTarget.chunkCount}
					api={api}
					onDeleted={handleDeleted}
					onClose={() => setDeleteTarget(null)}
					returnFocusRef={returnFocusRef}
				/>
			)}
		</>
	);
}
