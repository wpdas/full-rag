import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { isPublicAddress, safeFetch } from "../../src/utils/safe-fetch.js";

const options = { timeoutMs: 2000, maxBytes: 1000, allowPrivateHosts: true };
const strict = { ...options, allowPrivateHosts: false };
let server: Server;
let base: string;
let hits = 0;

beforeAll(async () => {
	server = createServer((req, res) => {
		hits++;
		const redirect = (location: string) => res.writeHead(302, { location }).end();
		if (req.url === "/page") {
			res.setHeader("content-type", "text/html; charset=ISO-8859-1");
			return res.end("hello");
		}
		if (req.url === "/redirect") return redirect("/page");
		if (req.url === "/loop") return redirect("/loop");
		if (req.url === "/to-file") return redirect("file:///etc/passwd");
		if (req.url === "/big") return res.end("x".repeat(5000));
		if (req.url === "/bomb") {
			res.setHeader("content-encoding", "gzip");
			return res.end(gzipSync("x".repeat(100_000)));
		}
		if (req.url === "/slow") return;
		res.writeHead(404).end();
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
	server.closeAllConnections();
	server.close();
});

describe("isPublicAddress", () => {
	it.each(["1.1.1.1", "172.32.0.1", "2606:4700:4700::1111"])("accepts %s", (address) => {
		expect(isPublicAddress(address)).toBe(true);
	});
	it.each([
		"127.0.0.1",
		"10.1.2.3",
		"172.20.0.2",
		"192.168.0.1",
		"169.254.169.254",
		"100.64.0.1",
		"0.0.0.0",
		"::1",
		"::ffff:127.0.0.1",
		"::ffff:8.8.8.8",
		"fe80::1",
		"fd00::1",
		"64:ff9b::7f00:1",
		"2002:7f00:1::",
		"not-an-ip",
	])("refuses %s", (address) => {
		expect(isPublicAddress(address)).toBe(false);
	});
});

describe("safeFetch", () => {
	it("follows redirects and reports the type", async () => {
		const page = await safeFetch(`${base}/redirect`, options);
		expect(page).toMatchObject({ mimeType: "text/html", charset: "ISO-8859-1" });
		expect(page.data.toString()).toBe("hello");
		expect(page.finalUrl.pathname).toBe("/page");
	});

	it("never connects to a private address", async () => {
		const { port } = new URL(base);
		const before = hits;
		for (const host of [
			"127.0.0.1",
			"localhost",
			"2130706433",
			"0x7f.1",
			"[::1]",
			"[::ffff:127.0.0.1]",
		]) {
			await expect(safeFetch(`http://${host}:${port}/page`, strict)).rejects.toMatchObject({
				code: "url_not_allowed",
			});
		}
		expect(hits).toBe(before);
	});

	it.each([
		["/to-file", "url_not_allowed"],
		["/loop", "url_fetch_failed"],
		["/missing", "url_fetch_failed"],
		["/big", "payload_too_large"],
		["/bomb", "payload_too_large"],
	])("refuses %s with %s", async (path, code) => {
		await expect(safeFetch(base + path, options)).rejects.toMatchObject({ code });
	});

	it("gives up after the timeout", async () => {
		await expect(safeFetch(`${base}/slow`, { ...options, timeoutMs: 100 })).rejects.toMatchObject({
			message: expect.stringContaining("too long"),
		});
	});
});
