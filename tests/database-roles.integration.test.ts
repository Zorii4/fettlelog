import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { expect, it } from "vitest";
import { createDatabase } from "../apps/api/src/database/database.js";
import { migrate } from "../apps/api/src/database/migrate.js";
import { withTestDatabase } from "./helpers/test-database.js";

it("accepts the limited runtime role and rejects ownership, broad access and journal grants", async () => {
  await withTestDatabase(process.env, async (url) => {
    const admin = new Client({ connectionString: url });
    await admin.connect();
    const suffix = randomUUID().replaceAll("-", "");
    const schema = `c1_test_${suffix}`;
    const runtime = `c1_runtime_${suffix}`;
    const broad = `c1_broad_${suffix}`;
    const direct = `c1_direct_${suffix}`;
    const ownerRole = `c1_owner_${suffix}`;
    const roles = [runtime, broad, direct, ownerRole];
    const maintenance = `c1_maintenance_${suffix}`;
    const bridge = `c1_bridge_${suffix}`;
    try {
      await admin.query(`CREATE SCHEMA "${schema}"`);
      const scoped = new URL(url);
      scoped.searchParams.set("options", `-c search_path=${schema}`);
      await migrate(scoped.toString());
      for (const role of roles) {
        await admin.query(
          `CREATE ROLE "${role}" LOGIN PASSWORD 'synthetic_test_only'`,
        );
        await admin.query(`GRANT USAGE ON SCHEMA "${schema}" TO "${role}"`);
        await admin.query(
          `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA "${schema}" TO "${role}"`,
        );
        await admin.query(
          `REVOKE ALL ON "${schema}".schema_migrations FROM "${role}"`,
        );
      }
      await admin.query(
        `ALTER TABLE "${schema}".products OWNER TO "${ownerRole}"`,
      );
      await admin.query(`CREATE ROLE "${maintenance}"`);
      await admin.query(`CREATE ROLE "${bridge}"`);
      await admin.query(
        `GRANT TRUNCATE ON "${schema}".products, "${schema}".product_listings TO "${maintenance}"`,
      );
      await admin.query(`GRANT pg_write_all_data TO "${broad}"`);
      await admin.query(
        `GRANT UPDATE ON "${schema}".schema_migrations TO "${direct}"`,
      );
      const makeUrl = (role: string) => {
        const connection = new URL(scoped);
        connection.username = role;
        connection.password = "synthetic_test_only";
        return connection.toString();
      };
      const permitted = createDatabase(makeUrl(runtime));
      const owner = createDatabase(makeUrl(ownerRole));
      const excess = createDatabase(makeUrl(broad));
      const journal = createDatabase(makeUrl(direct));
      try {
        await expect(permitted.verifyRuntimeRole()).resolves.toBeUndefined();
        await admin.query(
          `GRANT "${maintenance}" TO "${runtime}" WITH INHERIT FALSE, SET TRUE`,
        );
        const indirectPrivilege = await admin.query<{
          direct: boolean;
          can_set: boolean;
        }>(
          `SELECT has_table_privilege($1, $2, 'TRUNCATE') AS direct, pg_has_role($1, $3, 'SET') AS can_set`,
          [runtime, `${schema}.products`, maintenance],
        );
        expect(indirectPrivilege.rows[0]).toEqual({
          direct: false,
          can_set: true,
        });
        await expect(permitted.verifyRuntimeRole()).rejects.toThrow(
          "unprivileged runtime role",
        );
        await admin.query(`REVOKE "${maintenance}" FROM "${runtime}"`);
        await admin.query(
          `GRANT "${maintenance}" TO "${bridge}" WITH INHERIT FALSE, SET TRUE`,
        );
        await admin.query(
          `GRANT "${bridge}" TO "${runtime}" WITH INHERIT FALSE, SET TRUE`,
        );
        await expect(permitted.verifyRuntimeRole()).rejects.toThrow(
          "unprivileged runtime role",
        );
        await admin.query(`REVOKE "${bridge}" FROM "${runtime}"`);
        await admin.query(`REVOKE "${maintenance}" FROM "${bridge}"`);
        for (const privileged of [
          "pg_execute_server_program",
          "pg_read_server_files",
          "pg_write_server_files",
        ]) {
          await admin.query(
            `GRANT "${privileged}" TO "${runtime}" WITH INHERIT FALSE, SET TRUE`,
          );
          await expect(permitted.verifyRuntimeRole()).rejects.toThrow(
            "unprivileged runtime role",
          );
          await admin.query(`REVOKE "${privileged}" FROM "${runtime}"`);
        }
        await admin.query(
          `GRANT TRUNCATE ON "${schema}".products TO "${runtime}"`,
        );
        await expect(permitted.verifyRuntimeRole()).rejects.toThrow(
          "unprivileged runtime role",
        );
        await admin.query(
          `REVOKE TRUNCATE ON "${schema}".products FROM "${runtime}"`,
        );
        await admin.query(
          `ALTER TABLE "${schema}".products DISABLE ROW LEVEL SECURITY`,
        );
        await expect(permitted.verifyRuntimeRole()).rejects.toThrow(
          "unprivileged runtime role",
        );
        await admin.query(
          `ALTER TABLE "${schema}".products ENABLE ROW LEVEL SECURITY`,
        );
        for (const privilege of ["SELECT", "INSERT", "UPDATE", "REFERENCES"]) {
          await admin.query(
            `GRANT ${privilege} (checksum) ON "${schema}".schema_migrations TO "${runtime}"`,
          );
          const result = await admin.query<{
            table_access: boolean;
            column_access: boolean;
          }>(
            "SELECT has_table_privilege($1, $2, $3) AS table_access, has_any_column_privilege($1, $2, $3) AS column_access",
            [runtime, `${schema}.schema_migrations`, privilege],
          );
          expect(result.rows[0]).toEqual({
            table_access: false,
            column_access: true,
          });
          await expect(permitted.verifyRuntimeRole()).rejects.toThrow(
            "unprivileged runtime role",
          );
          await admin.query(
            `REVOKE ${privilege} (checksum) ON "${schema}".schema_migrations FROM "${runtime}"`,
          );
        }
        await expect(permitted.verifyRuntimeRole()).resolves.toBeUndefined();
        await expect(owner.verifyRuntimeRole()).rejects.toThrow(
          "unprivileged runtime role",
        );
        await expect(excess.verifyRuntimeRole()).rejects.toThrow(
          "unprivileged runtime role",
        );
        await expect(journal.verifyRuntimeRole()).rejects.toThrow(
          "unprivileged runtime role",
        );
      } finally {
        await Promise.all([
          permitted.close(),
          owner.close(),
          excess.close(),
          journal.close(),
        ]);
      }
    } finally {
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      for (const role of roles)
        await admin.query(`DROP ROLE IF EXISTS "${role}"`);
      await admin.query(`DROP ROLE IF EXISTS "${bridge}"`);
      await admin.query(`DROP ROLE IF EXISTS "${maintenance}"`);
      await admin.end();
    }
  });
});
