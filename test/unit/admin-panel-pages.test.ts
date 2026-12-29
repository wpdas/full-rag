// biome-ignore-all lint/suspicious/noExplicitAny: modules loaded at run time have no types here

/**
 * The pages without a tenant and what surrounds them, on the real App over the minimal DOM of the
 * helper: the service menu and its count, the hint of the form, the screen of no tenants, the keys
 * page with its states and its words, the help and its four sections, the copy of the code blocks,
 * the focus on a change of page and the title of the tab.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { allElements, FakeElement, installFakeDom, reactProps, tick } from "../helpers/fake-dom.js";

const load = (path: string): Promise<any> => import(path);

const json = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

interface Req {
	method: string;
	path: string;
	body: any;
	signal?: AbortSignal | null | undefined;
}
type Handler = (request: Req) => Response | undefined | Promise<Response | undefined>;

async function mount(hash: string, handle: Handler, options: { wide?: boolean } = {}) {
	const { window, document } = installFakeDom(hash, options);
	const calls: Req[] = [];
	vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
		const request: Req = {
			method: init.method ?? "GET",
			path: url.replace("/admin/api", ""),
			body: typeof init.body === "string" ? JSON.parse(init.body) : init.body,
			signal: init.signal,
		};
		calls.push(request);
		const own = await handle(request);
		if (own) return own;
		if (request.path === "/session") return new Response(null, { status: 204 });
		if (request.path === "/tenants") {
			return json({ tenants: [{ tenant_id: "t-a", document_count: 1 }] });
		}
		return json({ error: { code: "unexpected", message: `unexpected ${request.path}` } }, 500);
	});
	const { createElement } = await load("react");
	const { createRoot } = await load("react-dom/client");
	const { App } = await load("../../admin/src/App.tsx");
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	root.render(createElement(App));
	await tick(60);

	const find = (matches: (element: FakeElement) => boolean): FakeElement => {
		const element = allElements(container, matches)[0];
		if (!element) throw new Error(`element not found in: ${container.textContent}`);
		return element;
	};
	const fire = async (element: FakeElement, handler: string, event: object = {}) => {
		reactProps(element)[handler]({ preventDefault() {}, ...event });
		await tick();
	};
	return {
		window,
		document,
		container,
		calls,
		find,
		root,
		fire,
		text: (): string => container.textContent,
		button: (label: string) => find((e) => e.localName === "button" && e.textContent === label),
		click: (element: FakeElement) => fire(element, "onClick"),
		links: () => allElements(container, (e) => e.localName === "a"),
		serviceNav: () =>
			find((e) => e.localName === "nav" && reactProps(e)["aria-label"] === "Service"),
		serviceLink: (label: string) => {
			const nav = find((e) => e.localName === "nav" && reactProps(e)["aria-label"] === "Service");
			return find(
				(e) => e.localName === "a" && contains(nav, e) && e.textContent.startsWith(label),
			);
		},
		summary: () => find((e) => e.localName === "summary"),
		notice: () => find((e) => reactProps(e).role === "status"),
		copyButton: (caption: string) =>
			find((e) => e.localName === "button" && reactProps(e)["aria-label"] === `Copy: ${caption}`),
		headings: () => allElements(container, (e) => e.localName === "h1"),
	};
}

/** Whether `element` is `node` or lives under it. */
function contains(node: FakeElement, element: FakeElement): boolean {
	let current: any = element;
	while (current !== null && current !== undefined) {
		if (current === node) return true;
		current = current.parentNode;
	}
	return false;
}

/** How many times a needle appears in the text: the exact counts of the repeated words. */
const countOf = (text: string, needle: string): number => text.split(needle).length - 1;

const KEYS_BODY = {
	keys: [
		{
			name: "app-help-index",
			tenants: ["app-help"],
			access: "write",
			origin: "file",
			rotating: false,
			created_at: "2026-12-29T12:00:00.000Z",
		},
		{
			name: "app-help-search",
			tenants: ["app-help"],
			access: "read",
			origin: "file",
			rotating: true,
			created_at: "2026-12-29T12:00:00.000Z",
		},
		{
			name: "docs-site-search",
			tenants: ["docs-site", "support-bot"],
			access: "read",
			origin: "file",
			rotating: false,
			created_at: "2026-12-28T00:00:00.000Z",
		},
		{
			name: ".env entry 1",
			tenants: ["support-bot"],
			access: "write",
			origin: "env",
			rotating: false,
			created_at: null,
		},
		{
			name: ".env entry 2",
			tenants: "*",
			access: "write",
			origin: "env",
			rotating: false,
			created_at: null,
		},
	],
};

const keysHandler: Handler = (r) => (r.path === "/keys" ? json(KEYS_BODY) : undefined);

/** One document row, for the pages that open a document. */
const DOC = "11111111-1111-4111-8111-111111111111";
const docRow = (over: Record<string, unknown> = {}) => ({
	doc_id: DOC,
	tenant_id: "t-a",
	title: "Title",
	source: "src",
	chunk_count: 0,
	created_at: "2026-01-01T00:00:00.000Z",
	updated_at: "2026-01-01T00:00:00.000Z",
	...over,
});

let app: Awaited<ReturnType<typeof mount>>;

