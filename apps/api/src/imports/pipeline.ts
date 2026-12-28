import { sql } from "drizzle-orm";
import type { PgBoss } from "pg-boss";
import type { WorkspaceScope } from "../database/database.js";
import {
  enqueueOperation,
  type OperationJob,
} from "../operations/operations.js";

type Kind = "products" | "reviews";
type Plan = { id: string; state: string; expires_at: Date | string };
export function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.entries(value)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => `${JSON.stringify(key)}:${stable(item)}`)
      .join(",")}}`;
  return JSON.stringify(value);
}
export async function confirmImport<P extends Plan>(
  scope: WorkspaceScope,
  boss: PgBoss,
  id: string,
  kind: Kind,
  valid: (plan: P) => Promise<boolean>,
) {
  await scope.execute(
    sql`SELECT id FROM workspaces WHERE id=${scope.workspaceId}::uuid FOR UPDATE`,
  );
  const result = await scope.execute(
    sql`SELECT * FROM product_imports WHERE workspace_id=${scope.workspaceId}::uuid AND id=${id}::uuid AND kind=${kind} FOR UPDATE`,
  );
  const plan = result.rows[0] as P | undefined;
  if (
    !plan ||
    plan.state !== "preview" ||
    new Date(plan.expires_at) <= new Date()
  )
    throw new Error("preview_unavailable");
  if (!(await valid(plan))) throw new Error("stale_preview");
  const active = await scope.execute(
    sql`SELECT 1 FROM operations WHERE workspace_id=${scope.workspaceId}::uuid AND state IN ('queued','running','cancelling') LIMIT 1`,
  );
  if (active.rows.length) throw new Error("operation_busy");
  const job = await enqueueOperation(
    scope,
    boss,
    kind === "products" ? "product-import" : "review-import",
    1,
  );
  await scope.execute(
    sql`UPDATE product_imports SET state='queued',operation_id=${job.operationId}::uuid WHERE workspace_id=${scope.workspaceId}::uuid AND id=${id}::uuid`,
  );
  return { operationId: job.operationId };
}
export async function beginImport<P extends Plan>(
  scope: WorkspaceScope,
  job: OperationJob,
  kind: Kind,
  valid: (plan: P) => Promise<boolean>,
): Promise<P | undefined> {
  const workspace = await scope.execute(
    sql`SELECT generation FROM workspaces WHERE id=${scope.workspaceId}::uuid FOR UPDATE`,
  );
  if (
    (workspace.rows[0] as { generation: number } | undefined)?.generation !==
      job.generation ||
    job.workspaceId !== scope.workspaceId
  )
    return;
  const operation = await scope.execute(
    sql`SELECT state,succeeded FROM operations WHERE workspace_id=${scope.workspaceId}::uuid AND id=${job.operationId}::uuid AND queue_job_id=${job.queueJobId}::uuid FOR UPDATE`,
  );
  const state = operation.rows[0] as
    { state: string; succeeded: number } | undefined;
  if (!state || state.state !== "running" || state.succeeded) return;
  const result = await scope.execute(
    sql`SELECT * FROM product_imports WHERE workspace_id=${scope.workspaceId}::uuid AND operation_id=${job.operationId}::uuid AND kind=${kind} FOR UPDATE`,
  );
  const plan = result.rows[0] as P | undefined;
  if (!plan || plan.state !== "queued") throw new Error("Import unavailable");
  if (!(await valid(plan))) throw new Error("stale_preview");
  return plan;
}
export async function finishImport(
  scope: WorkspaceScope,
  job: OperationJob,
  id: string,
) {
  await scope.execute(
    sql`UPDATE product_imports SET state=CASE WHEN jsonb_array_length(errors)>0 THEN 'partial' ELSE 'completed' END,rows='[]'::jsonb,baseline='{}'::jsonb WHERE workspace_id=${scope.workspaceId}::uuid AND id=${id}::uuid`,
  );
  await scope.execute(
    sql`UPDATE operations SET succeeded=1,updated_at=now() WHERE workspace_id=${scope.workspaceId}::uuid AND id=${job.operationId}::uuid`,
  );
}
