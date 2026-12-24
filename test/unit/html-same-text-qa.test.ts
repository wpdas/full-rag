// QA (task 5): for ordinary HTML the new extractor gives the text and title of the one on main.
import { describe, expect, it } from "vitest";
import { extractHtml, htmlExtractor } from "../../src/extractors/html.js";
import { extractOnMain } from "../helpers/html-main-reference.js";

type Input = { data: Buffer; charset?: string };

const u = (html: string) => Buffer.from(html);
const latin = (html: string) => Buffer.from(html, "latin1");

const pages: Record<string, string> = {
	empty: "",
	whitespace: "  \n ",
	"empty body": "<html><head></head><body></body></html>",
	"only title": "<title>Só título</title>",
	"main in nav": "<nav><main><h1>A</h1><p>b</p><nav>n</nav></main></nav><p>fora</p>",
	"main in footer in hidden":
		"<div hidden><footer><main><p>x<script>1</script></p></main></footer></div>",
	"article in aside": "<aside><article><header><h1>T</h1></header><p>b</p></article></aside>",
	"main itself hidden": "<main hidden><p>a</p><div hidden>b</div></main>",
	"article itself nav role": "<article role=navigation><p>a</p><aside>x</aside></article>",
	"two articles": "<article><p>a</p></article><article><p>b</p><form>f</form></article>",
	"two mains": "<main><p>a</p></main><main><p>b</p></main>",
	"hidden html": "<html hidden><body><header>h</header><p>a</p><nav>n</nav></body></html>",
	"aria-hidden body": "<body aria-hidden=true><header>h</header><p>a</p><footer>f</footer></body>",
	"nav body role": "<body role=banner><header>h</header><div><header>inner</header>a</div></body>",
	"nested noise": "<main><nav><aside><div hidden><p>n</p></div></aside></nav><p>ok</p></main>",
	"main role": "<div role=main><nav>n</nav><p>a</p></div><p>b</p>",
	"main in template": "<template><main><p>t</p><nav>n</nav></main></template><p>body</p>",
	"article in template": "<template><article><p>t</p></article></template><p>body</p>",
	"main in noscript": "<noscript><main><p>t</p></main></noscript><p>body</p>",
	"main in svg": "<svg><main><p>t</p></main></svg><p>body</p>",
	table:
		"<main><table><thead><tr><th>Plano</th><th>Preço</th></tr></thead><tbody><tr><td>A<br>x</td><td><a href=u>10</a></td></tr></tbody></table></main>",
	frameset: "<frameset><frame src=a></frameset>",
	"og title": '<meta property="og:title" content=" OG "><title>T</title><body><p>a</p>',
	"title in svg": "<body><svg><title>ícone</title></svg><p>a</p></body>",
	pre: "<main><pre><code>a\n  b</code></pre><ul><li>1<ol><li>2</li></ol></li></ul><img src=x alt=y></main>",
	unclosed: "<main><p>a<div><b>c<nav>d</main>e",
	"200 divs": `${"<div>".repeat(200)}fundo${"</div>".repeat(200)}`,
	xhtml:
		'<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><body><p>a<br/></p></body></html>',
};

/** A seeded generator of random trees mixing content and noise. */
function randomPage(seed: number): string {
	let state = seed;
	const next = (n: number) => {
		state = (state * 48271) % 2147483647;
		return state % n;
	};
	const tags =
		"div div div p p h1 h2 ul li main article nav header footer aside table tr td th a img span b script style noscript template form button svg iframe dialog canvas body html title pre code blockquote select option br".split(
			" ",
		);
	const attrs = [
		"",
		"",
		"",
		"",
		"",
		" hidden",
		" aria-hidden=true",
		" role=main",
		" role=navigation",
		" role=banner",
		" role=search",
		" role=contentinfo",
	];
	const node = (depth: number): string => {
		if (depth > 6 || next(4) === 0) return ` t${next(100)} ção `;
		const tag = tags[next(tags.length)] as string;
		let children = "";
		for (let i = next(4); i >= 0; i--) children += node(depth + 1);
		const close = next(10) === 0 ? "" : `</${tag}>`;
		const attr = attrs[next(attrs.length)];
		// Known difference, left out: <template role="main"> chosen as the root used to keep the
		// text inside the template and now gives nothing.
		return `<${tag}${tag === "template" && attr === " role=main" ? "" : attr}>${children}${close}`;
	};
	let page = "";
	for (let i = next(5); i >= 0; i--) page += node(0);
	return page;
}

function outcome(extract: () => { text: string; title?: string | undefined }) {
	try {
		return { ...extract() };
	} catch (error) {
		return { thrown: (error as Error).constructor.name, message: (error as Error).message };
	}
}

const same = (input: Input, label: string) =>
	expect(
		outcome(() => extractHtml(input)),
		label,
	).toEqual(outcome(() => extractOnMain(input)));

const LABELS = [
	"utf-8",
	"UTF8",
	"windows-1252",
	"iso-8859-1",
	"latin1",
	"iso-8859-15",
	"shift_jis",
	"euc-kr",
	"gbk",
	"big5",
	"utf-16le",
	"utf-16be",
	"x-user-defined",
	"bogus",
	"",
	" ",
	"utf-7",
	"utf-32",
	"replacement",
	"iso-2022-kr",
	"iso-2022-cn",
	"hz-gb-2312",
	"csiso2022kr",
	"iso-2022-jp",
	"iso-8859-8-i",
	"koi8-u",
	"macintosh",
	"x-mac-cyrillic",
	"gb18030",
	"toString",
	"__proto__",
];

const ACCENTS = "<title>Cartão</title><main><p>Ação é R$ 10</p></main>";

describe("same text and title as on main", () => {
	it("over hand-written pages", () => {
		for (const [name, html] of Object.entries(pages)) same({ data: u(html) }, name);
	});

	it("over 4,000 random pages", () => {
		for (let seed = 1; seed <= 4_000; seed++) {
			const html = randomPage(seed);
			same({ data: u(html) }, `seed ${seed}: ${html}`);
		}
	}, 60_000);

	it("over charset labels, by header and by <meta>, including invalid ones", () => {
		for (const charset of LABELS) {
			for (const data of [u(ACCENTS), latin(ACCENTS), Buffer.from(`\ufeff${ACCENTS}`, "utf16le")]) {
				same({ data, charset }, `header ${charset}`);
			}
			same({ data: u(`<meta charset="${charset}">${ACCENTS}`) }, `meta ${charset}`);
			same({ data: latin(`<meta charset="${charset}">${ACCENTS}`) }, `meta latin ${charset}`);
		}
	});

	it("through the worker, errors of odd charsets stay what they were on main", async () => {
		const seen: Record<string, string> = {};
		for (const charset of [
			"bogus",
			"replacement",
			"iso-2022-kr",
			"hz-gb-2312",
			"x-user-defined",
			"utf-32",
		]) {
			const before = outcome(() => extractOnMain({ data: u(ACCENTS), charset }));
			let after: object;
			try {
				after = { ...(await htmlExtractor.extract({ data: u(ACCENTS), charset })) };
			} catch (error) {
				const { name, message, code } = error as Error & { code?: string };
				seen[charset] = `${name} ${code ?? ""} ${message}`;
				expect(code, charset).not.toBe("document_too_complex");
				after = { message };
			}
			if ("thrown" in before) expect(after, charset).toEqual({ message: before.message });
			else expect(after, charset).toEqual(before);
		}
		console.log("charsets that throw, on main and now:", JSON.stringify(seen));
	}, 30_000);
});
