import {
  BadRequestException,
  Injectable,
  UnauthorizedException,
} from "@nestjs/common";
import { hash, verify, argon2id } from "argon2";
import { createHash, randomBytes } from "node:crypto";
import { Pool } from "pg";

const digest = (value: string) =>
  createHash("sha256").update(value).digest("hex");
const token = () => randomBytes(32).toString("base64url");
export const sessionCsrf = (session: string) =>
  createHash("sha256")
    .update("fettlelog:csrf:v1:")
    .update(session)
    .digest("base64url");
export const passwordHash = (password: string) =>
  hash(password, { type: argon2id });
export const validPassword = (password: unknown): password is string =>
  typeof password === "string" &&
  [...password].length >= 12 &&
  Buffer.byteLength(password) <= 1024;

@Injectable()
export class AuthService {
  readonly pool: Pool;
  constructor() {
    this.pool = new Pool({ connectionString: process.env.DATABASE_URL });
  }
  async onApplicationShutdown() {
    await this.pool.end();
  }

  async login(password: unknown) {
    if (typeof password !== "string" || Buffer.byteLength(password) > 1024)
      throw new UnauthorizedException();
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const result = await client.query<{
        id: string;
        workspace_id: string;
        password_hash: string;
      }>("SELECT id, workspace_id, password_hash FROM owners FOR UPDATE");
      const owner = result.rows[0];
      if (
        !owner?.workspace_id ||
        !(await verify(owner.password_hash, password))
      )
        throw new UnauthorizedException();
      const session = token(),
        csrf = sessionCsrf(session);
      await client.query(
        "INSERT INTO sessions (token_hash, owner_id, workspace_id, csrf_hash, expires_at) VALUES ($1,$2,$3,$4,now() + interval '7 days')",
        [digest(session), owner.id, owner.workspace_id, digest(csrf)],
      );
      await client.query("COMMIT");
      return { session, csrf };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
  async authenticate(session: string | undefined, touch = true) {
    if (!session || !/^[A-Za-z0-9_-]{43}$/.test(session))
      throw new UnauthorizedException();
    const result = await this.pool.query<{
      owner_id: string;
      workspace_id: string;
      csrf_hash: string;
    }>(
      touch
        ? "UPDATE sessions SET last_seen_at = now() WHERE token_hash = $1 AND expires_at > now() AND last_seen_at > now() - interval '24 hours' RETURNING owner_id, workspace_id, csrf_hash"
        : "SELECT owner_id, workspace_id, csrf_hash FROM sessions WHERE token_hash = $1 AND expires_at > now() AND last_seen_at > now() - interval '24 hours'",
      [digest(session)],
    );
    const row = result.rows[0];
    if (!row) throw new UnauthorizedException();
    return {
      ownerId: row.owner_id,
      workspaceId: row.workspace_id,
      csrfHash: row.csrf_hash,
      sessionHash: digest(session),
    };
  }
  async logout(sessionHash: string) {
    await this.pool.query("DELETE FROM sessions WHERE token_hash = $1", [
      sessionHash,
    ]);
  }
  async recoverCsrf(
    sessionHash: string,
    previousHash: string,
    nextHash: string,
  ) {
    const result = await this.pool.query(
      "UPDATE sessions SET csrf_hash = $1 WHERE token_hash = $2 AND csrf_hash = $3 AND expires_at > now() AND last_seen_at > now() - interval '24 hours'",
      [nextHash, sessionHash, previousHash],
    );
    if (result.rowCount !== 1) throw new UnauthorizedException();
  }
  async changePassword(ownerId: string, current: unknown, next: unknown) {
    if (
      typeof current !== "string" ||
      Buffer.byteLength(current) > 1024 ||
      !validPassword(next)
    )
      throw new BadRequestException();
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const result = await client.query<{ password_hash: string }>(
        "SELECT password_hash FROM owners WHERE id = $1 FOR UPDATE",
        [ownerId],
      );
      if (
        !result.rows[0] ||
        !(await verify(result.rows[0].password_hash, current))
      )
        throw new UnauthorizedException();
      await client.query("UPDATE owners SET password_hash = $1 WHERE id = $2", [
        await passwordHash(next),
        ownerId,
      ]);
      await client.query("DELETE FROM sessions WHERE owner_id = $1", [ownerId]);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
}
export function hashToken(value: string) {
  return digest(value);
}
