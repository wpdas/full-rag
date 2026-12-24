import type { Dirent } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyBaseLogger, FastifyReply, FastifyRequest } from "fastify";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { AppError } from "../utils/errors.js";

/** The error code and the message of the 503 that answers before the panel is built. */
export const PANEL_NOT_BUILT_CODE = "panel_not_built";
export const PANEL_NOT_BUILT_MESSAGE = "Run pnpm build.";

/**
 * Where the built panel lives, by default. Resolved from this file, so it is the same folder
 * whether the code runs from src/ (tsx) or from dist/ (node): both sit two levels below the
 * repository, and `../../dist/admin-panel` is the repository's `dist/admin-panel` in both.
 */
export const defaultPanelDir = fileURLToPath(new URL("../../dist/admin-panel", import.meta.url));

/**
 * The policy of the panel: no inline script, no style, no image, no connection and no form action
 * but the files of the panel itself; it can never be framed. The API answers of /admin/api keep
 * their own headers: this plugin answers the pages and their assets only.
 */
const CONTENT_SECURITY_POLICY =
	"default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";

/** The content type of every extension the built panel can hold. */
const CONTENT_TYPES: Record<string, string> = {
	".html": "text/html; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".mjs": "text/javascript; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".svg": "image/svg+xml",
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
	".ico": "image/x-icon",
	".woff": "font/woff",
	".woff2": "font/woff2",
	".ttf": "font/ttf",
	".txt": "text/plain; charset=utf-8",
};

const contentTypeOf = (name: string): string =>
	CONTENT_TYPES[extname(name).toLowerCase()] ?? "application/octet-stream";

interface PanelFile {
	bytes: Buffer;
	contentType: string;
}

/**
 * Reads the whole folder into memory once, at the start. A request is then answered from the Map
 * by an exact name, and a request never becomes a path on disk: an encoded traversal like
 * `..%2f..%2fpackage.json` is simply a name the Map does not hold, and answers the 404 of the
 * service. A folder that is missing or unreadable gives an empty Map, and the panel answers 503.
 * A single file that cannot be read does not stop the service: a warning names it and the panel
 * is served without it.
 */
async function loadPanel(dir: string, log: FastifyBaseLogger): Promise<Map<string, PanelFile>> {
	const files = new Map<string, PanelFile>();
	const walk = async (current: string, prefix: string): Promise<void> => {
		let entries: Dirent[];
		try {
			entries = await readdir(current, { withFileTypes: true });
		} catch {
			return; // missing or unreadable: there is nothing to serve from here
		}
		for (const entry of entries) {
			if (entry.isDirectory()) {
				await walk(join(current, entry.name), `${prefix}${entry.name}/`);
			} else if (entry.isFile()) {
				try {
					const bytes = await readFile(join(current, entry.name));
					files.set(`${prefix}${entry.name}`, { bytes, contentType: contentTypeOf(entry.name) });
				} catch {
					// An unreadable file must not stop the service: the warning names it.
					log.warn(
						{ file: join(current, entry.name) },
						"The admin panel file could not be read; /admin serves without it.",
					);
				}
			}
		}
	};
	await walk(dir, "");
	return files;
}

/**
 * The pages of the admin panel, registered under /admin only when ENABLE_ADMIN is true.
 *
 * The built files are read once into a Map and served by exact name; nothing else under /admin
 * exists, so /admin/api keeps its own JSON 404 and 401, and the panel keeps its place in the URL
 * hash: there is no fallback to index.html. Every answer carries the policy of the panel, even an
 * error, and every route stays out of the OpenAPI document.
 */
export const adminPagesRoutes: FastifyPluginAsyncZod<{ panelDir?: string }> = async (
	app,
	{ panelDir },
) => {
	const dir = panelDir ?? defaultPanelDir;
	const files = await loadPanel(dir, app.log);
	const built = files.has("index.html");
	if (!built) {
		// The warning names the folder, never a key: configuration errors end up in logs.
		app.log.warn(
			{ dir },
			`The admin panel folder has no index.html; /admin answers 503. ${PANEL_NOT_BUILT_MESSAGE}`,
		);
	}

	// Hide every page route from the OpenAPI document at once, like the routes of /admin/api.
	app.addHook("onRoute", (routeOptions) => {
		routeOptions.schema = { ...routeOptions.schema, hide: true };
	});

	// The headers of every answer of the panel, the errors included.
	app.addHook("onRequest", async (_request, reply) => {
		reply.header("content-security-policy", CONTENT_SECURITY_POLICY);
		reply.header("x-content-type-options", "nosniff");
		reply.header("referrer-policy", "same-origin");
		reply.header("x-frame-options", "DENY");
	});

	const answer =
		(name: string, cacheControl: string) =>
		async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
			if (!built) throw new AppError(503, PANEL_NOT_BUILT_CODE, PANEL_NOT_BUILT_MESSAGE);
			const file = files.get(name);
			if (file === undefined) {
				// The same 404 the not-found handler gives: an unknown name is not a route.
				throw new AppError(
					404,
					"route_not_found",
					`${request.method} ${request.url.split("?")[0]} does not exist.`,
				);
			}
			reply.header("cache-control", cacheControl).type(file.contentType).send(file.bytes);
		};

	// Under the prefix, one route at "/" answers both /admin and /admin/: Fastify registers the
	// two, and the panel answers the index at either.
	app.get("/", answer("index.html", "no-cache"));
	app.get(
		"/assets/:file",
		// The name is one segment; the Map decides what it is, and a request never becomes a
		// path on disk.
		{ schema: { params: z.object({ file: z.string() }) } },
		async (request, reply) => {
			await answer(`assets/${request.params.file}`, "public, max-age=31536000, immutable")(
				request,
				reply,
			);
		},
	);
};
