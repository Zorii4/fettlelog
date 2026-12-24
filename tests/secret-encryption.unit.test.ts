import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  decryptSecret,
  encryptSecret,
} from "../apps/api/src/security/secret-encryption.js";

describe("secret encryption", () => {
  it("round trips and uses a fresh nonce", () => {
    const key = randomBytes(32);
    const a = encryptSecret("test secret", key, 1, "context");
    const b = encryptSecret("test secret", key, 1, "context");
    expect(decryptSecret(a, key, "context")).toBe("test secret");
    expect(a.nonce.equals(b.nonce)).toBe(false);
    expect(a.ciphertext.equals(b.ciphertext)).toBe(false);
  });

  it("rejects altered ciphertext, version, tag, nonce and key", () => {
    const key = randomBytes(32);
    const encrypted = encryptSecret("test secret", key, 1, "context");
    const changed = (buffer: Buffer) => {
      const result = Buffer.from(buffer);
      result[0] = (result[0] ?? 0) ^ 1;
      return result;
    };
    expect(() =>
      decryptSecret(
        { ...encrypted, ciphertext: changed(encrypted.ciphertext) },
        key,
        "context",
      ),
    ).toThrow();
    expect(() =>
      decryptSecret(
        { ...encrypted, nonce: changed(encrypted.nonce) },
        key,
        "context",
      ),
    ).toThrow();
    expect(() =>
      decryptSecret(
        { ...encrypted, tag: changed(encrypted.tag) },
        key,
        "context",
      ),
    ).toThrow();
    expect(() =>
      decryptSecret({ ...encrypted, keyVersion: 2 }, key, "context"),
    ).toThrow();
    expect(() =>
      decryptSecret(encrypted, randomBytes(32), "context"),
    ).toThrow();
    expect(() => decryptSecret(encrypted, key, "other")).toThrow();
    expect(() =>
      encryptSecret("secret", Buffer.alloc(31), 1, "context"),
    ).toThrow();
  });
});
