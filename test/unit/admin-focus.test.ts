import { describe, expect, it } from "vitest";
import {
	clearHeadingFocus,
	consumeHeadingFocus,
	requestHeadingFocus,
} from "../../admin/src/lib/focus.js";

describe("the heading focus request", () => {
	it("asks once and is taken once: the page that mounts later keeps the focus", () => {
		// Nothing is pending before any request.
		expect(consumeHeadingFocus()).toBe(false);
		requestHeadingFocus();
		expect(consumeHeadingFocus()).toBe(true);
		expect(consumeHeadingFocus()).toBe(false);
	});

	it("takes a request made while an earlier one was already taken", () => {
		requestHeadingFocus();
		requestHeadingFocus();
		expect(consumeHeadingFocus()).toBe(true);
		expect(consumeHeadingFocus()).toBe(false);
	});

	it("clears a request without taking it: a later change of page starts from none", () => {
		requestHeadingFocus();
		clearHeadingFocus();
		expect(consumeHeadingFocus()).toBe(false);
		// A request made after the clear is taken as usual.
		requestHeadingFocus();
		expect(consumeHeadingFocus()).toBe(true);
	});
});
