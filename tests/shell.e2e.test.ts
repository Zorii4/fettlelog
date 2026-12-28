import { expect, test } from "@playwright/test";

test.use({ locale: "ru-RU" });

test("signs in and out using CSRF and changes presentation settings", async ({
  page,
}) => {
  let authenticated = false;
  const requests: string[] = [];
  await page.route("**/api/v1/auth/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    requests.push(path);
    if (path.endsWith("/csrf"))
      return route.fulfill({ json: { csrfToken: "test-token" } });
    if (path.endsWith("/login")) {
      expect(route.request().headers()["x-csrf-token"]).toBe("test-token");
      expect(route.request().postDataJSON()).toEqual({
        password: "test password",
      });
      authenticated = true;
      return route.fulfill({ json: { csrfToken: "session-token" } });
    }
    if (path.endsWith("/logout")) {
      expect(route.request().headers()["x-csrf-token"]).toBe("test-token");
      authenticated = false;
      return route.fulfill({ status: 204 });
    }
    return route.fulfill(
      authenticated
        ? { json: { authenticated: true, workspaceId: "test" } }
        : { status: 401, json: { code: "HTTP_401" } },
    );
  });
  await page.goto("/");
  await page.getByLabel("Пароль").fill("test password");
  await page.getByRole("button", { name: "Войти" }).click();
  await expect(page.getByRole("link", { name: "Настройки" })).toBeVisible();
  await page.getByRole("link", { name: "Настройки" }).click();
  await expect(page).toHaveURL(/\/settings$/);
  await page.getByLabel("Часовой пояс").fill("Europe/Moscow");
  await page.getByLabel("Часовой пояс").blur();
  await page.reload();
  await expect(page.getByLabel("Часовой пояс")).toHaveValue("Europe/Moscow");
  await page.getByLabel("Язык").selectOption("en");
  await expect(page.getByRole("heading", { name: "Settings" })).toBeVisible();
  await page.getByLabel("Theme").selectOption("dark");
  await expect(page.locator("html")).toHaveClass(/dark/);
  await page.getByLabel("Theme").selectOption("light");
  await expect(page.locator("html")).not.toHaveClass(/dark/);
  await page.getByLabel("Theme").selectOption("system");
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByRole("button", { name: "Sign in" })).toBeVisible();
  expect(requests.filter((path) => path.endsWith("/csrf"))).toHaveLength(2);
});

test("mobile navigation traps and returns focus, and unknown pages show 404", async ({
  page,
}) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await page.route("**/api/v1/products**", (route) =>
    route.fulfill({ json: { items: [], total: 0, categories: [] } }),
  );
  await page.route("**/api/v1/auth/session", (route) =>
    route.fulfill({ json: { authenticated: true, workspaceId: "test" } }),
  );
  await page.goto("/");
  const menu = page.getByRole("button", { name: "Меню" });
  await menu.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toBeHidden();
  await expect(menu).toBeFocused();
  await menu.click();
  await page.getByRole("dialog").getByRole("link", { name: "Товары" }).click();
  await expect(page.getByRole("heading", { name: "Товары" })).toBeVisible();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  await page.evaluate(() => history.pushState({}, "", "/unknown/nested"));
  await page.reload();
  await expect(page.getByRole("heading", { name: "404" })).toBeVisible();
});

test("server errors never render untrusted text", async ({ page }) => {
  await page.route("**/api/v1/auth/session", (route) =>
    route.fulfill({ status: 401, json: { code: "HTTP_401" } }),
  );
  await page.route("**/api/v1/auth/csrf", (route) =>
    route.fulfill({ json: { csrfToken: "test-token" } }),
  );
  await page.route("**/api/v1/auth/login", (route) =>
    route.fulfill({
      status: 429,
      json: { code: "HTTP_429", detail: "<img src=x onerror=alert(1)>" },
    }),
  );
  await page.goto("/");
  await page.getByLabel("Пароль").fill("test password");
  await page.getByRole("button", { name: "Войти" }).click();
  await expect(page.getByRole("alert")).toContainText("Слишком много попыток");
  await expect(page.locator("img")).toHaveCount(0);
});

test("expired session clears the shell on a session recheck and permits signing in again", async ({
  page,
}) => {
  let valid = true;
  let sessionChecks = 0;
  await page.route("**/api/v1/auth/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/csrf"))
      return route.fulfill({ json: { csrfToken: "test-token" } });
    if (path.endsWith("/login")) {
      valid = true;
      return route.fulfill({ json: { csrfToken: "token" } });
    }
    sessionChecks++;
    return route.fulfill(
      valid
        ? { json: { authenticated: true, workspaceId: "test" } }
        : { status: 401, json: { code: "HTTP_401" } },
    );
  });
  await page.goto("/settings");
  await expect(page.getByRole("heading", { name: "Настройки" })).toBeVisible();
  valid = false;
  await page.evaluate(() =>
    window.dispatchEvent(new Event("visibilitychange")),
  );
  await expect.poll(() => sessionChecks).toBeGreaterThan(1);
  await expect(page.getByRole("heading", { name: "Настройки" })).toBeHidden();
  await expect(page.getByRole("alert")).toContainText("Сессия истекла");
  await page.evaluate(() =>
    window.dispatchEvent(new Event("visibilitychange")),
  );
  await expect.poll(() => sessionChecks).toBeGreaterThan(2);
  await expect(page.getByRole("alert")).toContainText("Сессия истекла");
  await page.getByLabel("Пароль").fill("test password");
  await page.getByRole("button", { name: "Войти" }).click();
  await expect(page.getByRole("heading", { name: "Настройки" })).toBeVisible();
});

test("prototype names are unknown routes", async ({ page }) => {
  await page.route("**/api/v1/auth/session", (route) =>
    route.fulfill({ json: { authenticated: true, workspaceId: "test" } }),
  );
  for (const name of ["constructor", "toString", "__proto__"]) {
    await page.goto(`/${name}`);
    await expect(page.getByRole("heading", { name: "404" })).toBeVisible();
  }
});

test("collapsed navigation shows tooltips on keyboard focus and hover", async ({
  page,
}) => {
  await page.route("**/api/v1/auth/session", (route) =>
    route.fulfill({ json: { authenticated: true, workspaceId: "test" } }),
  );
  await page.goto("/");
  const collapse = page.getByRole("button", { name: "Свернуть меню" });
  await collapse.click();
  await page.keyboard.press("Shift+Tab");
  const settings = page.getByRole("link", { name: "Настройки" });
  await expect(settings).toBeFocused();
  await expect(page.getByRole("tooltip", { name: "Настройки" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("tooltip", { name: "Настройки" })).toBeHidden();
  await page.getByRole("link", { name: "Товары" }).hover();
  await expect(page.getByRole("tooltip", { name: "Товары" })).toBeVisible();
});
