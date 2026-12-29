import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

/**
 * The repository documents what the service answers and what it does, and the fixes of #18 ask
 * for exact statements: the limits route with its two fields and the meaning of a limit of zero;
 * the keys route with an unreadable file and a missing one; and the wording of the README and of
 * the system design. The test reads the files as they are, so a doc that drifts from the service
 * fails here.
 */

async function doc(path: string): Promise<string> {
	return readFile(new URL(path, import.meta.url), "utf8");
}

/** The doc as one line: the files wrap their lines, and the statements cross the wraps. */
const plain = (text: string): string => text.replace(/\s+/g, " ");

/** The part of the doc under a heading, up to the next heading of level two or three. */
function section(text: string, heading: string): string {
	const start = text.indexOf(heading);
	expect(start, heading).toBeGreaterThanOrEqual(0);
	const rest = text.slice(start + heading.length);
	const end = rest.search(/\n#{2,3} /);
	return end === -1 ? rest : rest.slice(0, end);
}

describe("the API reference of the panel routes", () => {
	it("documents the answer of the limits route, and a limit of zero", async () => {
		const part = plain(
			section(await doc("../../docs/API_REFERENCE.md"), "### `GET /admin/api/limits`"),
		);
		// The two fields of the answer, and nothing else of the configuration.
		expect(part).toContain("max_upload_mb");
		expect(part).toContain("rate_limit_per_minute");
		expect(part).toContain("may be a fraction");
		expect(part).toContain("`0` means that the limit is off in this service");
	});

	it("documents the keys file unreadable and missing", async () => {
		const part = plain(
			section(await doc("../../docs/API_REFERENCE.md"), "### `GET /admin/api/keys`"),
		);
		// An unreadable file: 200 with the last good keys, as the tenants list does.
		expect(part).toContain("cannot be read");
		expect(part).toContain("answers `200` with the last good keys");
		// A missing file: no stored keys.
		expect(part).toContain("a missing file means no stored keys");
	});
});

describe("the wording of the README and of the system design", () => {
	it("says what the panel lists and helps with, plainly", async () => {
		const readme = plain(await doc("../../README.md"));
		expect(readme).not.toContain("list the API keys with the help of the service");
		expect(readme).toContain("list the API keys and read the built-in help");
	});

	it("keeps the creating, rotating and revoking with the command", async () => {
		const design = plain(await doc("../../docs/SYSTEM_DESIGN.md"));
		expect(design).not.toContain("creates, rotates and revokes stays with");
		expect(design).toContain(
			"creating, rotating and revoking keys stays with the `fullrag` command",
		);
	});
});
