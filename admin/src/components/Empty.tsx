import { useState } from "react";
import { CODE_BLOCKS } from "../lib/help.js";
import { buildHash } from "../lib/route.js";
import { CodeBlock, CopyNotice } from "./CodeBlock.js";

/**
 * The screen of no tenants, as the design's: what a tenant is, the command that makes the first
 * one, and the way to the command's help. It takes the place of the old "No tenants" state: the
 * operator who opens the panel with an empty service is told what to do, not only what is missing.
 */
export function Empty() {
	const [notice, setNotice] = useState("");
	return (
		<>
			<h1 className="page-title" tabIndex={-1}>
				No tenants yet
			</h1>
			<CopyNotice message={notice} />
			<section className="help-section">
				<p className="help-text">
					A tenant is the separate knowledge base of one application. It appears here when a key
					names it, so start by creating a key on the machine that runs Full RAG:
				</p>
				<CodeBlock {...CODE_BLOCKS.emptyKeys} onNotice={setNotice} />
				<p className="help-text">
					Then reload this page. If the command is not installed, see{" "}
					<a href={buildHash({ kind: "help", section: "command" })}>how to install it</a>.
				</p>
			</section>
		</>
	);
}
