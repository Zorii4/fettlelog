import { expect, test } from "@playwright/test";

test("changing a file or a failed preview cannot confirm an older plan", async ({
  page,
}) => {
  await page.route("**/api/v1/auth/session", (route) =>
    route.fulfill({ json: { authenticated: true, workspaceId: "test" } }),
  );
  await page.route("**/api/v1/auth/csrf", (route) =>
    route.fulfill({ json: { csrfToken: "test-token" } }),
  );
  await page.route("**/api/v1/imports/products", (route) =>
    route.fulfill({ json: [] }),
  );
  const confirms: string[] = [];
  await page.route("**/api/v1/imports/products/*/confirm", (route) => {
    confirms.push(route.request().url());
    return route.fulfill({ json: { operationId: "one" } });
  });
  let calls = 0;
  await page.route("**/api/v1/imports/products/preview", (route) => {
    calls++;
    if (calls === 1)
      return route.fulfill({
        json: {
          id: "plan-a",
          counts: {
            created: 1,
            updated: 0,
            unchanged: 0,
            rejected: 0,
            duplicates: 0,
          },
          errors: [],
        },
      });
    return route.fulfill({ status: 400, json: { code: "HTTP_400" } });
  });
  await page.goto("/sources");
  const file = page.locator('input[type="file"]');
  await file.setInputFiles({
    name: "a.csv",
    mimeType: "text/csv",
    buffer: Buffer.from("a"),
  });
  await page
    .getByRole("button", { name: /Проверить импорт|Preview import/ })
    .click();
  await expect(
    page.getByRole("button", { name: /Подтвердить импорт|Confirm import/ }),
  ).toBeVisible();
  await file.setInputFiles({
    name: "b.csv",
    mimeType: "text/csv",
    buffer: Buffer.from("b"),
  });
  await expect(
    page.getByRole("button", { name: /Подтвердить импорт|Confirm import/ }),
  ).toHaveCount(0);
  await page
    .getByRole("button", { name: /Проверить импорт|Preview import/ })
    .click();
  await expect(page.getByRole("alert")).toBeVisible();
  await expect(
    page.getByRole("button", { name: /Подтвердить импорт|Confirm import/ }),
  ).toHaveCount(0);
  expect(confirms).toEqual([]);
});

test("a late preview response cannot restore a plan after file selection changes", async ({
  page,
}) => {
  await page.route("**/api/v1/auth/session", (route) =>
    route.fulfill({ json: { authenticated: true, workspaceId: "test" } }),
  );
  await page.route("**/api/v1/auth/csrf", (route) =>
    route.fulfill({ json: { csrfToken: "test-token" } }),
  );
  await page.route("**/api/v1/imports/products", (route) =>
    route.fulfill({ json: [] }),
  );
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let received!: () => void;
  const requested = new Promise<void>((resolve) => {
    received = resolve;
  });
  await page.route("**/api/v1/imports/products/preview", async (route) => {
    received();
    await gate;
    await route.fulfill({
      json: { id: "late-a", counts: { created: 1 }, errors: [] },
    });
  });
  await page.goto("/sources");
  const file = page.locator('input[type="file"]');
  await file.setInputFiles({
    name: "a.csv",
    mimeType: "text/csv",
    buffer: Buffer.from("a"),
  });
  await page
    .getByRole("button", { name: /Проверить импорт|Preview import/ })
    .click();
  await requested;
  await file.setInputFiles({
    name: "b.csv",
    mimeType: "text/csv",
    buffer: Buffer.from("b"),
  });
  release();
  await expect(
    page.getByRole("button", { name: /Подтвердить импорт|Confirm import/ }),
  ).toHaveCount(0);
});
