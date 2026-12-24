// QA (task 5): the one difference found between the text on main and the new one.
import { expect, it } from "vitest";
import { extractHtml } from "../../src/extractors/html.js";
import { extractOnMain } from "../helpers/html-main-reference.js";

it('gives the same text for a <template role="main"> chosen as the root', () => {
	const data = Buffer.from('<template role="main"><nav>Menu</nav></template><p>Valor</p>');
	expect(extractHtml({ data })).toEqual(extractOnMain({ data }));
});
