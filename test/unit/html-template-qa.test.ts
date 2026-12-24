// The text the extractor gives and the one before the worker, when the root is an element named
// `template`: an HTML template keeps its content apart, a template inside <svg> or <math> does
// not.
import { expect, it } from "vitest";
import { extractHtml } from "../../src/extractors/html.js";
import { extractOnMain } from "../helpers/html-main-reference.js";

const pages = {
	"html template as the root": '<template role="main"><nav>Menu</nav></template><p>Valor</p>',
	"html template with deeper noise":
		'<template role="main"><div><style>x{}</style><nav>Menu</nav>a</div></template><p>Valor</p>',
	"svg template, which has no template content":
		'<svg><template role="main"><style>x{}</style><nav>Menu</nav><p>a</p></template></svg>',
	"math template":
		'<math><template role="main"><script>x()</script><div hidden>segredo</div></template></math>',
};

it.each(Object.entries(pages))("gives the same text as before the worker: %s", (_name, html) => {
	const data = Buffer.from(html);
	expect(extractHtml({ data })).toEqual(extractOnMain({ data }));
});
