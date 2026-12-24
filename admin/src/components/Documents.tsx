import { useCallback, useEffect, useRef, useState } from "react";
import { type ApiClient, errorMessage, isAborted } from "../lib/api.js";
import { mergeDocuments } from "../lib/documents.js";
import { formatUtcTimestamp } from "../lib/format.js";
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
 * chunks, the updated instant in UTC, and Replace and Delete. Load more reads the next page and
 * merges it, a `doc_id` seen twice kept once with the later `updated_at`. Delete opens the
 * confirmation, and after it the list and the count of the tenant are read again.
 */
export function Documents({ api, tenant, onTenantsChanged }: DocumentsProps) {
	const [list, setList] = useState<ListState>({ kind: "loading" });
	const [loadingMore, setLoadingMore] = useState(false);
	const [moreError, setMoreError] = useState<string | null>(null);
	const [deleteTarget, setDeleteTarget] = useState<DocumentRow | null>(null);
	const [reload, setReload] = useState(0);
	const moreController = useRef<AbortController | null>(null);

	// The first page, read once per tenant and per reload; a late answer of one that was left is
	// ignored, with its request cancelled.
	// biome-ignore lint/correctness/useExhaustiveDependencies: reload is only a trigger: raising it reads the first page again
	useEffect(() => {
		const controller = new AbortController();
		let alive = true;
		setList({ kind: "loading" });
		const load = async () => {
			try {
				const page = await api.listDocuments(tenant, {}, controller.signal);
				if (alive) {
					setList({ kind: "ready", documents: page.documents, nextCursor: page.nextCursor });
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

	const handleDeleted = useCallback(() => {
		setDeleteTarget(null);
		setReload((count) => count + 1);
		onTenantsChanged();
	}, [onTenantsChanged]);

	const retry = () => setReload((count) => count + 1);

	return (
		<>
			<header className="content-header">
				<h1 className="tenant-title">{tenant}</h1>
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
									<tr key={row.docId}>
										<th scope="row">
											<a
												className="document-title"
												href={buildHash({ kind: "document", tenant, docId: row.docId })}
											>
												{row.title}
											</a>
											<div className="document-source">{row.source}</div>
										</th>
										<td>
											<span className="num">{row.chunkCount}</span>
										</td>
										<td>
											<span className="num date">{formatUtcTimestamp(row.updatedAt)}</span>
										</td>
										<td>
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
													onClick={() => setDeleteTarget(row)}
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
						<span className="status">{list.documents.length} documents shown</span>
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
				/>
			)}
		</>
	);
}
