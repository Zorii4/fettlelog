import { BadRequestException, ConflictException } from "@nestjs/common";
import { sql } from "drizzle-orm";
import type { PgBoss } from "pg-boss";
import { z } from "zod";
import type { AuthRequest } from "../auth/auth.guard.js";
import type { createDatabase, WorkspaceScope } from "../database/database.js";
import { createQueue } from "../operations/queue.js";
import { cleanup } from "./products.js";

type Database = ReturnType<typeof createDatabase>;
type File = { buffer: Buffer; originalname: string };
type Kind = "products" | "reviews";
// All product/review writes and the terminal import state commit atomically.
export const importCountsColumns = sql`i.counts AS planned_counts,
  COALESCE(i.kind='products' AND i.attributes_number_contract=0,false) AS requires_new_preview,
  CASE
    WHEN i.state IN ('completed','partial') THEN jsonb_build_object('created',i.counts->'created','updated',i.counts->'updated')
    WHEN i.state='failed' OR (i.state='queued' AND o.state IN ('failed','cancelled')) THEN jsonb_build_object('created',0,'updated',0)
    ELSE NULL
  END AS saved_counts`;
export const uploadOptions = {
  limits: { fileSize: 25 * 1024 * 1024, files: 1, fields: 0 },
};
export async function previewHttp<T>(
  db: Database,
  req: AuthRequest,
  file: File | undefined,
  preview: (
    scope: WorkspaceScope,
    bytes: Uint8Array,
    name: string,
  ) => Promise<T>,
) {
  if (!file) throw new BadRequestException("file_required");
  try {
    return await db.withWorkspace(req.auth!.workspaceId, async (scope) => {
      await cleanup(scope);
      return preview(scope, file.buffer, file.originalname);
    });
  } catch (error) {
    if (
      error instanceof Error &&
      [
        "file_too_large",
        "invalid_encoding",
        "invalid_csv",
        "invalid_headers",
        "too_many_rows",
      ].includes(error.message)
    )
      throw new BadRequestException(error.message);
    throw error;
  }
}
export async function confirmHttp(
  db: Database,
  req: AuthRequest,
  id: string,
  confirm: (
    scope: WorkspaceScope,
    boss: PgBoss,
    id: string,
  ) => Promise<unknown>,
) {
  if (!z.uuid().safeParse(id).success) throw new BadRequestException();
  const boss = createQueue(process.env.DATABASE_URL!);
  try {
    await boss.start();
    return await db.withWorkspace(req.auth!.workspaceId, (scope) =>
      confirm(scope, boss, id),
    );
  } catch (error) {
    if (
      error instanceof Error &&
      ["preview_unavailable", "stale_preview", "operation_busy"].includes(
        error.message,
      )
    )
      throw new ConflictException(error.message);
    throw error;
  } finally {
    await boss.stop();
  }
}
export async function historyHttp(db: Database, req: AuthRequest, kind: Kind) {
  return db.withWorkspace(req.auth!.workspaceId, async (scope) => {
    await cleanup(scope);
    const result = await scope.execute(
      sql`SELECT i.id,i.filename,CASE WHEN i.state='queued' AND o.state IN ('failed','cancelled') THEN 'failed' ELSE i.state END AS state,${importCountsColumns},i.errors,i.operation_id,i.created_at,i.expires_at FROM product_imports i LEFT JOIN operations o ON o.workspace_id=i.workspace_id AND o.id=i.operation_id WHERE i.workspace_id=${scope.workspaceId}::uuid AND i.kind=${kind} ORDER BY (i.state='queued' AND COALESCE(o.state IN ('queued','running','cancelling'),false)) DESC,i.created_at DESC,i.id DESC LIMIT 50`,
    );
    return result.rows;
  });
}
