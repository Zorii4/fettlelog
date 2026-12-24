import { sql } from "drizzle-orm";
import type { WorkspaceScope } from "../database/database.js";
import { decryptSecret, encryptSecret } from "./secret-encryption.js";

// This repository never exposes the plaintext in an HTTP response. Callers are
// responsible for using it only for server-side provider requests.
export class SecretStore {
  constructor(
    private readonly key: Buffer,
    private readonly keyVersion: number,
  ) {}

  async save(
    scope: WorkspaceScope,
    name: string,
    value: string,
  ): Promise<void> {
    if (
      !/^[a-z][a-z0-9_-]{0,63}$/.test(name) ||
      value.length === 0 ||
      value.length > 8192
    )
      throw new Error("Invalid secret");
    const encrypted = encryptSecret(
      value,
      this.key,
      this.keyVersion,
      `${scope.workspaceId}:${name}`,
    );
    await scope.execute(sql`INSERT INTO encrypted_secrets (workspace_id, name, key_version, nonce, ciphertext, tag)
      VALUES (${scope.workspaceId}::uuid, ${name}, ${encrypted.keyVersion}, ${encrypted.nonce}, ${encrypted.ciphertext}, ${encrypted.tag})
      ON CONFLICT (workspace_id, name) DO UPDATE SET key_version = excluded.key_version, nonce = excluded.nonce, ciphertext = excluded.ciphertext, tag = excluded.tag`);
  }

  async read(scope: WorkspaceScope, name: string): Promise<string | undefined> {
    const result = await scope.execute(
      sql`SELECT key_version, nonce, ciphertext, tag FROM encrypted_secrets WHERE workspace_id = ${scope.workspaceId}::uuid AND name = ${name}`,
    );
    const row = result.rows[0] as
      | { key_version: number; nonce: Buffer; ciphertext: Buffer; tag: Buffer }
      | undefined;
    if (!row) return undefined;
    if (row.key_version !== this.keyVersion)
      throw new Error("Unknown secret key version");
    return decryptSecret(
      {
        keyVersion: row.key_version,
        nonce: row.nonce,
        ciphertext: row.ciphertext,
        tag: row.tag,
      },
      this.key,
      `${scope.workspaceId}:${name}`,
    );
  }
}
