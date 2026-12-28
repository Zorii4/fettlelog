import { expect, test } from "@playwright/test";

test.use({ locale: "en-US" });

test("catalogue keeps URL filters through detail and archives and restores a product", async ({
  page,
}) => {
  const product = {
    id: "a9b75dd8-07e1-42da-b487-9b5591d67920",
    name: "Synthetic item",
    sku: "SKU-1",
    category: "Home",
    brand: "Brand",
    description: "Description",
    image_url: "",
    attributes: { color: "blue" },
    archived_at: null as string | null,
    external_id: "001",
    source_name: "CSV",
  };
  await page.route("**/api/v1/auth/**", (route) =>
    route.fulfill({
      json: route.request().url().endsWith("/csrf")
        ? { csrfToken: "token" }
        : { authenticated: true },
    }),
  );
  await page.route("**/api/v1/products**", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.pathname.endsWith("/archive")) {
      expect(req.headers()["x-csrf-token"]).toBe("token");
      product.archived_at = new Date().toISOString();
      return route.fulfill({ json: {} });
    }
    if (url.pathname.endsWith("/restore")) {
      product.archived_at = null;
      return route.fulfill({ json: {} });
    }
    if (url.pathname.endsWith(product.id))
      return route.fulfill({ json: product });
    const visible =
      url.searchParams.get("archive") === "archived"
        ? !!product.archived_at
        : !product.archived_at;
    return route.fulfill({
      json: {
        items: visible ? [product] : [],
        total: visible ? 1 : 0,
        categories: ["Home"],
      },
    });
  });
  await page.goto("/products?search=001&pageSize=50");
  await expect(
    page.getByRole("link", { name: "Synthetic item", exact: true }).first(),
  ).toBeVisible();
  await page
    .getByRole("link", { name: "Synthetic item", exact: true })
    .first()
    .click();
  await expect(page).toHaveURL(/pageSize=50/);
  await expect(page.getByText("External ID: 001")).toBeVisible();
  await page.getByRole("button", { name: "Actions" }).click();
  await page.getByRole("menuitem", { name: "Archive" }).click();
  await expect(page.getByRole("dialog")).toContainText(
    "Data and history remain available",
  );
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Archive" })
    .click();
  await page.getByRole("button", { name: "Actions" }).click();
  await page.getByRole("menuitem", { name: "Restore" }).click();
  await expect(page.getByText("Archived", { exact: true })).toBeHidden();
  await page.getByRole("link", { name: "Back to products" }).click();
  await expect(page).toHaveURL(/search=001/);
  await expect(page.getByLabel("Per page")).toHaveValue("50");
  await page.setViewportSize({ width: 375, height: 812 });
  await expect(page.getByRole("table")).toBeHidden();
  await expect(
    page.getByRole("link", { name: "Synthetic item", exact: true }).last(),
  ).toBeVisible();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
});
