import { type RefObject, useEffect, useRef, useState } from "react";
import { type ApiClient, errorMessage, isAborted } from "../lib/api.js";
import { closesOnCancel } from "../lib/delete-flow.js";
import { formatCount } from "../lib/format.js";

interface DeleteDialogProps {
	tenant: string;
	docId: string;
	title: string;
	chunkCount: number;
	api: ApiClient;
	/** Called after the document is deleted: the list and the count of the tenant refresh. */
	onDeleted(): void;
	/** Called when the operator keeps the document: "Keep it", Esc, or the dialog gone. */
	onClose(): void;
	/** The control that opened the dialog: the focus returns to it when the operator keeps. */
	returnFocusRef: RefObject<HTMLElement | null>;
}

/**
 * The confirmation of a delete, a real `<dialog>` shown with `showModal`: the focus lands on "Keep
 * it", Esc closes — except while the delete is in flight, when it does nothing — and it deletes the
 * tenant and the doc_id it shows — the ones of the document the operator pointed at, never a later
 * one. When the operator keeps, the focus returns to the control that opened the dialog, once the
 * dialog is gone, so it does not fall on the body. The two buttons are off while the request is in
 * flight, so nothing is sent twice.
 *
 * Chrome lets a page block only one Esc per user activation, so a second one can close the dialog
 * for real, with no `cancel` to stop it. The native `close` event answers it: while the delete is
 * in flight the dialog is shown again — the answer and its error land in an open dialog — and gone
 * with nothing in flight, it is closed through React, as "Keep it" does.
 */
export function DeleteDialog({
	tenant,
	docId,
	title,
	chunkCount,
	api,
	onDeleted,
	onClose,
	returnFocusRef,
}: DeleteDialogProps) {
	const dialogRef = useRef<HTMLDialogElement>(null);
	const keepItRef = useRef<HTMLButtonElement>(null);
	const closedByUser = useRef(false);
	const [pending, setPending] = useState(false);
	const [error, setError] = useState<string | null>(null);

	useEffect(() => {
		const dialog = dialogRef.current;
		if (dialog !== null && !dialog.open) dialog.showModal();
		// The focus lands on the safe choice, so an accidental Enter keeps the document.
		keepItRef.current?.focus();
	}, []);

	// The focus returns to the control that opened the dialog once the dialog is gone: the cleanup
	// runs after the unmount, so the focus does not fall on the body. Only when the operator kept.
	// biome-ignore lint/correctness/useExhaustiveDependencies: the cleanup runs once, when the dialog unmounts
	useEffect(
		() => () => {
			if (closedByUser.current) returnFocusRef.current?.focus();
		},
		[],
	);

	const close = () => {
		closedByUser.current = true;
		onClose();
	};

	const confirm = async () => {
		if (pending) return;
		setPending(true);
		setError(null);
		try {
			// A write is never cancelled: a page that was left ignores its late answer, and the count
			// of the tenant is told again either way.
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
				// While the delete is in flight it does nothing: the document is being removed.
				event.preventDefault();
				if (!closesOnCancel(pending)) return;
				close();
			}}
			onClose={() => {
				// Chrome blocks only one Esc per user activation: a second one closes the dialog
				// for real. While the delete is in flight it is shown again, so the answer and its
				// error land in an open dialog. Gone with nothing in flight, it is closed through
				// React, as "Keep it" does, and the focus returns to the control that opened it.
				if (pending) {
					dialogRef.current?.showModal();
					return;
				}
				close();
			}}
		>
			<h1 className="dialog-title">Delete this document?</h1>
			<p className="dialog-text">
				<strong>{title}</strong> and its {formatCount(chunkCount, "chunk")} will be removed from{" "}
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
					onClick={close}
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
