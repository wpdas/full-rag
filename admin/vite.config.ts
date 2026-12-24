import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

/**
 * The panel is built into ../dist/admin-panel, which the API serves under /admin. The root is the
 * admin folder itself, resolved from this file, so the build does not depend on the directory the
 * command runs from.
 */
export default defineConfig({
	root: fileURLToPath(new URL(".", import.meta.url)),
	base: "/admin/",
	plugins: [react()],
	build: {
		outDir: "../dist/admin-panel",
		// The folder is outside the root: Vite would ask before emptying it, and it must.
		emptyOutDir: true,
		// Every asset is a file of its own, named with a hash; nothing is inlined.
		assetsInlineLimit: 0,
		sourcemap: false,
		modulePreload: { polyfill: false },
	},
	server: {
		proxy: {
			// changeOrigin stays false: the Host header keeps the one of the page, and the API's
			// same-origin check is not relaxed for development.
			"/admin/api": { target: "http://localhost:3333", changeOrigin: false },
		},
	},
});
