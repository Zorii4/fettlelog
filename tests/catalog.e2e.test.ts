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
    review_count: 3,
    average_rating: 4,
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

test("returns to the last available page after archiving and restoring", async ({
  page,
}) => {
  const product = {
    id: "a9b75dd8-07e1-42da-b487-9b5591d67920",
    name: "Last item",
    sku: "",
    category: "Home",
    brand: "",
    description: "",
    image_url: "",
    attributes: null,
    archived_at: null as string | null,
    external_id: "001",
    source_name: "CSV",
    review_count: 3,
    average_rating: 4,
  };
  let active = 51,
    archived = 51;
  await page.route("**/api/v1/auth/**", (r) =>
    r.fulfill({
      json: r.request().url().endsWith("/csrf")
        ? { csrfToken: "token" }
        : { authenticated: true },
    }),
  );
  await page.route("**/api/v1/imports/**", (r) => r.fulfill({ json: [] }));
  await page.route("**/api/v1/products**", (r) => {
    const url = new URL(r.request().url());
    if (url.pathname.endsWith("/archive")) {
      active--;
      product.archived_at = "2026-01-01T00:00:00Z";
      return r.fulfill({ json: {} });
    }
    if (url.pathname.endsWith("/restore")) {
      archived--;
      product.archived_at = null;
      return r.fulfill({ json: {} });
    }
    if (url.pathname.endsWith(product.id)) return r.fulfill({ json: product });
    const total =
      url.searchParams.get("archive") === "archived" ? archived : active;
    return r.fulfill({
      json: {
        items:
          Number(url.searchParams.get("page")) > Math.ceil(total / 50)
            ? []
            : [product],
        total,
        categories: ["Home"],
      },
    });
  });
  await page.goto("/products?page=2&pageSize=50&sort=name&category=Home");
  await page.getByRole("link", { name: "Last item" }).click();
  await page.getByRole("button", { name: "Actions" }).click();
  await page.getByRole("menuitem", { name: "Archive" }).click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Archive" })
    .click();
  await page.getByRole("link", { name: "Back to products" }).click();
  await expect(page).toHaveURL(/page=1/);
  await expect(page).toHaveURL(/sort=name/);
  await expect(page).toHaveURL(/category=Home/);
  await expect(page.getByRole("link", { name: "Last item" })).toBeVisible();
  product.archived_at = "2026-01-01T00:00:00Z";
  await page.goto("/products?page=2&pageSize=50&archive=archived&sort=name");
  await page.getByRole("link", { name: "Last item" }).click();
  await page.getByRole("button", { name: "Actions" }).click();
  await page.getByRole("menuitem", { name: "Restore" }).click();
  await page.getByRole("link", { name: "Back to products" }).click();
  await expect(page).toHaveURL(/page=1/);
  await expect(page).toHaveURL(/archive=archived/);
  await expect(page.getByRole("link", { name: "Last item" })).toBeVisible();
});
