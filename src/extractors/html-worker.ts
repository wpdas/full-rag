// Entry of the worker thread that parses HTML (see html.ts). It is its own file so the parent
// can point a Worker at it: from dist/ it is the compiled `html-worker.js`, from src/ it is the
// `html-worker.ts` loaded with tsx. The extraction itself is `extractHtml`, which the tests also
// call directly, without a worker.
import { parentPort } from "node:worker_threads";
import { extractHtml } from "./html.js";

if (!parentPort) {
	throw new Error("The HTML worker must run as a worker thread.");
}
const port = parentPort;

port.on("message", (message: { data?: Uint8Array; charset?: string }) => {
	try {
		const { text, title } = extractHtml({
			data: Buffer.from(message.data ?? new Uint8Array()),
			charset: message.charset,
		});
		port.postMessage({ ok: true, text, title });
	} catch (error) {
		if (error instanceof RangeError) {
			// Deeply nested HTML overflowed the stack. The document is too complex; no text of
			// it goes back to the caller or to the logs.
			port.postMessage({ ok: false, tooComplex: true });
		} else {
			const failure = error instanceof Error ? error : new Error(String(error));
			port.postMessage({ ok: false, name: failure.name, message: failure.message });
		}
	}
});
