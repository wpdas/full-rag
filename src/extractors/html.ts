import { isUtf8 } from "node:buffer";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { loadBuffer } from "cheerio";
import TurndownService from "turndown";
import { AppError } from "../utils/errors.js";
import type { ExtractionInput, ExtractionResult, Extractor } from "./types.js";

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

/**
 * Turns the bytes of a page into Markdown and the title found in it. Pure: no I/O and no
 * worker. The worker entry (`html-worker.ts`) and the tests call it directly.
 */
export function extractHtml({ data, charset }: ExtractionInput): ExtractionResult {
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
	// The noise goes over the whole document, not only under `root`: `root.find(NOISE)` re-walks
	// root for every match and turns wide documents quadratic (100,000 paragraphs blocked the
	// process for 15 s), while one pass over the document is linear. It gives the same
	// `root.html()` because only the subtree of root is ever read, even when root itself or an
	// ancestor of it matches NOISE and is detached together with it.
	$(NOISE).remove();
	// The header of the site is noise; the header of an article holds its title.
	if (root.is("body")) root.children("header").remove();

	return { text: turndown.turndown(root.html() ?? ""), title };
}

// Hostile HTML can burn CPU, memory or stack for a long time; none of that may touch the main
// thread, so every document is parsed in a worker thread. The constants below are the limits;
// there is no environment variable for them on purpose.

/** One document may take this long; over it the worker is terminated and the document is
 * refused. The time waiting in line for a worker does not count against it. */
const WORKER_TIMEOUT_MS = 10_000;
/** Two documents parse at the same time: more workers would only contend for the same cores.
 * The others wait in line. */
const MAX_CONCURRENT_WORKERS = 2;
/** A document of MAX_UPLOAD_MB (20 MB by default) parses into a DOM many times its size in
 * bytes; 512 MB of old generation bounds what one document can use. Over it the worker dies
 * and the document is refused. */
const WORKER_MEMORY_MB = 512;
// The stack keeps its default size on purpose: it is the value proven safe here, and deeply
// nested HTML overflows it into a RangeError, which the worker turns into a refusal. A larger
// stack can crash the whole process.

type WorkerMessage =
	| { ok: true; text: string; title?: string | undefined }
	| { ok: false; tooComplex: true }
	| { ok: false; name: string; message: string };

const liveWorkers = new Set<Worker>();
let activeWorkers = 0;
const waitingForSlot: Array<() => void> = [];

/** The entry the worker thread loads: the compiled file from dist/, or the bootstrap that
 * registers tsx and loads the TypeScript source when running from src/ (tsx, vitest). */
function workerEntry(): URL {
	const compiled = new URL("html-worker.js", import.meta.url);
	if (existsSync(fileURLToPath(compiled))) return compiled;
	return new URL("html-worker-bootstrap.mjs", import.meta.url);
}

/** Out of memory kills the worker without an answer; V8 reports it as a message or a code that
 * varies between Node versions, so match either. */
function isMemoryFailure(error: unknown): boolean {
	const code = (error as { code?: unknown } | undefined)?.code;
	const message = error instanceof Error ? error.message : String(error);
	return (
		/heap out of memory|out of memory/i.test(message) ||
		(typeof code === "string" && /OOM|OUT_OF_MEMORY/i.test(code))
	);
}

/** Refusal for everything the worker could not finish: no text of the document goes in it. */
const documentTooComplex = () =>
	new AppError(
		422,
		"document_too_complex",
		"The HTML is too large or too deeply nested to be read.",
	);

/** Takes a worker slot, waiting in line when two are already running. */
async function acquireSlot(): Promise<() => void> {
	if (activeWorkers >= MAX_CONCURRENT_WORKERS) {
		await new Promise<void>((resolve) => waitingForSlot.push(resolve));
	}
	activeWorkers += 1;
	let released = false;
	return () => {
		if (released) return;
		released = true;
		activeWorkers -= 1;
		waitingForSlot.shift()?.();
	};
}

/** Workers still running. Zero between requests; the tests check it to prove none leaks. */
export function liveHtmlWorkerCount(): number {
	return liveWorkers.size;
}

/** Ends every worker still running, so app.close() never leaves one behind. */
export function terminateHtmlWorkers(): void {
	for (const worker of liveWorkers) void worker.terminate();
}

async function extractInWorker(input: ExtractionInput): Promise<ExtractionResult> {
	const release = await acquireSlot();
	let worker: Worker | undefined;
	try {
		const w = new Worker(workerEntry(), {
			resourceLimits: { maxOldGenerationSizeMb: WORKER_MEMORY_MB },
		});
		worker = w;
		liveWorkers.add(w);
		return await new Promise<ExtractionResult>((resolve, reject) => {
			let settled = false;
			let timedOut = false;
			const finish = (error?: unknown, value?: ExtractionResult) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				if (error) reject(error);
				else resolve(value as ExtractionResult);
			};
			const timer = setTimeout(() => {
				timedOut = true;
				finish(documentTooComplex());
				void w.terminate();
			}, WORKER_TIMEOUT_MS);
			w.once("message", (message: WorkerMessage) => {
				if (message.ok) {
					finish(undefined, { text: message.text, title: message.title });
				} else if ("tooComplex" in message) {
					finish(documentTooComplex());
				} else {
					// Any other failure keeps the behaviour of before the worker: the error
					// travels on and becomes the usual opaque 500.
					const failure = new Error(message.message);
					failure.name = message.name;
					finish(failure);
				}
			});
			w.once("error", (error: Error) => {
				finish(isMemoryFailure(error) ? documentTooComplex() : error);
			});
			w.once("exit", () => {
				// Ended before answering: our own timeout, or something ended it (shutdown).
				finish(
					timedOut
						? documentTooComplex()
						: new Error("The HTML extraction worker ended before answering."),
				);
			});
			try {
				w.postMessage({ data: input.data, charset: input.charset });
			} catch (error) {
				finish(error);
			}
		});
	} finally {
		if (worker) {
			liveWorkers.delete(worker);
			// One document per worker: it is ended as soon as it answers, fails or times out.
			await worker.terminate();
		}
		release();
	}
}

export const htmlExtractor: Extractor = {
	name: "html",
	mimeTypes: ["text/html", "application/xhtml+xml"],
	extensions: [".html", ".htm"],

	async extract(input: ExtractionInput): Promise<ExtractionResult> {
		return extractInWorker(input);
	},
};
