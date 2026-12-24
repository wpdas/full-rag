# Extractors

An extractor turns one file format into text. The rest of the pipeline does not know formats:

```
bytes -> registry -> extractor -> cleanText -> chunkText -> embeddings
```

## Available

| Extractor | Extensions | How it works |
| --- | --- | --- |
| `pdf` | `.pdf` | `pdf-parse`; rejoins words hyphenated at the end of a line |
| `html` | `.html`, `.htm` | parsed in a worker thread; `cheerio` isolates the content, `turndown` writes Markdown |
| `text` | `.txt`, `.md`, `.markdown` | Reads UTF-8, or Windows-1252 if the bytes are not UTF-8 |

The registry looks at the MIME type and then at the extension, since many clients send Markdown as
`application/octet-stream`. Files and URLs share the registry, so a URL may point to a PDF.

Details that affect the result:

- **HTML**: uses `<main>`, or the only `<article>`, or the `<body>`. Menus, footers, forms and scripts
  are removed. Links keep their text and lose their address, and images are dropped, because both dilute
  the embedding. Each table row becomes one line. Pages that build their content with JavaScript come
  out empty: there is no browser.
- **PDF**: scanned files have no text and are refused with `no_text_found`. The title in the file's
  metadata is ignored, as it is often wrong.

## Hostile HTML

HTML arrives from files and URLs the caller does not control, so parsing it must never be able to
stop the service. Two things protect it: the worker thread, and the limits around it.

**The worker.** `src/extractors/html.ts` runs the extraction in a worker thread
(`node:worker_threads`), one per document, ended as soon as it answers. The main thread only waits
for the answer, so `/health` and the other requests keep being served while a document is parsed.
Each app owns a pool of workers (`createHtmlPool`), so closing one app ends only its own workers;
the pool refuses the line at the start of `app.close()` — the documents waiting in it, and every
document that arrives after it — because with a listening server the end hooks of closing run only
after the requests in progress end, and the line would otherwise be read while the service stops.
The running workers are terminated at the end. The limits are constants in that file, with no
environment variable (a pool can be made with lower limits, which the tests do to stay fast, never
higher):

| Limit | Value | When it is reached |
| --- | --- | --- |
| Time per document | 10 s | the worker is terminated and the document is refused |
| Memory per worker | 512 MB old generation | the worker dies and the document is refused |
| Stack | the default size | some deeply nested HTML, such as a `<title>` inside `<svg>`, overflows it into a `RangeError`, which is refused |
| Markdown sent back | 20,000,000 characters | nested lists multiply the text; the worker refuses the document instead of sending it back |
| Concurrent workers | 2 | the rest wait in line; the wait does not count against the 10 s |
| Waiting in line | 20 documents | `503 extractor_busy` with `retry-after: 10`; it may be tried again |
| Input size | `MAX_UPLOAD_MB` (20 MB by default) | `payload_too_large` (413), before parsing starts |

A refused document answers `422 document_too_complex`, with no text of the document in the error
or the log. The stack keeps its default size on purpose: a larger one can crash the whole process,
while an overflow of the default one is a `RangeError`, which the worker turns into the same clean
refusal. Most deep nesting does not get there: 20,000 nested `<div>` are indexed in a few seconds.
Far deeper pages may reach the time limit: 50,000 took 6 s on one machine and were refused at 10 s
in a container. Any other failure keeps the behaviour from before the worker: an opaque 500.

**The line.** The workers are shared by every tenant, and the line in front of them is bounded so a
flood of HTML cannot grow it without end. Over 20 waiting documents the request is refused with
`503 extractor_busy` and a `retry-after: 10` header, and may be tried again. What is left: two slow
documents delay the HTML of the others for up to 10 s each (the per-document limit), because both
workers are busy with them; the line absorbs the burst up to its limit, and a document whose client
is gone may stay in line.

**Memory.** Each worker is bounded at 512 MB of old generation and two run at once: with two
documents at the limit the process was measured at about 1.2 GB. Large ordinary pages are refused
rather than indexed — an 11 MB page of 500,000 paragraphs and a 19 MB table both hit the limit.

**The advisories.** `pnpm audit --prod` reports advisories that reach this service only through
`cheerio`'s dependencies: `domutils` 3.2.2 and `css-what` 6.2.2. Whether this code
can reach each one, by which function, and what bounds it:

