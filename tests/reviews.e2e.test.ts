import { expect, test } from "@playwright/test";
test.use({ locale: "en-US" });
test("review import, filters, rating-only state and read-only drawer", async ({
  page,
}) => {
  const item = {
    id: "e6b91bea-70d9-4d83-b6be-809e5b6095e9",
    external_id: "0001",
    product_id: "0ed95d75-e442-4ee7-a2f5-a796df65a68a",
    product_name: "Synthetic product",
    category: "Home",
    archived_at: null,
    current_revision: 1,
    published_at: "2025-01-01T12:00:00.000Z",
    publication_kind: "datetime",
    publication_date: null,
    rating: 5,
    body: "",
    pros: "",
    cons: "",
    analysis_status: "no_text",
  };
  await page.route("**/api/v1/auth/**", (r) =>
    r.fulfill({
      json: r.request().url().endsWith("/csrf")
        ? { csrfToken: "token" }
        : { authenticated: true },
    }),
  );
  await page.route("**/api/v1/imports/**", (r) => r.fulfill({ json: [] }));
  await page.route("**/api/v1/imports/reviews/preview", (r) => {
    expect(r.request().headers()["content-type"]).toContain(
      "multipart/form-data; boundary=",
    );
    return r.fulfill({
      json: {
        id: "review-plan",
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
  });
  await page.route("**/api/v1/reviews?*", (r) =>
    r.fulfill({ json: { items: [item], total: 1 } }),
  );
  await page.goto("/sources");
  await page.getByRole("tab", { name: "Reviews" }).click();
  await expect(
    page.getByRole("link", { name: "Download review CSV example" }),
  ).toBeVisible();
  await page.locator('input[type="file"]').setInputFiles({
    name: "reviews.csv",
    mimeType: "text/csv",
    buffer: Buffer.from("synthetic"),
  });
  await page.getByRole("button", { name: "Preview import" }).click();
  await expect(page.getByText("Created: 1")).toBeVisible();
  await page.goto("/reviews");
  await expect(page.getByRole("button", { name: "Rating only" })).toBeVisible();
  await page.getByRole("button", { name: "Rating only" }).click();
  await expect(page.getByRole("dialog")).toContainText("0001");
  await expect(page.getByRole("dialog")).toContainText(
    "Text analysis is not required",
  );
  await page.keyboard.press("Escape");
  await page.getByLabel("Search review or product").fill("Synthetic");
  await page.getByRole("button", { name: "Search" }).click();
  await expect(page).toHaveURL(/search=Synthetic/);
  await page.setViewportSize({ width: 375, height: 812 });
  await expect(page.getByRole("table")).toBeHidden();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
});

test("product reviews preserve catalogue URL state and include archived products", async ({
  page,
}) => {
  const id = "0ed95d75-e442-4ee7-a2f5-a796df65a68a";
  let called = false;
  await page.addInitScript(() =>
    localStorage.setItem("fettle_timezone", "America/Los_Angeles"),
  );
  await page.route("**/api/v1/auth/**", (r) =>
    r.fulfill({ json: { authenticated: true } }),
  );
  await page.route("**/api/v1/imports/**", (r) => r.fulfill({ json: [] }));
  await page.route(`**/api/v1/products/${id}`, (r) =>
    r.fulfill({
      json: {
        id,
        name: "Archived product",
        sku: "",
        category: "Home",
        brand: "",
        description: "",
        image_url: "",
        attributes: null,
        archived_at: "2026-01-01T00:00:00.000Z",
        external_id: "001",
        source_name: "CSV",
        review_count: 0,
        average_rating: null,
      },
    }),
  );
  await page.route("**/api/v1/reviews?*", (r) => {
    const u = new URL(r.request().url());
    expect(u.searchParams.get("product")).toBe(id);
    expect(u.searchParams.get("archive")).toBe("all");
    expect(u.searchParams.get("timezone")).toBe("America/Los_Angeles");
    expect(u.searchParams.has("search")).toBe(false);
    called = true;
    return r.fulfill({ json: { items: [], total: 0 } });
  });
  await page.goto(`/products/${id}?search=001&page=2`);
  await page.getByRole("tab", { name: "Reviews" }).click();
  await expect(page.getByText("No reviews found")).toBeVisible();
  expect(called).toBe(true);
  await expect(
    page.getByRole("link", { name: "Back to products" }),
  ).toHaveAttribute("href", /search=001/);
});

test("calendar dates stay fixed across time zones; timestamp dates follow the zone", async ({
  page,
}) => {
  const common = {
    product_id: "0ed95d75-e442-4ee7-a2f5-a796df65a68a",
    product_name: "Synthetic product",
    category: "",
    archived_at: null,
    current_revision: 1,
    rating: 5,
    pros: "",
    cons: "",
    analysis_status: "pending",
  };
  const items = [
    {
      ...common,
      id: "e6b91bea-70d9-4d83-b6be-809e5b6095e9",
      external_id: "date",
      body: "Date only",
      published_at: "2025-01-01T00:00:00Z",
      publication_kind: "date",
      publication_date: "2025-01-01",
    },
    {
      ...common,
      id: "9f703f21-ea93-4b82-9d96-221ddc9ccffe",
      external_id: "instant",
      body: "Instant",
      published_at: "2025-01-01T00:30:00Z",
      publication_kind: "datetime",
      publication_date: null,
    },
    {
      ...common,
      id: "c861b14d-71fc-4d76-8710-ce2019e909ec",
      external_id: "spaces",
      body: "\t",
      pros: "Useful detail",
      published_at: "2025-01-01T00:00:00Z",
      publication_kind: "date",
      publication_date: "2025-01-01",
    },
  ];
  await page.addInitScript(() => {
    if (!localStorage.getItem("fettle_timezone"))
      localStorage.setItem("fettle_timezone", "America/Los_Angeles");
  });
  await page.route("**/api/v1/auth/**", (r) =>
    r.fulfill({ json: { authenticated: true } }),
  );
  await page.route("**/api/v1/imports/**", (r) => r.fulfill({ json: [] }));
  await page.route("**/api/v1/reviews?*", (r) =>
    r.fulfill({ json: { items, total: items.length } }),
  );
  await page.goto("/reviews");
  await expect(
    page.getByRole("row").filter({ hasText: "Date only" }),
  ).toContainText("Jan 1, 2025");
  await expect(
    page.getByRole("row").filter({ hasText: "Instant" }),
  ).toContainText("Dec 31, 2024");
  await expect(
    page.getByRole("button", { name: "Useful detail" }),
  ).toBeVisible();
  await page.evaluate(() =>
    localStorage.setItem("fettle_timezone", "Asia/Tokyo"),
  );
  await page.reload();
  await expect(
    page.getByRole("row").filter({ hasText: "Date only" }),
  ).toContainText("Jan 1, 2025");
  await expect(
    page.getByRole("row").filter({ hasText: "Instant" }),
  ).toContainText("Jan 1, 2025");
});
