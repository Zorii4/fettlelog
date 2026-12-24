import { z } from "zod";

export const problemSchema = z.object({
  type: z.string(),
  title: z.string(),
  status: z.number().int().min(400).max(599),
  code: z.string(),
  requestId: z.uuid(),
});
export type Problem = z.infer<typeof problemSchema>;
