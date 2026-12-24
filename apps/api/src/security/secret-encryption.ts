import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

export type EncryptedSecret = {
  keyVersion: number;
  nonce: Buffer;
  ciphertext: Buffer;
  tag: Buffer;
};

export function encryptSecret(
  plaintext: string,
  key: Buffer,
  keyVersion: number,
  context: string,
): EncryptedSecret {
  validateKey(key, keyVersion);
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce, {
    authTagLength: 16,
  });
  cipher.setAAD(Buffer.from(`fettlelog:secret:${keyVersion}:${context}`));
  const ciphertext = Buffer.concat([
    cipher.update(plaintext, "utf8"),
    cipher.final(),
  ]);
  return { keyVersion, nonce, ciphertext, tag: cipher.getAuthTag() };
}

export function decryptSecret(
  secret: EncryptedSecret,
  key: Buffer,
  context: string,
): string {
  validateKey(key, secret.keyVersion);
  if (secret.nonce.length !== 12 || secret.tag.length !== 16)
    throw new Error("Invalid encrypted secret");
  const decipher = createDecipheriv("aes-256-gcm", key, secret.nonce, {
    authTagLength: 16,
  });
  decipher.setAAD(
    Buffer.from(`fettlelog:secret:${secret.keyVersion}:${context}`),
  );
  decipher.setAuthTag(secret.tag);
  return Buffer.concat([
    decipher.update(secret.ciphertext),
    decipher.final(),
  ]).toString("utf8");
}

function validateKey(key: Buffer, keyVersion: number): void {
  if (key.length !== 32 || !Number.isSafeInteger(keyVersion) || keyVersion < 1)
    throw new Error("Invalid encryption key or key version");
}