afterEach(async () => {
	app.root.unmount();
	await tick();
	vi.unstubAllGlobals();
});

const deferred = () => {
	let answer!: (response: Response) => void;
	const promise = new Promise<Response>((resolve) => {
		answer = resolve;
	});
	return { promise, answer };
};

describe("the service menu", () => {
	it("sits below the form, with the keys and their count when it is known", async () => {
		app = await mount("#/t/t-a/documents", keysHandler);
		const sidebar = app.find((e) => reactProps(e).className === "sidebar");
		// The order of the design: the brand, the tenants, the form, the service, the sign out.
		expect(
			sidebar.childNodes.map((node) => {
				if (!(node instanceof FakeElement)) return "?";
				const props = reactProps(node);
				if (node.localName === "nav") return `nav:${props["aria-label"]}`;
				return node.localName;
			}),
		).toEqual(["div", "nav:Tenants", "form", "nav:Service", "button"]);
		const keys = app.serviceLink("API keys");
		expect(reactProps(keys).href).toBe("#/keys");
		expect(keys.textContent).toBe("API keys5");
		const help = app.serviceLink("Help");
		expect(reactProps(help).href).toBe("#/help");
		expect(help.textContent).toBe("Help");
	});

	it("shows no count until the keys are known", async () => {
		// The default handler answers /keys with a 500: the count stays unknown.
		app = await mount("#/t/t-a/documents", () => undefined);
		const keys = app.serviceLink("API keys");
		// The link is there — the proof the output is not empty — and holds no count.
		expect(keys.textContent).toBe("API keys");
		expect(allElements(keys, (e) => reactProps(e).className === "count")).toHaveLength(0);
	});

	it("marks the keys page, and no tenant, while it is open", async () => {
		app = await mount("#/keys", keysHandler);
		expect(reactProps(app.serviceLink("API keys"))["aria-current"]).toBe("true");
		expect(reactProps(app.serviceLink("Help"))["aria-current"]).toBeUndefined();
		// No tenant is marked: the page has none.
		const tenant = app.find((e) => e.localName === "a" && e.textContent?.startsWith("t-a"));
		expect(reactProps(tenant)["aria-current"]).toBeUndefined();
	});

	it("marks the help, whichever of its sections is open", async () => {
		app = await mount("#/help/command", keysHandler);
		expect(reactProps(app.serviceLink("Help"))["aria-current"]).toBe("true");
		expect(reactProps(app.serviceLink("API keys"))["aria-current"]).toBeUndefined();
	});

	it("sits inside the collapsed menu below 720 px, and closes it after a choice", async () => {
		app = await mount("#/t/t-a/documents", keysHandler, { wide: false });
		const menu = app.find(
			(e) => e.localName === "details" && reactProps(e).className === "tenants-menu",
		);
		const nav = app.serviceNav();
		expect(contains(menu, nav)).toBe(true);
		menu.open = true;
		await app.click(app.serviceLink("API keys"));
		expect(menu.open).toBe(false);
	});

	it("closes the menu after the two links of the sentences", async () => {
		app = await mount("#", (r) => (r.path === "/tenants" ? json({ tenants: [] }) : undefined), {
			wide: false,
		});
		const menu = app.find(
			(e) => e.localName === "details" && reactProps(e).className === "tenants-menu",
		);
		// "Create the first key", in the note of the tenants list, and "How tenants work", in the
		// hint of the form: links of the menu like every other, and the menu closes after them.
		menu.open = true;
		const first = app.links().find((a) => a.textContent === "Create the first key");
		expect(first).toBeTruthy();
		await app.click(first as FakeElement);
		expect(menu.open).toBe(false);
		menu.open = true;
		const how = app.links().find((a) => a.textContent === "How tenants work");
		expect(how).toBeTruthy();
		await app.click(how as FakeElement);
		expect(menu.open).toBe(false);
	});

	it("shows the page that is open in the summary of the menu", async () => {
		app = await mount("#/keys", keysHandler, { wide: false });
		expect(app.summary().textContent).toBe("API keys");
		app.window.location.hash = "#/help/command";
		await tick(60);
		expect(app.summary().textContent).toBe("Help: the fullrag command");
		app.window.location.hash = "#/t/t-a/documents";
		await tick(60);
		expect(app.summary().textContent).toBe("t-a");
	});
});

describe("the hint of the form", () => {
	it("links to the help, where tenants are explained", async () => {
		app = await mount("#/t/t-a/documents", keysHandler);
		const form = app.find(
			(e) => e.localName === "form" && reactProps(e).className === "open-tenant",
		);
		const hint = allElements(form, (e) => reactProps(e).className === "hint")[0];
		expect(hint?.textContent).toBe("The list comes from the API keys. How tenants work");
		const link = allElements(form, (e) => e.localName === "a")[0];
		expect(link?.textContent).toBe("How tenants work");
		expect(reactProps(link as FakeElement).href).toBe("#/help");
	});
});

