/**
 * The content of the help pages that a test must read: the commands the pages name and the code
 * blocks they show, in one pure module — the pages render them, and the test compares each command
 * with the command's own help and each `curl` with the routes and fields of `/v1`, so the panel
 * never names a command that does not exist. The texts are the design's, copied exactly.
 */

import type { PanelLimits } from "./api.js";

/** The rows of the table of "The fullrag command", exactly as the command's help names them. */
export const COMMAND_ROWS: readonly { command: string; does: string }[] = [
	{
		command: "fullrag keys create",
		does: "Asks for the tenant and what the key may do, and copies the new key without showing it.",
	},
	{
		command: "fullrag keys list",
		does: "Names, tenants and access. Never a key.",
	},
	{
		command: "fullrag keys rotate <name>",
		does: "Gives the key a new value. The old one works until you finish.",
	},
	{
		command: "fullrag keys rotate <name> --finish",
		does: "Stops the old value, once the application uses the new one.",
	},
	{
		command: "fullrag keys revoke <name>",
		does: "Stops the key at once.",
	},
	{
		command: "fullrag tenants list",
		does: "Tenants, with their documents and keys.",
	},
	{
		command: "fullrag update",
		does: "Updates Full RAG to the newest release, after showing what changes and saving a backup.",
	},
];

/** The code blocks the pages show, under the caption of each one, as the design's. */
export const CODE_BLOCKS = {
	/** The first keys of an application, on the machine that runs the service. */
	createKeys: {
		caption: "On the machine that runs Full RAG",
		text: "fullrag keys create --tenant my-app",
	},
	/** The screen of no tenants: the same command, under the caption of its own. */
	emptyKeys: {
		caption: "Create the keys of an application",
		text: "fullrag keys create --tenant my-app",
	},
	/** The command, installed once, in the folder of the service. */
	install: {
		caption: "Install it once, in the folder of Full RAG",
		text: "make install-cli",
	},
	/** A key that was lost: rotate it, change the application, then finish. */
	lostKey: {
		caption: "Replace a lost key",
		text: `fullrag keys rotate my-app-search
# put the new key in the application, then:
fullrag keys rotate my-app-search --finish`,
	},
	/** Sending a document, with the write key. */
	addText: {
		caption: "Add a text",
		text: `curl -s "$FULL_RAG_URL/v1/documents" \\
  -H "x-api-key: $WRITE_KEY" -H "content-type: application/json" \\
  -d '{"tenant_id":"my-app","title":"Fees","content":"A withdrawal abroad costs 5.00."}'`,
	},
	/** Asking a question, with the search key. */
	askQuestion: {
		caption: "Ask a question",
		text: `curl -s "$FULL_RAG_URL/v1/retrieve" \\
  -H "x-api-key: $SEARCH_KEY" -H "content-type: application/json" \\
  -d '{"tenant_id":"my-app","query":"How much is a withdrawal abroad?","top_k":5}'`,
	},
	/** Listing the documents of a tenant, with any key of it. */
	listDocuments: {
		caption: "Any key of the tenant",
		text: `curl -s "$FULL_RAG_URL/v1/documents?tenant_id=my-app" -H "x-api-key: $SEARCH_KEY"`,
	},
} as const;

/**
 * The sentence of the 413 row that names the upload limit: the number of the running configuration
 * when it is known, and no number when it is not — the panel never invents one. The number may be
 * a fraction: `MAX_UPLOAD_MB` allows one, and the text shows it as it is.
 */
export function uploadLimitText(limits: PanelLimits | null): string {
	return limits === null
		? "The file, page or text is over the upload limit."
		: `The file, page or text is over ${limits.maxUploadMb} MB.`;
}

/**
 * The sentence of the 429 row that names the rate limit: the number of the running configuration
 * when it is known, and no number when it is not. A rate limit of 0 means the limit is off in this
 * service, so the text says so: "0 requests in a minute" would be a claim the service does not
 * make, and so would "the key made too many requests", which a service with the limit off cannot
 * answer.
 */
export function rateLimitText(limits: PanelLimits | null): string {
	if (limits === null) return "The key made too many requests in a minute.";
	if (limits.rateLimitPerMinute === 0) return "The rate limit is off in this service.";
	return `The key made over ${limits.rateLimitPerMinute} requests in a minute.`;
}
