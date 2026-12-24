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
the pool refuses the documents waiting in line and terminates the running ones on `app.close()`.
The limits are constants in that file, with no environment variable (a pool can be made with lower
limits, which the tests do to stay fast, never higher):

| Limit | Value | When it is reached |
| --- | --- | --- |
| Time per document | 10 s | the worker is terminated and the document is refused |
| Memory per worker | 512 MB old generation | the worker dies and the document is refused |
| Stack | the default size | deeply nested HTML overflows it into a `RangeError`, which is refused |
| Markdown sent back | 20,000,000 characters | nested lists multiply the text; the worker refuses the document instead of sending it back |
| Concurrent workers | 2 | the rest wait in line; the wait does not count against the 10 s |
| Waiting in line | 20 documents | `503 extractor_busy` with `retry-after: 10`; it may be tried again |
| Input size | `MAX_UPLOAD_MB` (20 MB by default) | `payload_too_large` (413), before parsing starts |

A refused document answers `422 document_too_complex`, with no text of the document in the error
or the log. The stack keeps its default size on purpose: a larger one can crash the whole process,
while the default turns deep nesting into a `RangeError` the worker turns into the same clean
refusal. Any other failure keeps the behaviour from before the worker: an opaque 500.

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
`cheerio`'s dependencies: `parse5` 7.3.0, `domutils` 3.2.2 and `css-what` 6.2.2. Whether this code
can reach each one, by which function, and what bounds it:

| Package | Advisory | Reachable here? | Why, and what limits it |
| --- | --- | --- | --- |
| `parse5` | denial of service through incorrect low-surrogate pairing (high) | yes | cheerio parses every document with parse5, so malformed HTML reaches it directly. The worker (time, memory, stack) bounds it. parse5 is 7.3.0 here and the advisory is open; the fix is in 8.1.1, and the override that moves it there waits for the operator — a frozen install fails with it. |
| `domutils` | excessive CPU use in `removeSubsets()` on many nodes (high) | no | neither cheerio nor cheerio-select calls `removeSubsets()`; the extractor's tree work uses `removeElement`, `getChildren` and `find`. |
| `domutils` | nested feed items multiply media objects in `getFeed()` (high) | no | the service does not parse feeds; `getFeed()` is never called. |
| `domutils` | `find()` and `findAll()` take quadratic time on deeply nested documents (moderate) | yes | cheerio-select runs every selector through `DomUtils.find` over the parsed tree. The worker time limit bounds a long run, and deep nesting overflows the stack into a refusal first. |
| `domutils` | call stack overflow during text extraction (moderate) | yes | `.text()` runs `textContent` over the tree; deep nesting overflows the stack into a `RangeError`, which the worker turns into `document_too_complex`. |
| `domutils` | call stack overflow in `findOne()`, `existsOne()` and `getElementById()` (moderate) | no | cheerio and cheerio-select never call these. |
| `domutils` | comparing the positions of deeply nested nodes takes quadratic time (moderate) | no | `compareDocumentPosition` runs inside `uniqueSort`, which cheerio-select calls only to merge several selector groups; every selector here is a single group, and the extractor does not use the merging traversals (`.siblings()`, `.add()`). |
| `css-what` | accepts and re-emits raw CSS structural delimiters in selectors (moderate) | no | css-what only compiles selectors, and every selector in this service is a constant (`NOISE`, `article`, `main`, `body`, `header`, `title`); none comes from the caller or the document. |
| `css-what` | deeply nested selectors overflow the parser call stack (moderate) | no | the constant selectors are short and flat; none is deeply nested. |
| `css-what` | serializing deeply nested selector ASTs exhausts the call stack (moderate) | no | the same: the selectors are constants, short and flat. |

Overriding `domutils` or `css-what` breaks cheerio 1.2.0 (its latest), so they stay; the worker
bounds what the reachable ones can do.

## Cleaning

`src/utils/clean-text.ts` runs after every extractor. It unifies accents (NFC), line endings and special
spaces, removes invisible characters, collapses repeated spaces and limits blank lines to one. It never
changes words, and it keeps paragraphs and list indentation, which the chunker needs.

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
