import { randomUUID } from "node:crypto";
import { Client, Pool } from "pg";
import { expect, it } from "vitest";
import { createDatabase } from "../apps/api/src/database/database.js";
import { migrate } from "../apps/api/src/database/migrate.js";
import { scopedProducts } from "../apps/api/src/database/scoped-products.js";
import { withTestDatabase } from "./helpers/test-database.js";

it("isolates workspace reads, writes, links and reused pool connections", async () => {
  await withTestDatabase(process.env, async (url) => {
    const admin = new Client({ connectionString: url });
    await admin.connect();
    const suffix = randomUUID().replaceAll("-", "");
    const schema = `c1_test_${suffix}`;
    const role = `c1_runtime_${suffix}`;
    const [a, b, product, source] = Array.from({ length: 4 }, () =>
      randomUUID(),
    );
    try {
      await admin.query(`CREATE SCHEMA "${schema}"`);
      const scoped = new URL(url);
      scoped.searchParams.set("options", `-c search_path=${schema}`);
      await migrate(scoped.toString());
      await admin.query(
        `CREATE ROLE "${role}" LOGIN PASSWORD 'synthetic_test_only'`,
      );
      await admin.query(`GRANT USAGE ON SCHEMA "${schema}" TO "${role}"`);
      await admin.query(
        `GRANT SELECT, INSERT, UPDATE, DELETE ON "${schema}".workspaces, "${schema}".products, "${schema}".data_sources, "${schema}".product_listings TO "${role}"`,
      );
      await admin.query(
        `INSERT INTO "${schema}".workspaces (id) VALUES ($1), ($2)`,
        [a, b],
      );
      await admin.query(
        `INSERT INTO "${schema}".products (id, workspace_id, name) VALUES ($1, $2, 'A')`,
        [product, a],
      );
      await admin.query(
        `INSERT INTO "${schema}".data_sources (id, workspace_id, name) VALUES ($1, $2, 'A')`,
        [source, a],
      );
      scoped.username = role;
      scoped.password = "synthetic_test_only";
      const pool = new Pool({ connectionString: scoped.toString(), max: 1 });
      const db = createDatabase(scoped.toString());
      try {
        await db.verifyRuntimeRole();
        expect((await pool.query("SELECT * FROM products")).rowCount).toBe(0);
        await expect(
          pool.query(
            "INSERT INTO products (workspace_id, name) VALUES ($1, 'bad')",
            [a],
          ),
        ).rejects.toMatchObject({ code: "42501" });
        for (const id of [a, b, a, b]) {
          await pool.query("BEGIN");
          await pool.query("SELECT set_config('app.workspace_id', $1, true)", [
            id,
          ]);
          expect((await pool.query("SELECT * FROM products")).rowCount).toBe(
            id === a ? 1 : 0,
          );
          if (id === b) {
            expect(
              (
                await pool.query(
                  "UPDATE products SET name = 'bad' WHERE id = $1",
                  [product],
                )
              ).rowCount,
            ).toBe(0);
            expect(
              (
                await pool.query("DELETE FROM products WHERE id = $1", [
                  product,
                ])
              ).rowCount,
            ).toBe(0);
          }
          await pool.query("COMMIT");
          expect((await pool.query("SELECT * FROM products")).rowCount).toBe(0);
        }
        await pool.query("BEGIN");
        await pool.query("SELECT set_config('app.workspace_id', $1, true)", [
          b,
        ]);
        await expect(
          pool.query(
            "INSERT INTO products (workspace_id, name) VALUES ($1, 'bad')",
            [a],
          ),
        ).rejects.toMatchObject({ code: "42501" });
        await pool.query("ROLLBACK");
        await pool.query("BEGIN");
        await pool.query("SELECT set_config('app.workspace_id', $1, true)", [
          a,
        ]);
        await expect(
          pool.query("UPDATE products SET workspace_id = $1 WHERE id = $2", [
            b,
            product,
          ]),
        ).rejects.toMatchObject({ code: "42501" });
        await pool.query("ROLLBACK");
        await pool.query("BEGIN");
        await pool.query("SELECT set_config('app.workspace_id', $1, true)", [
          b,
        ]);
        await expect(
          pool.query(
            "INSERT INTO product_listings (workspace_id, product_id, source_id, external_id) VALUES ($1, $2, $3, 'x')",
            [b, product, source],
          ),
        ).rejects.toMatchObject({ code: "23503" });
        await pool.query("ROLLBACK");
        // A worker must use a validated workspace ID from its durable job.
        for (const id of [a, b, a]) {
          const rows = await db.withWorkspace(id, async (scope) =>
            scopedProducts(scope),
          );
          expect(rows).toHaveLength(id === a ? 1 : 0);
        }
        await expect(
          db.withWorkspace(randomUUID(), async () => undefined),
        ).rejects.toThrow("Workspace is unavailable");
        await expect(
          db.withWorkspace(a, async () => {
            throw new Error("job failed");
          }),
        ).rejects.toThrow("job failed");
        expect((await pool.query("SELECT * FROM products")).rowCount).toBe(0);
      } finally {
        await db.close();
        await pool.end();
      }
    } finally {
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.query(`DROP ROLE IF EXISTS "${role}"`);
      await admin.end();
    }
  });
});
