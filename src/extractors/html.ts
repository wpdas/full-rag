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
	// The noise goes over the whole document, not only under `root`: `root.find(NOISE)` passes
	// every child of the root to `removeSubsets()`, which checks each child against the others
	// and turns wide documents quadratic (100,000 paragraphs blocked the process for 15 s),
	// while one pass over the document is linear. It gives the same `root.html()` because only
	// the subtree of root is ever read, even when an ancestor of it matches NOISE and is
	// detached together with it. `.not(root)` keeps the root itself; the selection is linear,
	// but removing many noise siblings of one parent is not (each removal scans and splices the
	// parent children), and the worker time limit covers that.
	//
	// A `<template>` of the HTML namespace chosen as the root is the exception: the selection
	// over the document reaches into the template content, while `root.find` does not, so
	// removing the noise would take text the behaviour before the worker kept. The root template is left
	// alone: its content is what `root.html()` reads, and noise anywhere else cannot change it.
	// A `<template>` inside `<svg>` or `<math>` is an ordinary element — its children are plain
	// DOM children, `root.find` reaches them, and the removal must run, as before the worker.
	const isHtmlTemplate =
		root.is("template") && root[0]?.namespace === "http://www.w3.org/1999/xhtml";
	if (!isHtmlTemplate) $(NOISE).not(root).remove();
	// The header of the site is noise; the header of an article holds its title.
	if (root.is("body")) root.children("header").remove();

	return { text: turndown.turndown(root.html() ?? ""), title };
}

// Hostile HTML can burn CPU, memory or stack for a long time; none of that may touch the main
// thread, so every document is parsed in a worker thread. The constants below are the defaults
// of the pool; a pool can be made with lower limits (the tests do, to stay fast), never higher.

/** One document may take this long; over it the worker is terminated and the document is
 * refused. The time waiting in line for a worker does not count against it. */
const WORKER_TIMEOUT_MS = 10_000;
/** Two documents parse at the same time: more workers would only contend for the same cores.
 * The others wait in line. */
const MAX_CONCURRENT_WORKERS = 2;
/** Documents that may wait in line for a worker. Over the limit the request is refused with
 * `extractor_busy` and may be tried again; a document whose client is gone may stay in line. */
const MAX_WAITING_DOCUMENTS = 20;
/** Seconds a caller is asked to wait before trying again after `extractor_busy`. */
const RETRY_AFTER_SECONDS = 10;
/** A document of MAX_UPLOAD_MB (20 MB by default) parses into a DOM many times its size in
 * bytes; 512 MB of old generation bounds what one document can use. Over it the worker dies
 * and the document is refused. */
const WORKER_MEMORY_MB = 512;
/** Markdown of at most this many characters goes back to the parent: nested lists multiply the
 * text of a small page, so the worker refuses the document over the limit instead. */
export const MAX_MARKDOWN_CHARS = 20_000_000;
// The stack keeps its default size on purpose: it is the value proven safe here. HTML nested
// in a way that overflows it ends in a RangeError, which the worker turns into a refusal. A
// larger stack can crash the whole process.

type WorkerMessage =
	| { ok: true; text: string; title?: string | undefined }
	| { ok: false; tooComplex: true }
	| { ok: false; name: string; message: string; stack?: string };

export interface HtmlPoolLimits {
	/** Time given to one document, from the moment its worker starts. Default 10 s. */
	timeoutMs?: number;
	/** Documents that may wait in line for a worker. Default 20. */
	maxWaiting?: number;
	/** Documents parsed at the same time. Default 2. */
	maxConcurrent?: number;
}

export interface HtmlWorkerPool {
	/** Reads one document in a worker thread, waiting in line when the workers are busy. */
	extract(input: ExtractionInput): Promise<ExtractionResult>;
	/** Workers still running. Zero between requests; the tests check it to prove none leaks. */
	liveCount(): number;
	/**
	 * Refuses the documents waiting in line and every document that arrives after it; the
	 * running workers keep going until `close()`. The app calls it from its `preClose` hook:
	 * with a listening server, `onClose` runs only after the requests in progress end, and
	 * the line would be read anyway while the service stops.
	 */
	refuseLine(): void;
	/** Ends the work of this moment: the documents waiting in line are refused and never start a
	 * worker, and the running workers are terminated and awaited. */
	close(): Promise<void>;
}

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

/** Refusal when the line is full or the service is shutting down: nothing was lost, the caller
 * may try again. */
const extractorBusy = () => {
	const error = new AppError(
		503,
		"extractor_busy",
		"Too many HTML documents are being read. Try again in a moment.",
	);
	error.headers = { "retry-after": String(RETRY_AFTER_SECONDS) };
	return error;
};

