/**
 * The colors of the menu: the title is a gradient over the lines of the ASCII art, from the
 * orange to the teal of the logo (docs/assets/logo-dark.svg). The terminal decides the palette:
 * truecolor or 256 colors when it has them, the 16 basic colors for TERM=xterm and friends, and
 * no color at all with NO_COLOR, TERM=dumb or no terminal.
 */

/** The logo colors of the gradient, top to bottom: orange, teal. */
export const LOGO_COLORS = ["#FF7A59", "#2EC4B6"] as const;

export type ColorMode = "truecolor" | "256" | "basic" | "none";

/**
 * Color when the terminal has it. TERM=xterm with nothing else means the 16 basic colors, which
 * the launcher passes on as it is; TERM_PROGRAM is not needed.
 */
export function colorMode(env: NodeJS.ProcessEnv, tty: boolean): ColorMode {
	if (!tty) return "none";
	if (env.NO_COLOR !== undefined && env.NO_COLOR !== "") return "none";
	if (env.TERM === "dumb") return "none";
	if (env.COLORTERM === "truecolor" || env.COLORTERM === "24bit") return "truecolor";
	if ((env.TERM ?? "").includes("256color")) return "256";
	if (env.TERM !== undefined && env.TERM !== "") return "basic";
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

/**
 * The ANSI foreground codes of the six hues, in hue order — red, yellow, green, cyan, blue,
 * magenta — which are not in that order in the palette: 1, 3, 2, 6, 4, 5.
 */
const HUE_CODES = [1, 3, 2, 6, 4, 5] as const;

/**
 * The code of the nearest basic color, by hue: the 16 hold six hues, and a color far from gray
 * takes the nearest of them, bright (90-97) when it is light and normal (30-37) when it is dark;
 * a gray takes a gray. Distance in raw RGB would pick the light grays for every saturated color.
 */
export function basicCode([r, g, b]: Rgb): number {
	const max = Math.max(r, g, b);
	const min = Math.min(r, g, b);
	if (max - min < 30) return min > 160 ? 37 : 90;
	let hue: number;
	const diff = max - min;
	if (max === r) hue = (60 * ((((g - b) / diff) % 6) + 6)) % 360;
	else if (max === g) hue = 60 * ((b - r) / diff + 2);
	else hue = 60 * ((r - g) / diff + 4);
	const index = Math.round(hue / 60) % 6;
	const code = HUE_CODES[index] ?? 1;
	return (max > 220 ? 90 : 30) + code;
}

/** The teal of the logo, in RGB: the color of the selected menu item. */
const TEAL: Rgb = [46, 196, 182];

/** One line of text in a color, or the text itself when the terminal has no color. */
export function style(text: string, rgb: Rgb, mode: ColorMode): string {
	if (mode === "none") return text;
	if (mode === "truecolor") {
		return `\x1b[38;2;${rgb[0]};${rgb[1]};${rgb[2]}m${text}\x1b[0m`;
	}
	if (mode === "256") return `\x1b[38;5;${rgbTo256(rgb)}m${text}\x1b[0m`;
	return `\x1b[${basicCode(rgb)}m${text}\x1b[0m`;
}

/** The selected menu item: teal and bold. */
export function styleSelected(text: string, mode: ColorMode): string {
	if (mode === "none") return text;
	const color =
		mode === "truecolor"
			? "38;2;46;196;182"
			: mode === "256"
				? `38;5;${rgbTo256(TEAL)}`
				: `${basicCode(TEAL)}`;
	return `\x1b[1;${color}m${text}\x1b[0m`;
}

/** Dim text, the descriptions of the menu and its hint: SGR 2 where there is color. */
export function dim(text: string, mode: ColorMode): string {
	if (mode === "none") return text;
	return `\x1b[2m${text}\x1b[0m`;
}