describe("the screen of no tenants", () => {
	const noTenants: Handler = (r) => (r.path === "/tenants" ? json({ tenants: [] }) : undefined);

	it("is the design's: what a tenant is, the command, and the way to its help", async () => {
		app = await mount("#", noTenants);
		expect(app.headings()[0]?.textContent).toBe("No tenants yet");
		expect(app.text()).toContain(
			"A tenant is the separate knowledge base of one application. It appears here when a key names it, so start by creating a key on the machine that runs Full RAG:",
		);
		// The code block of the design, with its caption and its Copy button.
		expect(app.copyButton("Create the keys of an application")).toBeTruthy();
		const pre = app.find((e) => e.localName === "pre");
		expect(pre.textContent).toBe("fullrag keys create --tenant my-app");
		expect(app.text()).toContain(
			"Then reload this page. If the command is not installed, see how to install it.",
		);
		const link = app.links().find((a) => a.textContent === "how to install it");
		expect(link).toBeTruthy();
		expect(reactProps(link as FakeElement).href).toBe("#/help/command");
		// The note of the tenants list points to the same help, as an ordinary link in the
		// sentence — not the shape of a tenant link, as the design's.
		const note = app.find((e) => reactProps(e).className === "sidebar-note");
		expect(note.textContent).toBe("No tenants yet. Create the first key");
		const noteLink = allElements(note, (e) => e.localName === "a")[0];
		expect(noteLink?.textContent).toBe("Create the first key");
		expect(reactProps(noteLink as FakeElement).href).toBe("#/help");
	});
});

describe("the keys page", () => {
	it("lists the keys in words, as the design's", async () => {
		app = await mount("#/keys", keysHandler);
		expect(app.headings()[0]?.textContent).toBe("API keys");
		expect(app.text()).toContain(
			"For reference only. Keys are created, replaced and revoked with the fullrag command, on the machine that runs Full RAG. A key is never shown here.",
		);
		const command = app.links().find((a) => a.textContent === "fullrag command");
		expect(reactProps(command as FakeElement).href).toBe("#/help/command");
		const text = app.text();
		// The head of the table.
		const cols = allElements(
			app.container,
			(e) => e.localName === "th" && reactProps(e).scope === "col",
		).map((th) => th.textContent);
		expect(cols).toEqual(["Name", "Tenants", "Access", "Origin", "Created (UTC)"]);
		// The names: the keys of the command in mono, the entries of .env in plain text.
		expect(text).toContain("app-help-index");
		expect(text).toContain(".env entry 2");
		const monoNames = allElements(
			app.container,
			(e) => e.localName === "span" && reactProps(e).className === "mono-strong",
		).map((span) => span.textContent);
		expect(monoNames).toContain("app-help-index");
		expect(monoNames).not.toContain(".env entry 1");
		// The access in words, and the rotation in plain language.
		expect(countOf(text, "Search, add, replace, delete")).toBe(3);
		expect(countOf(text, "Search only")).toBe(2);
		expect(text).toContain("Being replaced: the old value still works");
		// The tenants: the ids in mono, one per line, and the key of every tenant in words.
		expect(monoNames).toContain("docs-site");
		expect(monoNames).toContain("support-bot");
		expect(countOf(text, "Every tenant")).toBe(1);
		// The origins, the dates and the count.
		expect(countOf(text, "Command")).toBe(3);
		expect(
			allElements(app.container, (e) => e.localName === "code").map((c) => c.textContent),
		).toEqual([".env", ".env"]);
		expect(countOf(text, "2026-12-29")).toBe(2);
		expect(text).toContain("2026-12-28");
		expect(countOf(text, "Not recorded")).toBe(2);
		expect(text).toContain("5 keys");
	});

	it("counts one key with its noun", async () => {
		app = await mount("#/keys", (r) =>
			r.path === "/keys" ? json({ keys: [KEYS_BODY.keys[0]] }) : undefined,
		);
		expect(app.text()).toContain("1 key");
		expect(app.text()).not.toContain("1 keys");
	});

	it("shows the loading state, then the list", async () => {
		const pending = deferred();
		app = await mount("#/keys", (r) => (r.path === "/keys" ? pending.promise : undefined));
		expect(app.text()).toContain("Loading keys…");
		expect(app.text()).not.toContain("app-help-index");
		pending.answer(json(KEYS_BODY));
		await tick(60);
		expect(app.text()).toContain("app-help-index");
	});

	it("shows the error, and reads again on Try again, telling the frame the count", async () => {
		let reads = 0;
		app = await mount("#/keys", (r) => {
			if (r.path !== "/keys") return undefined;
			reads += 1;
			return reads <= 2
				? json({ error: { code: "boom", message: "The keys could not be read." } }, 500)
				: json(KEYS_BODY);
		});
		expect(app.text()).toContain("The keys could not be read.");
		expect(app.button("Try again")).toBeTruthy();
		await app.click(app.button("Try again"));
		expect(app.text()).toContain("app-help-index");
		expect(app.text()).toContain("5 keys");
		// The frame shows the count the page told it: the frame itself never reads again.
		expect(app.serviceLink("API keys").textContent).toBe("API keys5");
	});

	it("points to the command when there are no keys", async () => {
		app = await mount("#/keys", (r) => (r.path === "/keys" ? json({ keys: [] }) : undefined));
		expect(app.text()).toContain("No keys");
		expect(app.text()).toContain(
			"Create one with fullrag keys create on the machine that runs Full RAG.",
		);
	});

	it("keeps the table a table below 720 px, with the cells named", async () => {
		app = await mount("#/keys", keysHandler, { wide: false });
		// Below 720 px the body rows and cells are blocks, where some browsers drop the implicit
		// table roles: the body carries them explicitly.
		expect(
			allElements(app.container, (e) => e.localName === "tr").map((tr) => reactProps(tr).role),
		).toEqual([undefined, "row", "row", "row", "row", "row"]);
		expect(
			allElements(app.container, (e) => e.localName === "th" && reactProps(e).scope === "row").map(
				(th) => reactProps(th).role,
			),
		).toEqual(["rowheader", "rowheader", "rowheader", "rowheader", "rowheader"]);
		const cells = allElements(app.container, (e) => e.localName === "td").map(
			(td) => reactProps(td).role,
		);
		expect(cells).toHaveLength(20);
		expect(cells.every((role) => role === "cell")).toBe(true);
		// On the card layout the head is out of sight: the bare cells name themselves, and the
		// card of a phone says "Created", where the head of the table says "Created (UTC)".
		const labels = allElements(app.container, (e) => reactProps(e).className === "cell-label").map(
			(label) => label.textContent,
		);
		expect(labels).toHaveLength(20);
		expect(labels.slice(0, 4)).toEqual(["Tenants", "Access", "Origin", "Created"]);
		expect(labels).not.toContain("Created (UTC)");
		// Each value is wrapped, so the card places the label beside it in two columns, and the
		// name is the first thing of the row.
		const values = allElements(app.container, (e) => reactProps(e).className === "cell-value");
		expect(values).toHaveLength(20);
		for (const row of allElements(app.container, (e) => e.localName === "tr")) {
			const children = row.childNodes.filter((node) => node instanceof FakeElement);
			expect(children[0]?.localName).toBe("th");
		}
		// The value of a cell holds what the cell showed before the wrap.
		const tenants = values[0];
		expect(tenants?.textContent).toBe("app-help");
	});
});