| Package | Advisory | Reachable here? | Why, and what limits it |
| --- | --- | --- | --- |
| `domutils` | excessive CPU use in `removeSubsets()` on many nodes (high) | called, but not with many nodes | css-select calls it for every `$(selector)`, on the children of the node searched. Every search here starts at the document, whose only child element is `<html>`, so it gets one node. `root.find()` would pass every child of the root and is quadratic on wide pages: do not use it here. The worker time limit is the second barrier. |
| `domutils` | nested feed items multiply media objects in `getFeed()` (high) | no | the service does not parse feeds; `getFeed()` is never called. |
| `domutils` | `find()` and `findAll()` take quadratic time on deeply nested documents (moderate) | yes, `find()` | cheerio-select runs every selector through `find()`. It is iterative, so nesting makes it slow and does not overflow the stack. The 10 s limit bounds it. `findAll()` is not called. |
| `domutils` | call stack overflow during text extraction (moderate) | yes | `.text()` calls `textContent()`, only on the first `<title>`. An HTML `<title>` holds only text, but one inside `<svg>` can hold nested elements. The overflow is a `RangeError`, refused as `document_too_complex`. |
| `domutils` | call stack overflow in `findOne()`, `existsOne()` and `getElementById()` (moderate) | no | cheerio and cheerio-select never call these. |
| `domutils` | comparing the positions of deeply nested nodes takes quadratic time (moderate) | no | Only `uniqueSort()` calls `compareDocumentPosition()`. cheerio-select uses it to merge separate queries, which needs a positional selector such as `:first` or `:eq()`. The lists here (`NOISE` and `main, [role=main]`) have none and run as one query. The cheerio methods that sort (`.add()`, `.parents()`, `.siblings()`) are not used. |
| `css-what` | accepts and re-emits raw CSS structural delimiters in selectors (moderate) | no | Only `parse()` is used, on selectors that are constants of this service. `stringify()`, which re-emits them, is never called. |
| `css-what` | deeply nested selectors overflow the parser call stack (moderate) | no | The selectors are constants without nested pseudo-classes such as `:not()` or `:is()`. |
| `css-what` | serializing deeply nested selector ASTs exhausts the call stack (moderate) | no | `stringify()` is never called by cheerio, cheerio-select or css-select. |

`parse5` had a high advisory too. cheerio 1.2.0 (its latest) still asks for version 7, so
`pnpm-workspace.yaml` overrides it with 8.1.1, which has the fix. Overriding `domutils` or `css-what`
breaks cheerio, so they stay; the worker bounds what the reachable ones can do.

## Cleaning

`src/utils/clean-text.ts` runs after every extractor. It unifies accents (NFC), line endings and special
spaces, removes invisible characters, collapses repeated spaces, cuts runs of more than 30 combining
marks — no script stacks more on one letter, and a longer run makes the normalization quadratic — and
limits blank lines to one. It never changes words, and it keeps paragraphs and list indentation, which
the chunker needs.

What belongs to one format, such as hyphenation in PDFs, stays in its extractor.

## Adding an extractor

Example with CSV.

**1. Create `src/extractors/csv.ts`:**

```ts
import { parse } from "csv-parse/sync";
import { AppError } from "../utils/errors.js";
import type { Extractor } from "./types.js";

export const csvExtractor: Extractor = {
	name: "csv",
	mimeTypes: ["text/csv"],
	extensions: [".csv"],

	async extract({ data }) {
		let rows: Record<string, string>[];
		try {
			rows = parse(data, { columns: true, bom: true });
		} catch (error) {
			throw new AppError(422, "extraction_failed", "The CSV could not be read.", undefined, {
				cause: error,
			});
		}
		// Repeating the column names makes each row understandable on its own, whatever chunk it is in.
		// The blank line makes each row a paragraph, so the chunker avoids cutting inside one.
		const text = rows
			.map((row) =>
				Object.entries(row)
					.map(([column, value]) => `${column}: ${value}`)
					.join("; "),
			)
			.join("\n\n");
		return { text };
	},
};
```

**2. Register it** in `createDefaultRegistry` (`src/extractors/registry.ts`):

```ts
.register(csvExtractor)
```

**3. Test it** in `test/unit/extractors.test.ts`: a normal file, accents, and a corrupted file, which
must give an `AppError` with status 422 and not a 500.

**4. Update** the table above and the formats in `src/routes/documents.ts`.

Think about how the text will be read **after being cut**. A chunk with loose values ("1200; 35; yes")
matches no question; "Plan: Basic; Price: 35" does.

### Other formats

- **DOCX**: [`mammoth`](https://www.npmjs.com/package/mammoth) converts to HTML, which can then go
  through `htmlExtractor`.
- **Notion**: it is not a file but an API with credentials, so it is not an extractor. Write a connector
  that exports pages as Markdown and sends them to `POST /v1/documents` with the page's URL in `source`.
