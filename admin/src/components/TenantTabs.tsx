import { buildHash } from "../lib/route.js";

interface TenantTabsProps {
	tenant: string;
	current: "documents" | "search";
}

/** The two sections of a tenant, as the design's tabs: the current one marked, the other a link. */
export function TenantTabs({ tenant, current }: TenantTabsProps) {
	return (
		<nav aria-label="Tenant sections" className="tabs">
			<a
				href={buildHash({ kind: "documents", tenant })}
				aria-current={current === "documents" ? "page" : undefined}
			>
				Documents
			</a>
			<a
				href={buildHash({ kind: "search", tenant })}
				aria-current={current === "search" ? "page" : undefined}
			>
				Search test
			</a>
		</nav>
	);
}
