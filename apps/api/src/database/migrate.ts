import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { Client } from "pg";
import { z } from "zod";

const migrationUrl = z
  .url()
  .refine(
    (value) =>
      URL.canParse(value) &&
      ["postgres:", "postgresql:"].includes(new URL(value).protocol),
  );

export async function migrate(connectionString: string): Promise<void> {
  if (!migrationUrl.safeParse(connectionString).success)
    throw new Error("Invalid MIGRATION_DATABASE_URL");
  const client = new Client({ connectionString });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(1703220261)");
    await client.query(
      "CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, checksum text NOT NULL)",
    );
    const dir = fileURLToPath(new URL("../../migrations/", import.meta.url));
    const files = (await readdir(dir))
      .filter((name) => /^\d{4}_[a-z0-9_]+\.sql$/.test(name))
      .sort();
    const applied = await client.query<{ name: string; checksum: string }>(
      "SELECT name, checksum FROM schema_migrations",
    );
    const appliedByName = new Map(
      applied.rows.map((row) => [row.name, row.checksum]),
    );
    for (const name of appliedByName.keys()) {
      if (!files.includes(name))
        throw new Error(`Applied migration missing: ${name}`);
    }
    for (const name of files) {
      const sql = await readFile(
        new URL(`../../migrations/${name}`, import.meta.url),
        "utf8",
      );
      const checksum = createHash("sha256").update(sql).digest("hex");
      const existing = appliedByName.get(name);
      if (existing !== undefined) {
        if (existing !== checksum)
          throw new Error(`Migration changed: ${name}`);
        continue;
      }
      await client.query(sql);
      await client.query(
        "INSERT INTO schema_migrations (name, checksum) VALUES ($1, $2)",
        [name, checksum],
      );
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    await client.end();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const url = process.env.MIGRATION_DATABASE_URL;
  if (!url) throw new Error("MIGRATION_DATABASE_URL is required");
  await migrate(url);
}
