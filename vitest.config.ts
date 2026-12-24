import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";

export default defineConfig({
  resolve: {
    alias: {
      "@fettlelog/contracts": fileURLToPath(
        new URL("./packages/contracts/src/index.ts", import.meta.url),
      ),
    },
  },
  test: {
    include: [
      "tests/**/*.unit.test.ts",
      "apps/api/tests/**/*.unit.test.ts",
      "apps/web/tests/**/*.unit.test.ts",
    ],
  },
});
