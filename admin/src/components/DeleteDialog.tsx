import { useEffect, useRef, useState } from "react";
import { type ApiClient, errorMessage, isAborted } from "../lib/api.js";

interface DeleteDialogProps {
	tenant: string;
	docId: string;
	title: string;
	chunkCount: number;
	api: ApiClient;
	/** Called after the document is deleted: the list and the count of the tenant refresh. */
	onDeleted(): void;
	/** Called when the operator keeps the document: "Keep it", or Esc. */
	onClose(): void;
}

/**
 * The confirmation of a delete, a real `<dialog>` shown with `showModal`: the focus lands on "Keep
 * it", Esc closes, and it deletes the tenant and the doc_id it shows — the ones of the document the
 * operator pointed at, never a later one. The two buttons are off while the request is in flight, so
 * nothing is sent twice.
 */
export function DeleteDialog({
	tenant,
	docId,
	title,
	chunkCount,
	api,
	onDeleted,
	onClose,
}: DeleteDialogProps) {
	const dialogRef = useRef<HTMLDialogElement>(null);
	const keepItRef = useRef<HTMLButtonElement>(null);
	const [pending, setPending] = useState(false);
	const [error, setError] = useState<string | null>(null);

	useEffect(() => {
		const dialog = dialogRef.current;
		if (dialog !== null && !dialog.open) dialog.showModal();
		// The focus lands on the safe choice, so an accidental Enter keeps the document.
		keepItRef.current?.focus();
	}, []);

	const confirm = async () => {
		if (pending) return;
		setPending(true);
		setError(null);
		try {
			await api.deleteDocument(tenant, docId);
			onDeleted();
		} catch (caught) {
			// A page that was left ignores its late answer; anything else is shown to retry.
			if (isAborted(caught)) return;
			setError(errorMessage(caught));
			setPending(false);
		}
	};

	return (
		<dialog
			ref={dialogRef}
			className="delete-dialog"
			aria-label="Delete document"
			onCancel={(event) => {
				// Esc closes: keep React in control of the mount, and let the parent unmount it.
				event.preventDefault();
				onClose();
			}}
		>
			<h1 className="dialog-title">Delete this document?</h1>
			<p className="dialog-text">
				<strong>{title}</strong> and its {chunkCount} chunks will be removed from{" "}
				<span className="mono">{tenant}</span>. Applications stop finding it right away. This cannot
				be undone.
			</p>
			{error !== null && (
				<div className="error" role="alert">
					{error}
				</div>
			)}
			<div className="dialog-actions">
				<button
					ref={keepItRef}
					type="button"
					className="button button-secondary"
					onClick={onClose}
					disabled={pending}
				>
					Keep it
				</button>
				<button
					type="button"
					className="button button-danger"
					onClick={() => void confirm()}
					disabled={pending}
				>
					Delete document
				</button>
			</div>
		</dialog>
	);
}
