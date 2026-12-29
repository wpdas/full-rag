import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/run.js";
import { cleanHarness, type Harness, harness, key } from "../helpers/cli-harness.js";

// The "Open the admin panel" item: it is in the menu only in a session round (FULLRAG_MENU=1),
// which is what the launcher's child round passes. The program validates the addresses of
// FULLRAG_ADMIN_URLS, lists them, and answers MENU_ADMIN_BASE + the index chosen (20 + index);
// the round — not the program — opens the address. The codes are named in scripts/fullrag too.
//
// In the menu of a session round the items are:
//   0 Create keys · 1 List keys · 2 Rotate a key · 3 Revoke a key · 4 List tenants ·
//   5 Open the admin panel · 6 Help · 7 Quit
// so the number key "6" chooses the admin item.

let h: Harness | undefined;
afterEach(async () => {
	if (h !== undefined) await cleanHarness(h);
	h = undefined;
});

describe("the admin item of the menu", () => {
	it("is in the menu only in a session round", async () => {
		h = await harness({
			interactive: true,
			tty: true,
			keys: [key.escape],
			env: { FULLRAG_MENU: "1" },
		});
		await runCli([], h.deps);
		const out = h.stdout();
		// The menu is there — the output is proved not to be empty — with the admin item.
		expect(out).toContain("❯ Create keys");
		expect(out).toContain("Open the admin panel");
		expect(out).toContain("open the panel in a browser");
	});

	it("is not in the menu without the session flag", async () => {
		h = await harness({ interactive: true, tty: true, keys: [key.escape] });
		await runCli([], h.deps);
		const out = h.stdout();
		// The menu is there; the admin item is not.
		expect(out).toContain("❯ Create keys");
		expect(out).not.toContain("Open the admin panel");
	});

	it("sits before Help", async () => {
		h = await harness({
			interactive: true,
			tty: true,
			keys: [key.escape],
			env: { FULLRAG_MENU: "1" },
		});
		await runCli([], h.deps);
		const out = h.stdout();
		const admin = out.indexOf("Open the admin panel");
		const help = out.indexOf("Help");
		expect(admin).toBeGreaterThanOrEqual(0);
		expect(admin).toBeLessThan(help);
	});
});

describe("choosing the admin item", () => {
	it("says the panel is off, how to turn it on, and answers 0", async () => {
		h = await harness({
			interactive: true,
			tty: true,
			// "6" chooses the admin item; Enter chooses it.
			keys: [key.char("6"), key.enter],
			// ENABLE_ADMIN absent: the panel is off.
			env: { FULLRAG_MENU: "1" },
		});
		expect(await runCli([], h.deps)).toBe(0);
		const out = h.stdout();
		expect(out).toContain("The admin panel is off");
		expect(out).toContain("ENABLE_ADMIN=true");
		expect(out).toContain("ADMIN_KEY");
		expect(out).toContain("make up");
	});

	it("says the panel is off for ENABLE_ADMIN=false too", async () => {
		h = await harness({
			interactive: true,
			tty: true,
			keys: [key.char("6"), key.enter],
			env: { FULLRAG_MENU: "1", ENABLE_ADMIN: "false" },
		});
		expect(await runCli([], h.deps)).toBe(0);
		expect(h.stdout()).toContain("The admin panel is off");
	});

	it("says the service publishes no address and answers 0 when none is valid", async () => {
		h = await harness({
			interactive: true,
			tty: true,
			keys: [key.char("6"), key.enter],
			// The panel is on, but FULLRAG_ADMIN_URLS is absent.
			env: { FULLRAG_MENU: "1", ENABLE_ADMIN: "true" },
		});
		expect(await runCli([], h.deps)).toBe(0);
		expect(h.stdout()).toContain("publishes no address");
	});

	it("drops hostile addresses and answers the index of the valid one", async () => {
		h = await harness({
			interactive: true,
			tty: true,
			// "6" chooses the admin item, Enter the item, Enter the only valid address.
			keys: [key.char("6"), key.enter, key.enter],
			env: {
				FULLRAG_MENU: "1",
				ENABLE_ADMIN: "true",
				// Only the first is a valid admin address: another host, no scheme, a port over
				// the range and a path after /admin are all dropped.
				FULLRAG_ADMIN_URLS:
					"http://localhost:3333/admin http://evil.com/admin ftp://x/admin http://localhost:99999/admin http://localhost:80/admin/extra",
			},
		});
		// The only valid address is at index 0: MENU_ADMIN_BASE + 0 = 20.
		expect(await runCli([], h.deps)).toBe(20);
		const out = h.stdout();
		expect(out).toContain("http://localhost:3333/admin");
		// The dropped ones never reach the screen.
		expect(out).not.toContain("evil.com");
		expect(out).not.toContain("ftp://");
		expect(out).not.toContain("99999");
		expect(out).not.toContain("/extra");
	});

	it("answers MENU_ADMIN_BASE + the index of the address chosen", async () => {
		h = await harness({
			interactive: true,
			tty: true,
			// "6" the admin item, Enter, down to the second address, Enter.
			keys: [key.char("6"), key.enter, key.down, key.enter],
			env: {
				FULLRAG_MENU: "1",
				ENABLE_ADMIN: "true",
				FULLRAG_ADMIN_URLS: "http://localhost:3333/admin http://192.168.1.5:3333/admin",
			},
		});
		expect(await runCli([], h.deps)).toBe(21);
	});

	it("goes back with Esc in the list of addresses", async () => {
		h = await harness({
			interactive: true,
			tty: true,
			// "6" the admin item, Enter, Esc in the address list.
			keys: [key.char("6"), key.enter, key.escape],
			env: {
				FULLRAG_MENU: "1",
				ENABLE_ADMIN: "true",
				FULLRAG_ADMIN_URLS: "http://localhost:3333/admin",
			},
		});
		// MENU_BACK, named in scripts/fullrag too.
		expect(await runCli([], h.deps)).toBe(11);
	});

	it("describes a non-localhost address as plain HTTP, readable at 80 columns", async () => {
		h = await harness({
			interactive: true,
			tty: true,
			// The default 80 columns: the description must be short enough to be read whole
			// next to the address — the menu cuts each line to the columns.
			keys: [key.char("6"), key.enter, key.escape],
			env: {
				FULLRAG_MENU: "1",
				ENABLE_ADMIN: "true",
				FULLRAG_ADMIN_URLS: "http://192.168.1.5:3333/admin",
			},
		});
		await runCli([], h.deps);
		// The address is on the screen, and the whole short warning with it.
		expect(h.stdout()).toContain("http://192.168.1.5:3333/admin");
		expect(h.stdout()).toContain("plain HTTP: the admin key is not encrypted");
		// The long sentence is the launcher's to print in full, never the menu's.
		expect(h.stdout()).not.toContain("crosses the network");
	});

	it("does not warn for a localhost address", async () => {
		h = await harness({
			interactive: true,
			tty: true,
			keys: [key.char("6"), key.enter, key.escape],
			env: {
				FULLRAG_MENU: "1",
				ENABLE_ADMIN: "true",
				FULLRAG_ADMIN_URLS: "http://localhost:3333/admin",
			},
		});
		await runCli([], h.deps);
		// The address is on the screen — the output is proved not to be empty — with no warning.
		expect(h.stdout()).toContain("http://localhost:3333/admin");
		expect(h.stdout()).not.toContain("plain HTTP");
	});
});
