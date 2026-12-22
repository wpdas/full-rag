import { lookup as dnsLookup } from "node:dns";
import http from "node:http";
import https from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { promisify } from "node:util";
import { brotliDecompress, gunzip, inflate } from "node:zlib";
import { VERSION } from "../version.js";
import { AppError } from "./errors.js";

/**
 * Downloads a URL given by a caller.
 *
 * This is where server-side request forgery (SSRF) would happen: the server can reach things the
 * caller cannot, such as Qdrant itself, a router, or a cloud metadata endpoint. The defense:
 *  - the address is checked in the DNS lookup of the connection itself. Checking the name first and
 *    connecting later would let the DNS answer change in between (DNS rebinding);
 *  - each redirect is followed by hand and goes through the same checks;
 *  - time, size and number of redirects are limited.
 */
export interface SafeFetchOptions {
	timeoutMs: number;
	maxBytes: number;
	allowPrivateHosts: boolean;
}

export interface FetchedResource {
	data: Buffer;
	mimeType: string;
	charset: string | undefined;
	/** Address after the redirects. */
	finalUrl: URL;
}

const MAX_REDIRECTS = 5;

const blocked = new BlockList();
for (const [network, prefix] of [
	["0.0.0.0", 8],
	["10.0.0.0", 8],
	["100.64.0.0", 10],
	["127.0.0.0", 8],
	["169.254.0.0", 16],
	["172.16.0.0", 12],
	["192.0.0.0", 24],
	["192.0.2.0", 24],
	["192.88.99.0", 24],
	["192.168.0.0", 16],
	["198.18.0.0", 15],
	["198.51.100.0", 24],
	["203.0.113.0", 24],
	["224.0.0.0", 4],
	["240.0.0.0", 4],
] as const) {
	blocked.addSubnet(network, prefix, "ipv4");
}

// Public IPv6 is allocated from 2000::/3; everything outside it is refused, which covers loopback,
// link-local, unique local, multicast, IPv4-mapped and NAT64 addresses.
const globalIpv6 = new BlockList();
globalIpv6.addSubnet("2000::", 3, "ipv6");
// Ranges inside 2000::/3 that embed an IPv4 address or are not routable.
blocked.addSubnet("2001::", 23, "ipv6");
blocked.addSubnet("2001:db8::", 32, "ipv6");
blocked.addSubnet("2002::", 16, "ipv6");

export function isPublicAddress(address: string): boolean {
	const family = isIP(address);
	if (family === 4) return !blocked.check(address, "ipv4");
	if (family === 6) return globalIpv6.check(address, "ipv6") && !blocked.check(address, "ipv6");
	return false;
}

const forbidden = () =>
	new AppError(422, "url_not_allowed", "The URL points to an address that is not public.");
const fetchFailed = (message: string, cause?: unknown) =>
	new AppError(422, "url_fetch_failed", message, undefined, { cause });
const tooLarge = () => new AppError(413, "payload_too_large", "The page or file is too large.");

/** DNS lookup that fails unless every address of the name is public. */
const publicOnlyLookup: LookupFunction = (hostname, options, callback) => {
	dnsLookup(hostname, { ...options, all: true }, (error, addresses) => {
		if (error) return callback(error, "", 4);
		const first = addresses[0];
		if (!first || !addresses.every(({ address }) => isPublicAddress(address))) {
			return callback(forbidden(), "", 4);
		}
		if (options.all) return callback(null, addresses);
		callback(null, first.address, first.family);
	});
};

export async function safeFetch(
	rawUrl: string,
	options: SafeFetchOptions,
): Promise<FetchedResource> {
	const signal = AbortSignal.timeout(options.timeoutMs);
	let url = parseUrl(rawUrl);

	for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
		const response = await request(url, options, signal);
		const status = response.statusCode ?? 0;

		if (status >= 300 && status < 400 && response.headers.location) {
			response.destroy();
			url = parseUrl(response.headers.location, url);
			continue;
		}
		if (status < 200 || status >= 300) {
			response.destroy();
			throw fetchFailed(`The URL answered with status ${status}.`);
		}

		const contentType = response.headers["content-type"] ?? "";
		const body = await readBody(response, options.maxBytes, signal);
		return {
			data: await decompress(body, response.headers["content-encoding"], options.maxBytes),
			mimeType: contentType.split(";")[0]?.trim().toLowerCase() ?? "",
			charset: /charset="?([^;"\s]+)/i.exec(contentType)?.[1],
			finalUrl: url,
		};
	}
	throw fetchFailed("The URL redirects too many times.");
}

function parseUrl(raw: string, base?: URL): URL {
	const url = URL.parse(raw, base?.href);
	if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password) {
		throw new AppError(
			422,
			"url_not_allowed",
			"Only http and https URLs without credentials are accepted.",
		);
	}
	return url;
}

function request(
	url: URL,
	options: SafeFetchOptions,
	signal: AbortSignal,
): Promise<http.IncomingMessage> {
	// Node skips the DNS lookup when the host is already an address, so that case is checked here.
	const host = url.hostname.replace(/^\[|\]$/g, "");
	if (!options.allowPrivateHosts && isIP(host) && !isPublicAddress(host)) throw forbidden();

	return new Promise((resolve, reject) => {
		const client = url.protocol === "https:" ? https : http;
		client
			.get(url, {
				signal,
				// A new connection each time: a pooled one would skip the lookup.
				agent: false,
				...(!options.allowPrivateHosts && { lookup: publicOnlyLookup }),
				headers: {
					"user-agent": `full-rag/${VERSION}`,
					accept: "text/html,application/pdf,text/markdown,text/plain;q=0.9,*/*;q=0.1",
					"accept-encoding": "gzip, deflate, br",
				},
			})
			.on("response", resolve)
			.on("error", (error) => reject(toAppError(error, signal)));
	});
}

async function readBody(
	response: http.IncomingMessage,
	maxBytes: number,
	signal: AbortSignal,
): Promise<Buffer> {
	const parts: Buffer[] = [];
	let size = 0;
	try {
		for await (const part of response) {
			size += part.length;
			if (size > maxBytes) throw tooLarge();
			parts.push(part);
		}
	} catch (error) {
		throw toAppError(error, signal);
	}
	return Buffer.concat(parts);
}

/** The limit applies again after decompression: a few kilobytes may expand to gigabytes. */
async function decompress(
	data: Buffer,
	encoding: string | undefined,
	maxOutputLength: number,
): Promise<Buffer> {
	const decoders = { gzip: gunzip, "x-gzip": gunzip, deflate: inflate, br: brotliDecompress };
	const name = encoding?.trim().toLowerCase() ?? "identity";
	if (name === "identity" || name === "") return data;
	const decoder = decoders[name as keyof typeof decoders];
	if (!decoder) throw fetchFailed("The URL answered with an unsupported compression.");
	try {
		return await promisify<Buffer, object, Buffer>(decoder)(data, { maxOutputLength });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE") throw tooLarge();
		throw fetchFailed("The answer of the URL could not be decompressed.", error);
	}
}

function toAppError(error: unknown, signal: AbortSignal): AppError {
	if (error instanceof AppError) return error;
	if (signal.aborted) return fetchFailed("The URL took too long to answer.", error);
	return fetchFailed("The URL could not be fetched.", error);
}
