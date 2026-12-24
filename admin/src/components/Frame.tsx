import { type FormEvent, useEffect, useState } from "react";
import { type ApiClient, errorMessage, type Tenant } from "../lib/api.js";
import { buildHash, isEmptyHash, parseHash } from "../lib/route.js";
import { Logo } from "./Logo.js";

interface FrameProps {
	api: ApiClient;
	onSignedOut(): void;
}

type TenantsState =
	{ kind: "loading" } | { kind: "ready"; tenants: Tenant[] } | { kind: "error"; message: string };

/**
 * The frame of the panel: the logo, the tenants with their counts, "Open another tenant", the
 * sign out, and the tabs Documents and Search test, whose contents come in the next part. The
 * route is the hash `#/t/<tenant>/documents|search`; an id the API would refuse shows an error
 * instead of a page.
 */
export function Frame({ api, onSignedOut }: FrameProps) {
	const [tenants, setTenants] = useState<TenantsState>({ kind: "loading" });
	const [attempt, setAttempt] = useState(0);
	const [hash, setHash] = useState(() => window.location.hash);
	const [openTenant, setOpenTenant] = useState("");
	const [signingOut, setSigningOut] = useState(false);

	const route = parseHash(hash);
	const title =
		route === null
			? "Full RAG admin"
			: route.section === "search"
				? "Search test"
				: "Documents of a tenant";

	useEffect(() => {
		document.title = title;
	}, [title]);

	// The hash is the state of the page: every change of it re-renders the panel.
	useEffect(() => {
		const onHashChange = () => setHash(window.location.hash);
		window.addEventListener("hashchange", onHashChange);
		return () => window.removeEventListener("hashchange", onHashChange);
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
		window.location.hash = buildHash({ tenant: first.tenantId, section: "documents" });
	}, [route, hash, tenants]);

	const openOther = (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		const tenant = openTenant.trim();
		if (tenant === "") return;
		setOpenTenant("");
		window.location.hash = buildHash({ tenant, section: "documents" });
	};

	const signOut = async () => {
		setSigningOut(true);
		try {
			await api.signOut();
		} catch {
			// Whatever the answer, the operator asked to sign out: the login is next. A network
			// failure leaves the cookie, and the next sign-in simply works.
		}
		onSignedOut();
	};

	const retry = () => setAttempt((count) => count + 1);

	const renderMain = () => {
		if (route !== null) {
			return (
				<>
					<header className="content-header">
						<h1 className="tenant-title">{route.tenant}</h1>
					</header>
					<nav aria-label="Tenant sections" className="tabs">
						<a
							href={buildHash({ tenant: route.tenant, section: "documents" })}
							aria-current={route.section === "documents" ? "page" : undefined}
						>
							Documents
						</a>
						<a
							href={buildHash({ tenant: route.tenant, section: "search" })}
							aria-current={route.section === "search" ? "page" : undefined}
						>
							Search test
						</a>
					</nav>
					<div className="coming-next">
						<p className="coming-next-title">Coming next</p>
						<p className="hint">
							{route.section === "documents"
								? "The documents of this tenant arrive in the next part of the panel."
								: "The search test arrives in the next part of the panel."}
						</p>
					</div>
				</>
			);
		}
		if (!isEmptyHash(hash)) {
			return (
				<div className="state">
					<h2 className="state-title">The page address is not valid</h2>
					<p className="hint">
						The tenant id in the address is not one the API accepts. Choose a tenant in the list, or
						open another one with the form in the menu.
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
								href={buildHash({ tenant: tenant.tenantId, section: "documents" })}
								aria-current={route?.tenant === tenant.tenantId ? "true" : undefined}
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
				<button
					type="button"
					className="button button-secondary sidebar-signout"
					onClick={() => void signOut()}
					disabled={signingOut}
				>
					Sign out
				</button>
			</aside>
			<main className="content">{renderMain()}</main>
		</div>
	);
}
