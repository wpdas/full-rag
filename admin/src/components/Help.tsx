import { useEffect, useState } from "react";
import { type ApiClient, isAborted, type PanelLimits } from "../lib/api.js";
import { CODE_BLOCKS, COMMAND_ROWS, rateLimitText, uploadLimitText } from "../lib/help.js";
import { buildHash, HELP_SECTIONS, type HelpSection } from "../lib/route.js";
import { CodeBlock, CopyNotice, useCopyNotice } from "./CodeBlock.js";

interface HelpProps {
	api: ApiClient;
	section: HelpSection;
}

/**
 * The link to the integration guide: the address of the service, not of the panel, in a new tab —
 * the guide is the way out to a coding agent, and the panel stays where the operator is. The
 * address is absolute, as every address of the panel that leaves the hash: the panel has no
 * prefix of its own to carry.
 */
const LLMsLink = () => (
	<a href="/llms.txt" target="_blank" rel="noopener">
		/llms.txt
	</a>
);

/**
 * The help of the panel, in the four sections of the design, each at its own address: what a
 * tenant and each kind of key are, the `fullrag` command, the calls of an application, and the
 * errors. The limits the errors name come from the service, and without them the text names no
 * number — the panel never invents one. The copy of the code blocks goes through the clipboard of
 * the page when it exists, and the notice below the tabs reads the outcome to the eyes and the
 * readers — every outcome, written through the node, so the same one twice is still announced.
 */
export function Help({ api, section }: HelpProps) {
	const { noticeRef, onNotice } = useCopyNotice();
	return (
		<>
			<h1 className="page-title" tabIndex={-1}>
				Help
			</h1>
			<nav aria-label="Help sections" className="tabs">
				{HELP_SECTIONS.map((entry) => (
					<a
						key={entry.id}
						href={buildHash({ kind: "help", section: entry.id })}
						aria-current={entry.id === section ? "page" : undefined}
					>
						{entry.label}
					</a>
				))}
			</nav>
			<CopyNotice noticeRef={noticeRef} />
			{section === "start" && <StartHere onNotice={onNotice} />}
			{section === "command" && <CommandSection onNotice={onNotice} />}
			{section === "application" && <ApplicationSection onNotice={onNotice} />}
			{section === "errors" && <ErrorsSection api={api} />}
		</>
	);
}

