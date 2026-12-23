import { expect, test } from "@playwright/test";

test("loads the built SPA", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "FettleLog" })).toBeVisible();
});
