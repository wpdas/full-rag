import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { type ApiClient, errorMessage, type Tenant } from "../lib/api.js";
import { buildHash, isEmptyHash, type PanelRoute, parseHash } from "../lib/route.js";
import { SIGN_OUT_FAILED_MESSAGE, signOutOutcome } from "../lib/sign-out.js";
import { Add } from "./Add.js";
import { Document } from "./Document.js";
import { Documents } from "./Documents.js";
import { Logo } from "./Logo.js";
import { Search } from "./Search.js";

interface FrameProps {
	api: ApiClient;
	onSignedOut(): void;
}

type TenantsState =
	{ kind: "loading" } | { kind: "ready"; tenants: Tenant[] } | { kind: "error"; message: string };

/** The width at which the tenants stop being a collapsible menu and are always shown. */
const WIDE = "(min-width: 720px)";

/**
 * The frame of the panel: the logo, the tenants with their counts, "Open another tenant", the
 * sign out, and the page of the route in the content. The route is the hash
 * `#/t/<tenant>/...`; an id the API would refuse shows an error instead of a page. Below 720 px the
 * tenants and the form collapse into a menu whose summary is the tenant that is open, so the list
 * does not push the content down on a narrow screen; the menu closes once a tenant is chosen or
 * opened. The sign out goes to the login only on its success or on a 401 — any other failure keeps
 * the operator in the frame, signed in, and says so.
 */
