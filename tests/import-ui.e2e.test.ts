import { expect, test } from "@playwright/test";

test.use({ locale: "en-US" });

test("multipart preview, polling and expired sessions use the shared client", async ({
  page,
}) => {
  let state = "preview";
  let polls = 0;
  let expired = false;
  await page.route("**/api/v1/auth/**", (route) => {
    if (expired)
      return route.fulfill({ status: 401, json: { code: "HTTP_401" } });
    return route.fulfill({
      json: route.request().url().endsWith("/csrf")
        ? { csrfToken: "token" }
        : { authenticated: true },
    });
  });
  const counts = {
    created: 1,
    updated: 0,
    unchanged: 0,
    rejected: 1,
    duplicates: 0,
  };
  await page.route("**/api/v1/imports/products**", (route) => {
    const request = route.request();
    if (request.url().endsWith("/preview")) {
      expect(request.headers()["content-type"]).toContain(
        "multipart/form-data; boundary=",
      );
      expect(request.headers()["x-csrf-token"]).toBe("token");
      return route.fulfill({ json: { id: "synthetic", counts, errors: [] } });
    }
    if (request.url().endsWith("/confirm")) {
      state = "queued";
      return route.fulfill({ json: {} });
    }
    if (state === "queued" && ++polls > 1) state = "partial";
    return route.fulfill({
      json: [
        {
          id: "synthetic",
          filename: "synthetic.csv",
          created_at: "2026-12-28T00:00:00Z",
          state,
          counts,
          errors: [],
        },
      ],
    });
  });
  await page.goto("/sources");
  await page.locator('input[type="file"]').setInputFiles({
    name: "synthetic.csv",
    mimeType: "text/csv",
    buffer: Buffer.from("test"),
  });
  await page.getByRole("button", { name: "Preview import" }).click();
  await expect(page.getByText("Created: 1").first()).toBeVisible();
  await page.getByRole("button", { name: "Confirm import" }).click();
  await expect(page.getByText(/Partially completed/)).toBeVisible({
    timeout: 8000,
  });
  expect(polls).toBeGreaterThan(1);
  await page.reload();
  await expect(page.getByText(/Partially completed/)).toBeVisible();
  expired = true;
  await page.locator('input[type="file"]').setInputFiles({
    name: "synthetic.csv",
    mimeType: "text/csv",
    buffer: Buffer.from("test"),
  });
  await page.getByRole("button", { name: "Preview import" }).click();
  await expect(
    page.getByText("Your session has expired. Sign in again."),
  ).toBeVisible();
});
