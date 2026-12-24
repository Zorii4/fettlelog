import "reflect-metadata";
import {
  ForbiddenException,
  UnauthorizedException,
  type ExecutionContext,
} from "@nestjs/common";
import type { Reflector } from "@nestjs/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuthGuard, type AuthRequest } from "../src/auth/auth.guard.js";
import type { AuthService } from "../src/auth/auth.service.js";
import { hashToken } from "../src/auth/auth.service.js";

const csrf = "a".repeat(43);
const session = "b".repeat(43);
const originalOrigin = process.env.APP_ORIGIN;
afterEach(() => {
  if (originalOrigin === undefined) delete process.env.APP_ORIGIN;
  else process.env.APP_ORIGIN = originalOrigin;
});
function fixture(request: AuthRequest, isPublic = false) {
  const auth = {
    authenticate: vi.fn(async (value: string | undefined) => {
      if (value !== session) throw new UnauthorizedException();
      return {
        ownerId: "owner",
        workspaceId: "workspace",
        csrfHash: hashToken(csrf),
        sessionHash: "hash",
      };
    }),
  };
  const reflector = { getAllAndOverride: () => isPublic };
  const context = {
    switchToHttp: () => ({ getRequest: () => request }),
    getHandler: () => ({}),
    getClass: () => ({}),
  } as unknown as ExecutionContext;
  return {
    guard: new AuthGuard(
      auth as unknown as AuthService,
      reflector as unknown as Reflector,
    ),
    context,
  };
}
describe("authentication and CSRF guard", () => {
  it("denies protected requests without session", async () => {
    const { guard, context } = fixture({ method: "GET", headers: {} });
    await expect(guard.canActivate(context)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
  });
  it("requires matching origin and token for protected writes", async () => {
    process.env.APP_ORIGIN = "https://example.test";
    for (const headers of [
      {
        cookie: `fettle_session=${session}`,
        origin: "https://evil.test",
        "x-csrf-token": csrf,
      },
      { cookie: `fettle_session=${session}`, origin: process.env.APP_ORIGIN },
      {
        cookie: `fettle_session=${session}`,
        origin: process.env.APP_ORIGIN,
        "x-csrf-token": "c".repeat(43),
      },
    ]) {
      const { guard, context } = fixture({ method: "POST", headers });
      await expect(guard.canActivate(context)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
    }
    const request: AuthRequest = {
      method: "POST",
      headers: {
        cookie: `fettle_session=${session}`,
        origin: process.env.APP_ORIGIN,
        "x-csrf-token": csrf,
      },
    };
    const { guard, context } = fixture(request);
    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(request.auth?.workspaceId).toBe("workspace");
  });
  it("requires pre-login CSRF cookie and rejects duplicate cookies", async () => {
    process.env.APP_ORIGIN = "https://example.test";
    const headers = {
      cookie: `fettle_csrf=${csrf}; fettle_csrf=${csrf}`,
      origin: process.env.APP_ORIGIN,
      "x-csrf-token": csrf,
    };
    const rejected = fixture({ method: "POST", headers }, true);
    await expect(
      rejected.guard.canActivate(rejected.context),
    ).rejects.toBeInstanceOf(ForbiddenException);
    const accepted = fixture(
      {
        method: "POST",
        headers: { ...headers, cookie: `fettle_csrf=${csrf}` },
      },
      true,
    );
    await expect(accepted.guard.canActivate(accepted.context)).resolves.toBe(
      true,
    );
  });
});