function StartHere({ onNotice }: { onNotice(message: string): void }) {
	return (
		<>
			<section className="help-section">
				<h2 className="section-title">What is what</h2>
				{/* The markup stays a real table whatever the display, as the documents and the keys
				    tables are: below 720 px the body rows and cells are blocks, where some browsers
				    drop the implicit table roles, so the body carries them explicitly. */}
				<div className="table-scroll">
					<table className="help-table terms-table">
						<thead>
							<tr>
								<th scope="col">Word</th>
								<th scope="col">What it means</th>
							</tr>
						</thead>
						<tbody>
							{/* biome-ignore lint/a11y/noRedundantRoles: below 720 px the body rows and cells are blocks, where some browsers drop the implicit table roles */}
							<tr role="row">
								{/* biome-ignore lint/a11y/noRedundantRoles: below 720 px the body rows and cells are blocks, where some browsers drop the implicit table roles */}
								<th scope="row" role="rowheader">
									Tenant
								</th>
								{/* biome-ignore lint/a11y/noRedundantRoles: below 720 px the body rows and cells are blocks, where some browsers drop the implicit table roles */}
								<td role="cell">
									<span className="cell-label" aria-hidden="true">
										What it means
									</span>
									The separate knowledge base of one application. Nobody finds the documents of one
									tenant from another. A tenant is not created on its own: it exists when a key
									names it.
								</td>
							</tr>
							{/* biome-ignore lint/a11y/noRedundantRoles: below 720 px the body rows and cells are blocks, where some browsers drop the implicit table roles */}
							<tr role="row">
								{/* biome-ignore lint/a11y/noRedundantRoles: below 720 px the body rows and cells are blocks, where some browsers drop the implicit table roles */}
								<th scope="row" role="rowheader">
									Search key
								</th>
								{/* biome-ignore lint/a11y/noRedundantRoles: below 720 px the body rows and cells are blocks, where some browsers drop the implicit table roles */}
								<td role="cell">
									<span className="cell-label" aria-hidden="true">
										What it means
									</span>
									A key that can search and list, and nothing else. Use it where the application
									only asks questions: if it leaks, nobody can change the documents.
								</td>
							</tr>
							{/* biome-ignore lint/a11y/noRedundantRoles: below 720 px the body rows and cells are blocks, where some browsers drop the implicit table roles */}
							<tr role="row">
								{/* biome-ignore lint/a11y/noRedundantRoles: below 720 px the body rows and cells are blocks, where some browsers drop the implicit table roles */}
								<th scope="row" role="rowheader">
									Write key
								</th>
								{/* biome-ignore lint/a11y/noRedundantRoles: below 720 px the body rows and cells are blocks, where some browsers drop the implicit table roles */}
								<td role="cell">
									<span className="cell-label" aria-hidden="true">
										What it means
									</span>
									A key that can also add, replace and delete documents. Use it only in the part of
									the application that sends documents.
								</td>
							</tr>
						</tbody>
					</table>
				</div>
			</section>
			<section className="help-section">
				<h2 className="section-title">Connect an application</h2>
				<ol className="help-steps">
					<li>
						<strong>Create its keys</strong> on the machine that runs Full RAG. The recommended
						choice makes two: one to search, one to send documents.
					</li>
					<li>
						<strong>Keep them on the server of the application</strong>, never in a browser or a
						mobile app, where anyone can read them.
					</li>
					<li>
						<strong>Send the first document</strong>, then search for it. The examples are in{" "}
						<a href={buildHash({ kind: "help", section: "application" })}>From an application</a>.
					</li>
				</ol>
				<CodeBlock {...CODE_BLOCKS.createKeys} onNotice={onNotice} />
			</section>
			<section className="help-section">
				<h2 className="section-title">For a coding agent</h2>
				<p className="help-text">
					Give it the address of <LLMsLink />, the tenant id and a key. That guide has every route,
					field and limit of this version, and holds no secret.
				</p>
			</section>
		</>
	);
}

function CommandSection({ onNotice }: { onNotice(message: string): void }) {
	return (
		<>
			<section className="help-section">
				<p className="help-text">
					Keys are created on the machine that runs Full RAG, with the <code>fullrag</code> command.
					This panel only shows them. Changes take effect within two seconds, without a restart.
				</p>
				<CodeBlock {...CODE_BLOCKS.install} onNotice={onNotice} />
				<p className="help-text">
					Run <code>fullrag</code> alone for a menu, or use the commands:
				</p>
			</section>
			<section className="help-section">
				<div className="table-scroll">
					<table className="help-table commands-table">
						<thead>
							<tr>
								<th scope="col">Command</th>
								<th scope="col">What it does</th>
							</tr>
						</thead>
						<tbody>
							{COMMAND_ROWS.map((row) => (
								/* biome-ignore lint/a11y/noRedundantRoles: below 720 px the body rows and cells are blocks, where some browsers drop the implicit table roles */
								<tr key={row.command} role="row">
									{/* biome-ignore lint/a11y/noRedundantRoles: below 720 px the body rows and cells are blocks, where some browsers drop the implicit table roles */}
									<th scope="row" role="rowheader">
										<span className="mono-strong">{row.command}</span>
									</th>
									{/* biome-ignore lint/a11y/noRedundantRoles: below 720 px the body rows and cells are blocks, where some browsers drop the implicit table roles */}
									<td role="cell">
										<span className="cell-label" aria-hidden="true">
											What it does
										</span>
										{row.does}
									</td>
								</tr>
							))}
						</tbody>
					</table>
				</div>
			</section>
			<section className="help-section">
				<h2 className="section-title">A key was lost</h2>
				<p className="help-text">
					A key cannot be shown again: Full RAG keeps only a hash of it. Give it a new value, change
					it in the application, then finish. The application does not stop.
				</p>
				<CodeBlock {...CODE_BLOCKS.lostKey} onNotice={onNotice} />
				<p className="help-text">
					If the key leaked, revoke it instead and create another: the application stops until it
					has the new one.
				</p>
			</section>
		</>
	);
}

