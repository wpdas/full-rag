import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

/**
 * The styles of the panel below 720 px, the tabs of the help and the outline of a heading are
 * cascade: the fake DOM of the page tests has none. This test reads the stylesheet the panel
 * builds from, so the rules the fixes of #18 ask for are there, and the media query comes after
 * the base rules it changes: at the same specificity the rule that comes last wins, and a base
 * min-width after the block would put the tables back over the width of a phone.
 */

async function styles(): Promise<string> {
	return readFile(new URL("../../admin/src/styles.css", import.meta.url), "utf8");
}

/** The body of the first rule whose selector holds `selector`, braces balanced. */
function ruleBody(css: string, selector: string): string {
	const at = css.indexOf(selector);
	expect(at, selector).toBeGreaterThanOrEqual(0);
	const open = css.indexOf("{", at);
	expect(open, selector).toBeGreaterThanOrEqual(0);
	let depth = 0;
	for (let index = open; index < css.length; index++) {
		const char = css[index];
		if (char === "{") depth++;
		else if (char === "}") {
			depth--;
			if (depth === 0) return css.slice(open + 1, index);
		}
	}
	throw new Error(`the rule of ${selector} has no end`);
}

/**
 * The body of the rule of `css` whose selector names `table`: the name on its own, before the
 * comma or the brace of the selector. The grouped selector of the help tables names each table on
 * its own line, and the name inside another selector — `.keys-table thead` — is not the rule of
 * the table.
 */
function tableRule(css: string, table: string): string {
	const match = new RegExp(`\\.${table}\\s*[,{]`).exec(css);
	if (match === null) throw new Error(`no rule of ${table} in the block`);
	const open = css.indexOf("{", match.index);
	if (open < 0) throw new Error(`the rule of ${table} has no opening brace`);
	let depth = 0;
	for (let index = open; index < css.length; index++) {
		const char = css[index];
		if (char === "{") depth++;
		else if (char === "}") {
			depth--;
			if (depth === 0) return css.slice(open + 1, index);
		}
	}
	throw new Error(`the rule of ${table} has no end`);
}

describe("the styles of the panel", () => {
	it("wraps the tabs to a second row, and keeps each label on one line", async () => {
		const css = await styles();
		expect(ruleBody(css, ".tabs {")).toContain("flex-wrap: wrap");
		expect(ruleBody(css, ".tabs a {")).toContain("white-space: nowrap");
	});

	it("draws no outline on a heading focused by the program", async () => {
		const css = await styles();
		expect(ruleBody(css, 'h1[tabindex="-1"]:focus-visible {')).toContain("outline: none");
		// Every control keeps its own outline: the global one is not touched.
		expect(ruleBody(css, ":focus-visible {")).toContain("outline: 3px solid #0e9594");
	});

	it("keeps the link of the empty-list note an ordinary link", async () => {
		const css = await styles();
		// The tenant links are the direct children of the nav; the link of the note, inside the
		// sentence of the note, is not matched by them and keeps the style of a link.
		expect(css).toContain(".tenants > a {");
		expect(css).not.toMatch(/(^|\n)\s*\.tenants a[,{]/);
	});

	it("puts the media query after the base rules it changes", async () => {
		const css = await styles();
		const media = css.indexOf("@media (max-width: 719.98px)");
		expect(media).toBeGreaterThanOrEqual(0);
		expect(media).toBeGreaterThan(css.indexOf(".keys-table {"));
		expect(media).toBeGreaterThan(css.indexOf(".help-table {"));
		expect(media).toBeGreaterThan(css.indexOf(".terms-table {"));
		expect(media).toBeGreaterThan(css.indexOf(".commands-table {"));
		expect(media).toBeGreaterThan(css.indexOf(".errors-table {"));
	});

	it("makes the keys cards and the help rows fit a phone", async () => {
		const css = await styles();
		const media = ruleBody(css, "@media (max-width: 719.98px) {");
		// One card per key: the border on the four sides, the radius and the padding of the
		// design, and 12 px between the cards.
		expect(media).toContain("border: 1px solid #dde2ec");
		expect(media).toContain("border-radius: 8px");
		expect(media).toContain("padding: 14px 16px");
		expect(media).toContain("gap: 12px");
		// The two columns of the card: the label of 80 px, the value beside it.
		expect(media).toContain("grid-template-columns: 80px minmax(0, 1fr)");
		// No sideways scroll in any table of the panel: each table that carries the min-width of
		// the wide screen loses it below 720 px, by name — a reset tied to the name of the table,
		// so a table dropped from the reset fails here. The documents table carries no min-width
		// of its own, and has nothing to lose.
		for (const table of ["keys-table", "terms-table", "commands-table", "errors-table"]) {
			expect(tableRule(media, table), table).toContain("min-width: 0");
		}
	});
});
