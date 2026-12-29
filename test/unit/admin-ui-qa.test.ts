// biome-ignore-all lint/suspicious/noExplicitAny: modules loaded at run time have no types here

/**
 * Behavior of the panel's pages: the real App on a minimal DOM, with fetch answered by the test.
 * The React modules are loaded by a path held in a variable, so the server's tsconfig (no DOM, no
 * JSX) does not type-check them.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { createApiClient } from "../../admin/src/lib/api.js";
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

async function mount(hash: string, handle: Handler) {
	const { window, document } = installFakeDom(hash);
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
	return {
		window,
		document,
		container,
		calls,
		find,
		byId,
		root,
		text: (): string => container.textContent,
		button: (label: string) => find((e) => e.localName === "button" && e.textContent === label),
		click: (element: FakeElement) => fire(element, "onClick"),
		change: (element: FakeElement, value: string) =>
			fire(element, "onChange", { target: { value } }),
		choose: (name: string) =>
			fire(element("file"), "onChange", { target: { files: [new File(["x"], name)] } }),
		radio: (value: string) =>
			fire(
				find((e) => reactProps(e).type === "radio" && reactProps(e).value === value),
				"onChange",
				{ target: { value } },
			),
		submit: () =>
			fire(
				find((e) => e.localName === "form" && reactProps(e).className !== "open-tenant"),
				"onSubmit",
			),
		cancel: (dialog: FakeElement) => fire(dialog, "onCancel"),
	};
	function element(type: string): FakeElement {
		return find((e) => reactProps(e).type === type);
	}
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
const tenantReads = () => app.calls.filter((c) => c.path === "/tenants").length;

describe("a body that is not JSON", () => {
	it("is bad_response on every call that reads one", async () => {
		app = await mount("#/t/t-a/add", () => undefined);
		vi.stubGlobal("fetch", async () => new Response("<html>", { status: 200 }));
		const api = createApiClient();
		const input = { kind: "text" as const, text: "x" };
		for (const call of [
			api.listTenants(),
			api.listDocuments("t-a"),
			api.listChunks("t-a", DOC, { from: 0, limit: 20 }),
			api.createDocument("t-a", input),
			api.replaceDocument("t-a", DOC, input),
			api.search("t-a", { query: "q", topK: 5, scoreThreshold: -1 }),
		]) {
			await expect(call).rejects.toMatchObject({ code: "bad_response" });
		}
	});
});

describe("several URLs", () => {
	it("go one at a time, a 429 in the middle does not stop them and only it stays", async () => {
		let inFlight = 0;
		let most = 0;
		app = await mount("#/t/t-a/add", async (r) => {
			if (r.method !== "POST") return;
			most = Math.max(most, ++inFlight);
			await tick(5);
			inFlight--;
			if (r.body.url.endsWith("2")) {
				return json({ error: { code: "x", message: "Too many requests." } }, 429);
			}
			return json(row(), 201);
		});
		await app.change(app.byId("add-urls"), URLS);
		await app.submit();
		await tick(80);
		expect(most).toBe(1);
		expect(posts()).toHaveLength(3);
		expect(reactProps(app.byId("add-urls")).value).toBe("http://a.test/2");
		expect(app.text()).toContain("Too many requests.");
		expect(tenantReads()).toBe(2);
	});

	it("send nothing twice while the button is off", async () => {
		const pending = deferred();
		app = await mount("#/t/t-a/add", (r) => (r.method === "POST" ? pending.promise : undefined));
		await app.change(app.byId("add-urls"), "http://a.test/1");
		await app.submit();
		await app.submit();
		expect(reactProps(app.button("Sending…")).disabled).toBe(true);
		expect(posts()).toHaveLength(1);
		pending.answer(json(row(), 201));
		await tick();
	});

	it("stop at a 401: no URL is sent after the session ended", async () => {
		app = await mount("#/t/t-a/add", (r) => {
			if (r.method !== "POST") return;
			return r.body.url.endsWith("1")
				? json(row(), 201)
				: json({ error: { code: "unauthorized", message: "no" } }, 401);
		});
		await app.change(app.byId("add-urls"), URLS);
		await app.submit();
		await tick(80);
		expect(posts().map((c) => c.body.url)).toEqual(["http://a.test/1", "http://a.test/2"]);
	});

	it("leave the current request running when the page is left, and start no other", async () => {
		const pending = deferred();
		app = await mount("#/t/t-a/add", (r) => (r.method === "POST" ? pending.promise : undefined));
		await app.change(app.byId("add-urls"), URLS);
		await app.submit();
		app.window.location.hash = "#/t/t-b/add";
		await tick();
		// The expectation moved with the fix: a write carries no abort signal at all, so the
		// request under way can never be cancelled — it settles on its own, and the queue stops.
		expect(posts()[0]?.signal, "the write under way was given a signal to cancel").toBeUndefined();
		pending.answer(json(row(), 201));
		await tick(60);
		expect(posts()).toHaveLength(1);
		expect(app.text()).not.toContain("added");
	});

	it("tell the count again for what was added before the page was left", async () => {
		const pending = deferred();
		app = await mount("#/t/t-a/add", (r) => (r.method === "POST" ? pending.promise : undefined));
		await app.change(app.byId("add-urls"), URLS);
		await app.submit();
		app.window.location.hash = "#/t/t-a/search";
		await tick();
		pending.answer(json(row(), 201));
		await tick(60);
		expect(tenantReads()).toBe(2);
	});
});

describe("replace and delete", () => {
	it("do not send a file that the field no longer shows", async () => {
		// The replace page reads the document it overwrites before showing the form, so the test
		// answers that read too; the point of the test is unchanged: no file is sent unseen.
		app = await mount(`#/t/t-a/d/${DOC}/replace`, (r) => {
			if (r.method === "PUT") return json(row());
			if (r.path.includes("/chunks")) {
				return json({
					document: { ...row(), revision: "r1" },
					chunks: [],
					next_from: null,
				});
			}
			return undefined;
		});
		await app.radio("file");
		await app.choose("old-choice.txt");
		await app.radio("text");
		await app.radio("file");
		await app.submit();
		expect(app.calls.filter((c) => c.method === "PUT")).toHaveLength(0);
	});

	it("ignore a delete answered after the page was left", async () => {
		const pending = deferred();
		app = await mount(`#/t/t-a/d/${DOC}`, (r) => {
			if (r.method === "DELETE") return pending.promise;
			if (r.path.includes("/chunks")) {
				return json({
					document: { ...row(), revision: "r1" },
					chunks: [{ chunk_index: 0, text: "c" }],
					next_from: null,
				});
			}
			return undefined;
		});
		await app.click(app.button("Delete"));
		await app.click(app.button("Delete document"));
		app.window.location.hash = "#/t/t-b/add";
		await tick(50);
		pending.answer(json({ doc_id: DOC, deleted: true }));
		await tick(50);
		expect(app.window.location.hash).toBe("#/t/t-b/add");
	});

	it("confirm in a modal with the focus on Keep it, and delete what it shows", async () => {
		const title = "<img src=x onerror=alert(1)>";
		app = await mount("#/t/t%2Da/documents", (r) => {
			if (r.method === "DELETE") return json({ doc_id: DOC, deleted: true });
			if (r.path.startsWith("/documents?")) {
				return json({
					documents: [row({ title, source: "javascript:alert(1)" })],
					next_cursor: null,
				});
			}
			return undefined;
		});
		await app.click(app.button("Delete"));
		const dialog = app.find((e) => e.localName === "dialog");
		expect(dialog.open).toBe(true);
		expect(app.document.activeElement.textContent).toBe("Keep it");
		await app.cancel(dialog);
		expect(allElements(app.container, (e) => e.localName === "dialog")).toHaveLength(0);
		expect(app.text()).toContain(title);
		expect(
			allElements(
				app.container,
				(e) => e.localName === "img" || (e.getAttribute("href") ?? "").startsWith("javascript"),
			),
		).toHaveLength(0);
		await app.click(app.button("Delete"));
		await app.click(app.button("Delete document"));
		await tick(40);
		expect(app.calls.find((c) => c.method === "DELETE")?.path).toBe(
			`/documents/${DOC}?tenant_id=t-a`,
		);
		expect(tenantReads()).toBe(2);
		expect(app.calls.filter((c) => c.path.startsWith("/documents?"))).toHaveLength(2);
		expect(app.document.title).toBe("t-a - Full RAG admin");
	});
});

describe("pages", () => {
	it("restart the chunks on a new revision and offer Reload on a short page", async () => {
		let revision = "r1";
		app = await mount(`#/t/t-a/d/${DOC}`, (r) => {
			if (!r.path.includes("/chunks")) return;
			const from = Number(new URL(r.path, "http://x").searchParams.get("from"));
			return json({
				document: { ...row({ chunk_count: 60 }), revision },
				chunks: Array.from({ length: from === 0 ? 20 : 3 }, (_, i) => ({
					chunk_index: from + i,
					text: `${revision}-${from + i};`,
				})),
				next_from: from + 20 < 60 ? from + 20 : null,
			});
		});
		revision = "r2";
		await app.click(app.button("Load more chunks"));
		await tick(60);
		expect(app.text()).toContain("r2-0;");
		expect(app.text()).not.toContain("r1-");
		await app.click(app.button("Load more chunks"));
		expect(app.text()).toContain("This document is being updated");
		expect(app.button("Reload")).toBeTruthy();
	});

	it("search with no cut and move the threshold without a request", async () => {
		app = await mount("#/t/t-a/search", (r) =>
			r.path === "/search"
				? json({
						results: [0.9, 0.5, 0.2].map((score, i) => ({
							score,
							text: `<b>${i}`,
							title: "T",
							source: "s",
							doc_id: DOC,
							chunk_index: i,
						})),
					})
				: undefined,
		);
		await app.change(app.byId("search-query"), "q");
		await app.submit();
		expect(app.calls.find((c) => c.path === "/search")?.body).toEqual({
			tenant_id: "t-a",
			query: "q",
			top_k: 5,
			score_threshold: -1,
		});
		expect(app.text()).toContain("2 of 3 passages");
		const requests = app.calls.length;
		await app.change(app.byId("search-threshold"), "0.51");
		expect(app.text()).toContain("1 of 3 passages");
		expect(app.text()).toContain("0.900");
		expect(app.calls).toHaveLength(requests);
	});

	it("ignore a list answered after its tenant was left", async () => {
		const pending = deferred();
		app = await mount("#/t/t-a/documents", (r) => {
			if (r.path.startsWith("/documents?tenant_id=t-a")) return pending.promise;
			if (r.path.startsWith("/documents?")) return json({ documents: [], next_cursor: null });
			return undefined;
		});
		app.window.location.hash = "#/t/t-b/documents";
		await tick(50);
		pending.answer(json({ documents: [row({ title: "SECRET-A" })], next_cursor: null }));
		await tick(50);
		expect(app.text()).not.toContain("SECRET-A");
		expect(app.text()).toContain("This tenant has no documents yet.");
	});

	it("send no data request for a hostile hash", async () => {
		app = await mount("#/t/t-a%2F..%2Fx/documents", () => undefined);
		for (const hash of [
			"#/t/%E0%A4%A/documents",
			"#/t/t-a/d/..%2F..%2Fsession",
			"#/t/a%3Fx=1/search",
			"#/t/t-a/d/%zz/replace",
			"#/x",
		]) {
			app.window.location.hash = hash;
			await tick();
			expect(app.text(), hash).toContain("The page address is not valid");
		}
		// The frame reads its own menu data whatever the hash — the session, the tenants and the
		// count of the keys — and nothing else: a hostile hash turns no request of its own.
		expect(
			app.calls.filter((c) => c.path !== "/session" && c.path !== "/tenants" && c.path !== "/keys"),
		).toEqual([]);
	});
});
