import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { type ApiClient, errorMessage, type Tenant } from "../lib/api.js";
import { clearHeadingFocus, requestHeadingFocus } from "../lib/focus.js";
import {
	buildHash,
	isEmptyHash,
	isServiceAddress,
	type PanelRoute,
	parseHash,
	routeName,
	routeTenant,
} from "../lib/route.js";
import { SIGN_OUT_FAILED_MESSAGE, signOutOutcome } from "../lib/sign-out.js";
import { Add } from "./Add.js";
import { Document } from "./Document.js";
import { Documents } from "./Documents.js";
import { Empty } from "./Empty.js";
import { Help } from "./Help.js";
import { Keys } from "./Keys.js";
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
 * service menu (the keys and the help, the pages without a tenant), the sign out, and the page of
 * the route in the content. The route is the hash `#/t/<tenant>/...` or one of the service pages
 * (`#/keys`, `#/help/...`); an id the API would refuse shows an error instead of a page. Below 720
 * px the tenants, the form and the service menu collapse into a menu whose summary is the page
 * that is open, so the list does not push the content down on a narrow screen; the menu closes
 * once a choice is made. A change of page moves the focus to the heading of the page that opened.
 * The sign out goes to the login only on its success or on a 401 — any other failure keeps the
 * operator in the frame, signed in, and says so.
 */
