import { Client } from "pg";
import { fileURLToPath } from "node:url";
import { passwordHash, validPassword } from "./auth.service.js";

async function readPassword(prompt: string): Promise<string> {
  if (!process.stdin.isTTY || !process.stdout.isTTY)
    throw new Error("An interactive terminal is required");
  process.stdout.write(prompt);
  const input = process.stdin;
  input.setRawMode(true);
  input.resume();
  input.setEncoding("utf8");
  return new Promise((resolve, reject) => {
    let value = "";
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === "\u0003") {
          cleanup();
          reject(new Error("Cancelled"));
          return;
        }
        if (ch === "\r" || ch === "\n") {
          cleanup();
          resolve(value);
          return;
        }
        if (ch === "\u007f" || ch === "\b") value = value.slice(0, -1);
        else if (ch >= " " && value.length < 1024) value += ch;
      }
    };
    const cleanup = () => {
      input.off("data", onData);
      input.setRawMode(false);
      input.pause();
      process.stdout.write("\n");
    };
    input.on("data", onData);
  });
}
async function main() {
  const mode = process.argv[2];
  if (
    (mode !== "create" && mode !== "recover") ||
    !process.env.MIGRATION_DATABASE_URL
  )
    throw new Error(
      "Usage: owner-cli create|recover (requires MIGRATION_DATABASE_URL)",
    );
  const password = await readPassword("Password: ");
  if (!validPassword(password))
    throw new Error(
      "Password must contain at least 12 characters and at most 1024 bytes",
    );
  if (password !== (await readPassword("Repeat password: ")))
    throw new Error("Passwords do not match");
  await configureOwner(process.env.MIGRATION_DATABASE_URL, mode, password);
  process.stdout.write("Owner configured.\n");
}
export async function configureOwner(
  connectionString: string,
  mode: "create" | "recover",
  password: string,
) {
  if (!validPassword(password)) throw new Error("Invalid password");
  const hashed = await passwordHash(password);
  const client = new Client({ connectionString });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(1703220262)");
    const owner = await client.query<{
      id: string;
      workspace_id: string | null;
    }>("SELECT id, workspace_id FROM owners FOR UPDATE");
    if (mode === "create") {
      if (owner.rowCount !== 0) throw new Error("Owner already exists");
      const workspace = await client.query<{ id: string }>(
        "INSERT INTO workspaces DEFAULT VALUES RETURNING id",
      );
      await client.query(
        "INSERT INTO owners (password_hash, workspace_id) VALUES ($1,$2)",
        [hashed, workspace.rows[0]!.id],
      );
    } else {
      if (owner.rowCount !== 1 || !owner.rows[0])
        throw new Error("Owner not found");
      let workspaceId = owner.rows[0].workspace_id;
      if (!workspaceId) {
        const workspaces = await client.query<{ id: string }>(
          "SELECT id FROM workspaces LIMIT 2",
        );
        if (workspaces.rowCount !== 1)
          throw new Error("Cannot identify owner workspace");
        workspaceId = workspaces.rows[0]!.id;
      }
      await client.query(
        "UPDATE owners SET password_hash = $1, workspace_id = $3 WHERE id = $2",
        [hashed, owner.rows[0].id, workspaceId],
      );
      await client.query("DELETE FROM sessions WHERE owner_id = $1", [
        owner.rows[0].id,
      ]);
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    await client.end();
  }
}
if (process.argv[1] === fileURLToPath(import.meta.url))
  main().catch(() => {
    process.stderr.write(
      "Owner setup failed. Check mode, database access and input.\n",
    );
    process.exitCode = 1;
  });
