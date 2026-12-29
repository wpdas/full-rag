import { Fragment, useEffect, useState } from "react";
import { type ApiClient, type ApiKeyRow, errorMessage, isAborted } from "../lib/api.js";
import { formatCount } from "../lib/format.js";
import { buildHash } from "../lib/route.js";

interface KeysProps {
	api: ApiClient;
	/** The count of the keys, told to the frame so its menu shows it. */
	onKeyCount(count: number): void;
}

type KeysState =
	{ kind: "loading" } | { kind: "ready"; keys: ApiKeyRow[] } | { kind: "error"; message: string };

/** The access in words, as the design's: what the key may do, without the jargon of the API. */
const ACCESS_WORDS: Record<ApiKeyRow["access"], string> = {
	read: "Search only",
	write: "Search, add, replace, delete",
};

/**
 * The keys of the service, for reference only: the table of the design, with the names, the
 * tenants, the access in words, the origin and the date — a key is never shown here. Below 720 px
 * each key is a card as the design's phone screen: the name first, then the values in two columns,
 * the label of each beside its value. The markup stays a real table whatever the display, with the
 * explicit roles that keep it one for the screen readers. The count is told to the frame on every
 * load, so the menu shows it whatever page is open.
 */
export function Keys({ api, onKeyCount }: KeysProps) {
	const [list, setList] = useState<KeysState>({ kind: "loading" });
	const [reload, setReload] = useState(0);

	// The list, read once per mount and per reload; a late answer of one that was left is ignored,
	// with its request cancelled.
	// biome-ignore lint/correctness/useExhaustiveDependencies: reload is only a trigger: raising it reads the list again
	useEffect(() => {
		const controller = new AbortController();
		let alive = true;
		setList({ kind: "loading" });
		const load = async () => {
			try {
				const keys = await api.listKeys(controller.signal);
				if (alive) {
					setList({ kind: "ready", keys });
					onKeyCount(keys.length);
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
	}, [api, onKeyCount, reload]);

	const retry = () => setReload((count) => count + 1);

	return (
		<>
			<h1 className="page-title" tabIndex={-1}>
				API keys
			</h1>
			<p className="help-text">
				For reference only. Keys are created, replaced and revoked with the{" "}
				<a href={buildHash({ kind: "help", section: "command" })}>fullrag command</a>, on the
				machine that runs Full RAG. A key is never shown here.
			</p>
			{list.kind === "loading" && <p className="status">Loading keys…</p>}
			{list.kind === "error" && (
				<div className="state">
					<p className="error">{list.message}</p>
					<button type="button" className="button button-secondary" onClick={retry}>
						Try again
					</button>
				</div>
			)}
			{list.kind === "ready" && list.keys.length === 0 && (
				<div className="state">
					<h2 className="state-title">No keys</h2>
					<p className="hint">
						Create one with <code>fullrag keys create</code> on the machine that runs Full RAG.
					</p>
				</div>
			)}
			{list.kind === "ready" && list.keys.length > 0 && (
				<>
					<div className="table-scroll">
						{/* The markup stays a real table whatever the display: below 720 px each key is a
						    card of blocks, where some browsers drop the implicit table roles, so the body
						    carries them explicitly; the head is out of sight there but kept for the screen
						    readers, and the bare cells name themselves. Each value is wrapped, so the card
						    places the label of the cell beside it in two columns. */}
						<table className="keys-table">
							<thead>
								<tr>
									<th scope="col">Name</th>
									<th scope="col">Tenants</th>
									<th scope="col">Access</th>
									<th scope="col">Origin</th>
									<th scope="col">Created (UTC)</th>
								</tr>
							</thead>
							<tbody>
								{list.keys.map((key) => (
									/* biome-ignore lint/a11y/noRedundantRoles: below 720 px the body rows and cells are blocks, where some browsers drop the implicit table roles */
									<tr key={key.name} role="row">
										{/* biome-ignore lint/a11y/noRedundantRoles: below 720 px the body rows and cells are blocks, where some browsers drop the implicit table roles */}
										<th scope="row" role="rowheader">
											{key.origin === "env" ? (
												key.name
											) : (
												<span className="mono-strong">{key.name}</span>
											)}
										</th>
										{/* biome-ignore lint/a11y/noRedundantRoles: below 720 px the body rows and cells are blocks, where some browsers drop the implicit table roles */}
										<td role="cell">
											<span className="cell-label" aria-hidden="true">
												Tenants
											</span>
											<span className="cell-value">
												{key.tenants === "*"
													? "Every tenant"
													: key.tenants.map((id, index) => (
															// biome-ignore lint/suspicious/noArrayIndexKey: read-only list; a tenant id may repeat inside one key, so the position is part of the key
															<Fragment key={`${index}:${id}`}>
																{index > 0 && <br />}
																<span className="mono-strong">{id}</span>
															</Fragment>
														))}
											</span>
										</td>
										{/* biome-ignore lint/a11y/noRedundantRoles: below 720 px the body rows and cells are blocks, where some browsers drop the implicit table roles */}
										<td role="cell">
											<span className="cell-label" aria-hidden="true">
												Access
											</span>
											<span className="cell-value">
												{ACCESS_WORDS[key.access]}
												{key.rotating && (
													<div className="hint">Being replaced: the old value still works</div>
												)}
											</span>
										</td>
										{/* biome-ignore lint/a11y/noRedundantRoles: below 720 px the body rows and cells are blocks, where some browsers drop the implicit table roles */}
										<td role="cell">
											<span className="cell-label" aria-hidden="true">
												Origin
											</span>
											<span className="cell-value">
												{key.origin === "env" ? <code>.env</code> : "Command"}
											</span>
										</td>
										{/* biome-ignore lint/a11y/noRedundantRoles: below 720 px the body rows and cells are blocks, where some browsers drop the implicit table roles */}
										<td role="cell">
											{/* The card of a phone says "Created": the head of the table says
											    the date is UTC, and the card has the room of one word. */}
											<span className="cell-label" aria-hidden="true">
												Created
											</span>
											<span className="cell-value">
												{key.createdAt === null ? (
													<span className="status">Not recorded</span>
												) : (
													/* The date only, as the design's and `fullrag keys list` show it. */
													key.createdAt.slice(0, 10)
												)}
											</span>
										</td>
									</tr>
								))}
							</tbody>
						</table>
					</div>
					<span className="status">{formatCount(list.keys.length, "key")}</span>
				</>
			)}
		</>
	);
}
