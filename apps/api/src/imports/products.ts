import { sql } from "drizzle-orm";
import type { PgBoss } from "pg-boss";
import type { WorkspaceScope } from "../database/database.js";
import {
  enqueueOperation,
  type OperationJob,
} from "../operations/operations.js";
import { parseProductsCsv, type ProductInput } from "./products-csv.js";

type Row = { product: ProductInput };
type Plan = {
  id: string;
  rows: Row[];
  errors: unknown[];
  baseline: Record<string, string | null>;
  counts: Record<string, number>;
  state: string;
  expires_at: Date;
};
const stable = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.entries(value)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => `${JSON.stringify(key)}:${stable(item)}`)
      .join(",")}}`;
  return JSON.stringify(value);
};
const fingerprint = (value: ProductInput) => stable(value);
async function existing(scope: WorkspaceScope, ids: string[]) {
  const result = await scope.execute(
    sql`SELECT l.external_id, p.name, p.sku, p.category, p.brand, p.description, p.image_url, p.attributes FROM product_listings l JOIN data_sources s ON s.workspace_id=l.workspace_id AND s.id=l.source_id JOIN products p ON p.workspace_id=l.workspace_id AND p.id=l.product_id WHERE l.workspace_id=${scope.workspaceId}::uuid AND s.kind='canonical_csv' AND l.external_id IN (SELECT jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb))`,
  );
  const map: Record<string, string | null> = Object.fromEntries(
    ids.map((id) => [id, null]),
  );
  for (const row of result.rows as Array<{
    external_id: string;
    name: string;
    sku: string;
    category: string;
    brand: string;
    description: string;
    image_url: string;
    attributes: Record<string, unknown> | null;
  }>)
    map[row.external_id] = fingerprint({
      externalId: row.external_id,
      name: row.name,
      sku: row.sku,
      category: row.category,
      brand: row.brand,
      description: row.description,
      imageUrl: row.image_url,
      attributes: row.attributes,
    });
  return map;
}
export async function preview(
  scope: WorkspaceScope,
  bytes: Uint8Array,
  filename: string,
) {
  const parsed = parseProductsCsv(bytes);
  const baseline = await existing(
    scope,
    parsed.rows.map((r) => r.product.externalId),
  );
  const counts = {
    created: 0,
    updated: 0,
    unchanged: 0,
    rejected: parsed.errors.length,
    duplicates: parsed.duplicates,
  };
  for (const row of parsed.rows) {
    const old = baseline[row.product.externalId];
    if (old === null) counts.created++;
    else if (old === fingerprint(row.product)) counts.unchanged++;
    else counts.updated++;
  }
  const safe =
    Array.from(filename)
      .map((char) =>
        char.charCodeAt(0) < 32 ||
        char.charCodeAt(0) === 127 ||
        char === "/" ||
        char === "\\"
          ? "_"
          : char,
      )
      .join("")
      .slice(0, 255) || "products.csv";
  const result = await scope.execute(
    sql`INSERT INTO product_imports(workspace_id,filename,state,rows,errors,counts,baseline) VALUES(${scope.workspaceId}::uuid,${safe},'preview',${JSON.stringify(parsed.rows)}::jsonb,${JSON.stringify(parsed.errors)}::jsonb,${JSON.stringify(counts)}::jsonb,${JSON.stringify(baseline)}::jsonb) RETURNING id,expires_at`,
  );
  return { ...result.rows[0], counts, errors: parsed.errors };
}
export async function confirm(scope: WorkspaceScope, boss: PgBoss, id: string) {
  await scope.execute(
    sql`SELECT id FROM workspaces WHERE id=${scope.workspaceId}::uuid FOR UPDATE`,
  );
  const found = await scope.execute(
    sql`SELECT * FROM product_imports WHERE workspace_id=${scope.workspaceId}::uuid AND id=${id}::uuid AND kind='products' FOR UPDATE`,
  );
  const plan = found.rows[0] as Plan | undefined;
  if (!plan || plan.state !== "preview" || plan.expires_at <= new Date())
    throw new Error("preview_unavailable");
  if (
    stable(
      await existing(
        scope,
        plan.rows.map((r) => r.product.externalId),
      ),
    ) !== stable(plan.baseline)
  )
    throw new Error("stale_preview");
  const active = await scope.execute(
    sql`SELECT 1 FROM operations WHERE workspace_id=${scope.workspaceId}::uuid AND state IN ('queued','running','cancelling') LIMIT 1`,
  );
  if (active.rows.length) throw new Error("operation_busy");
  const job = await enqueueOperation(scope, boss, "product-import", 1);
  await scope.execute(
    sql`UPDATE product_imports SET state='queued',operation_id=${job.operationId}::uuid WHERE id=${id}::uuid`,
  );
  return { operationId: job.operationId };
}
export async function applyImport(scope: WorkspaceScope, job: OperationJob) {
  const generation = await scope.execute(
    sql`SELECT generation FROM workspaces WHERE id=${scope.workspaceId}::uuid FOR UPDATE`,
  );
  if (
    (generation.rows[0] as { generation: number }).generation !== job.generation
  )
    return;
  const op = await scope.execute(
    sql`SELECT state,succeeded FROM operations WHERE workspace_id=${scope.workspaceId}::uuid AND id=${job.operationId}::uuid AND queue_job_id=${job.queueJobId}::uuid FOR UPDATE`,
  );
  const state = op.rows[0] as { state: string; succeeded: number } | undefined;
  if (!state || state.state !== "running" || state.succeeded) return;
  const found = await scope.execute(
    sql`SELECT * FROM product_imports WHERE workspace_id=${scope.workspaceId}::uuid AND operation_id=${job.operationId}::uuid AND kind='products' FOR UPDATE`,
  );
  const plan = found.rows[0] as Plan | undefined;
  if (!plan) throw new Error("Import unavailable");
  const source = await scope.execute(
    sql`INSERT INTO data_sources(workspace_id,name,kind) VALUES(${scope.workspaceId}::uuid,'Canonical CSV','canonical_csv') ON CONFLICT(workspace_id,kind) WHERE kind IS NOT NULL DO UPDATE SET name=EXCLUDED.name RETURNING id`,
  );
  const sourceId = (source.rows[0] as { id: string }).id;
  for (const { product: p } of plan.rows) {
    if (plan.baseline[p.externalId] === fingerprint(p)) continue;
    const lookup = await scope.execute(
      sql`SELECT product_id FROM product_listings WHERE workspace_id=${scope.workspaceId}::uuid AND source_id=${sourceId}::uuid AND external_id=${p.externalId}`,
    );
    let id = (lookup.rows[0] as { product_id: string } | undefined)?.product_id;
    if (!id) {
      const created = await scope.execute(
        sql`INSERT INTO products(workspace_id,name) VALUES(${scope.workspaceId}::uuid,${p.name}) RETURNING id`,
      );
      id = (created.rows[0] as { id: string }).id;
      await scope.execute(
        sql`INSERT INTO product_listings(workspace_id,product_id,source_id,external_id) VALUES(${scope.workspaceId}::uuid,${id}::uuid,${sourceId}::uuid,${p.externalId})`,
      );
    }
    await scope.execute(
      sql`UPDATE products SET name=${p.name},sku=${p.sku},category=${p.category},brand=${p.brand},description=${p.description},image_url=${p.imageUrl},attributes=${JSON.stringify(p.attributes)}::jsonb WHERE workspace_id=${scope.workspaceId}::uuid AND id=${id}::uuid`,
    );
  }
  await scope.execute(
    sql`UPDATE product_imports SET state=CASE WHEN jsonb_array_length(errors)>0 THEN 'partial' ELSE 'completed' END,rows='[]'::jsonb,baseline='{}'::jsonb WHERE id=${plan.id}::uuid`,
  );
  await scope.execute(
    sql`UPDATE operations SET succeeded=1,updated_at=now() WHERE id=${job.operationId}::uuid`,
  );
}
export async function cleanup(scope: WorkspaceScope) {
  await scope.execute(
    sql`UPDATE product_imports i SET state='failed',rows='[]'::jsonb,baseline='{}'::jsonb FROM operations o WHERE i.workspace_id=${scope.workspaceId}::uuid AND i.operation_id=o.id AND o.workspace_id=i.workspace_id AND i.state='queued' AND o.state IN ('failed','cancelled')`,
  );
  await scope.execute(
    sql`UPDATE product_imports SET state='failed',rows='[]'::jsonb,errors='[]'::jsonb,baseline='{}'::jsonb WHERE workspace_id=${scope.workspaceId}::uuid AND state='preview' AND expires_at<now()`,
  );
}
