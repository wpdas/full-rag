import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		projects: [
			{ test: { name: "unit", include: ["test/unit/**/*.test.ts"] } },
			{
				// Needs a running Qdrant (`make db-only`). Each file uses its own collection.
				test: {
					name: "integration",
					include: ["test/integration/**/*.test.ts"],
					testTimeout: 20_000,
					hookTimeout: 30_000,
				},
			},
		],
	},
});
