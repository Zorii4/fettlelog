import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Post,
  Req,
  Res,
  BadRequestException,
  UnauthorizedException,
} from "@nestjs/common";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { Throttle } from "@nestjs/throttler";
import {
  ApiBody,
  ApiCookieAuth,
  ApiHeader,
  ApiOkResponse,
  ApiTags,
} from "@nestjs/swagger";
import { AuthService, hashToken, sessionCsrf } from "./auth.service.js";
import {
  loginRequestSchema,
  changePasswordRequestSchema,
} from "@fettlelog/contracts";
import { cookie, Public, type AuthRequest } from "./auth.guard.js";

type Response = {
  cookie(name: string, value: string, options: object): void;
  clearCookie(name: string, options: object): void;
};
const options = () => ({
  httpOnly: true,
  secure:
    process.env.NODE_ENV === "production" ||
    process.env.APP_ORIGIN?.startsWith("https://"),
  sameSite: "lax",
  path: "/",
});
const sessionMaxAge = 7 * 24 * 60 * 60 * 1000;
const csrfOptions = () => ({ ...options(), httpOnly: false });
@Controller("auth")
@ApiTags("auth")
export class AuthController {
  constructor(@Inject(AuthService) private readonly auth: AuthService) {}
  @Public()
  @Get("csrf")
  @ApiHeader({
    name: "X-CSRF-Recovery",
    required: false,
    description: "Set to 1 to recover a token for a legacy session",
  })
  @ApiOkResponse({
    schema: {
      type: "object",
      required: ["csrfToken"],
      properties: { csrfToken: { type: "string" } },
    },
  })
  async csrf(
    @Req() req: AuthRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    const session = cookie(req, "fettle_session");
    if (session) {
      try {
        const context = await this.auth.authenticate(session, false);
        const existing = cookie(req, "fettle_csrf");
        const derived = sessionCsrf(session);
        const value =
          existing && hashToken(existing) === context.csrfHash
            ? existing
            : derived;
        if (hashToken(value) !== context.csrfHash) {
          if (
            req.headers["x-csrf-recovery"] !== "1" ||
            (req.headers.origin !== undefined &&
              req.headers.origin !== process.env.APP_ORIGIN)
          )
            throw new BadRequestException();
          await this.auth.recoverCsrf(
            context.sessionHash,
            context.csrfHash,
            hashToken(value),
          );
        }
        res.cookie("fettle_csrf", value, {
          ...csrfOptions(),
          maxAge: sessionMaxAge,
        });
        return { csrfToken: value };
      } catch (error) {
        if (!(error instanceof UnauthorizedException)) throw error;
      }
    }
    const previous = cookie(req, "fettle_csrf");
    const value =
      previous && /^[A-Za-z0-9_-]{43}$/.test(previous)
        ? previous
        : randomBytes(32).toString("base64url");
    res.cookie("fettle_csrf", value, csrfOptions());
    return { csrfToken: value };
  }
  @Public()
  @Post("login")
  @HttpCode(200)
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @ApiHeader({ name: "Origin", required: true })
  @ApiHeader({ name: "X-CSRF-Token", required: true })
  @ApiBody({
    schema: z.toJSONSchema(loginRequestSchema, {
      target: "openapi-3.0",
    }) as Extract<Parameters<typeof ApiBody>[0], { schema: unknown }>["schema"],
  })
  @ApiOkResponse({
    schema: {
      type: "object",
      required: ["csrfToken"],
      properties: { csrfToken: { type: "string" } },
    },
  })
  async login(
    @Body() body: unknown,
    @Res({ passthrough: true }) res: Response,
  ) {
    const input = loginRequestSchema.safeParse(body);
    if (!input.success) throw new BadRequestException();
    const result = await this.auth.login(input.data.password);
    res.cookie("fettle_session", result.session, {
      ...options(),
      maxAge: sessionMaxAge,
    });
    res.cookie("fettle_csrf", result.csrf, {
      ...csrfOptions(),
      maxAge: sessionMaxAge,
    });
    return { csrfToken: result.csrf };
  }
  @Get("session")
  @ApiCookieAuth("session")
  @ApiOkResponse({
    schema: {
      type: "object",
      required: ["authenticated", "workspaceId"],
      properties: {
        authenticated: { type: "boolean" },
        workspaceId: { type: "string", format: "uuid" },
      },
    },
  })
  session(@Req() req: AuthRequest) {
    return { authenticated: true, workspaceId: req.auth!.workspaceId };
  }
  @Post("logout")
  @HttpCode(204)
  @ApiCookieAuth("session")
  @ApiHeader({ name: "Origin", required: true })
  @ApiHeader({ name: "X-CSRF-Token", required: true })
  async logout(
    @Req() req: AuthRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    await this.auth.logout(req.auth!.sessionHash);
    res.clearCookie("fettle_session", options());
    res.clearCookie("fettle_csrf", csrfOptions());
  }
  @Post("password")
  @HttpCode(204)
  @ApiCookieAuth("session")
  @ApiHeader({ name: "Origin", required: true })
  @ApiHeader({ name: "X-CSRF-Token", required: true })
  @ApiBody({
    schema: z.toJSONSchema(changePasswordRequestSchema, {
      target: "openapi-3.0",
    }) as Extract<Parameters<typeof ApiBody>[0], { schema: unknown }>["schema"],
  })
  async password(
    @Req() req: AuthRequest,
    @Body() body: unknown,
    @Res({ passthrough: true }) res: Response,
  ) {
    const input = changePasswordRequestSchema.safeParse(body);
    if (!input.success) throw new BadRequestException();
    await this.auth.changePassword(
      req.auth!.ownerId,
      input.data.currentPassword,
      input.data.newPassword,
    );
    res.clearCookie("fettle_session", options());
    res.clearCookie("fettle_csrf", csrfOptions());
  }
}
