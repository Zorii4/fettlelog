import { createHash, randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { Client } from "pg";
import { expect, it } from "vitest";
import { migrate } from "../apps/api/src/database/migrate.js";
import { withTestDatabase } from "./helpers/test-database.js";

const firstPath = new URL(
  "../apps/api/migrations/0001_foundation.sql",
  import.meta.url,
);

async function withPreviousSchema(
  url: string,
  run: (client: Client, schemaUrl: string) => Promise<void>,
) {
  const admin = new Client({ connectionString: url });
  await admin.connect();
  const schema = `c1_test_${randomUUID().replaceAll("-", "")}`;
  try {
    await admin.query(`CREATE SCHEMA "${schema}"`);
    const scoped = new URL(url);
    scoped.searchParams.set("options", `-c search_path=${schema}`);
    const client = new Client({ connectionString: scoped.toString() });
    await client.connect();
    try {
      const sql = await readFile(firstPath, "utf8");
      await client.query(sql);
      await client.query(
        "CREATE TABLE schema_migrations (name text PRIMARY KEY, checksum text NOT NULL)",
      );
      await client.query("INSERT INTO schema_migrations VALUES ($1, $2)", [
        "0001_foundation.sql",
        createHash("sha256").update(sql).digest("hex"),
      ]);
      await run(client, scoped.toString());
    } finally {
      await client.end();
    }
  } finally {
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.end();
  }
}

it("upgrades a populated previous schema and preserves values and relationships", async () => {
  await withTestDatabase(process.env, (url) =>
    withPreviousSchema(url, async (client, scopedUrl) => {
      const workspace = randomUUID(),
        product = randomUUID(),
        source = randomUUID();
      await client.query(
        "INSERT INTO owners (password_hash) VALUES ('fixture-hash')",
      );
      await client.query("INSERT INTO workspaces (id) VALUES ($1)", [
        workspace,
      ]);
      await client.query(
        "INSERT INTO products (id, workspace_id, name) VALUES ($1, $2, 'Fixture')",
        [product, workspace],
      );
      await client.query(
        "INSERT INTO data_sources (id, workspace_id, name) VALUES ($1, $2, 'Source')",
        [source, workspace],
      );
      await client.query(
        "INSERT INTO product_listings (workspace_id, product_id, source_id, external_id) VALUES ($1, $2, $3, '001')",
        [workspace, product, source],
      );
      await migrate(scopedUrl);
      const rows = await client.query(
        "SELECT p.name, l.external_id, s.name AS source, o.password_hash FROM product_listings l JOIN products p ON (p.workspace_id, p.id) = (l.workspace_id, l.product_id) JOIN data_sources s ON (s.workspace_id, s.id) = (l.workspace_id, l.source_id) CROSS JOIN owners o",
      );
      expect(rows.rows).toEqual([
        {
          name: "Fixture",
          external_id: "001",
          source: "Source",
          password_hash: "fixture-hash",
        },
      ]);
      expect(
        (await client.query("SELECT name FROM schema_migrations ORDER BY name"))
          .rows,
      ).toEqual([
        { name: "0001_foundation.sql" },
        { name: "0002_required_values.sql" },
        { name: "0003_single_owner.sql" },
        { name: "0004_workspace_isolation.sql" },
        { name: "0005_auth.sql" },
        { name: "0006_session_owner_workspace.sql" },
        { name: "0007_operations.sql" },
        { name: "0008_product_import.sql" },
        { name: "0009_product_import_reset.sql" },
        { name: "0010_product_import_cleanup.sql" },
        { name: "0011_reviews.sql" },
        { name: "0012_review_publication_and_text.sql" },
        { name: "0013_product_import_number_contract.sql" },
      ]);
      expect(
        (
          await client.query(
            "SELECT generation FROM workspaces WHERE id = $1",
            [workspace],
          )
        ).rows,
      ).toEqual([{ generation: 0 }]);
    }),
  );
});

it("upgrades existing review revisions without guessing their original date format", async () => {
  await withTestDatabase(process.env, (url) =>
    withPreviousSchema(url, async (client, scopedUrl) => {
      const dir = new URL("../apps/api/migrations/", import.meta.url);
      const migrations = (await readdir(dir))
        .filter((name) => /^00(0[2-9]|10|11)_.*\.sql$/.test(name))
        .sort();
      for (const name of migrations) {
        const source = await readFile(new URL(name, dir), "utf8");
        await client.query(source);
        await client.query("INSERT INTO schema_migrations VALUES ($1,$2)", [
          name,
          createHash("sha256").update(source).digest("hex"),
        ]);
      }
      const workspace = randomUUID(),
        product = randomUUID(),
        source = randomUUID(),
        review = randomUUID();
      await client.query("INSERT INTO workspaces(id) VALUES($1)", [workspace]);
      await client.query(
        "INSERT INTO products(id,workspace_id,name) VALUES($1,$2,'Synthetic')",
        [product, workspace],
      );
      await client.query(
        "INSERT INTO data_sources(id,workspace_id,name) VALUES($1,$2,'Synthetic')",
        [source, workspace],
      );
      await client.query("BEGIN");
      await client.query(
        "INSERT INTO reviews(id,workspace_id,source_id,product_id,external_id,current_revision) VALUES($1,$2,$3,$4,'legacy',1)",
        [review, workspace, source, product],
      );
      await client.query(
        "INSERT INTO review_revisions(workspace_id,review_id,revision,published_at,rating) VALUES($1,$2,1,'2025-01-01T00:00:00Z',5)",
        [workspace, review],
      );
      await client.query("COMMIT");
      await migrate(scopedUrl);
      expect(
        (
          await client.query(
            "SELECT publication_kind,publication_date FROM review_revisions WHERE review_id=$1",
            [review],
          )
        ).rows,
      ).toEqual([{ publication_kind: "unknown", publication_date: null }]);
    }),
  );
}, 30000);

it("rolls back a failed upgrade and leaves the journal and existing data intact", async () => {
  await withTestDatabase(process.env, (url) =>
    withPreviousSchema(url, async (client, scopedUrl) => {
      const workspace = randomUUID();
      await client.query("INSERT INTO workspaces (id) VALUES ($1)", [
        workspace,
      ]);
      await client.query(
        "INSERT INTO products (workspace_id, name) VALUES ($1, '')",
        [workspace],
      );
      await expect(migrate(scopedUrl)).rejects.toMatchObject({ code: "23514" });
      expect(
        (await client.query("SELECT name FROM schema_migrations ORDER BY name"))
          .rows,
      ).toEqual([{ name: "0001_foundation.sql" }]);
      expect((await client.query("SELECT name FROM products")).rows).toEqual([
        { name: "" },
      ]);
      expect(
        (
          await client.query(
            "SELECT conname FROM pg_constraint WHERE conrelid = 'products'::regclass AND conname = 'products_name_nonempty'",
          )
        ).rowCount,
      ).toBe(0);
      expect(
        (
          await client.query(
            "SELECT conname FROM pg_constraint WHERE conrelid = 'owners'::regclass AND conname = 'owners_password_hash_nonempty'",
          )
        ).rowCount,
      ).toBe(0);
    }),
  );
});

it("rejects a journal entry whose migration is missing from the distribution", async () => {
  await withTestDatabase(process.env, (url) =>
    withPreviousSchema(url, async (client, scopedUrl) => {
      await client.query(
        "INSERT INTO schema_migrations VALUES ('9999_missing.sql', 'fixture')",
      );
      await expect(migrate(scopedUrl)).rejects.toThrow(
        "Applied migration missing: 9999_missing.sql",
      );
      expect(
        (await client.query("SELECT name FROM schema_migrations ORDER BY name"))
          .rows,
      ).toEqual([
        { name: "0001_foundation.sql" },
        { name: "9999_missing.sql" },
      ]);
    }),
  );
});

it("rejects a mismatched legacy session during upgrade and preserves it for correction", async () => {
  await withTestDatabase(process.env, (url) =>
    withPreviousSchema(url, async (client, scopedUrl) => {
      for (const name of [
        "0002_required_values.sql",
        "0003_single_owner.sql",
        "0004_workspace_isolation.sql",
        "0005_auth.sql",
      ]) {
        const sql = await readFile(
          new URL(`../apps/api/migrations/${name}`, import.meta.url),
          "utf8",
        );
        await client.query(sql);
        await client.query("INSERT INTO schema_migrations VALUES ($1, $2)", [
          name,
          createHash("sha256").update(sql).digest("hex"),
        ]);
      }
      const a = randomUUID(),
        b = randomUUID();
      await client.query("INSERT INTO workspaces (id) VALUES ($1),($2)", [
        a,
        b,
      ]);
      const owner = await client.query<{ id: string }>(
        "INSERT INTO owners (password_hash,workspace_id) VALUES ('hash',$1) RETURNING id",
        [a],
      );
      await client.query(
        "INSERT INTO sessions (token_hash,owner_id,workspace_id,csrf_hash,expires_at) VALUES ('session',$1,$2,'csrf',now()+interval '1 day')",
        [owner.rows[0]!.id, b],
      );
      await expect(migrate(scopedUrl)).rejects.toMatchObject({ code: "23503" });
      expect(
        (
          await client.query(
            "SELECT workspace_id FROM sessions WHERE token_hash='session'",
          )
        ).rows,
      ).toEqual([{ workspace_id: b }]);
      await client.query(
        "UPDATE sessions SET workspace_id=$1 WHERE token_hash='session'",
        [a],
      );
      await migrate(scopedUrl);
      expect(
        (
          await client.query(
            "SELECT workspace_id FROM sessions WHERE token_hash='session'",
          )
        ).rows,
      ).toEqual([{ workspace_id: a }]);
    }),
  );
});
