import { isUtf8 } from "node:buffer";
import { loadBuffer } from "cheerio";
import TurndownService from "turndown";
import type { Extractor } from "./types.js";

// Parts of a page that are not its content.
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
	// Only the text of a link says something about the subject. URLs are long and dilute the vector.
	.addRule("linkText", { filter: "a", replacement: (content) => content })
	.addRule("noImages", { filter: "img", replacement: () => "" })
	// One line per table row, so a value stays next to its label.
	.addRule("tableCell", {
		filter: ["td", "th"],
		replacement: (content) => `${content.replace(/\s+/g, " ").trim()} | `,
	})
	.addRule("tableRow", {
		filter: "tr",
		replacement: (content) => `${content.replace(/ \| $/, "")}\n`,
	});

export const htmlExtractor: Extractor = {
	name: "html",
	mimeTypes: ["text/html", "application/xhtml+xml"],
	extensions: [".html", ".htm"],

	async extract({ data, charset }) {
		// The HTTP charset wins, then the page's own <meta charset>. Pages that declare neither are read
		// as UTF-8 if the bytes allow it; the HTML standard would assume Windows-1252.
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

		// Prefer the element that is declared as the content. Several <article>s mean a listing.
		const articles = $("article");
		const main = $("main, [role=main]").first();
		const root = main.length ? main : articles.length === 1 ? articles : $("body");
		root.find(NOISE).remove();
		// The header of the site is noise; the header of an article holds its title.
		if (root.is("body")) root.children("header").remove();

		return { text: turndown.turndown(root.html() ?? ""), title };
	},
};
