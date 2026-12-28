import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import { lineReader, readAll } from "../../src/cli/io.js";

/** A stream of chunks, as a pipe delivers them: any split, with or without a final newline. */
const streamOf = (chunks: string[]): Readable => Readable.from(chunks);

describe("lineReader", () => {
	it("reads several lines of one chunk, one per call", async () => {
		const line = lineReader(streamOf(["a\nb\nc\n"]));
		expect(await line()).toBe("a");
		expect(await line()).toBe("b");
		expect(await line()).toBe("c");
		expect(await line()).toBe(null);
	});

	it("keeps the remainder between chunks", async () => {
		// The chunks are not line-aligned: "cd" and "ef" join into one line.
		const line = lineReader(streamOf(["ab\ncd", "\nef\ngh"]));
		expect(await line()).toBe("ab");
		expect(await line()).toBe("cd");
		expect(await line()).toBe("ef");
		expect(await line()).toBe("gh");
		expect(await line()).toBe(null);
	});

	it("reads the last partial line, without a final newline", async () => {
		const line = lineReader(streamOf(["x\ny"]));
		expect(await line()).toBe("x");
		expect(await line()).toBe("y");
		// The end answers null, and stays answered.
		expect(await line()).toBe(null);
		expect(await line()).toBe(null);
	});

	it("answers two questions from one chunk", async () => {
		const line = lineReader(streamOf(["first\nsecond\n"]));
		expect(await line()).toBe("first");
		expect(await line()).toBe("second");
	});

	it("strips the carriage return of a terminal line", async () => {
		const line = lineReader(streamOf(["tenant\r\n"]));
		expect(await line()).toBe("tenant");
	});
});

describe("readAll", () => {
	it("reads the whole input, in any number of chunks", async () => {
		const all = readAll(streamOf(["{", '\n"a": 1', "}\n"]));
		expect(await all()).toBe('{\n"a": 1}\n');
	});

	it("reads an empty input as empty", async () => {
		expect(await readAll(streamOf([]))()).toBe("");
	});
});
