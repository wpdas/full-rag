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
The limits are constants in that file, with no environment variable:

| Limit | Value | When it is reached |
| --- | --- | --- |
| Time per document | 10 s | the worker is terminated and the document is refused |
| Memory per worker | 512 MB old generation | the worker dies and the document is refused |
| Stack | the default size | deeply nested HTML overflows it into a `RangeError`, which is refused |
| Concurrent workers | 2 | the rest wait in line; the wait does not count against the 10 s |
| Input size | `MAX_UPLOAD_MB` (20 MB by default) | `payload_too_large` (413), before parsing starts |

A refused document answers `422 document_too_complex`, with no text of the document in the error
or the log. The stack keeps its default size on purpose: a larger one can crash the whole process,
while the default turns deep nesting into a `RangeError` the worker turns into the same clean
refusal. Any other failure keeps the behaviour from before the worker: an opaque 500.

**The advisories.** `pnpm audit --prod` reports advisories that reach this service only through
`cheerio`'s dependencies. Whether this code can reach each one, and what bounds it:

| Package | Advisory range | Reachable here? | Why, and what limits it |
| --- | --- | --- | --- |
| `parse5` | `< 8.1.1` | yes | cheerio parses every document with parse5 and serialises it back, so hostile HTML reaches it directly. The `pnpm-workspace.yaml` override moves it to 8.1.1; the worker (time, memory, stack) bounds it in any case. |
| `domutils` | `<= 4.0.2` | yes | cheerio uses it for the tree operations the extractor makes (`remove`, text, traversal), which run over the parsed document. Overriding it breaks cheerio 1.2.0, so it stays; the worker bounds any deep recursion or long run. |
| `css-what` | `< 8.1.0` | no | it only compiles CSS selectors. Every selector in this service is a constant (`NOISE`, `article`, `main`, `body`, `header`, `title`); a selector never comes from the caller or the document. |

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
