// Entry of the worker thread that parses HTML (see html.ts). It is its own file so the parent
// can point a Worker at it: from dist/ it is the compiled `html-worker.js`, from src/ it is the
// `html-worker.ts` loaded with tsx. The extraction itself is `extractHtml`, which the tests also
// call directly, without a worker.
import { parentPort } from "node:worker_threads";
import { extractHtml, MAX_MARKDOWN_CHARS } from "./html.js";

if (!parentPort) {
	throw new Error("The HTML worker must run as a worker thread.");
}
const port = parentPort;

port.on("message", (message: { data?: Uint8Array; charset?: string }) => {
	try {
		const received = message.data ?? new Uint8Array();
		// Buffer.from(d.buffer, d.byteOffset, d.byteLength) wraps the bytes the structured clone
		// already copied for this thread, instead of copying them a third time.
		const { text, title } = extractHtml({
			data: Buffer.from(received.buffer, received.byteOffset, received.byteLength),
			charset: message.charset,
		});
		// Nested lists multiply the text of a page: over the limit the document is refused here,
		// instead of sending a huge string back to the parent.
		if (text.length > MAX_MARKDOWN_CHARS) {
			port.postMessage({ ok: false, tooComplex: true });
			return;
		}
		port.postMessage({ ok: true, text, title });
	} catch (error) {
		if (error instanceof RangeError) {
			// Deeply nested HTML overflowed the stack. The document is too complex; no text of
			// it goes back to the caller or to the logs.
			port.postMessage({ ok: false, tooComplex: true });
		} else {
			// The stack goes back for the log of the parent, message and all: neither holds the
			// document. The only error that could reflect the document is the RangeError above
			// — deeply nested HTML overflowing the stack — and it is refused without any text.
			// What reaches here is an encoding error, whose message quotes the charset label at
			// fault: the sniffer ignores a label it does not know and reads with the default
			// encoding, so the label quoted is a known one — a name like "x-user-defined" —
			// never the document's text. The stack frames below the message are code locations.
			const failure = error instanceof Error ? error : new Error(String(error));
			port.postMessage({
				ok: false,
				name: failure.name,
				message: failure.message,
				stack: failure.stack,
			});
		}
	}
});
