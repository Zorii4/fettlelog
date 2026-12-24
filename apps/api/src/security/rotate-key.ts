import { Client } from "pg";
import { fileURLToPath } from "node:url";
import { decryptSecret, encryptSecret } from "./secret-encryption.js";
import { keyVersion, readMasterKey } from "./master-key.js";

async function main() {
  const url = process.env.MIGRATION_DATABASE_URL;
  const oldPath = process.env.OLD_MASTER_KEY_FILE;
  const newPath = process.env.NEW_MASTER_KEY_FILE;
  if (!url || !oldPath || !newPath)
    throw new Error("Missing key rotation configuration");
  const oldVersion = keyVersion(process.env.OLD_MASTER_KEY_VERSION);
  const newVersion = keyVersion(process.env.NEW_MASTER_KEY_VERSION);
  const [oldKey, newKey] = await Promise.all([
    readMasterKey(oldPath),
    readMasterKey(newPath),
  ]);
  await rotateSecrets(url, oldKey, oldVersion, newKey, newVersion);
  process.stdout.write("Key rotation committed.\n");
}
export async function rotateSecrets(
  url: string,
  oldKey: Buffer,
  oldVersion: number,
  newKey: Buffer,
  newVersion: number,
) {
  if (newVersion <= oldVersion || oldKey.equals(newKey))
    throw new Error("Invalid new key or version");
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    await client.query("BEGIN");
    const rls = await client.query<{ active: boolean }>(
      "SELECT row_security_active('encrypted_secrets'::regclass) AS active",
    );
    if (rls.rows[0]?.active !== false)
      throw new Error("Migration role must see all secrets");
    await client.query("LOCK TABLE encrypted_secrets IN ACCESS EXCLUSIVE MODE");
    const result = await client.query<{
      workspace_id: string;
      name: string;
      key_version: number;
      nonce: Buffer;
      ciphertext: Buffer;
      tag: Buffer;
    }>(
      "SELECT workspace_id, name, key_version, nonce, ciphertext, tag FROM encrypted_secrets FOR UPDATE",
    );
    for (const row of result.rows) {
      if (row.key_version !== oldVersion)
        throw new Error("Unexpected key version");
      const context = `${row.workspace_id}:${row.name}`;
      const plaintext = decryptSecret(
        {
          keyVersion: row.key_version,
          nonce: row.nonce,
          ciphertext: row.ciphertext,
          tag: row.tag,
        },
        oldKey,
        context,
      );
      const encrypted = encryptSecret(plaintext, newKey, newVersion, context);
      await client.query(
        "UPDATE encrypted_secrets SET key_version=$1, nonce=$2, ciphertext=$3, tag=$4 WHERE workspace_id=$5 AND name=$6",
        [
          newVersion,
          encrypted.nonce,
          encrypted.ciphertext,
          encrypted.tag,
          row.workspace_id,
          row.name,
        ],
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
if (process.argv[1] === fileURLToPath(import.meta.url))
  main().catch(() => {
    process.stderr.write(
      "Key rotation failed. Verify the database and key version before restarting.\n",
    );
    process.exitCode = 1;
  });
