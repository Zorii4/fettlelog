import { z } from "zod";

export const problemSchema = z.object({
  type: z.string(),
  title: z.string(),
  status: z.number().int().min(400).max(599),
  code: z.string(),
  requestId: z.uuid(),
});
export type Problem = z.infer<typeof problemSchema>;

const boundedPassword = z
  .string()
  .max(1024)
  .refine((value) => new TextEncoder().encode(value).length <= 1024)
  .describe("At most 1024 UTF-8 bytes.");
export const loginRequestSchema = z.strictObject({
  password: boundedPassword,
});
export const changePasswordRequestSchema = z.strictObject({
  currentPassword: boundedPassword,
  newPassword: z
    .string()
    .min(12)
    .max(1024)
    .refine((value) => [...value].length >= 12)
    .refine((value) => new TextEncoder().encode(value).length <= 1024)
    .describe("At least 12 characters and at most 1024 UTF-8 bytes."),
});
export type LoginRequest = z.infer<typeof loginRequestSchema>;
export type ChangePasswordRequest = z.infer<typeof changePasswordRequestSchema>;

export const catalogProductSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  sku: z.string(),
  category: z.string(),
  brand: z.string(),
  description: z.string(),
  image_url: z.string(),
  attributes: z.record(z.string(), z.unknown()).nullable(),
  archived_at: z.iso.datetime().nullable(),
  external_id: z.string(),
  source_name: z.string(),
  review_count: z.number().int().nonnegative(),
  average_rating: z.number().min(1).max(5).nullable(),
});
export const catalogListSchema = z.object({
  items: z.array(catalogProductSchema),
  total: z.number().int().nonnegative(),
  categories: z.array(z.string()),
});
export type CatalogProduct = z.infer<typeof catalogProductSchema>;
export type CatalogList = z.infer<typeof catalogListSchema>;
