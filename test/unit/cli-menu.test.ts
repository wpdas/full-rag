import { afterEach, describe, expect, it } from "vitest";
import {
	basicCode,
	colorMode,
	dim,
	gradientAt,
	LOGO_COLORS,
	style,
	styleSelected,
} from "../../src/cli/color.js";
import { MENU_HINT, pick } from "../../src/cli/menu.js";
import { runCli } from "../../src/cli/run.js";
import { titleLines } from "../../src/cli/title.js";
import { cleanHarness, type Harness, harness, key } from "../helpers/cli-harness.js";

let h: Harness | undefined;
afterEach(async () => {
	if (h !== undefined) await cleanHarness(h);
	h = undefined;
});

describe("the color modes", () => {
	it("uses the basic colors for TERM=xterm with nothing else", () => {
		// Docker sets TERM=xterm inside the container: 16 colors, not none.
		expect(colorMode({ TERM: "xterm" }, true)).toBe("basic");
		expect(colorMode({ TERM: "screen" }, true)).toBe("basic");
	});

	it("keeps 256 and truecolor for the terminals that have them", () => {
		expect(colorMode({ TERM: "xterm-256color" }, true)).toBe("256");
		expect(colorMode({ TERM: "xterm", COLORTERM: "truecolor" }, true)).toBe("truecolor");
		expect(colorMode({ TERM: "xterm", COLORTERM: "24bit" }, true)).toBe("truecolor");
	});

	it("has no color with NO_COLOR, TERM=dumb or no terminal", () => {
		expect(colorMode({ TERM: "xterm-256color", NO_COLOR: "1" }, true)).toBe("none");
		expect(colorMode({ TERM: "xterm", NO_COLOR: "" }, true)).toBe("basic");
		expect(colorMode({ TERM: "dumb" }, true)).toBe("none");
		expect(colorMode({ TERM: "xterm-256color" }, false)).toBe("none");
		expect(colorMode({}, true)).toBe("none");
	});

	it("paints with the codes of the mode", () => {
		// The orange of the logo: the bright red of the 16 basic colors; the teal: cyan.
		expect(basicCode([255, 122, 89])).toBe(91);
		expect(basicCode([46, 196, 182])).toBe(36);
		expect(style("x", [255, 122, 89], "basic")).toBe("\x1b[91mx\x1b[0m");
		expect(styleSelected("x", "basic")).toBe("\x1b[1;36mx\x1b[0m");
		expect(dim("x", "basic")).toBe("\x1b[2mx\x1b[0m");
		expect(style("x", [255, 122, 89], "none")).toBe("x");
		expect(styleSelected("x", "none")).toBe("x");
		expect(dim("x", "none")).toBe("x");
	});
});

describe("the title", () => {
	it("is six lines that fit the columns the menu draws it at", () => {
		const lines = titleLines();
		expect(lines).toHaveLength(6);
		for (const line of lines) {
			// The art is 62 columns wide; the plain title takes over under 64.
			expect(line.length).toBeLessThanOrEqual(62);
			expect(line).toMatch(/[█╗╔═╚╝║]/);
		}
	});

	it("gradients from the orange of the logo to the teal", () => {
		expect(gradientAt(LOGO_COLORS, 0)).toEqual([255, 122, 89]);
		expect(gradientAt(LOGO_COLORS, 1)).toEqual([46, 196, 182]);
	});
});

describe("the menu drawing", () => {
	it("marks the selection, describes the items and hints", async () => {
		h = await harness({ interactive: true, tty: true, keys: [key.escape] });
		expect(await runCli([], h.deps)).toBe(0);
		const out = h.stdout();
		// The selected item has the marker; every item has its description.
		expect(out).toContain("❯ Create keys");
		expect(out).toContain("create one key, or a pair to search and index");
		expect(out).toContain("Quit");
		expect(out).toContain("leave the menu");
		expect(out).toContain(MENU_HINT);
		// The selection is on the first item: the second one has no marker.
		expect(out).not.toMatch(/❯\s+List keys/);
	});

	it("erases the menu and its hint when an item is chosen, keeping the title", async () => {
		h = await harness({ interactive: true, tty: true, keys: [key.down, key.enter] });
		expect(await runCli([], h.deps)).toBe(0);
		const out = h.stdout();
		// The title stays above; the redraw and the erase each go up over the menu block
		// (7 items and the hint) and clear it.
		expect(out).toContain("█");
		// biome-ignore lint/suspicious/noControlCharactersInRegex: the erase sequences of the menu.
		expect(out.match(/\x1b\[8A\x1b\[0J/g)).toHaveLength(2);
		expect(out).toContain("No keys");
	});
});

describe("pick", () => {
	it("renders items without descriptions plainly", async () => {
		h = await harness({ interactive: true, tty: true, keys: [key.enter] });
		const chosen = await pick(h.deps.io, h.deps.keys, ["first", "second"], "none");
		expect(chosen).toBe(0);
		const out = h.stdout();
		expect(out).toContain("❯ first");
		expect(out).toContain("second");
		// No descriptions: nothing padded after the labels.
		expect(out).toMatch(/❯ first\n/);
	});
});
