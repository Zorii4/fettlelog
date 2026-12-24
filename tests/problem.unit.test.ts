import { describe, expect, it } from "vitest";
import { problemKey } from "../apps/web/app/utils/problem";

describe("API error mapping", () => {
  it("maps known codes and ignores raw server messages", () => {
    expect(problemKey({ data: { code: "HTTP_401" } }, true)).toBe("invalid");
    expect(problemKey({ data: { code: "HTTP_401" } })).toBe("sessionExpired");
    expect(problemKey({ data: { code: "HTTP_429", detail: "secret" } })).toBe(
      "rateLimit",
    );
    expect(problemKey({ data: { code: "<script>" } })).toBe("error");
  });
});