export function Frame({ api, onSignedOut }: FrameProps) {
	const [tenants, setTenants] = useState<TenantsState>({ kind: "loading" });
	const [attempt, setAttempt] = useState(0);
	const [hash, setHash] = useState(() => window.location.hash);
	const [openTenant, setOpenTenant] = useState("");
	const [signingOut, setSigningOut] = useState(false);
	const [signOutError, setSignOutError] = useState<string | null>(null);
	const [wide, setWide] = useState(() => window.matchMedia(WIDE).matches);
	// The tenants menu of a narrow screen: it closes once a tenant is chosen or opened.
	const menuRef = useRef<HTMLDetailsElement>(null);

	const route = parseHash(hash);

	const closeMenu = () => {
		if (menuRef.current !== null) menuRef.current.open = false;
	};

	// The title names the tenant that is open, so the tab tells which one it is.
	const title = route === null ? "Full RAG admin" : `${route.tenant} - Full RAG admin`;
	useEffect(() => {
		document.title = title;
	}, [title]);

	// The hash is the state of the page: every change of it re-renders the panel.
	useEffect(() => {
		const onHashChange = () => setHash(window.location.hash);
		window.addEventListener("hashchange", onHashChange);
		return () => window.removeEventListener("hashchange", onHashChange);
	}, []);

	// The menu follows the width: the tenants collapse below 720 px and are always shown above.
	useEffect(() => {
		const query = window.matchMedia(WIDE);
		const onChange = (event: MediaQueryListEvent) => setWide(event.matches);
		query.addEventListener("change", onChange);
		setWide(query.matches);
		return () => query.removeEventListener("change", onChange);
	}, []);

	// The tenants list, read once per attempt; a late answer of a previous attempt is ignored.
	// biome-ignore lint/correctness/useExhaustiveDependencies: attempt is only a trigger: raising it reads the tenants again
	useEffect(() => {
		let cancelled = false;
		setTenants({ kind: "loading" });
		const load = async () => {
			try {
				const list = await api.listTenants();
				if (!cancelled) setTenants({ kind: "ready", tenants: list });
			} catch (error) {
				if (!cancelled) setTenants({ kind: "error", message: errorMessage(error) });
			}
		};
		void load();
		return () => {
			cancelled = true;
		};
	}, [api, attempt]);

	// With no route in the hash, the panel opens its first tenant.
	useEffect(() => {
		if (route !== null || !isEmptyHash(hash)) return;
		if (tenants.kind !== "ready" || tenants.tenants.length === 0) return;
		const [first] = tenants.tenants;
		if (first === undefined) return;
		window.location.hash = buildHash({ kind: "documents", tenant: first.tenantId });
	}, [route, hash, tenants]);

	// Raised after an add or a delete, so the count of the tenant that is open is told again.
	const refreshTenants = useCallback(() => setAttempt((count) => count + 1), []);

	const openOther = (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		const tenant = openTenant.trim();
		if (tenant === "") return;
		setOpenTenant("");
		closeMenu();
		window.location.hash = buildHash({ kind: "documents", tenant });
	};

	const signOut = async () => {
		setSigningOut(true);
		setSignOutError(null);
		try {
			await api.signOut();
			onSignedOut();
		} catch (error) {
			// Only the success and a 401 end at the login: a 401 is the session already gone. Any
			// other failure leaves the operator signed in, and the frame says so to try again.
			if (signOutOutcome(error) === "signed_out") onSignedOut();
			else setSignOutError(SIGN_OUT_FAILED_MESSAGE);
		} finally {
			setSigningOut(false);
		}
	};

	const retry = () => setAttempt((count) => count + 1);

	const tenantControls = (
		<>
			<nav aria-label="Tenants" className="tenants">
				<div className="tenants-label">Tenants</div>
				{tenants.kind === "loading" && <p className="nav-note">Loading tenants…</p>}
				{tenants.kind === "error" && (
					<div className="nav-note">
						<span>The tenants could not be loaded.</span>
						<button type="button" className="button button-secondary" onClick={retry}>
							Try again
						</button>
					</div>
				)}
				{tenants.kind === "ready" && tenants.tenants.length === 0 && (
					<p className="nav-note">No tenant is named in the configuration.</p>
				)}
				{tenants.kind === "ready" &&
					tenants.tenants.map((tenant) => (
						<a
							key={tenant.tenantId}
							href={buildHash({ kind: "documents", tenant: tenant.tenantId })}
							aria-current={route?.tenant === tenant.tenantId ? "true" : undefined}
							onClick={closeMenu}
						>
							<span>{tenant.tenantId}</span>
							<span className="count">{tenant.documentCount}</span>
						</a>
					))}
			</nav>
			<form className="open-tenant" onSubmit={openOther}>
				<label htmlFor="open-tenant">Open another tenant</label>
				<input
					id="open-tenant"
					name="open-tenant"
					placeholder="tenant id"
					value={openTenant}
					onChange={(event) => setOpenTenant(event.target.value)}
				/>
				<div className="hint">
					The list comes from the API keys. Type the id of a tenant that is not on it.
				</div>
			</form>
		</>
	);

	const renderPage = (page: PanelRoute) => {
		switch (page.kind) {
			case "documents":
				return <Documents api={api} tenant={page.tenant} onTenantsChanged={refreshTenants} />;
			case "search":
				return <Search api={api} tenant={page.tenant} />;
			case "add":
				return <Add api={api} tenant={page.tenant} mode="add" onTenantsChanged={refreshTenants} />;
			case "document":
				return (
					<Document
						api={api}
						tenant={page.tenant}
						docId={page.docId}
						onTenantsChanged={refreshTenants}
					/>
				);
			case "replace":
				return (
					<Add
						api={api}
						tenant={page.tenant}
						mode="replace"
						docId={page.docId}
						onTenantsChanged={refreshTenants}
					/>
				);
		}
	};

	const renderMain = () => {
		if (route !== null) return renderPage(route);
		if (!isEmptyHash(hash)) {
			return (
				<div className="state">
					<h2 className="state-title">The page address is not valid</h2>
					<p className="hint">
						The tenant id or the document id in the address is not one the API accepts. Choose a
						tenant in the list, or open another one with the form in the menu.
					</p>
				</div>
			);
		}
		if (tenants.kind === "error") {
			return (
				<div className="state">
					<p className="error">{tenants.message}</p>
					<button type="button" className="button button-secondary" onClick={retry}>
						Try again
					</button>
				</div>
			);
		}
		if (tenants.kind === "ready" && tenants.tenants.length === 0) {
			return (
				<div className="state">
					<h2 className="state-title">No tenants</h2>
					<p className="hint">
						No tenant is named in the configuration. Open one with the form in the menu, or type the
						id of a tenant that is not on the list.
					</p>
				</div>
			);
		}
		// Loading, or the moment before the hash of the first tenant is set.
		return <p className="status">Loading tenants…</p>;
	};

	return (
		<div className="frame">
			<aside className="sidebar">
				<div className="brand sidebar-brand">
					<Logo />
					<div className="brand-name">
						Full RAG <span>admin</span>
					</div>
				</div>
				{wide ? (
					tenantControls
				) : (
					<details className="tenants-menu" ref={menuRef}>
						<summary>{route?.tenant ?? "Tenants"}</summary>
						{tenantControls}
					</details>
				)}
				<button
					type="button"
					className="button button-secondary sidebar-signout"
					onClick={() => void signOut()}
					disabled={signingOut}
				>
					Sign out
				</button>
				{signOutError !== null && (
					<p className="error signout-error" role="alert">
						{signOutError}
					</p>
				)}
			</aside>
			{/* The key is the hash: a change of page mounts a fresh one, and the late answers of
			    the page that was left are ignored with it. */}
			<main className="content" key={hash}>
				{renderMain()}
			</main>
		</div>
	);
}
