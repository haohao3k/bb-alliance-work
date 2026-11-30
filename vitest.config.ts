import { defineConfig } from "vitest/config";

const includeE2e = process.env.BB_RUN_E2E === "1";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.{ts,tsx}"],
    exclude: includeE2e
      ? ["node_modules/**", "dist/**"]
      : ["node_modules/**", "dist/**", "tests/e2e-isolated.test.ts"],
  },
});