describe("the help page", () => {
	it("has the four sections at their own addresses", async () => {
		app = await mount("#/help", keysHandler);
		expect(app.headings()[0]?.textContent).toBe("Help");
		const nav = app.find(
			(e) => e.localName === "nav" && reactProps(e)["aria-label"] === "Help sections",
		);
		const links = allElements(nav, (e) => e.localName === "a");
		expect(
			links.map((a) => [reactProps(a).href, a.textContent, reactProps(a)["aria-current"]]),
		).toEqual([
			["#/help", "Start here", "page"],
			["#/help/command", "The fullrag command", undefined],
			["#/help/application", "From an application", undefined],
			["#/help/errors", "Errors", undefined],
		]);
	});

	it("start here: what a tenant and each kind of key are", async () => {
		app = await mount("#/help", keysHandler);
		const text = app.text();
		expect(text).toContain("What is what");
		expect(text).toContain(
			"The separate knowledge base of one application. Nobody finds the documents of one tenant from another. A tenant is not created on its own: it exists when a key names it.",
		);
		expect(text).toContain(
			"A key that can search and list, and nothing else. Use it where the application only asks questions: if it leaks, nobody can change the documents.",
		);
		expect(text).toContain(
			"A key that can also add, replace and delete documents. Use it only in the part of the application that sends documents.",
		);
		expect(text).toContain("Connect an application");
		const steps = allElements(app.container, (e) => e.localName === "li").map(
			(li) => li.textContent,
		);
		expect(steps).toEqual([
			"Create its keys on the machine that runs Full RAG. The recommended choice makes two: one to search, one to send documents.",
			"Keep them on the server of the application, never in a browser or a mobile app, where anyone can read them.",
			"Send the first document, then search for it. The examples are in From an application.",
		]);
		expect(app.copyButton("On the machine that runs Full RAG")).toBeTruthy();
		expect(app.find((e) => e.localName === "pre").textContent).toBe(
			"fullrag keys create --tenant my-app",
		);
		expect(text).toContain("For a coding agent");
		expect(text).toContain(
			"Give it the address of /llms.txt, the tenant id and a key. That guide has every route, field and limit of this version, and holds no secret.",
		);
	});

	it("the fullrag command: the table of the command, exact", async () => {
		app = await mount("#/help/command", keysHandler);
		const text = app.text();
		expect(text).toContain(
			"Keys are created on the machine that runs Full RAG, with the fullrag command. This panel only shows them. Changes take effect within two seconds, without a restart.",
		);
		expect(app.copyButton("Install it once, in the folder of Full RAG")).toBeTruthy();
		expect(app.find((e) => e.localName === "pre").textContent).toBe("make install-cli");
		expect(text).toContain("Run fullrag alone for a menu, or use the commands:");
		const rows = allElements(
			app.container,
			(e) => e.localName === "span" && reactProps(e).className === "mono-strong",
		).map((span) => span.textContent);
		expect(rows).toEqual([
			"fullrag keys create",
			"fullrag keys list",
			"fullrag keys rotate <name>",
			"fullrag keys rotate <name> --finish",
			"fullrag keys revoke <name>",
			"fullrag tenants list",
			"fullrag update",
		]);
		expect(text).toContain(
			"Asks for the tenant and what the key may do, and copies the new key without showing it.",
		);
		expect(text).toContain("Names, tenants and access. Never a key.");
		expect(text).toContain("Gives the key a new value. The old one works until you finish.");
		expect(text).toContain("Stops the old value, once the application uses the new one.");
		expect(text).toContain("Stops the key at once.");
		expect(text).toContain("Tenants, with their documents and keys.");
		expect(text).toContain(
			"Updates Full RAG to the newest release, after showing what changes and saving a backup.",
		);
		expect(text).toContain("A key was lost");
		expect(text).toContain(
			"A key cannot be shown again: Full RAG keeps only a hash of it. Give it a new value, change it in the application, then finish. The application does not stop.",
		);
		const blocks = allElements(app.container, (e) => e.localName === "pre").map(
			(pre) => pre.textContent,
		);
		expect(blocks).toContain(
			"fullrag keys rotate my-app-search\n# put the new key in the application, then:\nfullrag keys rotate my-app-search --finish",
		);
		expect(text).toContain(
			"If the key leaked, revoke it instead and create another: the application stops until it has the new one.",
		);
	});

	it("from an application: the calls, with the keys of the examples", async () => {
		app = await mount("#/help/application", keysHandler);
		const text = app.text();
		expect(text).toContain("Send a document");
		expect(text).toContain(
			"Use the write key. Send exactly one of content, url or a file. Keep the doc_id of the answer: it is how you replace or delete the document later.",
		);
		expect(text).toContain("Search");
		expect(text).toContain(
			"Use the search key. Each result has the passage, its score and the document it came from. Try questions and the minimum score in the Search test of the tenant.",
		);
		expect(text).toContain("Check a new key");
		expect(text).toContain(
			"This lists the documents of the tenant. An empty list is a good answer: the key works.",
		);
		expect(text).toContain("Every route, field and limit is in /llms.txt.");
		const blocks = allElements(app.container, (e) => e.localName === "pre").map(
			(pre) => pre.textContent,
		);
		expect(blocks).toEqual([
			`curl -s "$FULL_RAG_URL/v1/documents" \\
  -H "x-api-key: $WRITE_KEY" -H "content-type: application/json" \\
  -d '{"tenant_id":"my-app","title":"Fees","content":"A withdrawal abroad costs 5.00."}'`,
			`curl -s "$FULL_RAG_URL/v1/retrieve" \\
  -H "x-api-key: $SEARCH_KEY" -H "content-type: application/json" \\
  -d '{"tenant_id":"my-app","query":"How much is a withdrawal abroad?","top_k":5}'`,
			`curl -s "$FULL_RAG_URL/v1/documents?tenant_id=my-app" -H "x-api-key: $SEARCH_KEY"`,
		]);
		expect(app.copyButton("Add a text")).toBeTruthy();
		expect(app.copyButton("Ask a question")).toBeTruthy();
		expect(app.copyButton("Any key of the tenant")).toBeTruthy();
	});

	it("errors: the codes of the service, with the limits of the running configuration", async () => {
		// The keys answer too, so the link of the menu holds its count and does not mix with the
		// link of the table.
		app = await mount("#/help/errors", (r) => {
			if (r.path === "/limits") return json({ max_upload_mb: 7, rate_limit_per_minute: 42 });
			return keysHandler(r);
		});
		const text = app.text();
		expect(text).toContain("Every error has a code. Look for it in the answer, in error.code.");
		expect(text).toContain("401 unauthorized");
		expect(text).toContain("The key is missing, wrong or was revoked.");
		expect(text).toContain(
			"Check the x-api-key header. Compare the name with API keys. If the key was lost, give it a new value.",
		);
		expect(text).toContain("403 tenant_forbidden");
		expect(text).toContain("The key works, but not for this tenant.");
		expect(text).toContain("Check tenant_id. A key reaches only the tenants it was created with.");
		expect(text).toContain("403 read_only_key");
		expect(text).toContain("A search key tried to change documents.");
		expect(text).toContain("Use the write key of the application for this call.");
		expect(text).toContain("413 payload_too_large");
		expect(text).toContain("The file, page or text is over 7 MB.");
		expect(text).toContain("Split the document, or raise MAX_UPLOAD_MB in .env and run make up.");
		expect(text).toContain("429 rate_limited");
		expect(text).toContain("The key made over 42 requests in a minute.");
		expect(text).toContain(
			"Wait the seconds in the retry-after header. In a script that sends many documents, always wait. The limit is RATE_LIMIT_PER_MINUTE.",
		);
		expect(text).toContain("The limits on this page are the ones this service uses now.");
		// The links of the row of the 401 go to the keys and to the command.
		const toKeys = app.links().find((a) => a.textContent === "API keys");
		expect(reactProps(toKeys as FakeElement).href).toBe("#/keys");
		const toCommand = app.links().find((a) => a.textContent === "give it a new value");
		expect(reactProps(toCommand as FakeElement).href).toBe("#/help/command");
	});

	it("names no number when the limits are not there", async () => {
		app = await mount("#/help/errors", (r) =>
			r.path === "/limits" ? json({ error: { code: "boom", message: "boom" } }, 500) : undefined,
		);
		const text = app.text();
		// The output is there — the table says what each error is — and holds no number.
		expect(text).toContain("The file, page or text is over the upload limit.");
		expect(text).toContain("The key made too many requests in a minute.");
		expect(text).not.toContain("over 7 MB");
		expect(text).not.toContain("over 42 requests");
		// The sentence promises the numbers of the running configuration: without them it is
		// not there.
		expect(text).not.toContain("The limits on this page are the ones this service uses now.");
	});

	it("says the rate limit is off when the service sets it to zero", async () => {
		app = await mount("#/help/errors", (r) => {
			if (r.path === "/limits") return json({ max_upload_mb: 12.5, rate_limit_per_minute: 0 });
			return keysHandler(r);
		});
		const text = app.text();
		// The limit of 0 is no limit: the text says so, and names no "0 requests".
		expect(text).toContain("The rate limit is off in this service.");
		expect(text).not.toContain("over 0 requests");
		// The upload limit may be a fraction, and the text shows it as it is.
		expect(text).toContain("The file, page or text is over 12.5 MB.");
		// The limits were loaded: the sentence below the table is there.
		expect(text).toContain("The limits on this page are the ones this service uses now.");
	});

	it("keeps the terms table a table below 720 px, with the roles of its rows and cells", async () => {
		app = await mount("#/help", keysHandler, { wide: false });
		const body = app.find((e) => e.localName === "tbody");
		const rows = allElements(body, (e) => e.localName === "tr");
		expect(rows).toHaveLength(3); // the three words of the table
		for (const row of rows) {
			const cells = row.childNodes.filter(
				(node): node is FakeElement => node instanceof FakeElement,
			);
			// The row header first, and the explicit roles the documents and the keys tables
			// carry: below 720 px the body is blocks, where some browsers drop the roles.
			expect(cells[0]?.localName).toBe("th");
			expect(reactProps(row).role).toBe("row");
			expect(reactProps(cells[0] as FakeElement).role).toBe("rowheader");
			expect(reactProps(cells[1] as FakeElement).role).toBe("cell");
		}
	});

	it("names every value of the help tables below 720 px, the row header first", async () => {
		app = await mount("#/help/command", keysHandler, { wide: false });
		const body = app.find((e) => e.localName === "tbody");
		const rows = allElements(body, (e) => e.localName === "tr");
		expect(rows).toHaveLength(7); // the seven commands of the table
		for (const row of rows) {
			const cells = row.childNodes.filter(
				(node): node is FakeElement => node instanceof FakeElement,
			);
			// The row header first, then the value under its label — the column's own words.
			expect(cells[0]?.localName).toBe("th");
			// Below 720 px the body rows and cells are blocks, where some browsers drop the
			// implicit table roles: the body carries them explicitly, as the keys table does.
			expect(reactProps(row).role).toBe("row");
			expect(reactProps(cells[0] as FakeElement).role).toBe("rowheader");
			expect(reactProps(cells[1] as FakeElement).role).toBe("cell");
			expect(
				allElements(row, (e) => reactProps(e).className === "cell-label").map(
					(label) => label.textContent,
				),
			).toEqual(["What it does"]);
		}
	});

	it("names the what-happened and the what-to-do of the errors below 720 px", async () => {
		app = await mount("#/help/errors", keysHandler, { wide: false });
		const body = app.find((e) => e.localName === "tbody");
		const rows = allElements(body, (e) => e.localName === "tr");
		expect(rows).toHaveLength(5); // the five errors of the table
		for (const row of rows) {
			const cells = row.childNodes.filter(
				(node): node is FakeElement => node instanceof FakeElement,
			);
			expect(cells[0]?.localName).toBe("th");
			// The explicit roles of the body, as the keys table carries them.
			expect(reactProps(row).role).toBe("row");
			expect(reactProps(cells[0] as FakeElement).role).toBe("rowheader");
			expect(reactProps(cells[1] as FakeElement).role).toBe("cell");
			expect(reactProps(cells[2] as FakeElement).role).toBe("cell");
			expect(
				allElements(row, (e) => reactProps(e).className === "cell-label").map(
					(label) => label.textContent,
				),
			).toEqual(["What happened", "What to do"]);
		}
	});

	it("says the page does not exist for an address of the service that is not one", async () => {
		app = await mount("#/keys", keysHandler);
		for (const hash of ["#/help/foo", "#/keys/x"]) {
			app.window.location.hash = hash;
			await tick(60);
			const text = app.text();
			// The message does not speak of a tenant or a document id: these addresses carry none.
			expect(text, hash).toContain("The page does not exist");
			expect(text, hash).not.toContain("tenant id");
			expect(text, hash).not.toContain("document id");
			// The heading takes the focus of the change of page, like the headings of the pages.
			const heading = app.find((e) => e.localName === "h1");
			expect(heading.textContent, hash).toBe("The page does not exist");
			expect(app.document.activeElement, hash).toBe(heading);
			// And the way out: a link to the help.
			const link = app.links().find((a) => a.textContent === "Help");
			expect(link, hash).toBeTruthy();
			expect(reactProps(link as FakeElement).href, hash).toBe("#/help");
		}
	});

	it("keeps the heading of the invalid-address screen a heading, for the other bad hashes", async () => {
		app = await mount("#/keys", keysHandler);
		app.window.location.hash = "#/x";
		await tick(60);
		const heading = app.find((e) => e.localName === "h1");
		expect(heading.textContent).toBe("The page address is not valid");
		expect(app.document.activeElement).toBe(heading);
	});

	it("links the guide in a new tab, and nothing else does", async () => {
		app = await mount("#/help", keysHandler);
		const blanks = allElements(
			app.container,
			(e) => e.localName === "a" && reactProps(e).target === "_blank",
		);
		expect(blanks.length).toBeGreaterThanOrEqual(1);
		for (const link of blanks) {
			expect(reactProps(link).href).toBe("/llms.txt");
			expect(reactProps(link).rel).toBe("noopener");
		}
		const guide = app.links().find((a) => a.textContent === "/llms.txt");
		expect(guide).toBeTruthy();
		expect(reactProps(guide as FakeElement).href).toBe("/llms.txt");
	});

	it("copies the text, says Copied on the button for two seconds, and tells the readers", async () => {
		const written: string[] = [];
		vi.stubGlobal("navigator", {
			clipboard: {
				writeText: async (text: string) => {
					written.push(text);
				},
			},
		});
		app = await mount("#/help", keysHandler);
		const button = app.copyButton("On the machine that runs Full RAG");
		expect(button.textContent).toBe("Copy");
		await app.click(button);
		expect(written).toEqual(["fullrag keys create --tenant my-app"]);
		// The button itself says the outcome, at its own place; the live region tells the readers.
		expect(button.textContent).toBe("Copied");
		expect(app.notice().textContent).toBe("Copied");
		// Two seconds later the button says "Copy" again.
		await tick(2100);
		expect(button.textContent).toBe("Copy");
	});

	it("copies through the copy command when the clipboard is not there", async () => {
		vi.stubGlobal("navigator", {});
		app = await mount("#/help", keysHandler);
		const commands: string[] = [];
		app.document.execCommand = (command: string) => {
			commands.push(command);
			return true;
		};
		const button = app.copyButton("On the machine that runs Full RAG");
		await app.click(button);
		expect(commands).toEqual(["copy"]);
		expect(button.textContent).toBe("Copied");
		expect(app.notice().textContent).toBe("Copied");
		// The hidden textarea is gone once the copy went through.
		expect(allElements(app.document.body, (e) => e.localName === "textarea")).toHaveLength(0);
	});

	it("selects the text and says so when the clipboard is not there", async () => {
		vi.stubGlobal("navigator", {});
		app = await mount("#/help", keysHandler);
		// The selection pieces of the DOM, so the test can see what was selected.
		let selected: FakeElement | null = null;
		app.document.createRange = () => ({
			selectNodeContents: (node: unknown) => {
				selected = node as FakeElement;
			},
		});
		(app.window as any).getSelection = () => ({
			removeAllRanges: () => {},
			addRange: () => {},
		});
		const pre = app.find((e) => e.localName === "pre");
		const button = app.copyButton("On the machine that runs Full RAG");
		await app.click(button);
		// The way out shows right under the block, not at the top of the page.
		const figure = app.find((e) => reactProps(e).className === "code-block");
		expect(figure.nextSibling?.textContent).toBe(
			"Could not copy the text: it is selected. Copy it with the keyboard.",
		);
		expect(button.textContent).toBe("Copy");
		expect(app.notice().textContent).toBe(
			"Could not copy the text: it is selected. Copy it with the keyboard.",
		);
		expect(selected).toBe(pre);
	});

	it("announces a second successful copy again to the screen readers", async () => {
		vi.stubGlobal("navigator", { clipboard: { writeText: async () => {} } });
		app = await mount("#/help", keysHandler);
		const button = app.copyButton("On the machine that runs Full RAG");
		await app.click(button);
		const region: any = app.notice();
		expect(region.textContent).toBe("Copied");
		// A live region speaks only when its content changes: the same words must arrive in a
		// new node, in the same region.
		const first = region.childNodes[0];
		await app.click(button);
		expect(app.notice()).toBe(region);
		expect(region.textContent).toBe("Copied");
		expect(region.childNodes[0] === first, "the live region did not change").toBe(false);
	});

	it("announces a second failed copy again to the screen readers", async () => {
		vi.stubGlobal("navigator", {});
		app = await mount("#/help", keysHandler);
		const button = app.copyButton("On the machine that runs Full RAG");
		await app.click(button);
		const region: any = app.notice();
		const message = "Could not copy the text: it is selected. Copy it with the keyboard.";
		expect(region.textContent).toBe(message);
		const first = region.childNodes[0];
		await app.click(button);
		expect(region.textContent).toBe(message);
		expect(region.childNodes[0] === first, "the live region did not change").toBe(false);
	});

	it.each([
		["goes through", true],
		["is refused", false],
	])("keeps the focus on the button when the copy command %s", async (_case, accepted) => {
		vi.stubGlobal("navigator", {});
		app = await mount("#/help", keysHandler);
		// What a browser does, and the fake DOM does not: select() focuses the textarea, and
		// removing the focused element drops the focus to the body.
		const doc = app.document;
		const create = doc.createElement;
		doc.createElement = (name: string) => {
			const element = create(name);
			if (name === "textarea") element.select = () => element.focus();
			return element;
		};
		const remove = doc.body.removeChild.bind(doc.body);
		doc.body.removeChild = (child: any) => {
			if (doc.activeElement === child) doc.activeElement = doc.body;
			return remove(child);
		};
		doc.execCommand = () => accepted;
		const button = app.copyButton("On the machine that runs Full RAG");
		button.focus();
		await app.click(button);
		expect(button.textContent).toBe(accepted ? "Copied" : "Copy");
		expect(doc.activeElement === button, "the focus left the Copy button").toBe(true);
	});
});

