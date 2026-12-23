import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

describe("workspace", () => {
  it("keeps the frontend in SPA mode", async () => {
    const config = await readFile("apps/web/nuxt.config.ts", "utf8");
    expect(config).toMatch(/ssr:\s*false/);
  });
});
