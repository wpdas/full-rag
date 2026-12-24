// QA (task 5): the extraction as it is on `main` before the worker, copied from
// `git show main:src/extractors/html.ts`, so that a test can compare old and new output.
import { isUtf8 } from "node:buffer";
import { loadBuffer } from "cheerio";
import TurndownService from "turndown";

const NOISE = [
	"script, style, noscript, template, iframe, svg, canvas, form, button, dialog",
	"nav, footer, aside, [role=navigation], [role=banner], [role=contentinfo], [role=search]",
	"[hidden], [aria-hidden=true]",
].join(", ");

const turndown = new TurndownService({
	headingStyle: "atx",
	bulletListMarker: "-",
	codeBlockStyle: "fenced",
})
	.addRule("linkText", { filter: "a", replacement: (content) => content })
	.addRule("noImages", { filter: "img", replacement: () => "" })
	.addRule("tableCell", {
		filter: ["td", "th"],
		replacement: (content) => `${content.replace(/\s+/g, " ").trim()} | `,
	})
	.addRule("tableRow", {
		filter: "tr",
		replacement: (content) => `${content.replace(/ \| $/, "")}\n`,
	});

export function extractOnMain({ data, charset }: { data: Buffer; charset?: string | undefined }) {
	const $ = loadBuffer(data, {
		encoding: {
			defaultEncoding: isUtf8(data) ? "utf-8" : "windows-1252",
			...(charset && { transportLayerEncodingLabel: charset }),
		},
	});
	const title =
		$('meta[property="og:title"]').attr("content")?.trim() ||
		$("title").first().text().trim() ||
		undefined;
	const articles = $("article");
	const main = $("main, [role=main]").first();
	const root = main.length ? main : articles.length === 1 ? articles : $("body");
	root.find(NOISE).remove();
	if (root.is("body")) root.children("header").remove();
	return { text: turndown.turndown(root.html() ?? ""), title };
}
