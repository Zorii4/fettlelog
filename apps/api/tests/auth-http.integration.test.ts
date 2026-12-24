import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "pg";
import { expect, it } from "vitest";
import { migrate } from "../src/database/migrate.js";
import { configureOwner } from "../src/auth/owner-cli.js";
import { hashToken } from "../src/auth/auth.service.js";
import { withTestDatabase } from "../../../tests/helpers/test-database.js";

it("enforces actual HTTP session, CSRF, cookie and security headers", async () => {
  await withTestDatabase(process.env, async (url) => {
    const admin = new Client({ connectionString: url });
    await admin.connect();
    const suffix = randomUUID().replaceAll("-", "");
    const schema = `http_${suffix}`,
      role = `http_role_${suffix}`;
    const dir = await mkdtemp(join(tmpdir(), "fettle-auth-"));
    const names = [
      "DATABASE_URL",
      "NODE_ENV",
      "APP_MODE",
      "APP_ORIGIN",
      "PORT",
      "MASTER_KEY_FILE",
      "MASTER_KEY_VERSION",
    ] as const;
    const previous = Object.fromEntries(
      names.map((name) => [name, process.env[name]]),
    );
    let app:
      | Awaited<ReturnType<(typeof import("../src/main.js"))["bootstrap"]>>
      | undefined;
    try {
      await admin.query(`CREATE SCHEMA "${schema}"`);
      const scoped = new URL(url);
      scoped.searchParams.set("options", `-c search_path=${schema}`);
      await migrate(scoped.toString());
      await configureOwner(scoped.toString(), "create", "synthetic-password");
      await admin.query(
        `CREATE ROLE "${role}" LOGIN PASSWORD 'synthetic_test_only'`,
      );
      await admin.query(`GRANT USAGE ON SCHEMA "${schema}" TO "${role}"`);
      await admin.query(
        `GRANT SELECT, INSERT, UPDATE, DELETE ON "${schema}".owners, "${schema}".workspaces, "${schema}".sessions, "${schema}".encrypted_secrets TO "${role}"`,
      );
      scoped.username = role;
      scoped.password = "synthetic_test_only";
      const probe = createServer();
      const port = await new Promise<number>((resolve, reject) => {
        probe.once("error", reject);
        probe.listen(0, "127.0.0.1", () =>
          resolve((probe.address() as { port: number }).port),
        );
      });
      await new Promise<void>((resolve, reject) =>
        probe.close((err) => (err ? reject(err) : resolve())),
      );
      const keyPath = join(dir, "key");
      await writeFile(keyPath, randomBytes(32).toString("base64"));
      Object.assign(process.env, {
        DATABASE_URL: scoped.toString(),
        NODE_ENV: "test",
        APP_MODE: "self-hosted",
        APP_ORIGIN: "https://example.test",
        PORT: String(port),
        MASTER_KEY_FILE: keyPath,
        MASTER_KEY_VERSION: "1",
      });
      const { bootstrap } = await import("../src/main.js");
      app = await bootstrap();
      const base = `http://127.0.0.1:${port}/api/v1/auth`;
      const document = (await (
        await fetch(`http://127.0.0.1:${port}/api/docs-json`)
      ).json()) as {
        paths: Record<
          string,
          {
            post?: {
              requestBody?: {
                content: {
                  "application/json": {
                    schema: {
                      properties: {
                        newPassword: { minLength: number; maxLength: number };
                      };
                    };
                  };
                };
              };
            };
          }
        >;
      };
      expect(
        document.paths["/api/v1/auth/login"]?.post?.requestBody,
      ).toBeDefined();
      expect(
        document.paths["/api/v1/auth/password"]?.post?.requestBody,
      ).toBeDefined();
      expect(
        document.paths["/api/v1/auth/password"]?.post?.requestBody?.content[
          "application/json"
        ].schema.properties.newPassword,
      ).toMatchObject({ minLength: 12, maxLength: 1024 });
      expect((await fetch(`${base}/session`)).status).toBe(401);
      const init = await fetch(`${base}/csrf`);
      expect(init.headers.get("x-content-type-options")).toBe("nosniff");
      const preCookie = init.headers.getSetCookie()[0]!.split(";")[0]!;
      const pre = ((await init.json()) as { csrfToken: string }).csrfToken;
      const headers = {
        "content-type": "application/json",
        cookie: preCookie,
        origin: "https://example.test",
        "x-csrf-token": pre,
      };
      expect(
        (
          await fetch(`${base}/login`, {
            method: "POST",
            headers: { ...headers, origin: "http://evil.test" },
            body: JSON.stringify({ password: "synthetic-password" }),
          })
        ).status,
      ).toBe(403);
      const login = await fetch(`${base}/login`, {
        method: "POST",
        headers,
        body: JSON.stringify({ password: "synthetic-password" }),
      });
      expect(login.status).toBe(200);
      const cookies = login.headers.getSetCookie();
      expect(cookies.find((c) => c.startsWith("fettle_session="))).toMatch(
        /HttpOnly/i,
      );
      expect(cookies.find((c) => c.startsWith("fettle_session="))).toMatch(
        /SameSite=Lax/i,
      );
      expect(cookies.find((c) => c.startsWith("fettle_session="))).toMatch(
        /Secure/i,
      );
      expect(cookies.find((c) => c.startsWith("fettle_csrf="))).toMatch(
        /Max-Age=604800/i,
      );
      const cookie = cookies.map((c) => c.split(";")[0]).join("; ");
      const csrf = ((await login.json()) as { csrfToken: string }).csrfToken;
      expect(
        (await fetch(`${base}/session`, { headers: { cookie } })).status,
      ).toBe(200);
      const passwordHeaders = {
        "content-type": "application/json",
        cookie,
        origin: "https://example.test",
        "x-csrf-token": csrf,
      };
      for (const newPassword of ["short", "😀".repeat(6), "я".repeat(513)]) {
        const invalid = await fetch(`${base}/password`, {
          method: "POST",
          headers: passwordHeaders,
          body: JSON.stringify({
            currentPassword: "synthetic-password",
            newPassword,
          }),
        });
        expect(invalid.status).toBe(400);
        expect(invalid.headers.get("content-type")).toContain(
          "application/problem+json",
        );
        expect(await invalid.json()).toMatchObject({
          status: 400,
          code: "HTTP_400",
        });
      }
      expect(
        (
          await fetch(`${base}/password`, {
            method: "POST",
            headers: passwordHeaders,
            body: JSON.stringify({
              currentPassword: "wrong-password",
              newPassword: "new-valid-password",
            }),
          })
        ).status,
      ).toBe(401);
      expect(
        (
          await fetch(`${base}/logout`, {
            method: "POST",
            headers: { cookie, origin: "https://example.test" },
          })
        ).status,
      ).toBe(403);
      const sessionOnly = cookies
        .find((c) => c.startsWith("fettle_session="))!
        .split(";")[0]!;
      const sessionValue = sessionOnly.slice("fettle_session=".length);
      await admin.query(
        `UPDATE "${schema}".sessions SET last_seen_at = now() - interval '1 hour' WHERE token_hash=$1`,
        [hashToken(sessionValue)],
      );
      const beforeCsrf = await admin.query(
        `SELECT last_seen_at FROM "${schema}".sessions WHERE token_hash=$1`,
        [hashToken(sessionValue)],
      );
      const recovered = await fetch(`${base}/csrf`, {
        headers: { cookie: sessionOnly },
      });
      expect(recovered.status).toBe(200);
      const recoveredToken = ((await recovered.json()) as { csrfToken: string })
        .csrfToken;
      expect(recoveredToken).toBe(csrf);
      expect(
        (
          await admin.query(
            `SELECT last_seen_at FROM "${schema}".sessions WHERE token_hash=$1`,
            [hashToken(sessionValue)],
          )
        ).rows,
      ).toEqual(beforeCsrf.rows);
      await admin.query(
        `UPDATE "${schema}".sessions SET csrf_hash=$1 WHERE token_hash=$2`,
        [hashToken("legacy-token"), hashToken(sessionValue)],
      );
      expect(
        (await fetch(`${base}/csrf`, { headers: { cookie: sessionOnly } }))
          .status,
      ).toBe(400);
      expect(
        (
          await fetch(`${base}/csrf`, {
            headers: {
              cookie: sessionOnly,
              origin: "https://evil.test",
              "x-csrf-recovery": "1",
            },
          })
        ).status,
      ).toBe(400);
      const legacyRecovery = await fetch(`${base}/csrf`, {
        headers: {
          cookie: sessionOnly,
          origin: "https://example.test",
          "x-csrf-recovery": "1",
        },
      });
      expect(legacyRecovery.status).toBe(200);
      expect(
        ((await legacyRecovery.json()) as { csrfToken: string }).csrfToken,
      ).toBe(recoveredToken);
      expect(
        (
          await fetch(`${base}/logout`, {
            method: "POST",
            headers: {
              cookie: sessionOnly,
              origin: "https://example.test",
              "x-csrf-token": recoveredToken,
            },
          })
        ).status,
      ).toBe(204);
      expect(
        (await fetch(`${base}/session`, { headers: { cookie } })).status,
      ).toBe(401);
      const statuses: number[] = [];
      for (let i = 0; i < 6; i++) {
        statuses.push(
          (
            await fetch(`${base}/login`, {
              method: "POST",
              headers,
              body: JSON.stringify({ password: "invalid-password" }),
            })
          ).status,
        );
      }
      expect(statuses).toContain(429);
    } finally {
      await app?.close();
      for (const name of names) {
        const value = previous[name];
        if (value === undefined) Reflect.deleteProperty(process.env, name);
        else process.env[name] = value;
      }
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.query(`DROP ROLE IF EXISTS "${role}"`);
      await admin.end();
      await rm(dir, { recursive: true, force: true });
    }
  });
}, 30000);
