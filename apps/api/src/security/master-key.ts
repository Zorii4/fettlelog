import { readFile } from "node:fs/promises";
export async function readMasterKey(path: string): Promise<Buffer> {
  const encoded = (await readFile(path, "utf8")).trim();
  if (!/^[A-Za-z0-9+/]{43}=$/.test(encoded))
    throw new Error("Invalid master key");
  const key = Buffer.from(encoded, "base64");
  if (key.length !== 32 || key.toString("base64") !== encoded)
    throw new Error("Invalid master key");
  return key;
}
export function keyVersion(value: string | undefined): number {
  if (!value || !/^[1-9][0-9]{0,8}$/.test(value))
    throw new Error("Invalid master key version");
  return Number(value);
}
