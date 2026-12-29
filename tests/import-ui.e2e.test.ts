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
          planned_counts: counts,
          saved_counts: state === "partial" ? { created: 1, updated: 0 } : null,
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

test("failed imports distinguish planned and saved counts", async ({
  page,
}) => {
  await page.route("**/api/v1/auth/**", (r) =>
    r.fulfill({ json: { authenticated: true } }),
  );
  await page.route("**/api/v1/imports/reviews**", (r) =>
    r.fulfill({ json: [] }),
  );
  await page.route("**/api/v1/imports/products**", (r) =>
    r.fulfill({
      json: [
        {
          id: "failed",
          filename: "failed.csv",
          created_at: "2026-12-28T00:00:00Z",
          state: "failed",
          requires_new_preview: true,
          planned_counts: {
            created: 2,
            updated: 3,
            unchanged: 0,
            rejected: 0,
            duplicates: 0,
          },
          saved_counts: { created: 0, updated: 0 },
          errors: [],
        },
      ],
    }),
  );
  await page.goto("/sources");
  const history = page.getByRole("listitem").filter({ hasText: "failed.csv" });
  await expect(history).toContainText("Planned");
  await expect(history).toContainText("Created: 2");
  await expect(history).toContainText("Saved");
  await expect(history).toContainText("Created: 0");
  await expect(history).toContainText("preview the file again");
});

test("polling continues after sign-in", async ({ page }) => {
  let authenticated = false;
  let finished = false;
  let requests = 0;
  await page.route("**/api/v1/auth/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/csrf"))
      return route.fulfill({ json: { csrfToken: "token" } });
    if (path.endsWith("/login")) {
      authenticated = true;
      return route.fulfill({ json: {} });
    }
    return authenticated
      ? route.fulfill({ json: { authenticated: true } })
      : route.fulfill({ status: 401, json: {} });
  });
  await page.route("**/api/v1/imports/reviews**", (r) =>
    r.fulfill({ json: [] }),
  );
  await page.route("**/api/v1/imports/products**", (r) => {
    requests++;
    return r.fulfill({
      json: [
        {
          id: "active",
          filename: "active.csv",
          created_at: "2026-12-28T00:00:00Z",
          state: finished ? "completed" : "queued",
          planned_counts: {
            created: 1,
            updated: 0,
            unchanged: 0,
            rejected: 0,
            duplicates: 0,
          },
          saved_counts: finished ? { created: 1, updated: 0 } : null,
          errors: [],
        },
      ],
    });
  });
  await page.goto("/sources");
  await page.getByLabel("Password").fill("synthetic");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByText(/Queued \/ running/)).toBeVisible();
  const initial = requests;
  finished = true;
  await expect(
    page.getByRole("listitem").filter({ hasText: "active.csv" }),
  ).toContainText("Completed", { timeout: 8000 });
  expect(requests).toBeGreaterThan(initial);
});

test("number precision errors are explained in the downloaded report", async ({
  page,
}) => {
  await page.route("**/api/v1/auth/**", (r) =>
    r.fulfill({
      json: r.request().url().endsWith("/csrf")
        ? { csrfToken: "token" }
        : { authenticated: true },
    }),
  );
  await page.route("**/api/v1/imports/**", (r) => r.fulfill({ json: [] }));
  await page.route("**/api/v1/imports/products/preview", (r) =>
    r.fulfill({
      json: {
        id: "preview",
        counts: {
          created: 0,
          updated: 0,
          unchanged: 0,
          rejected: 1,
          duplicates: 0,
        },
        errors: [
          {
            line: 2,
            id: "a",
            reason: "invalid_attribute_number",
            fields: ["a", "Product"],
          },
        ],
      },
    }),
  );
  await page.goto("/sources");
  await page.locator('input[type="file"]').setInputFiles({
    name: "test.csv",
    mimeType: "text/csv",
    buffer: Buffer.from("test"),
  });
  await page.getByRole("button", { name: "Preview import" }).click();
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download error report" }).click();
  const stream = await (await download).createReadStream();
  let content = "";
  for await (const chunk of stream) content += chunk.toString();
  expect(content).toContain(
    "A number in attributes cannot be saved without losing precision",
  );
});

