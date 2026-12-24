// biome-ignore-all lint/suspicious/noExplicitAny: modules loaded at run time have no types here

/** Edge cases of the fixes of part C2, on the real App over the minimal DOM of the helper. */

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
const failure = (status: number) => json({ error: { code: "x", message: "boom" } }, status);
const chunksOf = (title: string) =>
	json({
		document: { ...row({ title }), revision: "r1" },
		chunks: [{ chunk_index: 0, text: "c" }],
		next_from: null,
	});

type Req = { method: string; path: string; body: any };
type Handler = (request: Req) => Response | undefined | Promise<Response | undefined>;

async function mount(hash: string, handle: Handler) {
	const { window, document } = installFakeDom(hash);
	const calls: Req[] = [];
	vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
		const request: Req = {
			method: init.method ?? "GET",
			path: url.replace("/admin/api", ""),
			body: typeof init.body === "string" ? JSON.parse(init.body) : init.body,
		};
		calls.push(request);
		const own = await handle(request);
		if (own) return own;
		if (request.path === "/session") return new Response(null, { status: 204 });
		if (request.path === "/tenants") {
			return json({ tenants: [{ tenant_id: "t-a", document_count: 1 }] });
		}
		return failure(500);
	});
	const { createElement } = await load("react");
	const { createRoot } = await load("react-dom/client");
	const { App } = await load("../../admin/src/App.tsx");
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	root.render(createElement(App));
	await tick(60);

	const all = (matches: (element: FakeElement) => boolean) => allElements(container, matches);
	const find = (matches: (element: FakeElement) => boolean): FakeElement => {
		const element = all(matches)[0];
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
		calls,
		all,
		find,
		root,
		text: (): string => container.textContent,
		button: (label: string) => find((e) => e.localName === "button" && e.textContent === label),
		click: (element: FakeElement) => fire(element, "onClick"),
		urls: () => find((e) => reactProps(e).id === "add-urls"),
		type: (value: string) =>
			fire(
				find((e) => reactProps(e).id === "add-urls"),
				"onChange",
				{ target: { value } },
			),
		submit: () =>
			fire(
				find((e) => e.localName === "form" && reactProps(e).className !== "open-tenant"),
				"onSubmit",
			),
		cancel: () =>
			fire(
				find((e) => e.localName === "dialog"),
				"onCancel",
			),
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
const tenantReads = () => app.calls.filter((c) => c.path === "/tenants").length;

describe("a stopped queue", () => {
	it("keeps the earlier failure and the unsent, and can be sent again to the end", async () => {
		const pending = deferred();
		let first = true;
		app = await mount("#/t/t-a/add", (r) => {
			if (r.method !== "POST") return;
			if (!first) return json(row(), 201);
			if (r.body.url.endsWith("1")) return failure(500);
			return pending.promise;
		});
		await app.type(URLS);
		await app.submit();
		await app.click(app.button("Stop after this one"));
		pending.answer(json(row(), 201));
		await tick(60);
		expect(posts()).toHaveLength(2);
		expect(reactProps(app.urls()).value).toBe("http://a.test/1\nhttp://a.test/3");
		expect(reactProps(app.urls()).disabled).toBe(false);
		first = false;
		await app.submit();
		await tick(60);
		expect(posts().map((c) => c.body.url.at(-1))).toEqual(["1", "2", "1", "3"]);
		expect(reactProps(app.urls()).value).toBe("");
	});

	it("is harmless when the page is left right after Stop", async () => {
		const pending = deferred();
		app = await mount("#/t/t-a/add", (r) => (r.method === "POST" ? pending.promise : undefined));
		await app.type(URLS);
		await app.submit();
		await app.click(app.button("Stop after this one"));
		app.window.location.hash = "#/t/t-a/search";
		await tick();
		pending.answer(json(row(), 201));
		await tick(60);
		expect(posts()).toHaveLength(1);
		expect(tenantReads()).toBe(2);
		expect(app.text()).not.toContain("added");
	});

	it("goes to the login on a 401 in the middle, with nothing sent after it", async () => {
		app = await mount("#/t/t-a/add", (r) => {
			if (r.method !== "POST") return;
			return r.body.url.endsWith("2") ? failure(401) : json(row(), 201);
		});
		await app.type(URLS);
		await app.submit();
		await tick(80);
		expect(posts()).toHaveLength(2);
		expect(app.text()).toContain("Admin key");
	});

	// F13: a write that got no answer may have been added all the same, so the count of the
	// tenant is read again whenever the queue sent anything.
	it("reads the count again when a write got no answer", async () => {
		app = await mount("#/t/t-a/add", (r) => (r.method === "POST" ? failure(504) : undefined));
		await app.type("http://a.test/1\nhttp://a.test/2");
		await app.submit();
		await tick(80);
		expect(app.text()).toContain("it may have been added");
		expect(tenantReads()).toBe(2);
	});
});

describe("the replace page across tenants", () => {
	it("ignores the late document of the tenant that was left", async () => {
		const pending = deferred();
		app = await mount(`#/t/t-a/d/${DOC}/replace`, (r) => {
			if (!r.path.includes("/chunks")) return;
			return r.path.includes("tenant_id=t-a") ? pending.promise : failure(404);
		});
		app.window.location.hash = `#/t/t-b/d/${DOC}/replace`;
		await tick(60);
		pending.answer(chunksOf("SECRET-A"));
		await tick(60);
		expect(app.text()).not.toContain("SECRET-A");
		expect(app.text()).toContain("boom");
		expect(app.all((e) => reactProps(e).className === "add-form")).toHaveLength(0);
	});

	it("drops the name already shown and turns the button off on a tenant change", async () => {
		const pending = deferred();
		app = await mount(`#/t/t-a/d/${DOC}/replace`, (r) => {
			if (!r.path.includes("/chunks")) return;
			return r.path.includes("tenant_id=t-a") ? chunksOf("SECRET-A") : pending.promise;
		});
		expect(app.text()).toContain("SECRET-A");
		app.window.location.hash = `#/t/t-b/d/${DOC}/replace`;
		await tick(60);
		expect(app.text()).not.toContain("SECRET-A");
		expect(reactProps(app.button("Replace document")).disabled).toBe(true);
		pending.answer(chunksOf("of-b"));
		await tick(60);
	});
});

describe("the delete dialog", () => {
	it("survives Esc during a delete that then fails, and gives the focus back", async () => {
		const pending = deferred();
		app = await mount("#/t/t-a/documents", (r) => {
			if (r.method === "DELETE") return pending.promise;
			if (r.path.startsWith("/documents?")) return json({ documents: [row()], next_cursor: null });
			return undefined;
		});
		const opener = app.button("Delete");
		await app.click(opener);
		await app.click(app.button("Delete document"));
		await app.cancel();
		pending.answer(failure(500));
		await tick(60);
		expect(app.text()).toContain("boom");
		await app.cancel();
		expect(app.all((e) => e.localName === "dialog")).toHaveLength(0);
		expect(app.document.activeElement).toBe(opener);
	});

	it("gives the focus back to Delete on the document page", async () => {
		app = await mount(`#/t/t-a/d/${DOC}`, (r) =>
			r.path.includes("/chunks") ? chunksOf("Title") : undefined,
		);
		const opener = app.button("Delete");
		await app.click(opener);
		await app.cancel();
		expect(app.document.activeElement).toBe(opener);
	});
});

describe("a sign out that gets no answer", () => {
	it("stays signed in and says so", async () => {
		app = await mount("#/t/t-a/documents", (r) => {
			if (r.method === "DELETE") return Promise.reject(new TypeError("offline"));
			if (r.path.startsWith("/documents?")) return json({ documents: [], next_cursor: null });
			return undefined;
		});
		await app.click(app.button("Sign out"));
		await tick(60);
		expect(app.text()).toContain("You are still signed in. Sign out failed, try again.");
		expect(app.text()).not.toContain("Admin key");
	});
});
