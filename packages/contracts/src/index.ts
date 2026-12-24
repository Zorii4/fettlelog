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