describe("the focus and the title on a change of page", () => {
	it("moves the focus to the heading of the page that opens, and not on the load", async () => {
		app = await mount("#/t/t-a/documents", (r) =>
			r.path.startsWith("/documents?") ? json({ documents: [], next_cursor: null }) : undefined,
		);
		// The load leaves the focus where it was: the body.
		expect(app.document.activeElement).toBe(app.document.body);
		app.window.location.hash = "#/keys";
		await tick(60);
		const heading = app.find((e) => e.localName === "h1");
		expect(heading.textContent).toBe("API keys");
		expect(reactProps(heading).tabIndex).toBe(-1);
		expect(app.document.activeElement).toBe(heading);
		app.window.location.hash = "#/help/errors";
		await tick(60);
		const helpHeading = app.find((e) => e.localName === "h1");
		expect(helpHeading.textContent).toBe("Help");
		expect(app.document.activeElement).toBe(helpHeading);
	});

	it("does not move the focus when the load opens the first tenant", async () => {
		app = await mount("", (r) =>
			r.path.startsWith("/documents?") ? json({ documents: [], next_cursor: null }) : undefined,
		);
		// The load opened the first tenant: the hash moved, the focus did not.
		expect(app.window.location.hash).toBe("#/t/t-a/documents");
		expect(app.find((e) => e.localName === "h1").textContent).toBe("t-a");
		expect(app.document.activeElement).toBe(app.document.body);
	});

	it("moves the focus when a link leaves the screen of no tenants", async () => {
		// The screen of no tenants is open over an empty hash: the panel opened no tenant, so the
		// hash never moved.
		app = await mount("", (r) => (r.path === "/tenants" ? json({ tenants: [] }) : undefined));
		expect(app.window.location.hash).toBe("");
		expect(app.headings()[0]?.textContent).toBe("No tenants yet");
		expect(app.document.activeElement).toBe(app.document.body);
		// A link of the screen leaves it — "how to install it", to the command's help — and the
		// focus goes to the heading of the page that opens: only the panel opening its first
		// tenant over an empty hash is no change of page.
		app.window.location.hash = "#/help/command";
		await tick(60);
		const heading = app.find((e) => e.localName === "h1");
		expect(heading.textContent).toBe("Help");
		expect(app.document.activeElement).toBe(heading);
	});

	it("lands the focus on the heading of the document when it arrives", async () => {
		const pending = deferred();
		app = await mount("#/t/t-a/documents", (r) => {
			if (r.path.includes("/chunks")) return pending.promise;
			if (r.path.startsWith("/documents?"))
				return json({ documents: [docRow()], next_cursor: null });
			return undefined;
		});
		app.window.location.hash = `#/t/t-a/d/${DOC}`;
		await tick(30);
		// The document is not read yet: the page has no heading, and the focus is still on the
		// body — the heading takes the focus when it arrives.
		expect(app.text()).toContain("Loading the document…");
		expect(app.document.activeElement).toBe(app.document.body);
		pending.answer(
			json({ document: { ...docRow(), revision: "r1" }, chunks: [], next_from: null }),
		);
		await tick(60);
		const heading = app.find((e) => e.localName === "h1");
		expect(heading.textContent).toBe("Title");
		expect(reactProps(heading).tabIndex).toBe(-1);
		expect(app.document.activeElement).toBe(heading);
	});

	it("ends the focus request on the heading of the document that failed to load", async () => {
		const failing = deferred();
		app = await mount("#/t/t-a/documents", (r) => {
			if (r.path.includes("/chunks")) return failing.promise;
			if (r.path.startsWith("/documents?"))
				return json({ documents: [docRow()], next_cursor: null });
			return undefined;
		});
		app.window.location.hash = `#/t/t-a/d/${DOC}`;
		await tick(30);
		// The document is not read yet: the page has no heading, the focus is on the body, and
		// the request of the change of page waits for it.
		expect(app.text()).toContain("Loading the document…");
		expect(app.document.activeElement).toBe(app.document.body);
		failing.answer(json({ error: { code: "boom", message: "The document was not found." } }, 404));
		await tick(60);
		// The request ended there: the error state has a focusable heading, and it takes the
		// request. The error still says what happened, with the way out.
		const heading = app.find((e) => e.localName === "h1");
		expect(heading.textContent).toBe("The document could not be read");
		expect(reactProps(heading).tabIndex).toBe(-1);
		expect(app.document.activeElement).toBe(heading);
		expect(app.text()).toContain("The document was not found.");
		expect(app.links().some((a) => a.textContent === "Back to t-a")).toBe(true);
	});

	it("names the page in the title of the tab", async () => {
		app = await mount("#/keys", keysHandler);
		expect(app.document.title).toBe("API keys - Full RAG admin");
		app.window.location.hash = "#/help/command";
		await tick(60);
		expect(app.document.title).toBe("Help: the fullrag command - Full RAG admin");
		app.window.location.hash = "#/t/t-a/documents";
		await tick(60);
		expect(app.document.title).toBe("t-a - Full RAG admin");
	});
});
