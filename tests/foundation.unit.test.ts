import { describe, expect, it, vi } from "vitest";
import { parseEnv } from "../apps/api/src/config/env.js";
import { problemSchema } from "../packages/contracts/src/index.js";

describe("foundation configuration", () => {
  it("rejects invalid settings without echoing a secret", () => {
    const secret = "sensitive-password";
    expect(() =>
      parseEnv({ NODE_ENV: "test", APP_MODE: "bad", DATABASE_URL: secret }),
    ).toThrow("APP_MODE, DATABASE_URL");
    try {
      parseEnv({ NODE_ENV: "test", APP_MODE: "bad", DATABASE_URL: secret });
    } catch (error) {
      expect(String(error)).not.toContain(secret);
    }
  });
  it("validates the error contract", () => {
    expect(
      problemSchema.safeParse({
        type: "about:blank",
        title: "Not Found",
        status: 404,
        code: "HTTP_404",
        requestId: "63f88e60-4e73-40b4-90db-b82cb7c0b53a",
      }).success,
    ).toBe(true);
    expect(problemSchema.safeParse({ status: 200 }).success).toBe(false);
  });
});

it("does not expose internal exception details in problem responses", async () => {
  const { ProblemFilter } =
    await import("../apps/api/src/common/problem.filter.js");
  let body: unknown;
  let contentType = "";
  const response = {
    status(status: number) {
      expect(status).toBe(500);
      return {
        type(value: string) {
          contentType = value;
          return {
            json(value: unknown) {
              body = value;
            },
          };
        },
      };
    },
  };
  const host = {
    switchToHttp: () => ({
      getRequest: () => ({ requestId: "63f88e60-4e73-40b4-90db-b82cb7c0b53a" }),
      getResponse: () => response,
    }),
  };
  new ProblemFilter().catch(
    new Error("password and SQL details"),
    host as unknown as Parameters<ProblemFilter["catch"]>[1],
  );
  expect(contentType).toBe("application/problem+json");
  expect(problemSchema.safeParse(body).success).toBe(true);
  expect(JSON.stringify(body)).not.toContain("password");
  expect(JSON.stringify(body)).not.toContain("SQL");
});

it("rejects equivalent test and working database URLs before invoking migrations", async () => {
  const { withTestDatabase } = await import("./helpers/test-database.js");
  for (const key of ["DATABASE_URL", "MIGRATION_DATABASE_URL"] as const) {
    const run = vi.fn();
    await expect(
      withTestDatabase(
        {
          TEST_DATABASE_URL:
            "postgres://fettlelog_test:test@127.0.0.1:5432/fettlelog_test",
          [key]: "postgres://other:test@localhost:5432/fettlelog%5Ftest",
        },
        run,
      ),
    ).rejects.toThrow("Test database must differ");
    expect(run).not.toHaveBeenCalled();
  }
});

it("requires an explicit NODE_ENV", () => {
  expect(() =>
    parseEnv({
      APP_MODE: "self-hosted",
      DATABASE_URL: "postgres://user:password@localhost/db",
    }),
  ).toThrow("NODE_ENV");
});
