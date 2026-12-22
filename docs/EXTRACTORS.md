# Extractors

An extractor turns one file format into text. The rest of the pipeline does not know formats:

```
bytes -> registry -> extractor -> cleanText -> chunkText -> embeddings
```

## Available

| Extractor | Extensions | How it works |
| --- | --- | --- |
| `pdf` | `.pdf` | `pdf-parse`; rejoins words hyphenated at the end of a line |
| `html` | `.html`, `.htm` | `cheerio` isolates the content, `turndown` writes Markdown |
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
