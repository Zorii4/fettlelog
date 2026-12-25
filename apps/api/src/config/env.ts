import { z } from "zod";

const postgresUrl = z.url().refine((value) => {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return (
    ["postgres:", "postgresql:"].includes(url.protocol) &&
    !!url.username &&
    url.pathname.length > 1
  );
});

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]),
  APP_MODE: z.enum(["self-hosted", "demo"]),
  DATABASE_URL: postgresUrl,
  PORT: z.coerce.number().int().min(1).max(65535).default(3001),
  API_HOST: z.enum(["127.0.0.1", "0.0.0.0"]).default("127.0.0.1"),
});

export type AppEnv = z.infer<typeof envSchema>;
export function parseEnv(env: NodeJS.ProcessEnv): AppEnv {
  const result = envSchema.safeParse(env);
  if (!result.success)
    throw new Error(
      `Invalid environment variables: ${result.error.issues.map((issue) => issue.path.join(".")).join(", ")}`,
    );
  return result.data;
}
