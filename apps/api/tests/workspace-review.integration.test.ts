import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { Client, Pool } from "pg";
import { expect, it } from "vitest";
import {
  createDatabase,
  type WorkspaceScope,
} from "../src/database/database.js";
import { migrate } from "../src/database/migrate.js";
import { withTestDatabase } from "../../../tests/helpers/test-database.js";

it("rejects expired workspace access and enforces isolation on the same connection", async () => {
  await withTestDatabase(process.env, async (url) => {
    const admin = new Client({ connectionString: url });
    await admin.connect();
    const suffix = randomUUID().replaceAll("-", "");
    const schema = `c1_review_${suffix}`;
    const role = `c1_review_role_${suffix}`;
    const [a, b, pa, pb, sa, sb, la, lb] = Array.from({ length: 8 }, () =>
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
        `INSERT INTO "${schema}".products (id, workspace_id, name) VALUES ($1,$2,'A'),($3,$4,'B')`,
        [pa, a, pb, b],
      );
      await admin.query(
        `INSERT INTO "${schema}".data_sources (id, workspace_id, name) VALUES ($1,$2,'A'),($3,$4,'B')`,
        [sa, a, sb, b],
      );
      await admin.query(
        `INSERT INTO "${schema}".product_listings (id,workspace_id,product_id,source_id,external_id) VALUES ($1,$2,$3,$4,'A'),($5,$6,$7,$8,'B')`,
        [la, a, pa, sa, lb, b, pb, sb],
      );
      scoped.username = role;
      scoped.password = "synthetic_test_only";
      const db = createDatabase(scoped.toString(), { max: 1 });
      const pool = new Pool({ connectionString: scoped.toString(), max: 1 });
      try {
        await db.verifyRuntimeRole();
        let committed!: WorkspaceScope;
        let rolledBack!: WorkspaceScope;
        let pid: unknown;
        await db.withWorkspace(a, async (scope) => {
          committed = scope;
          pid = (await scope.execute(sql`select pg_backend_pid() as pid`))
            .rows[0]?.pid;
        });
        const marker = randomUUID();
        await expect(
          db.withWorkspace(a, async (scope) => {
            rolledBack = scope;
            expect(
              (await scope.execute(sql`select pg_backend_pid() as pid`)).rows[0]
                ?.pid,
            ).toBe(pid);
            await scope.execute(
              sql`insert into products (id, workspace_id, name) values (${marker}::uuid, ${a}::uuid, 'rollback')`,
            );
            throw new Error("job failed");
          }),
        ).rejects.toThrow("job failed");
        await db.withWorkspace(b, async (scope) => {
          expect(
            (await scope.execute(sql`select pg_backend_pid() as pid`)).rows[0]
              ?.pid,
          ).toBe(pid);
          await expect(
            committed.execute(sql`select * from products`),
          ).rejects.toThrow("Workspace transaction is closed");
          await expect(
            rolledBack.execute(sql`select * from products`),
          ).rejects.toThrow("Workspace transaction is closed");
          expect(
            (await scope.execute(sql`select id from products`)).rows,
          ).toEqual([{ id: pb }]);
        });
        await db.withWorkspace(a, async (scope) => {
          expect(
            (
              await scope.execute(
                sql`select id from products where id = ${marker}::uuid`,
              )
            ).rowCount,
          ).toBe(0);
        });
        let delayed!: () => Promise<unknown>;
        await db.withWorkspace(a, async (scope) => {
          delayed = () => scope.execute(sql`select * from products`);
        });
        await db.withWorkspace(b, async () => {
          await expect(delayed()).rejects.toThrow(
            "Workspace transaction is closed",
          );
        });
        const pendingMarker = randomUUID();
        await expect(
          db.withWorkspace(a, async (scope) => {
            void scope
              .execute(
                sql`with inserted as (insert into products (id,workspace_id,name) values (${pendingMarker}::uuid,${a}::uuid,'pending') returning id) select pg_sleep(0.15) from inserted`,
              )
              .catch(() => undefined);
          }),
        ).rejects.toThrow("Workspace transaction has unfinished queries");
        await db.withWorkspace(a, async (scope) => {
          expect(
            (
              await scope.execute(
                sql`select id from products where id = ${pendingMarker}::uuid`,
              )
            ).rowCount,
          ).toBe(0);
        });

        // Each foreign key is checked independently on INSERT and UPDATE.
        for (const [product, source] of [
          [pa, sb],
          [pb, sa],
        ]) {
          await pool.query("BEGIN");
          await pool.query("SELECT set_config('app.workspace_id', $1, true)", [
            b,
          ]);
          const freshProduct = randomUUID();
          await pool.query(
            "INSERT INTO products (id, workspace_id, name) VALUES ($1,$2,'fresh')",
            [freshProduct, b],
          );
          await expect(
            pool.query(
              "INSERT INTO product_listings (workspace_id,product_id,source_id,external_id) VALUES ($1,$2,$3,'cross')",
              [b, product === pb ? freshProduct : product, source],
            ),
          ).rejects.toMatchObject({ code: "23503" });
          await pool.query("ROLLBACK");
          await pool.query("BEGIN");
          await pool.query("SELECT set_config('app.workspace_id', $1, true)", [
            b,
          ]);
          await expect(
            pool.query(
              "UPDATE product_listings SET product_id=$1,source_id=$2 WHERE id=$3",
              [product, source, lb],
            ),
          ).rejects.toMatchObject({ code: "23503" });
          await pool.query("ROLLBACK");
        }
        for (const [table, foreignId] of [
          ["workspaces", a],
          ["products", pa],
          ["data_sources", sa],
          ["product_listings", la],
        ]) {
          await pool.query("BEGIN");
          await pool.query("SELECT set_config('app.workspace_id', $1, true)", [
            b,
          ]);
          expect(
            (
              await pool.query(`SELECT id FROM ${table} WHERE id=$1`, [
                foreignId,
              ])
            ).rowCount,
          ).toBe(0);
          const column =
            table === "workspaces"
              ? "created_at=created_at"
              : table === "product_listings"
                ? "external_id=external_id"
                : "name=name";
          expect(
            (
              await pool.query(`UPDATE ${table} SET ${column} WHERE id=$1`, [
                foreignId,
              ])
            ).rowCount,
          ).toBe(0);
          expect(
            (await pool.query(`DELETE FROM ${table} WHERE id=$1`, [foreignId]))
              .rowCount,
          ).toBe(0);
          await pool.query("ROLLBACK");
        }
        for (const workspace of [a, b]) {
          const [newProduct, newSource, newListing] = Array.from(
            { length: 3 },
            () => randomUUID(),
          );
          await pool.query("BEGIN");
          await pool.query("SELECT set_config('app.workspace_id', $1, true)", [
            workspace,
          ]);
          expect(
            (
              await pool.query(
                "UPDATE workspaces SET created_at=created_at WHERE id=$1",
                [workspace],
              )
            ).rowCount,
          ).toBe(1);
          await pool.query(
            "INSERT INTO products (id,workspace_id,name) VALUES ($1,$2,'new')",
            [newProduct, workspace],
          );
          await pool.query(
            "INSERT INTO data_sources (id,workspace_id,name) VALUES ($1,$2,'new')",
            [newSource, workspace],
          );
          await pool.query(
            "INSERT INTO product_listings (id,workspace_id,product_id,source_id,external_id) VALUES ($1,$2,$3,$4,'new')",
            [newListing, workspace, newProduct, newSource],
          );
          for (const [table, id, column] of [
            ["products", newProduct, "name=name"],
            ["data_sources", newSource, "name=name"],
            ["product_listings", newListing, "external_id=external_id"],
          ]) {
            expect(
              (await pool.query(`SELECT id FROM ${table} WHERE id=$1`, [id]))
                .rowCount,
            ).toBe(1);
            expect(
              (
                await pool.query(`UPDATE ${table} SET ${column} WHERE id=$1`, [
                  id,
                ])
              ).rowCount,
            ).toBe(1);
          }
          for (const [table, id] of [
            ["product_listings", newListing],
            ["products", newProduct],
            ["data_sources", newSource],
          ]) {
            expect(
              (await pool.query(`DELETE FROM ${table} WHERE id=$1`, [id]))
                .rowCount,
            ).toBe(1);
          }
          await pool.query("ROLLBACK");
        }
        const freshWorkspace = randomUUID();
        await pool.query("BEGIN");
        await pool.query("SELECT set_config('app.workspace_id', $1, true)", [
          freshWorkspace,
        ]);
        await pool.query("INSERT INTO workspaces (id) VALUES ($1)", [
          freshWorkspace,
        ]);
        expect(
          (
            await pool.query("SELECT id FROM workspaces WHERE id=$1", [
              freshWorkspace,
            ])
          ).rowCount,
        ).toBe(1);
        expect(
          (
            await pool.query(
              "UPDATE workspaces SET created_at=created_at WHERE id=$1",
              [freshWorkspace],
            )
          ).rowCount,
        ).toBe(1);
        expect(
          (
            await pool.query("DELETE FROM workspaces WHERE id=$1", [
              freshWorkspace,
            ])
          ).rowCount,
        ).toBe(1);
        await pool.query("ROLLBACK");
        for (const [query, params] of [
          ["INSERT INTO workspaces (id) VALUES ($1)", [randomUUID()]],
          [
            "INSERT INTO products (workspace_id,name) VALUES ($1,'forbidden')",
            [a],
          ],
          [
            "INSERT INTO data_sources (workspace_id,name) VALUES ($1,'forbidden')",
            [a],
          ],
          [
            "INSERT INTO product_listings (workspace_id,product_id,source_id,external_id) VALUES ($1,$2,$3,'forbidden')",
            [a, pa, sa],
          ],
        ] as const) {
          await pool.query("BEGIN");
          await pool.query("SELECT set_config('app.workspace_id', $1, true)", [
            b,
          ]);
          await expect(pool.query(query, [...params])).rejects.toMatchObject({
            code: "42501",
          });
          await pool.query("ROLLBACK");
        }
        const concurrentDb = createDatabase(scoped.toString(), { max: 4 });
        try {
          const parallel = await Promise.all(
            Array.from({ length: 24 }, (_, i) =>
              concurrentDb.withWorkspace(
                i % 2 ? b : a,
                async (scope) =>
                  (await scope.execute(sql`select id from products`)).rows,
              ),
            ),
          );
          parallel.forEach((rows, i) =>
            expect(rows).toEqual([{ id: i % 2 ? pb : pa }]),
          );
        } finally {
          await concurrentDb.close();
        }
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
