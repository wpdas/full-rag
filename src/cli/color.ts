/**
 * The colors of the menu title: the ones of the logo (docs/assets/logo-dark.svg), as a gradient
 * over the lines of the ASCII art. 256 colors or truecolor, only when the terminal has them.
 */

/** The logo colors, in the order of the gradient: light, muted, orange, teal. */
export const LOGO_COLORS = ["#F3F5FB", "#56607D", "#FF7A59", "#2EC4B6"] as const;

export type ColorMode = "truecolor" | "256" | "none";

/** Color when the terminal has it: not NO_COLOR, not TERM=dumb, and a terminal at all. */
export function colorMode(env: NodeJS.ProcessEnv, tty: boolean): ColorMode {
	if (!tty) return "none";
	if (env.NO_COLOR !== undefined && env.NO_COLOR !== "") return "none";
	if (env.TERM === "dumb") return "none";
	if (env.COLORTERM === "truecolor" || env.COLORTERM === "24bit") return "truecolor";
	if ((env.TERM ?? "").includes("256color")) return "256";
	return "none";
}

export type Rgb = readonly [number, number, number];

const hexToRgb = (hex: string): Rgb => {
	const value = Number.parseInt(hex.slice(1), 16);
	return [(value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff];
};

const lerp = (a: number, b: number, t: number) => Math.round(a + (b - a) * t);

/** The color of one line of the art: a piecewise linear path through the stops of the logo. */
export function gradientAt(colors: readonly string[], at: number): Rgb {
	const stops = colors.map(hexToRgb);
	const last = stops[stops.length - 1];
	if (last === undefined) return [255, 255, 255];
	const scaled = Math.min(Math.max(at, 0), 1) * (stops.length - 1);
	const index = Math.min(Math.floor(scaled), stops.length - 2);
	const rest = scaled - index;
	const from = stops[index] ?? last;
	const to = stops[index + 1] ?? last;
	return [lerp(from[0], to[0], rest), lerp(from[1], to[1], rest), lerp(from[2], to[2], rest)];
}

/** The levels of the 6x6x6 cube of the xterm palette. */
const CUBE_LEVELS = [0, 95, 135, 175, 215, 255];

const nearestLevel = (value: number): number => {
	let best = 0;
	let bestDiff = Number.POSITIVE_INFINITY;
	for (const [level, candidate] of CUBE_LEVELS.entries()) {
		const diff = Math.abs(value - candidate);
		if (diff < bestDiff) {
			bestDiff = diff;
			best = level;
		}
	}
	return best;
};

/** The index of the nearest color of the 256-color palette (the cube, index 16 to 231). */
export function rgbTo256([r, g, b]: Rgb): number {
	return 16 + 36 * nearestLevel(r) + 6 * nearestLevel(g) + nearestLevel(b);
}

/** One line of text in a color, or the text itself when the terminal has no color. */
export function style(text: string, rgb: Rgb, mode: ColorMode): string {
	if (mode === "none") return text;
	if (mode === "truecolor") {
		return `\x1b[38;2;${rgb[0]};${rgb[1]};${rgb[2]}m${text}\x1b[0m`;
	}
	return `\x1b[38;5;${rgbTo256(rgb)}m${text}\x1b[0m`;
}