export function Frame({ api, onSignedOut }: FrameProps) {
	const [tenants, setTenants] = useState<TenantsState>({ kind: "loading" });
	const [keyCount, setKeyCount] = useState<number | null>(null);
	const [attempt, setAttempt] = useState(0);
	const [hash, setHash] = useState(() => window.location.hash);
	const [openTenant, setOpenTenant] = useState("");
	const [signingOut, setSigningOut] = useState(false);
	const [signOutError, setSignOutError] = useState<string | null>(null);
	const [wide, setWide] = useState(() => window.matchMedia(WIDE).matches);
	// The tenants menu of a narrow screen: it closes once a tenant is chosen or opened.
	const menuRef = useRef<HTMLDetailsElement>(null);
	// The content of the page, to move the focus to its heading on a change of page.
	const mainRef = useRef<HTMLElement | null>(null);
	// The hash the focus effect below last saw: its first run is the load, not a change of page.
	const previousHash = useRef<string | null>(null);
	// The change the panel itself makes to open the first tenant on load: that one is no change
	// of page, and only that one — a link leaving the screen of no tenants, over an empty hash,
	// is a change of page like any other.
	const openedFirstTenant = useRef(false);

	const route = parseHash(hash);

	const closeMenu = () => {
		if (menuRef.current !== null) menuRef.current.open = false;
	};

	// The title names the page that is open, so the tab tells which one it is.
	const title = route === null ? "Full RAG admin" : `${routeName(route)} - Full RAG admin`;
	useEffect(() => {
		document.title = title;
	}, [title]);

	// The hash is the state of the page: every change of it re-renders the panel.
	useEffect(() => {
		const onHashChange = () => setHash(window.location.hash);
		window.addEventListener("hashchange", onHashChange);
		return () => window.removeEventListener("hashchange", onHashChange);
	}, []);

	// A change of page moves the focus to the heading of the page that opened, so a keyboard does
	// not lose its place when the link it was on goes with the page that was left. The first run
	// is the load, not a change: it leaves the focus where the login put it. The panel opening its
	// first tenant on load is no change either — the change it marks, and only that one. The
	// heading of the document page arrives only once the document is read: the request then waits
	// for it, and the page takes it when it arrives, while the focus is still on the body.
	useEffect(() => {
		const before = previousHash.current;
		previousHash.current = hash;
		if (before === null || before === hash) return;
		if (openedFirstTenant.current) {
			openedFirstTenant.current = false;
			return;
		}
		clearHeadingFocus();
		const heading = mainRef.current?.querySelector<HTMLElement>("h1") ?? null;
		if (heading !== null) heading.focus();
		else requestHeadingFocus();
	}, [hash]);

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

	// The count of the keys for the menu, read once when the frame opens. When it is not known — a
	// failure, or the moment before the answer — the menu shows no count; the keys page tells the
	// frame its own when it loads.
	useEffect(() => {
		let cancelled = false;
		const load = async () => {
			try {
				const keys = await api.listKeys();
				if (!cancelled) setKeyCount(keys.length);
			} catch {
				// The count is a convenience: a failure leaves it unknown, and the menu shows none.
			}
		};
		void load();
		return () => {
			cancelled = true;
		};
	}, [api]);

	// With no route in the hash, the panel opens its first tenant: the change it marks for the
	// focus effect, which leaves the focus where it is — the load is no change of page.
	useEffect(() => {
		if (route !== null || !isEmptyHash(hash)) return;
		if (tenants.kind !== "ready" || tenants.tenants.length === 0) return;
		const [first] = tenants.tenants;
		if (first === undefined) return;
		openedFirstTenant.current = true;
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
					<p className="sidebar-note">
						No tenants yet.{" "}
						<a href={buildHash({ kind: "help", section: "start" })} onClick={closeMenu}>
							Create the first key
						</a>
					</p>
				)}
				{tenants.kind === "ready" &&
					tenants.tenants.map((tenant) => (
						<a
							key={tenant.tenantId}
							href={buildHash({ kind: "documents", tenant: tenant.tenantId })}
							aria-current={routeTenant(route) === tenant.tenantId ? "true" : undefined}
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
					The list comes from the API keys.{" "}
					<a href={buildHash({ kind: "help", section: "start" })} onClick={closeMenu}>
						How tenants work
					</a>
				</div>
			</form>
		</>
	);

	// The pages without a tenant, below the form, as the design's: the keys with their count when
	// it is known, and the help. The menu marks the one that is open, as it marks the tenant.
	const serviceNav = (
		<nav aria-label="Service" className="service">
			<div className="tenants-label">Service</div>
			<a
				href={buildHash({ kind: "keys" })}
				aria-current={route?.kind === "keys" ? "true" : undefined}
				onClick={closeMenu}
			>
				<span>API keys</span>
				{keyCount !== null && <span className="count">{keyCount}</span>}
			</a>
			<a
				href={buildHash({ kind: "help", section: "start" })}
				aria-current={route?.kind === "help" ? "true" : undefined}
				onClick={closeMenu}
			>
				<span>Help</span>
			</a>
		</nav>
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
			case "keys":
				return <Keys api={api} onKeyCount={setKeyCount} />;
			case "help":
				return <Help api={api} section={page.section} />;
		}
	};

	const renderMain = () => {
		if (route !== null) return renderPage(route);
		if (!isEmptyHash(hash)) {
			// An address of the service that is not one of its pages says the page does not
			// exist; any other bad address carries an id of a tenant or of a document that
			// the API would refuse, and says so. Both headings take the focus of a change
			// of page, like the headings of the pages do.
			const service = isServiceAddress(hash);
			return (
				<div className="state">
					<h1 className="state-title" tabIndex={-1}>
						{service ? "The page does not exist" : "The page address is not valid"}
					</h1>
					{service ? (
						<p className="hint">
							The address is not a page of the panel. Open the{" "}
							<a href={buildHash({ kind: "help", section: "start" })}>Help</a>.
						</p>
					) : (
						<p className="hint">
							The tenant id or the document id in the address is not one the API accepts. Choose a
							tenant in the list, or open another one with the form in the menu.
						</p>
					)}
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
			return <Empty />;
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
					<>
						{tenantControls}
						{serviceNav}
					</>
				) : (
					<details className="tenants-menu" ref={menuRef}>
						<summary>{route === null ? "Tenants" : routeName(route)}</summary>
						{tenantControls}
						{serviceNav}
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
			<main className="content" key={hash} ref={mainRef}>
				{renderMain()}
			</main>
		</div>
	);
}