test("product completion refreshes reviews even when another import is active", async ({
  page,
}) => {
  let finished = false;
  let reviewRequests = 0;
  const count = {
    created: 1,
    updated: 0,
    unchanged: 0,
    rejected: 0,
    duplicates: 0,
  };
  const entry = (id: string, state: string) => ({
    id,
    filename: `${id}.csv`,
    created_at: "2026-12-28T00:00:00Z",
    state,
    planned_counts: count,
    saved_counts: null,
    errors: [],
  });
  await page.route("**/api/v1/auth/**", (r) =>
    r.fulfill({ json: { authenticated: true } }),
  );
  await page.route("**/api/v1/imports/reviews**", (r) =>
    r.fulfill({ json: [] }),
  );
  await page.route("**/api/v1/imports/products**", (r) =>
    r.fulfill({
      json: [entry(finished ? "new-active" : "old-active", "queued")],
    }),
  );
  await page.route("**/api/v1/reviews?*", (r) => {
    reviewRequests++;
    return r.fulfill({
      json: {
        total: 1,
        items: [
          {
            id: "e6b91bea-70d9-4d83-b6be-809e5b6095e9",
            external_id: "review",
            product_id: "0ed95d75-e442-4ee7-a2f5-a796df65a68a",
            product_name: finished ? "New name" : "Old name",
            category: "",
            archived_at: null,
            current_revision: 1,
            published_at: "2025-01-01T00:00:00Z",
            publication_kind: "datetime",
            publication_date: null,
            rating: 5,
            body: "Review text",
            pros: "",
            cons: "",
            analysis_status: "pending",
          },
        ],
      },
    });
  });
  await page.goto("/reviews");
  await expect(page.getByText("Old name").first()).toBeVisible();
  finished = true;
  await expect(page.getByText("New name").first()).toBeVisible({
    timeout: 8000,
  });
  expect(reviewRequests).toBeGreaterThan(1);
});