function ApplicationSection({ onNotice }: { onNotice(message: string): void }) {
	return (
		<>
			<section className="help-section">
				<h2 className="section-title">Send a document</h2>
				<p className="help-text">
					Use the write key. Send exactly one of <code>content</code>, <code>url</code> or a{" "}
					<code>file</code>. Keep the <code>doc_id</code> of the answer: it is how you replace or
					delete the document later.
				</p>
				<CodeBlock {...CODE_BLOCKS.addText} onNotice={onNotice} />
			</section>
			<section className="help-section">
				<h2 className="section-title">Search</h2>
				<p className="help-text">
					Use the search key. Each result has the passage, its score and the document it came from.
					Try questions and the minimum score in the Search test of the tenant.
				</p>
				<CodeBlock {...CODE_BLOCKS.askQuestion} onNotice={onNotice} />
			</section>
			<section className="help-section">
				<h2 className="section-title">Check a new key</h2>
				<p className="help-text">
					This lists the documents of the tenant. An empty list is a good answer: the key works.
				</p>
				<CodeBlock {...CODE_BLOCKS.listDocuments} onNotice={onNotice} />
			</section>
			<p className="help-text">
				Every route, field and limit is in <LLMsLink />.
			</p>
		</>
	);
}

function ErrorsSection({ api }: { api: ApiClient }) {
	const [limits, setLimits] = useState<PanelLimits | null>(null);

	// The limits of the running configuration, read once when the section opens; a late answer of
	// one that was left is ignored, with its request cancelled. Without them the text names no
	// number, and the table still says what each error is.
	useEffect(() => {
		const controller = new AbortController();
		let alive = true;
		const load = async () => {
			try {
				const answer = await api.getLimits(controller.signal);
				if (alive) setLimits(answer);
			} catch (error) {
				if (alive && !isAborted(error)) setLimits(null);
			}
		};
		void load();
		return () => {
			alive = false;
			controller.abort();
		};
	}, [api]);

	return (
		<>
			<section className="help-section">
				<p className="help-text">
					Every error has a code. Look for it in the answer, in <code>error.code</code>.
				</p>
				<div className="table-scroll">
					<table className="help-table errors-table">
						<thead>
							<tr>
								<th scope="col">Answer</th>
								<th scope="col">What happened</th>
								<th scope="col">What to do</th>
							</tr>
						</thead>
						<tbody>
							{/* biome-ignore lint/a11y/noRedundantRoles: below 720 px the body rows and cells are blocks, where some browsers drop the implicit table roles */}
							<tr role="row">
								{/* biome-ignore lint/a11y/noRedundantRoles: below 720 px the body rows and cells are blocks, where some browsers drop the implicit table roles */}
								<th scope="row" role="rowheader">
									401 <span className="mono-strong">unauthorized</span>
								</th>
								{/* biome-ignore lint/a11y/noRedundantRoles: below 720 px the body rows and cells are blocks, where some browsers drop the implicit table roles */}
								<td role="cell">
									<span className="cell-label" aria-hidden="true">
										What happened
									</span>
									The key is missing, wrong or was revoked.
								</td>
								{/* biome-ignore lint/a11y/noRedundantRoles: below 720 px the body rows and cells are blocks, where some browsers drop the implicit table roles */}
								<td role="cell">
									<span className="cell-label" aria-hidden="true">
										What to do
									</span>
									Check the <code>x-api-key</code> header. Compare the name with{" "}
									<a href={buildHash({ kind: "keys" })}>API keys</a>. If the key was lost,{" "}
									<a href={buildHash({ kind: "help", section: "command" })}>give it a new value</a>.
								</td>
							</tr>
							{/* biome-ignore lint/a11y/noRedundantRoles: below 720 px the body rows and cells are blocks, where some browsers drop the implicit table roles */}
							<tr role="row">
								{/* biome-ignore lint/a11y/noRedundantRoles: below 720 px the body rows and cells are blocks, where some browsers drop the implicit table roles */}
								<th scope="row" role="rowheader">
									403 <span className="mono-strong">tenant_forbidden</span>
								</th>
								{/* biome-ignore lint/a11y/noRedundantRoles: below 720 px the body rows and cells are blocks, where some browsers drop the implicit table roles */}
								<td role="cell">
									<span className="cell-label" aria-hidden="true">
										What happened
									</span>
									The key works, but not for this tenant.
								</td>
								{/* biome-ignore lint/a11y/noRedundantRoles: below 720 px the body rows and cells are blocks, where some browsers drop the implicit table roles */}
								<td role="cell">
									<span className="cell-label" aria-hidden="true">
										What to do
									</span>
									Check <code>tenant_id</code>. A key reaches only the tenants it was created with.
								</td>
							</tr>
							{/* biome-ignore lint/a11y/noRedundantRoles: below 720 px the body rows and cells are blocks, where some browsers drop the implicit table roles */}
							<tr role="row">
								{/* biome-ignore lint/a11y/noRedundantRoles: below 720 px the body rows and cells are blocks, where some browsers drop the implicit table roles */}
								<th scope="row" role="rowheader">
									403 <span className="mono-strong">read_only_key</span>
								</th>
								{/* biome-ignore lint/a11y/noRedundantRoles: below 720 px the body rows and cells are blocks, where some browsers drop the implicit table roles */}
								<td role="cell">
									<span className="cell-label" aria-hidden="true">
										What happened
									</span>
									A search key tried to change documents.
								</td>
								{/* biome-ignore lint/a11y/noRedundantRoles: below 720 px the body rows and cells are blocks, where some browsers drop the implicit table roles */}
								<td role="cell">
									<span className="cell-label" aria-hidden="true">
										What to do
									</span>
									Use the write key of the application for this call.
								</td>
							</tr>
							{/* biome-ignore lint/a11y/noRedundantRoles: below 720 px the body rows and cells are blocks, where some browsers drop the implicit table roles */}
							<tr role="row">
								{/* biome-ignore lint/a11y/noRedundantRoles: below 720 px the body rows and cells are blocks, where some browsers drop the implicit table roles */}
								<th scope="row" role="rowheader">
									413 <span className="mono-strong">payload_too_large</span>
								</th>
								{/* biome-ignore lint/a11y/noRedundantRoles: below 720 px the body rows and cells are blocks, where some browsers drop the implicit table roles */}
								<td role="cell">
									<span className="cell-label" aria-hidden="true">
										What happened
									</span>
									{uploadLimitText(limits)}
								</td>
								{/* biome-ignore lint/a11y/noRedundantRoles: below 720 px the body rows and cells are blocks, where some browsers drop the implicit table roles */}
								<td role="cell">
									<span className="cell-label" aria-hidden="true">
										What to do
									</span>
									Split the document, or raise <code>MAX_UPLOAD_MB</code> in <code>.env</code> and
									run <code>make up</code>.
								</td>
							</tr>
							{/* biome-ignore lint/a11y/noRedundantRoles: below 720 px the body rows and cells are blocks, where some browsers drop the implicit table roles */}
							<tr role="row">
								{/* biome-ignore lint/a11y/noRedundantRoles: below 720 px the body rows and cells are blocks, where some browsers drop the implicit table roles */}
								<th scope="row" role="rowheader">
									429 <span className="mono-strong">rate_limited</span>
								</th>
								{/* biome-ignore lint/a11y/noRedundantRoles: below 720 px the body rows and cells are blocks, where some browsers drop the implicit table roles */}
								<td role="cell">
									<span className="cell-label" aria-hidden="true">
										What happened
									</span>
									{rateLimitText(limits)}
								</td>
								{/* biome-ignore lint/a11y/noRedundantRoles: below 720 px the body rows and cells are blocks, where some browsers drop the implicit table roles */}
								<td role="cell">
									<span className="cell-label" aria-hidden="true">
										What to do
									</span>
									Wait the seconds in the <code>retry-after</code> header. In a script that sends
									many documents, always wait. The limit is <code>RATE_LIMIT_PER_MINUTE</code>.
								</td>
							</tr>
						</tbody>
					</table>
				</div>
			</section>
			{/* The sentence is there only when the limits were loaded: it promises the numbers of
			    the running configuration, and without them there are no numbers to promise. */}
			{limits !== null && (
				<p className="help-text">The limits on this page are the ones this service uses now.</p>
			)}
		</>
	);
}
