import { sql } from "drizzle-orm";
import type { PgBoss } from "pg-boss";
import type { WorkspaceScope } from "../database/database.js";
import {
  enqueueOperation,
  type OperationJob,
} from "../operations/operations.js";
import {
  parseReviewsCsv,
  type ReviewInput,
  type ReviewRow,
} from "./reviews-csv.js";

type Existing = {
  id: string;
  productId: string;
  revision: number;
  value: Omit<ReviewInput, "productExternalId">;
};
type Baseline = Record<
  string,
  { productId: string; existing: Existing | null }
>;
type Plan = {
  id: string;
  rows: ReviewRow[];
  baseline: Baseline;
  expires_at: Date;
  state: string;
};
const stable = (value: unknown): string =>
  Array.isArray(value)
    ? `[${value.map(stable).join(",")}]`
    : value && typeof value === "object"
      ? `{${Object.entries(value)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([k, v]) => `${JSON.stringify(k)}:${stable(v)}`)
          .join(",")}}`
      : JSON.stringify(value);
const comparable = (r: ReviewInput) => ({
  externalId: r.externalId,
  publishedAt: r.publishedAt,
  rating: r.rating,
  body: r.body,
  pros: r.pros,
  cons: r.cons,
});
async function snapshot(scope: WorkspaceScope, rows: ReviewRow[]) {
  const ids = rows.map((r) => r.review.externalId);
  const products = rows.map((r) => r.review.productExternalId);
  const productRows = await scope.execute(
    sql`SELECT l.external_id,l.product_id FROM product_listings l JOIN data_sources s ON s.workspace_id=l.workspace_id AND s.id=l.source_id WHERE l.workspace_id=${scope.workspaceId}::uuid AND s.kind='canonical_csv' AND l.external_id IN (SELECT jsonb_array_elements_text(${JSON.stringify(products)}::jsonb))`,
  );
  const productMap = new Map(
    productRows.rows.map((row) => [
      row.external_id as string,
      row.product_id as string,
    ]),
  );
  const existingRows = await scope.execute(
    sql`SELECT r.id,r.external_id,r.product_id,r.current_revision,v.published_at,v.rating,v.body,v.pros,v.cons FROM reviews r JOIN data_sources s ON s.workspace_id=r.workspace_id AND s.id=r.source_id JOIN review_revisions v ON v.workspace_id=r.workspace_id AND v.review_id=r.id AND v.revision=r.current_revision WHERE r.workspace_id=${scope.workspaceId}::uuid AND s.kind='canonical_csv' AND r.external_id IN (SELECT jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb))`,
  );
  const existingMap = new Map<string, Existing>();
  for (const row of existingRows.rows) {
    const externalId = row.external_id as string;
    existingMap.set(externalId, {
      id: row.id as string,
      productId: row.product_id as string,
      revision: row.current_revision as number,
      value: {
        externalId,
        publishedAt: new Date(row.published_at as string).toISOString(),
        rating: row.rating as number | null,
        body: row.body as string,
        pros: row.pros as string,
        cons: row.cons as string,
      },
    });
  }
  return { productMap, existingMap };
}
function baselineFor(
  rows: ReviewRow[],
  current: Awaited<ReturnType<typeof snapshot>>,
): Baseline {
  return Object.fromEntries(
    rows.map(({ review }) => [
      review.externalId,
      {
        productId: current.productMap.get(review.productExternalId) ?? "",
        existing: current.existingMap.get(review.externalId) ?? null,
      },
    ]),
  );
}
export async function previewReviews(
  scope: WorkspaceScope,
  bytes: Uint8Array,
  filename: string,
) {
  const parsed = parseReviewsCsv(bytes);
  const current = await snapshot(scope, parsed.rows);
  const valid: ReviewRow[] = [];
  const errors = [...parsed.errors];
  for (const row of parsed.rows) {
    const productId = current.productMap.get(row.review.productExternalId);
    const existing = current.existingMap.get(row.review.externalId);
    const reason = !productId
      ? "unknown_product"
      : existing && existing.productId !== productId
        ? "product_conflict"
        : "";
    if (reason)
      errors.push({
        line: row.line,
        fields: row.fields,
        id: row.review.externalId,
        reason,
      });
    else valid.push(row);
  }
  const baseline = baselineFor(valid, current);
  const counts = {
    created: 0,
    updated: 0,
    unchanged: 0,
    rejected: errors.length,
    duplicates: parsed.duplicates,
  };
  for (const row of valid) {
    const old = baseline[row.review.externalId]!.existing;
    if (!old) counts.created++;
    else if (stable(old.value) === stable(comparable(row.review)))
      counts.unchanged++;
    else counts.updated++;
  }
  errors.sort((a, b) => a.line - b.line);
  const safe =
    Array.from(filename)
      .map((c) =>
        c.charCodeAt(0) < 32 ||
        c.charCodeAt(0) === 127 ||
        c === "/" ||
        c === "\\"
          ? "_"
          : c,
      )
      .join("")
      .slice(0, 255) || "reviews.csv";
  const result = await scope.execute(
    sql`INSERT INTO product_imports(workspace_id,filename,kind,state,rows,errors,counts,baseline) VALUES(${scope.workspaceId}::uuid,${safe},'reviews','preview',${JSON.stringify(valid)}::jsonb,${JSON.stringify(errors)}::jsonb,${JSON.stringify(counts)}::jsonb,${JSON.stringify(baseline)}::jsonb) RETURNING id,expires_at`,
  );
  return { ...result.rows[0], counts, errors };
}
export async function confirmReviews(
  scope: WorkspaceScope,
  boss: PgBoss,
  id: string,
) {
  await scope.execute(
    sql`SELECT id FROM workspaces WHERE id=${scope.workspaceId}::uuid FOR UPDATE`,
  );
  const found = await scope.execute(
    sql`SELECT * FROM product_imports WHERE workspace_id=${scope.workspaceId}::uuid AND id=${id}::uuid AND kind='reviews' FOR UPDATE`,
  );
  const plan = found.rows[0] as Plan | undefined;
  if (
    !plan ||
    plan.state !== "preview" ||
    new Date(plan.expires_at) <= new Date()
  )
    throw new Error("preview_unavailable");
  if (
    stable(baselineFor(plan.rows, await snapshot(scope, plan.rows))) !==
    stable(plan.baseline)
  )
    throw new Error("stale_preview");
  const active = await scope.execute(
    sql`SELECT 1 FROM operations WHERE workspace_id=${scope.workspaceId}::uuid AND state IN ('queued','running','cancelling') LIMIT 1`,
  );
  if (active.rows.length) throw new Error("operation_busy");
  const job = await enqueueOperation(scope, boss, "review-import", 1);
  await scope.execute(
    sql`UPDATE product_imports SET state='queued',operation_id=${job.operationId}::uuid WHERE workspace_id=${scope.workspaceId}::uuid AND id=${id}::uuid`,
  );
  return { operationId: job.operationId };
}
export async function applyReviewImport(
  scope: WorkspaceScope,
  job: OperationJob,
) {
  const generation = await scope.execute(
    sql`SELECT generation FROM workspaces WHERE id=${scope.workspaceId}::uuid FOR UPDATE`,
  );
  if (
    (generation.rows[0] as { generation: number }).generation !== job.generation
  )
    return;
  const operation = await scope.execute(
    sql`SELECT state,succeeded FROM operations WHERE workspace_id=${scope.workspaceId}::uuid AND id=${job.operationId}::uuid AND queue_job_id=${job.queueJobId}::uuid FOR UPDATE`,
  );
  const state = operation.rows[0] as
    { state: string; succeeded: number } | undefined;
  if (!state || state.state !== "running" || state.succeeded) return;
  const found = await scope.execute(
    sql`SELECT * FROM product_imports WHERE workspace_id=${scope.workspaceId}::uuid AND operation_id=${job.operationId}::uuid AND kind='reviews' FOR UPDATE`,
  );
  const plan = found.rows[0] as Plan | undefined;
  if (!plan) throw new Error("Import unavailable");
  if (
    stable(baselineFor(plan.rows, await snapshot(scope, plan.rows))) !==
    stable(plan.baseline)
  )
    throw new Error("stale_preview");
  const source = await scope.execute(
    sql`SELECT id FROM data_sources WHERE workspace_id=${scope.workspaceId}::uuid AND kind='canonical_csv'`,
  );
  const sourceId = (source.rows[0] as { id: string } | undefined)?.id;
  if (plan.rows.length && !sourceId) throw new Error("Source unavailable");
  for (const { review: r } of plan.rows) {
    const entry = plan.baseline[r.externalId]!;
    const old = entry.existing;
    if (old && stable(old.value) === stable(comparable(r))) continue;
    let id = old?.id;
    const revision = old ? old.revision + 1 : 1;
    if (!id) {
      const created = await scope.execute(
        sql`INSERT INTO reviews(workspace_id,source_id,product_id,external_id,current_revision) VALUES(${scope.workspaceId}::uuid,${sourceId}::uuid,${entry.productId}::uuid,${r.externalId},1) RETURNING id`,
      );
      id = (created.rows[0] as { id: string }).id;
    }
    await scope.execute(
      sql`INSERT INTO review_revisions(workspace_id,review_id,revision,published_at,rating,body,pros,cons) VALUES(${scope.workspaceId}::uuid,${id}::uuid,${revision},${r.publishedAt}::timestamptz,${r.rating},${r.body},${r.pros},${r.cons})`,
    );
    if (old)
      await scope.execute(
        sql`UPDATE reviews SET current_revision=${revision} WHERE workspace_id=${scope.workspaceId}::uuid AND id=${id}::uuid`,
      );
  }
  await scope.execute(
    sql`UPDATE product_imports SET state=CASE WHEN jsonb_array_length(errors)>0 THEN 'partial' ELSE 'completed' END,rows='[]'::jsonb,baseline='{}'::jsonb WHERE workspace_id=${scope.workspaceId}::uuid AND id=${plan.id}::uuid`,
  );
  await scope.execute(
    sql`UPDATE operations SET succeeded=1,updated_at=now() WHERE workspace_id=${scope.workspaceId}::uuid AND id=${job.operationId}::uuid`,
  );
}
