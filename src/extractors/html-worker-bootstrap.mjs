// Bootstrap for worker threads that run from source (tsx, vitest). A worker thread does not
// inherit the loader of the parent process, and tsx does not register itself in workers on
// every Node version, so this plain JavaScript entry registers tsx first and then loads the
// TypeScript worker. In production the parent points the worker at the compiled
// `html-worker.js` instead, and tsx, a development dependency, is not needed.
import { register } from "tsx/esm/api";

register();
await import("./html-worker.ts");