/**
 * The worker pool of one app: at most `maxConcurrent` workers run, the others wait in line, up
 * to `maxWaiting` documents. The state belongs to the pool, not to the module: tests build many
 * apps in one process, and closing one app must not end the workers of another.
 */
export function createHtmlPool(limits: HtmlPoolLimits = {}): HtmlWorkerPool {
	const timeoutMs = limits.timeoutMs ?? WORKER_TIMEOUT_MS;
	const maxWaiting = limits.maxWaiting ?? MAX_WAITING_DOCUMENTS;
	const maxConcurrent = limits.maxConcurrent ?? MAX_CONCURRENT_WORKERS;

	const liveWorkers = new Set<Worker>();
	let activeWorkers = 0;
	const waitingForSlot: Array<{ resolve: () => void; reject: (error: unknown) => void }> = [];
	// Set by refuseLine(): from then on no document is read, and the line stays empty. The flag
	// belongs to this pool and is set by the app of this pool only: the pool of the module is
	// reused by the tests and by a standalone process, and one shutdown must not refuse its
	// documents for good.
	let refusing = false;

	/** Takes a worker slot, waiting in line when the workers are busy. The slot is handed over
	 * directly to the next in line when a worker ends: the count does not drop in between, so a
	 * document arriving right after a release waits in line instead of starting a third worker. */
	async function acquireSlot(): Promise<() => void> {
		if (activeWorkers >= maxConcurrent) {
			if (waitingForSlot.length >= maxWaiting) throw extractorBusy();
			// close() refuses the line by rejecting the waiters, which throws out of the await.
			await new Promise<void>((resolve, reject) => waitingForSlot.push({ resolve, reject }));
		} else {
			activeWorkers += 1;
		}
		let released = false;
		return () => {
			if (released) return;
			released = true;
			const next = waitingForSlot.shift();
			if (next) next.resolve();
			// With no one in line the slot is simply freed.
			else activeWorkers -= 1;
		};
	}

	async function extract(input: ExtractionInput): Promise<ExtractionResult> {
		// After refuseLine() no document starts: the line is refused, and the workers that run
		// end at close(). The check and the slot belong to the same moment: nothing runs in
		// between, so a document either was in the line before the refusal or is refused here.
		if (refusing) throw extractorBusy();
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
				// The timer starts when the worker starts: the time waiting in line is not
				// counted against the document.
				const timer = setTimeout(() => {
					timedOut = true;
					finish(documentTooComplex());
					void w.terminate();
				}, timeoutMs);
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
						if (message.stack) failure.stack = message.stack;
						finish(failure);
					}
				});
				w.once("error", (error: Error) => {
					finish(isMemoryFailure(error) ? documentTooComplex() : error);
				});
				w.once("exit", () => {
					// Ended before answering: our own timeout, a shutdown, or something ended it.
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
				// One document per worker: it is ended as soon as it answers, fails or times out.
				// The worker leaves the count only after terminate() has ended, so liveCount()
				// never drops while it is still dying.
				await worker.terminate();
				liveWorkers.delete(worker);
			}
			release();
		}
	}

	function refuseLine(): void {
		refusing = true;
		// The documents waiting in line are refused and never start a worker.
		for (const waiter of waitingForSlot.splice(0)) waiter.reject(extractorBusy());
	}

	async function close(): Promise<void> {
		// The documents waiting in line are refused and never start a worker. close() does not
		// set the flag of refuseLine(): the pool of the module outlives a single shutdown, and
		// the tests build many apps in one process and reuse it; the app refuses its own pool
		// from its preClose hook, where the flag belongs.
		for (const waiter of waitingForSlot.splice(0)) waiter.reject(extractorBusy());
		// The running workers are terminated and awaited, so none is left when close() ends.
		await Promise.all([...liveWorkers].map((worker) => worker.terminate()));
	}

	return { extract, liveCount: () => liveWorkers.size, refuseLine, close };
}

// The pool behind the module-level extractor: the tests and a standalone process read documents
// with it. An app builds its own pool (see `createDefaultRegistry`), so closing an app never
// ends the workers of another one.
const defaultPool = createHtmlPool();

/** The HTML extractor that reads with `pool`; without one, the pool of the module. */
export function createHtmlExtractor(pool: HtmlWorkerPool = defaultPool): Extractor {
	return {
		name: "html",
		mimeTypes: ["text/html", "application/xhtml+xml"],
		extensions: [".html", ".htm"],

		extract(input: ExtractionInput): Promise<ExtractionResult> {
			return pool.extract(input);
		},
	};
}

export const htmlExtractor: Extractor = createHtmlExtractor();

/** Workers still running in the pool of the module. Zero between requests. */
export function liveHtmlWorkerCount(): number {
	return defaultPool.liveCount();
}

/** Ends every worker of the pool of the module, so a shutdown never leaves one behind. */
export function terminateHtmlWorkers(): void {
	void defaultPool.close();
}
