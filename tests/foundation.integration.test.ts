import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { expect, it } from "vitest";
import { migrate } from "../apps/api/src/database/migrate.js";
import { withTestDatabase } from "./helpers/test-database.js";

it("applies migrations and enforces identity, workspace links and transaction rollback", async () => {
  await withTestDatabase(process.env, async (connectionString) => {
    await migrate(connectionString);
    await migrate(connectionString);
    const client = new Client({ connectionString });
    await client.connect();
    const [workspace, other, product, source] = Array.from({ length: 4 }, () =>
      randomUUID(),
    );
    try {
      await client.query("BEGIN");
      await client.query(
        "INSERT INTO owners (password_hash) VALUES ('test-hash')",
      );
      await client.query("SAVEPOINT before_second_owner");
      await expect(
        client.query("INSERT INTO owners (password_hash) VALUES ('test-hash')"),
      ).rejects.toMatchObject({ code: "23505" });
      await client.query("ROLLBACK TO SAVEPOINT before_second_owner");
      await client.query("INSERT INTO workspaces (id) VALUES ($1), ($2)", [
        workspace,
        other,
      ]);
      await client.query(
        "INSERT INTO products (id, workspace_id, name) VALUES ($1, $2, 'Test product')",
        [product, workspace],
      );
      await client.query(
        "INSERT INTO data_sources (id, workspace_id, name) VALUES ($1, $2, 'Test source')",
        [source, workspace],
      );
      await client.query(
        "INSERT INTO product_listings (workspace_id, product_id, source_id, external_id) VALUES ($1, $2, $3, '001')",
        [workspace, product, source],
      );
      await client.query("SAVEPOINT before_duplicate");
      await expect(
        client.query(
          "INSERT INTO product_listings (workspace_id, product_id, source_id, external_id) VALUES ($1, $2, $3, '002')",
          [workspace, product, source],
        ),
      ).rejects.toMatchObject({ code: "23505" });
      await client.query("ROLLBACK TO SAVEPOINT before_duplicate");
      await client.query("SAVEPOINT before_cross_workspace");
      await expect(
        client.query(
          "INSERT INTO product_listings (workspace_id, product_id, source_id, external_id) VALUES ($1, $2, $3, '003')",
          [other, product, source],
        ),
      ).rejects.toMatchObject({ code: "23503" });
      await client.query("ROLLBACK");
      expect(
        (
          await client.query("SELECT id FROM workspaces WHERE id = $1", [
            workspace,
          ])
        ).rowCount,
      ).toBe(0);
    } finally {
      await client.query("ROLLBACK");
      await client.end();
    }
  });
});
