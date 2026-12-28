/**
 * The title of the menu: FULL RAG in block letters, six lines of 62 columns, as the logo does
 * it. The letters are the FIGlet "standard" faces of F, U, L, L, R, A, G.
 */

const TITLE_LINES = [
	"███████╗██╗   ██╗██╗     ██╗         ██████╗  █████╗  ██████╗",
	"██╔════╝██║   ██║██║     ██║         ██╔══██╗██╔══██╗██╔════╝",
	"█████╗  ██║   ██║██║     ██║         ██████╔╝███████║██║  ███╗",
	"██╔══╝  ██║   ██║██║     ██║         ██╔══██╗██╔══██║██║   ██║",
	"██║     ╚██████╔╝███████╗███████╗    ██║  ██║██║  ██║╚██████╔╝",
	"╚═╝      ╚═════╝ ╚══════╝╚══════╝    ╚═╝  ╚═╝╚═╝  ╚═╝ ╚═════╝",
] as const;

/** The title in ASCII art: six lines, trimmed at the right. */
export function titleLines(): string[] {
	return TITLE_LINES.map((line) => line.replace(/\s+$/, ""));
}
