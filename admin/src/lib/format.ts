/**
 * The formats of the texts the panel shows. Pure module: no DOM, no React, tested with vitest.
 */

/**
 * An instant of the API, in the shape of the panel's tables: `YYYY-MM-DD HH:mm` in UTC, the time
 * zone the whole service keeps. A value that is not an instant is shown as it came, never as
 * "Invalid Date".
 */
export function formatUtcTimestamp(iso: string): string {
	const date = new Date(iso);
	if (Number.isNaN(date.getTime())) return iso;
	const pad = (value: number) => String(value).padStart(2, "0");
	return (
		`${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())} ` +
		`${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}`
	);
}

/** A search score, with the three decimals the search test shows. */
export function formatScore(score: number): string {
	return score.toFixed(3);
}

/**
 * A count with its noun, the way the panel shows it: singular at exactly 1, plural otherwise —
 * "1 chunk", "2 chunks", "0 documents". The list, the document page and the dialog all count
 * through it, so a single document never reads "1 chunks".
 */
export function formatCount(count: number, noun: string): string {
	return `${count} ${count === 1 ? noun : `${noun}s`}`;
}