for (const delayedAction of ["preview", "confirm"] as const) {
  test(`late ${delayedAction} response does not refresh after logout`, async ({
    page,
  }) => {
    let authenticated = true;
    let historyRequests = 0;
    let release!: () => void;
    let reached!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const arrived = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const counts = {
      created: 1,
      updated: 0,
      unchanged: 0,
      rejected: 0,
      duplicates: 0,
    };
    await page.route("**/api/v1/auth/**", (r) => {
      const path = new URL(r.request().url()).pathname;
      if (path.endsWith("/csrf"))
        return r.fulfill({ json: { csrfToken: "token" } });
      if (path.endsWith("/logout")) {
        authenticated = false;
        return r.fulfill({ json: {} });
      }
      if (path.endsWith("/login")) {
        authenticated = true;
        return r.fulfill({ json: {} });
      }
      return authenticated
        ? r.fulfill({ json: { authenticated: true } })
        : r.fulfill({ status: 401, json: {} });
    });
    await page.route("**/api/v1/imports/**", async (r) => {
      const path = new URL(r.request().url()).pathname;
      if (path.endsWith(`/${delayedAction}`)) {
        reached();
        await pending;
        return r.fulfill({
          json:
            delayedAction === "preview"
              ? { id: "plan", counts, errors: [] }
              : {},
        });
      }
      if (path.endsWith("/preview"))
        return r.fulfill({ json: { id: "plan", counts, errors: [] } });
      historyRequests++;
      return r.fulfill({ json: [] });
    });
    await page.goto("/sources");
    await page.locator('input[type="file"]').setInputFiles({
      name: "synthetic.csv",
      mimeType: "text/csv",
      buffer: Buffer.from("test"),
    });
    await page.getByRole("button", { name: "Preview import" }).click();
    if (delayedAction === "confirm")
      await page.getByRole("button", { name: "Confirm import" }).click();
    await arrived;
    await page.getByRole("button", { name: "Sign out" }).click();
    await expect(page.getByRole("button", { name: "Sign in" })).toBeVisible();
    const before = historyRequests;
    release();
    await page.waitForTimeout(500);
    expect(historyRequests).toBe(before);
    await page.getByLabel("Password").fill("synthetic");
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(
      page.getByRole("button", { name: "Preview import" }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Confirm import" }),
    ).toHaveCount(0);
  });
}

test("confirmation after navigation resumes polling and refreshes reviews", async ({
  page,
}) => {
  let release!: () => void, reached!: () => void;
  const pending = new Promise<void>((r) => {
    release = r;
  });
  const arrived = new Promise<void>((r) => {
    reached = r;
  });
  let state = "preview",
    historyRequests = 0,
    reviewRequests = 0;
  const counts = {
    created: 1,
    updated: 0,
    unchanged: 0,
    rejected: 0,
    duplicates: 0,
  };
  await page.route("**/api/v1/auth/**", (r) =>
    r.fulfill({
      json: r.request().url().endsWith("/csrf")
        ? { csrfToken: "token" }
        : { authenticated: true },
    }),
  );
  await page.route("**/api/v1/imports/reviews**", (r) =>
    r.fulfill({ json: [] }),
  );
  await page.route("**/api/v1/imports/products**", async (r) => {
    const path = new URL(r.request().url()).pathname;
    if (path.endsWith("/preview"))
      return r.fulfill({ json: { id: "plan", counts, errors: [] } });
    if (path.endsWith("/confirm")) {
      reached();
      await pending;
      state = "queued";
      return r.fulfill({ json: {} });
    }
    historyRequests++;
    return r.fulfill({
      json:
        state === "preview"
          ? []
          : [
              {
                id: "plan",
                filename: "file.csv",
                state,
                created_at: "2026-12-28T00:00:00Z",
                planned_counts: counts,
                saved_counts: null,
                errors: [],
              },
            ],
    });
  });
  await page.route("**/api/v1/reviews?*", (r) => {
    reviewRequests++;
    return r.fulfill({ json: { items: [], total: 0 } });
  });
  await page.goto("/sources");
  await page.locator('input[type="file"]').setInputFiles({
    name: "file.csv",
    mimeType: "text/csv",
    buffer: Buffer.from("test"),
  });
  await page.getByRole("button", { name: "Preview import" }).click();
  await page.getByRole("button", { name: "Confirm import" }).click();
  await arrived;
  await page.getByRole("link", { name: "Reviews", exact: true }).click();
  await expect(page.getByText("No reviews found")).toBeVisible();
  const before = historyRequests;
  release();
  await expect
    .poll(() => historyRequests, { timeout: 8000 })
    .toBeGreaterThan(before);
  await expect(page.getByText(/Import in progress/)).toBeVisible();
  const previousReviews = reviewRequests;
  state = "completed";
  await expect
    .poll(() => reviewRequests, { timeout: 8000 })
    .toBeGreaterThan(previousReviews);
});

test("fast import completion refreshes data without observing queued state", async ({
  page,
}) => {
  let finished = false,
    reviewRequests = 0;
  let release!: () => void, reached!: () => void;
  const pending = new Promise<void>((r) => {
    release = r;
  });
  const arrived = new Promise<void>((r) => {
    reached = r;
  });
  const counts = {
    created: 1,
    updated: 0,
    unchanged: 0,
    rejected: 0,
    duplicates: 0,
  };
  await page.route("**/api/v1/auth/**", (r) =>
    r.fulfill({
      json: r.request().url().endsWith("/csrf")
        ? { csrfToken: "token" }
        : { authenticated: true },
    }),
  );
  await page.route("**/api/v1/imports/reviews**", (r) =>
    r.fulfill({ json: [] }),
  );
  await page.route("**/api/v1/imports/products**", async (r) => {
    const path = new URL(r.request().url()).pathname;
    if (path.endsWith("/preview"))
      return r.fulfill({ json: { id: "plan", counts, errors: [] } });
    if (path.endsWith("/confirm")) {
      reached();
      await pending;
      finished = true;
      return r.fulfill({ json: {} });
    }
    return r.fulfill({
      json: finished
        ? [
            {
              id: "plan",
              filename: "file.csv",
              state: "completed",
              created_at: "2026-12-28T00:00:00Z",
              planned_counts: counts,
              saved_counts: { created: 1, updated: 0 },
              errors: [],
            },
          ]
        : [],
    });
  });
  await page.route("**/api/v1/reviews?*", (r) => {
    reviewRequests++;
    return r.fulfill({ json: { items: [], total: 0 } });
  });
  await page.goto("/reviews");
  await expect(page.getByText("No reviews found")).toBeVisible();
  await page.getByRole("link", { name: "Data sources" }).click();
  await page.locator('input[type="file"]').setInputFiles({
    name: "file.csv",
    mimeType: "text/csv",
    buffer: Buffer.from("test"),
  });
  await page.getByRole("button", { name: "Preview import" }).click();
  await page.getByRole("button", { name: "Confirm import" }).click();
  await arrived;
  await page.getByRole("link", { name: "Reviews", exact: true }).click();
  await expect(page.getByText("No reviews found")).toBeVisible();
  const before = reviewRequests;
  release();
  await expect.poll(() => reviewRequests).toBeGreaterThan(before);
});

for (const action of ["preview", "confirm"] as const)
  for (const relogin of [false, true]) {
    test(`late CSRF cannot send ${action} after logout${relogin ? " and login" : ""}`, async ({
      page,
    }) => {
      let authenticated = true,
        delay = false,
        posts = 0;
      let release!: () => void, reached!: () => void;
      const pending = new Promise<void>((r) => {
        release = r;
      });
      const arrived = new Promise<void>((r) => {
        reached = r;
      });
      const counts = {
        created: 1,
        updated: 0,
        unchanged: 0,
        rejected: 0,
        duplicates: 0,
      };
      await page.route("**/api/v1/auth/**", async (r) => {
        const path = new URL(r.request().url()).pathname;
        if (path.endsWith("/csrf")) {
          if (delay) {
            delay = false;
            reached();
            await pending;
          }
          return r.fulfill({ json: { csrfToken: "token" } });
        }
        if (path.endsWith("/logout")) {
          authenticated = false;
          return r.fulfill({ json: {} });
        }
        if (path.endsWith("/login")) {
          authenticated = true;
          return r.fulfill({ json: {} });
        }
        return authenticated
          ? r.fulfill({ json: { authenticated: true } })
          : r.fulfill({ status: 401, json: {} });
      });
      await page.route("**/api/v1/imports/**", (r) => {
        const path = new URL(r.request().url()).pathname;
        if (path.endsWith("/preview") || path.endsWith("/confirm")) {
          posts++;
          return r.fulfill({ json: { id: "plan", counts, errors: [] } });
        }
        return r.fulfill({ json: [] });
      });
      await page.goto("/sources");
      await page.locator('input[type="file"]').setInputFiles({
        name: "file.csv",
        mimeType: "text/csv",
        buffer: Buffer.from("test"),
      });
      if (action === "confirm") {
        await page.getByRole("button", { name: "Preview import" }).click();
        await expect(
          page.getByRole("button", { name: "Confirm import" }),
        ).toBeVisible();
      }
      delay = true;
      await page
        .getByRole("button", {
          name: action === "preview" ? "Preview import" : "Confirm import",
        })
        .click();
      await arrived;
      await page.getByRole("button", { name: "Sign out" }).click();
      await expect(page.getByRole("button", { name: "Sign in" })).toBeVisible();
      if (relogin) {
        await page.getByLabel("Password").fill("synthetic");
        await page.getByRole("button", { name: "Sign in" }).click();
        await expect(
          page.getByRole("button", { name: "Preview import" }),
        ).toBeVisible();
      }
      const before = posts;
      release();
      await page.waitForTimeout(400);
      expect(posts).toBe(before);
    });
  }
