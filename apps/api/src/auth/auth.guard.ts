import {
  type CanActivate,
  type ExecutionContext,
  ForbiddenException,
  Inject,
  Injectable,
  SetMetadata,
} from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { timingSafeEqual } from "node:crypto";
import { AuthService, hashToken } from "./auth.service.js";

export const Public = () => SetMetadata("public", true);
export type AuthContext = Awaited<ReturnType<AuthService["authenticate"]>>;
export type AuthRequest = {
  method: string;
  headers: Record<string, string | string[] | undefined>;
  auth?: AuthContext;
};
export function cookie(req: AuthRequest, name: string): string | undefined {
  const raw = req.headers.cookie;
  if (typeof raw !== "string") return undefined;
  const matches = raw
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part.startsWith(`${name}=`));
  return matches.length === 1 ? matches[0]?.slice(name.length + 1) : undefined;
}
function equal(a: string, b: string) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    @Inject(AuthService) private readonly auth: AuthService,
    @Inject(Reflector) private readonly reflector: Reflector,
  ) {}
  async canActivate(context: ExecutionContext) {
    const req = context.switchToHttp().getRequest<AuthRequest>();
    const publicRoute = this.reflector.getAllAndOverride<boolean>("public", [
      context.getHandler(),
      context.getClass(),
    ]);
    const safe = ["GET", "HEAD", "OPTIONS"].includes(req.method);
    if (!safe) {
      const origin = req.headers.origin;
      if (origin !== process.env.APP_ORIGIN) throw new ForbiddenException();
      const csrf = req.headers["x-csrf-token"];
      if (typeof csrf !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(csrf))
        throw new ForbiddenException();
      if (publicRoute) {
        const pre = cookie(req, "fettle_csrf");
        if (!pre || !equal(csrf, pre)) throw new ForbiddenException();
      }
    }
    if (!publicRoute) {
      req.auth = await this.auth.authenticate(cookie(req, "fettle_session"));
      if (
        !safe &&
        !equal(
          hashToken(req.headers["x-csrf-token"] as string),
          req.auth.csrfHash,
        )
      )
        throw new ForbiddenException();
    }
    return true;
  }
}
