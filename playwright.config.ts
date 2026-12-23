import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./tests",
  testMatch: "**/*.e2e.test.ts",
  use: {
    baseURL: "http://127.0.0.1:4173",
    launchOptions: { chromiumSandbox: true },
  },
  webServer: {
    command: "node tests/serve-static.mjs",
    url: "http://127.0.0.1:4173",
    reuseExistingServer: false,
  },
});
