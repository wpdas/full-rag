// biome-ignore-all lint/suspicious/noExplicitAny: modules loaded at run time have no types here

/**
 * The fixes of the panel's pages, each on the real App over the minimal DOM of the helper: the
 * focus after the delete dialog, the file the field no longer shows, the replace that names its
 * document, the first page deduplicated, the delete answered after the page was left, the dialog
 * the browser closes while it works, the sign out that failed, the send in flight, the single add
 * that gets no answer, the search that clears, the queue that stops, the table that stays a table
 * below 720 px, and the menu that closes on a narrow screen.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import {
	allElements,
	type FakeElement,
	installFakeDom,
	reactProps,
	tick,
} from "../helpers/fake-dom.js";

const load = (path: string): Promise<any> => import(path);
const DOC = "11111111-1111-4111-8111-111111111111";
const URLS = "http://a.test/1\nhttp://a.test/2\nhttp://a.test/3";

const row = (over: Record<string, unknown> = {}) => ({
	doc_id: DOC,
	tenant_id: "t-a",
	title: "Title",
	source: "src",
	chunk_count: 1,
	created_at: "2026-01-01T00:00:00.000Z",
	updated_at: "2026-01-01T00:00:00.000Z",
	...over,
});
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
	const byId = (id: string) => find((e) => reactProps(e).id === id);
	const inTenantsNav = (element: FakeElement): boolean => {
		let node: any = element;
		while (node !== null && node !== undefined) {
			if (node.localName === "nav" && reactProps(node).className === "tenants") return true;
			node = node.parentNode;
		}
		return false;
	};
	return {
		window,
		document,
		container,
		calls,
		find,
		byId,
		root,
		fire,
		text: (): string => container.textContent,
		button: (label: string) => find((e) => e.localName === "button" && e.textContent === label),
		click: (element: FakeElement) => fire(element, "onClick"),
		change: (element: FakeElement, value: string) =>
			fire(element, "onChange", { target: { value } }),
		choose: (name: string) =>
			fire(
				find((e) => reactProps(e).type === "file"),
				"onChange",
				{
					target: { files: [new File(["x"], name)] },
				},
			),
		radio: (value: string) =>
			fire(
				find((e) => reactProps(e).type === "radio" && reactProps(e).value === value),
				"onChange",
				{ target: { value } },
			),
		element: (type: string) => find((e) => reactProps(e).type === type),
		submit: () =>
			fire(
				find((e) => e.localName === "form" && reactProps(e).className !== "open-tenant"),
				"onSubmit",
			),
		cancel: (dialog: FakeElement) => fire(dialog, "onCancel"),
		tenantLink: () => find((e) => e.localName === "a" && inTenantsNav(e)),
		openTenantForm: () =>
			find((e) => e.localName === "form" && reactProps(e).className === "open-tenant"),
	};
}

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
const posts = () => app.calls.filter((c) => c.method === "POST" && c.path === "/documents");
const searches = () => app.calls.filter((c) => c.path === "/search");
const tenantReads = () => app.calls.filter((c) => c.path === "/tenants").length;

describe("the focus after the delete dialog", () => {
	const documentsWithOneRow = (r: Req) => {
		if (r.method === "DELETE") return json({ doc_id: DOC, deleted: true });
		if (r.path.startsWith("/documents?")) return json({ documents: [row()], next_cursor: null });
		return undefined;
	};

	it("returns to the Delete button of the row after Esc and after Keep it", async () => {
		app = await mount("#/t/t-a/documents", documentsWithOneRow);
		const rowButton = app.button("Delete");
		await app.click(rowButton);
		expect(app.document.activeElement.textContent).toBe("Keep it");
		await app.cancel(app.find((e) => e.localName === "dialog"));
		expect(app.document.activeElement).toBe(rowButton);
		await app.click(rowButton);
		await app.click(app.button("Keep it"));
		expect(app.document.activeElement).toBe(rowButton);
	});

	it("lands on the heading of the page after a delete", async () => {
		app = await mount("#/t/t-a/documents", documentsWithOneRow);
		const heading = app.find((e) => e.localName === "h1");
		await app.click(app.button("Delete"));
		await app.click(app.button("Delete document"));
		await tick(60);
		expect(app.document.activeElement).toBe(heading);
	});

	it("lands on the heading of the list after a delete from the document page", async () => {
		app = await mount(`#/t/t-a/d/${DOC}`, (r) => {
			if (r.method === "DELETE") return json({ doc_id: DOC, deleted: true });
			if (r.path.includes("/chunks")) {
				return json({
					document: { ...row(), revision: "r1" },
					chunks: [{ chunk_index: 0, text: "c" }],
					next_from: null,
				});
			}
			if (r.path.startsWith("/documents?")) return json({ documents: [row()], next_cursor: null });
			return undefined;
		});
		await app.click(app.button("Delete"));
		await app.click(app.button("Delete document"));
		await tick(80);
		expect(app.window.location.hash).toBe("#/t/t-a/documents");
		const heading = app.find((e) => e.localName === "h1");
		expect(heading.textContent).toBe("t-a");
		expect(app.document.activeElement).toBe(heading);
	});
});

describe("the file the field no longer shows", () => {
	it("sends the file while the field shows it", async () => {
		app = await mount("#/t/t-a/add", (r) => (r.method === "POST" ? json(row(), 201) : undefined));
		await app.radio("file");
		await app.choose("chosen.txt");
		await app.submit();
		await tick(60);
		const sent = app.calls.find((c) => c.method === "POST");
		expect(sent?.body).toBeInstanceOf(FormData);
		// The field holds the file chosen: not a field that is absent or holds something else.
		const file = (sent?.body as FormData | undefined)?.get("file");
		expect(file).toBeInstanceOf(File);
		expect((file as File).name).toBe("chosen.txt");
	});

	it("sends nothing after the kind moved away and back", async () => {
		app = await mount("#/t/t-a/add", (r) => (r.method === "POST" ? json(row(), 201) : undefined));
		await app.radio("file");
		await app.choose("old-choice.txt");
		await app.radio("text");
		await app.radio("file");
		await app.submit();
		await tick(60);
		expect(app.calls.filter((c) => c.method === "POST")).toHaveLength(0);
		expect(app.text()).toContain("Choose a file.");
	});
});

describe("the replace page names its document", () => {
	it("keeps the button off until the document is read, then shows title and doc_id", async () => {
		const pending = deferred();
		app = await mount(`#/t/t-a/d/${DOC}/replace`, (r) =>
			r.path.includes("/chunks") ? pending.promise : undefined,
		);
		expect(app.text()).toContain("Loading the document…");
		expect(reactProps(app.button("Replace document")).disabled).toBe(true);
		pending.answer(
			json({
				document: { ...row({ title: "Replace soon" }), revision: "r1" },
				chunks: [],
				next_from: null,
			}),
		);
		await tick(60);
		expect(reactProps(app.button("Replace document")).disabled).toBe(false);
		expect(app.text()).toContain("Replace soon");
		expect(app.text()).toContain(DOC);
	});

	it("shows the error and no form for a document that does not exist", async () => {
		app = await mount(`#/t/t-a/d/${DOC}/replace`, (r) =>
			r.path.includes("/chunks")
				? json({ error: { code: "document_not_found", message: "No such document." } }, 404)
				: undefined,
		);
		expect(app.text()).toContain("No such document.");
		expect(
			allElements(
				app.container,
				(e) => e.localName === "form" && reactProps(e).className === "add-form",
			),
		).toHaveLength(0);
	});
});

describe("the first page of the list", () => {
	it("shows a document repeated inside the one page once, the newest", async () => {
		app = await mount("#/t/t-a/documents", (r) => {
			if (r.path.startsWith("/documents?")) {
				return json({
					documents: [
						row({ title: "older title", updated_at: "2026-01-01T00:00:00.000Z" }),
						row({ title: "newer title", updated_at: "2026-01-03T00:00:00.000Z" }),
					],
					next_cursor: null,
				});
			}
			return undefined;
		});
		expect(app.text()).toContain("newer title");
		expect(app.text()).not.toContain("older title");
		expect(app.text()).toContain("1 document shown");
	});
});

describe("the documents table", () => {
	it("carries its roles explicitly, and labels the count and the date", async () => {
		app = await mount("#/t/t-a/documents", (r) => {
			if (r.path.startsWith("/documents?")) return json({ documents: [row()], next_cursor: null });
			return undefined;
		});
		// Below 720 px each row and cell of the body is a block, where some browsers drop the
		// implicit table roles: the body carries them explicitly. The head keeps its display, so
		// the implicit roles are enough for it — the first row is the head's one.
		expect(
			allElements(app.container, (e) => e.localName === "tr").map((tr) => reactProps(tr).role),
		).toEqual([undefined, "row"]);
		expect(
			allElements(app.container, (e) => e.localName === "th" && reactProps(e).scope === "row").map(
				(th) => reactProps(th).role,
			),
		).toEqual(["rowheader"]);
		expect(
			allElements(app.container, (e) => e.localName === "td").map((td) => reactProps(td).role),
		).toEqual(["cell", "cell", "cell"]);
		// On the block layout the head is out of sight: the bare cells name themselves.
		expect(
			allElements(app.container, (e) => reactProps(e).className === "cell-label").map(
				(label) => label.textContent,
			),
		).toEqual(["Chunks", "Updated (UTC)"]);
	});
});

describe("the delete in flight", () => {
	const documentPage = (r: Req, pending: { promise: Promise<Response> }) => {
		if (r.method === "DELETE") return pending.promise;
		if (r.path.includes("/chunks")) {
			return json({
				document: { ...row(), revision: "r1" },
				chunks: [{ chunk_index: 0, text: "c" }],
				next_from: null,
			});
		}
		return undefined;
	};

	it("does nothing on Esc while the delete is in flight", async () => {
		const pending = deferred();
		app = await mount(`#/t/t-a/d/${DOC}`, (r) => documentPage(r, pending));
		await app.click(app.button("Delete"));
		await app.click(app.button("Delete document"));
		await app.cancel(app.find((e) => e.localName === "dialog"));
		expect(app.find((e) => e.localName === "dialog")).toBeTruthy();
		expect(app.text()).toContain("Delete this document?");
		pending.answer(json({ doc_id: DOC, deleted: true }));
		await tick(80);
		expect(app.window.location.hash).toBe("#/t/t-a/documents");
	});

	it("tells the count again, and navigates nowhere, when the answer arrives after the page was left", async () => {
		const pending = deferred();
		app = await mount(`#/t/t-a/d/${DOC}`, (r) => documentPage(r, pending));
		await app.click(app.button("Delete"));
		await app.click(app.button("Delete document"));
		app.window.location.hash = "#/t/t-b/add";
		await tick(50);
		pending.answer(json({ doc_id: DOC, deleted: true }));
		await tick(60);
		expect(app.window.location.hash).toBe("#/t/t-b/add");
		expect(tenantReads()).toBe(2);
	});

	it("navigates nowhere when the answer arrives after Back and Forward to the same page", async () => {
		const pending = deferred();
		app = await mount(`#/t/t-a/d/${DOC}`, (r) => documentPage(r, pending));
		await app.click(app.button("Delete"));
		await app.click(app.button("Delete document"));
		app.window.location.hash = "#/t/t-a/documents"; // Back to the list
		await tick(50);
		app.window.location.hash = `#/t/t-a/d/${DOC}`; // Forward to the same document
		await tick(50);
		pending.answer(json({ doc_id: DOC, deleted: true }));
		await tick(60);
		// The hash is the one the delete was opened from, yet the page that was left must not
		// navigate: the operator reads the document page again, and only the count is told.
		expect(app.window.location.hash).toBe(`#/t/t-a/d/${DOC}`);
		expect(tenantReads()).toBe(2);
	});
});

describe("the dialog the browser closes while it works", () => {
	const oneRow = (r: Req) => {
		if (r.path.startsWith("/documents?")) return json({ documents: [row()], next_cursor: null });
		return undefined;
	};

	it("is shown again when the browser closes it while the delete is in flight", async () => {
		const pending = deferred();
		app = await mount("#/t/t-a/documents", (r) =>
			r.method === "DELETE" ? pending.promise : oneRow(r),
		);
		await app.click(app.button("Delete"));
		await app.click(app.button("Delete document"));
		// Chrome blocks only one Esc per user activation: a second one closes the dialog for
		// real, with no cancel to stop it.
		const dialog = app.find((e) => e.localName === "dialog");
		dialog.open = false;
		await app.fire(dialog, "onClose");
		expect(dialog.open).toBe(true);
		// The delete fails after the dialog was closed: the error is in the open dialog.
		pending.answer(json({ error: { code: "x", message: "boom" } }, 500));
		await tick(60);
		expect(app.text()).toContain("boom");
		expect(app.find((e) => e.localName === "dialog")).toBeTruthy();
	});

	it("is closed through React, with the focus back, when it is gone and nothing is in flight", async () => {
		app = await mount("#/t/t-a/documents", oneRow);
		const opener = app.button("Delete");
		await app.click(opener);
		const dialog = app.find((e) => e.localName === "dialog");
		dialog.open = false;
		await app.fire(dialog, "onClose");
		expect(allElements(app.container, (e) => e.localName === "dialog")).toHaveLength(0);
		expect(app.document.activeElement).toBe(opener);
	});
});

describe("the sign out", () => {
	it("stays in the frame and says it failed on any other error", async () => {
		let answers = 0;
		app = await mount("#/t/t-a/documents", (r) => {
			if (r.method === "DELETE" && r.path === "/session") {
				answers += 1;
				return answers === 1
					? json({ error: { code: "x", message: "boom" } }, 500)
					: new Response(null, { status: 204 });
			}
			return undefined;
		});
		await app.click(app.button("Sign out"));
		await tick(60);
		expect(app.text()).toContain("You are still signed in. Sign out failed, try again.");
		// Still in the frame: the button is back, ready to try again.
		expect(reactProps(app.button("Sign out")).disabled).toBe(false);
		await app.click(app.button("Sign out"));
		await tick(60);
		expect(app.text()).toContain("Admin key");
		expect(
			allElements(app.container, (e) => e.localName === "button" && e.textContent === "Sign out"),
		).toHaveLength(0);
	});

	it("goes to the login on a 401, the session already gone", async () => {
		app = await mount("#/t/t-a/documents", (r) =>
			r.method === "DELETE" && r.path === "/session"
				? json({ error: { code: "unauthorized", message: "no" } }, 401)
				: undefined,
		);
		await app.click(app.button("Sign out"));
		await tick(60);
		expect(app.text()).toContain("Admin key");
	});
});

describe("the send in flight", () => {
	it("disables every field, and the Cancel of a single document", async () => {
		const pending = deferred();
		app = await mount("#/t/t-a/add", (r) => (r.method === "POST" ? pending.promise : undefined));
		await app.radio("file");
		await app.choose("chosen.txt");
		await app.submit();
		await tick();
		expect(reactProps(app.element("radio")).disabled).toBe(true);
		expect(reactProps(app.element("file")).disabled).toBe(true);
		expect(reactProps(app.byId("add-title")).disabled).toBe(true);
		expect(reactProps(app.byId("add-source")).disabled).toBe(true);
		// A single document: the service finishes the work anyway, so the Cancel is off too.
		expect(reactProps(app.button("Cancel")).disabled).toBe(true);
		expect(reactProps(app.button("Sending…")).disabled).toBe(true);
		pending.answer(json(row(), 201));
		await tick(60);
	});

	it("stops a queue after the request under way, and keeps the failed and the unsent", async () => {
		const pending = deferred();
		app = await mount("#/t/t-a/add", (r) => (r.method === "POST" ? pending.promise : undefined));
		await app.change(app.byId("add-urls"), URLS);
		await app.submit();
		await tick();
		await app.click(app.button("Stop after this one"));
		pending.answer(json(row(), 201));
		await tick(60);
		// The request under way finished; no next one started.
		expect(posts()).toHaveLength(1);
		expect(app.text()).toContain("http://a.test/1 — added");
		// The unsent URLs stay in the field, in the order they were queued in.
		expect(reactProps(app.byId("add-urls")).value).toBe("http://a.test/2\nhttp://a.test/3");
		expect(tenantReads()).toBe(2);
	});

	it("stops the queue at once on a 401", async () => {
		app = await mount("#/t/t-a/add", (r) => {
			if (r.method !== "POST") return undefined;
			return r.body.url.endsWith("2")
				? json({ error: { code: "unauthorized", message: "no" } }, 401)
				: json(row(), 201);
		});
		await app.change(app.byId("add-urls"), URLS);
		await app.submit();
		await tick(80);
		expect(posts().map((c) => c.body.url)).toEqual(["http://a.test/1", "http://a.test/2"]);
	});
});

describe("a single add that gets no answer", () => {
	it("says it may have been added, and reads the count again", async () => {
		app = await mount("#/t/t-a/add", (r) =>
			r.method === "POST" ? json({ error: { code: "x", message: "boom" } }, 504) : undefined,
		);
		await app.change(app.byId("add-urls"), "http://a.test/1");
		await app.submit();
		await tick(60);
		// The document may exist for all the operator knows: the message says to check, as the
		// queue of several URLs says, and the count of the tenant is read again.
		expect(app.text()).toContain("it may have been added");
		expect(tenantReads()).toBe(2);
	});

	it("keeps the error's own message on a replace, and reads no count", async () => {
		app = await mount(`#/t/t-a/d/${DOC}/replace`, (r) => {
			if (r.method === "PUT") return json({ error: { code: "x", message: "boom" } }, 504);
			if (r.path.includes("/chunks"))
				return json({ document: { ...row(), revision: "r1" }, chunks: [], next_from: null });
			return undefined;
		});
		await app.change(app.byId("add-urls"), "http://a.test/1");
		await app.submit();
		await tick(60);
		// Overwriting changes no count: the replace keeps the error's own message.
		expect(app.text()).toContain("boom");
		expect(app.text()).not.toContain("it may have been added");
		expect(tenantReads()).toBe(1);
	});
});

describe("leaving the page mid-request", () => {
	it("never cancels the write under way, and its late answer changes nothing", async () => {
		const pending = deferred();
		app = await mount("#/t/t-a/add", (r) => (r.method === "POST" ? pending.promise : undefined));
		await app.change(app.byId("add-urls"), "http://a.test/1");
		await app.submit();
		app.window.location.hash = "#/t/t-a/search";
		await tick(50);
		// A write carries no abort signal at all: it can never be cancelled.
		expect(posts()[0]?.signal).toBeUndefined();
		pending.answer(json(row(), 201));
		await tick(60);
		expect(app.window.location.hash).toBe("#/t/t-a/search");
		expect(app.text()).not.toContain("added");
	});

	it("still cancels the read under way", async () => {
		const pending = deferred();
		app = await mount("#/t/t-a/search", (r) => {
			if (r.path === "/search") return pending.promise;
			if (r.path.startsWith("/documents?")) return json({ documents: [], next_cursor: null });
			return undefined;
		});
		await app.change(app.byId("search-query"), "q");
		await app.submit();
		app.window.location.hash = "#/t/t-a/documents";
		await tick(50);
		expect(searches()[0]?.signal?.aborted).toBe(true);
		pending.answer(json({ results: [] }));
		await tick(50);
	});
});

describe("the search that starts", () => {
	const passage = (text: string) => ({
		score: 0.9,
		text,
		title: "T",
		source: "s",
		doc_id: DOC,
		chunk_index: 0,
	});

	it("clears the old results when a new search starts", async () => {
		const pending = deferred();
		let round = 0;
		app = await mount("#/t/t-a/search", (r) => {
			if (r.path !== "/search") return undefined;
			round += 1;
			return round === 1 ? json({ results: [passage("the old answer")] }) : pending.promise;
		});
		await app.change(app.byId("search-query"), "first question");
		await app.submit();
		await tick(60);
		expect(app.text()).toContain("the old answer");
		await app.change(app.byId("search-query"), "second question");
		await app.submit();
		expect(app.text()).not.toContain("the old answer");
		pending.answer(json({ results: [passage("the new answer")] }));
		await tick(60);
		expect(app.text()).toContain("the new answer");
	});
});

describe("the top_k field", () => {
	it("reads an empty field as the default five, not the minimum", async () => {
		app = await mount("#/t/t-a/search", (r) =>
			r.path === "/search" ? json({ results: [] }) : undefined,
		);
		await app.change(app.byId("search-query"), "q");
		await app.change(app.byId("search-top-k"), "");
		await app.submit();
		expect(searches()[0]?.body).toMatchObject({ top_k: 5 });
	});

	it("sends the number typed, clamped to the limits of the API", async () => {
		app = await mount("#/t/t-a/search", (r) =>
			r.path === "/search" ? json({ results: [] }) : undefined,
		);
		await app.change(app.byId("search-query"), "q");
		await app.change(app.byId("search-top-k"), "3");
		await app.submit();
		expect(searches()[0]?.body).toMatchObject({ top_k: 3 });
		await app.change(app.byId("search-top-k"), "0");
		await app.submit();
		expect(searches().at(-1)?.body).toMatchObject({ top_k: 1 });
	});
});

describe("the tenants menu below 720 px", () => {
	it("closes after a tenant is chosen or opened", async () => {
		app = await mount(
			"#/t/t-a/documents",
			(r) => {
				if (r.path.startsWith("/documents?")) return json({ documents: [], next_cursor: null });
				return undefined;
			},
			{ wide: false },
		);
		const menu = app.find(
			(e) => e.localName === "details" && reactProps(e).className === "tenants-menu",
		);
		// The operator opens the menu; the summary toggles it natively, so the test opens it.
		menu.open = true;
		expect(menu.open).toBe(true);
		await app.click(app.tenantLink());
		expect(menu.open).toBe(false);
		// Opening another tenant closes it too.
		menu.open = true;
		await app.change(
			app.find((e) => reactProps(e).id === "open-tenant"),
			"t-b",
		);
		await app.fire(app.openTenantForm(), "onSubmit");
		await tick(50);
		expect(menu.open).toBe(false);
		expect(app.window.location.hash).toBe("#/t/t-b/documents");
	});
});
