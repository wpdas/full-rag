// biome-ignore-all lint/suspicious/noExplicitAny: a stand-in for the DOM, which this config lacks

/**
 * A minimal DOM, just enough for react-dom to mount the real panel, so its behavior can be tested
 * without a DOM library. Events are fired by calling the React props of a node.
 */

export class FakeNode {
	childNodes: FakeNode[] = [];
	parentNode: FakeNode | null = null;
	nodeValue: string | null = null;
	nodeType: number;
	nodeName: string;
	ownerDocument: any;

	constructor(nodeType: number, nodeName: string, ownerDocument: any) {
		this.nodeType = nodeType;
		this.nodeName = nodeName;
		this.ownerDocument = ownerDocument;
	}
	get firstChild(): FakeNode | null {
		return this.childNodes[0] ?? null;
	}
	get lastChild(): FakeNode | null {
		return this.childNodes.at(-1) ?? null;
	}
	get nextSibling(): FakeNode | null {
		const siblings = this.parentNode?.childNodes;
		return siblings ? (siblings[siblings.indexOf(this) + 1] ?? null) : null;
	}
	appendChild(child: FakeNode) {
		return this.insertBefore(child, null);
	}
	insertBefore(child: FakeNode, before: FakeNode | null) {
		child.parentNode?.removeChild(child);
		child.parentNode = this;
		const at = before ? this.childNodes.indexOf(before) : -1;
		if (at < 0) this.childNodes.push(child);
		else this.childNodes.splice(at, 0, child);
		return child;
	}
	removeChild(child: FakeNode) {
		this.childNodes.splice(this.childNodes.indexOf(child), 1);
		child.parentNode = null;
		return child;
	}
	get textContent(): string {
		return this.nodeType === 3
			? String(this.nodeValue)
			: this.childNodes.map((child) => child.textContent).join("");
	}
	set textContent(value: string) {
		this.childNodes = [];
		if (value !== "") this.appendChild(this.ownerDocument.createTextNode(value));
	}
	/**
	 * The one selector the panel uses: a tag name, the first match in depth order. The fake DOM has
	 * no selector engine; any other selector is a mistake the test should see, not a null.
	 */
	querySelector(selector: string): FakeElement | null {
		if (!/^[a-zA-Z][a-zA-Z0-9]*$/.test(selector)) {
			throw new Error(`the fake DOM selects tag names only, got "${selector}"`);
		}
		const found: FakeElement[] = [];
		const walk = (node: FakeNode): void => {
			if (node instanceof FakeElement && node.localName === selector.toLowerCase())
				found.push(node);
			for (const child of node.childNodes) walk(child);
		};
		walk(this);
		return found[0] ?? null;
	}
	addEventListener() {}
	removeEventListener() {}
}

export class FakeElement extends FakeNode {
	attributes: Record<string, string> = {};
	style: Record<string, unknown> = { setProperty() {} };
	open = false;
	value = "";
	namespaceURI = "http://www.w3.org/1999/xhtml";
	localName: string;

	constructor(name: string, document: any) {
		super(1, name.toUpperCase(), document);
		this.localName = name;
	}
	get tagName() {
		return this.nodeName;
	}
	setAttribute(name: string, value: unknown) {
		this.attributes[name] = String(value);
	}
	removeAttribute(name: string) {
		delete this.attributes[name];
	}
	getAttribute(name: string) {
		return this.attributes[name] ?? null;
	}
	hasAttribute(name: string) {
		return name in this.attributes;
	}
	showModal() {
		this.open = true;
	}
	close() {
		this.open = false;
	}
	focus() {
		this.ownerDocument.activeElement = this;
	}
}

/**
 * Puts `window` and `document` on the global object, with a hash that fires `hashchange`.
 * `options.wide` says what `matchMedia` matches: true (the default) is a screen of at least 720 px,
 * false a narrow one, where the frame collapses the tenants into a menu.
 */
export function installFakeDom(initialHash: string, options: { wide?: boolean } = {}) {
	const document: any = new FakeNode(9, "#document", null);
	const node = (type: number, name: string, value: string) =>
		Object.assign(new FakeNode(type, name, document), { nodeValue: value });
	document.createElement = (name: string) => new FakeElement(name, document);
	document.createElementNS = (namespaceURI: string, name: string) =>
		Object.assign(new FakeElement(name, document), { namespaceURI });
	document.createTextNode = (value: string) => node(3, "#text", value);
	document.createComment = (value: string) => node(8, "#comment", value);
	document.documentElement = document.createElement("html");
	document.body = document.createElement("body");
	document.activeElement = document.body;
	document.title = "";

	const wide = options.wide ?? true;
	const listeners: (() => void)[] = [];
	let hash = initialHash;
	const location = {
		get hash() {
			return hash;
		},
		set hash(value: string) {
			hash = value.startsWith("#") ? value : `#${value}`;
			setTimeout(() => {
				for (const listener of [...listeners]) listener();
			}, 0);
		},
	};
	const window = {
		document,
		location,
		addEventListener: (type: string, listener: () => void) => {
			if (type === "hashchange") listeners.push(listener);
		},
		removeEventListener: (_type: string, listener: () => void) => {
			const at = listeners.indexOf(listener);
			if (at >= 0) listeners.splice(at, 1);
		},
		matchMedia: () => ({ matches: wide, addEventListener() {}, removeEventListener() {} }),
		HTMLIFrameElement: class {},
	};
	document.defaultView = window;
	Object.assign(globalThis, { window, document, HTMLIFrameElement: window.HTMLIFrameElement });
	return { window, document };
}

export function allElements(
	root: FakeNode,
	matches: (element: FakeElement) => boolean,
	found: FakeElement[] = [],
): FakeElement[] {
	if (root instanceof FakeElement && matches(root)) found.push(root);
	for (const child of root.childNodes) allElements(child, matches, found);
	return found;
}

/** The props React keeps on the node: where the handlers are. */
export function reactProps(element: object): any {
	const key = Object.keys(element).find((name) => name.startsWith("__reactProps"));
	return (element as any)[key ?? ""] ?? {};
}

/**
 * Waits about `ms`, in short turns of the event loop. A single timer is not enough on a busy
 * machine: it can fire before React, which works in immediates, had a turn to render and to run the
 * effects. Here every step gives React one, so the wait is counted in turns, not only in time.
 */
export async function tick(ms = 25): Promise<void> {
	for (let waited = 0; waited < ms; waited += 5) {
		await new Promise((resolve) => setTimeout(resolve, 5));
		await new Promise((resolve) => setImmediate(resolve));
	}
}
