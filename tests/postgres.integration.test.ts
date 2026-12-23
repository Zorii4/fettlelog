import { Client } from "pg";
import { expect, it } from "vitest";

it("connects to the explicitly configured test PostgreSQL", async () => {
  const connectionString = process.env.TEST_DATABASE_URL;
  if (!connectionString) throw new Error("TEST_DATABASE_URL is required");
  const client = new Client({ connectionString });
  await client.connect();
  try {
    const result = await client.query<{ version: number }>(
      "SELECT current_setting('server_version_num')::integer AS version",
    );
    expect(Number(result.rows[0]?.version)).toBeGreaterThanOrEqual(180000);
    expect(Number(result.rows[0]?.version)).toBeLessThan(190000);
  } finally {
    await client.end();
  }
});
