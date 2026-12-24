import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { expect, it } from "vitest";
import { AuthService, passwordHash } from "../src/auth/auth.service.js";
import { migrate } from "../src/database/migrate.js";
import { withTestDatabase } from "../../../tests/helpers/test-database.js";

it("creates, expires and revokes sessions and revokes all on password change", async () => {
  await withTestDatabase(process.env, async (url) => {
    const admin = new Client({ connectionString: url });
    await admin.connect();
    const schema = `auth_${randomUUID().replaceAll("-", "")}`;
    const previous = process.env.DATABASE_URL;
    let service: AuthService | undefined;
    try {
      await admin.query(`CREATE SCHEMA "${schema}"`);
      const scoped = new URL(url);
      scoped.searchParams.set("options", `-c search_path=${schema}`);
      await migrate(scoped.toString());
      await admin.query(`INSERT INTO "${schema}".workspaces DEFAULT VALUES`);
      await admin.query(
        `INSERT INTO "${schema}".owners (workspace_id, password_hash) SELECT id, $1 FROM "${schema}".workspaces`,
        [await passwordHash("test-password-one")],
      );
      process.env.DATABASE_URL = scoped.toString();
      service = new AuthService();
      await expect(service.login("wrong-password")).rejects.toThrow();
      await expect(service.authenticate(undefined)).rejects.toThrow();
      const first = await service.login("test-password-one");
      const second = await service.login("test-password-one");
      const context = await service.authenticate(first.session);
      expect(context.workspaceId).toMatch(/^[a-f0-9-]{36}$/);
      expect(
        (
          await admin.query(
            `SELECT token_hash FROM "${schema}".sessions WHERE token_hash = $1`,
            [first.session],
          )
        ).rowCount,
      ).toBe(0);
      await service.logout(context.sessionHash);
      await expect(service.authenticate(first.session)).rejects.toThrow();
      await admin.query(
        `UPDATE "${schema}".sessions SET last_seen_at = now() - interval '25 hours'`,
      );
      await expect(service.authenticate(second.session)).rejects.toThrow();
      const third = await service.login("test-password-one");
      await admin.query(
        `UPDATE "${schema}".sessions SET expires_at = now() - interval '1 second' WHERE token_hash = $1`,
        [(await service.authenticate(third.session)).sessionHash],
      );
      await expect(service.authenticate(third.session)).rejects.toThrow();
      const fourth = await service.login("test-password-one");
      const fifth = await service.login("test-password-one");
      const owner = await service.authenticate(fourth.session);
      await expect(
        service.changePassword(owner.ownerId, "incorrect", "test-password-two"),
      ).rejects.toThrow();
      await service.changePassword(
        owner.ownerId,
        "test-password-one",
        "test-password-two",
      );
      await expect(service.authenticate(fourth.session)).rejects.toThrow();
      await expect(service.authenticate(fifth.session)).rejects.toThrow();
      await expect(service.login("test-password-one")).rejects.toThrow();
      await expect(service.login("test-password-two")).resolves.toHaveProperty(
        "session",
      );
    } finally {
      if (previous === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = previous;
      await service?.onApplicationShutdown();
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.end();
    }
  });
}, 30000);

it("creates and recovers an owner while revoking prior sessions", async () => {
  await withTestDatabase(process.env, async (url) => {
    const { configureOwner } = await import("../src/auth/owner-cli.js");
    const admin = new Client({ connectionString: url });
    await admin.connect();
    const schema = `owner_${randomUUID().replaceAll("-", "")}`;
    const previous = process.env.DATABASE_URL;
    let service: AuthService | undefined;
    try {
      await admin.query(`CREATE SCHEMA "${schema}"`);
      const scoped = new URL(url);
      scoped.searchParams.set("options", `-c search_path=${schema}`);
      await migrate(scoped.toString());
      await configureOwner(scoped.toString(), "create", "initial-password");
      await expect(
        configureOwner(scoped.toString(), "create", "initial-password"),
      ).rejects.toThrow();
      process.env.DATABASE_URL = scoped.toString();
      service = new AuthService();
      const session = await service.login("initial-password");
      await configureOwner(scoped.toString(), "recover", "recovered-password");
      await expect(service.authenticate(session.session)).rejects.toThrow();
      await expect(service.login("initial-password")).rejects.toThrow();
      await expect(service.login("recovered-password")).resolves.toHaveProperty(
        "session",
      );
    } finally {
      if (previous === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = previous;
      await service?.onApplicationShutdown();
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.end();
    }
  });
}, 30000);
