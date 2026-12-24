import { Client } from "pg";

type TestEnvironment = Pick<
  NodeJS.ProcessEnv,
  "TEST_DATABASE_URL" | "DATABASE_URL" | "MIGRATION_DATABASE_URL" | "PGOPTIONS"
>;

// This guard must run before the callback, which can apply migrations or create fixtures.
export async function withTestDatabase<T>(
  env: TestEnvironment,
  run: (url: string) => Promise<T>,
): Promise<T> {
  const connectionString = env.TEST_DATABASE_URL;
  if (!connectionString || env.PGOPTIONS)
    throw new Error("Explicit test database URL without PGOPTIONS is required");
  let url: URL;
  let client: Client;
  try {
    url = new URL(connectionString);
    client = new Client({ connectionString });
  } catch {
    throw new Error("Invalid test database URL");
  }
  if (
    !["postgres:", "postgresql:"].includes(url.protocol) ||
    url.search ||
    url.hash ||
    !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
    !["localhost", "127.0.0.1", "::1"].includes(client.host) ||
    client.database !== "fettlelog_test" ||
    client.user !== "fettlelog_test"
  ) {
    throw new Error(
      "A local dedicated fettlelog_test database and role are required",
    );
  }
  // Same database name is rejected even on different hosts: aliases and proxies can
  // point at the same server. An invalid comparison URL also fails closed.
  for (const otherUrl of [env.DATABASE_URL, env.MIGRATION_DATABASE_URL]) {
    if (!otherUrl) continue;
    let other: Client;
    try {
      const parsed = new URL(otherUrl);
      if (!["postgres:", "postgresql:"].includes(parsed.protocol))
        throw new Error();
      other = new Client({ connectionString: otherUrl });
    } catch {
      throw new Error("Invalid runtime or migration database URL");
    }
    if (!other.database || other.database === client.database)
      throw new Error(
        "Test database must differ from runtime and migration databases",
      );
  }
  await client.connect();
  try {
    const result = await client.query<{
      database: string;
      role: string;
      session_role: string;
      version: number;
    }>(
      "SELECT current_database() AS database, current_user AS role, session_user AS session_role, current_setting('server_version_num')::integer AS version",
    );
    const actual = result.rows[0];
    if (
      actual?.database !== "fettlelog_test" ||
      actual.role !== "fettlelog_test" ||
      actual.session_role !== "fettlelog_test" ||
      actual.version < 180000 ||
      actual.version >= 190000
    ) {
      throw new Error(
        "Connected server is not the expected local PostgreSQL 18 test database and role",
      );
    }
  } finally {
    await client.end();
  }
  return run(connectionString);
}
