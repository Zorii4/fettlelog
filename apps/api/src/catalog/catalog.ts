import { sql } from "drizzle-orm";
import { catalogListSchema, catalogProductSchema } from "@fettlelog/contracts";
import type { WorkspaceScope } from "../database/database.js";

export type CatalogQuery = {
  search: string;
  category?: string | undefined;
  archive: "active" | "archived" | "all";
  sort: "priority" | "name" | "name_desc";
  page: number;
  pageSize: 25 | 50 | 100;
};

const columns = sql`p.id,p.name,p.sku,p.category,p.brand,p.description,p.image_url,p.attributes,p.archived_at,l.external_id,s.name AS source_name`;
const joins = sql`FROM products p JOIN product_listings l ON l.workspace_id=p.workspace_id AND l.product_id=p.id JOIN data_sources s ON s.workspace_id=l.workspace_id AND s.id=l.source_id`;

function productResponse(row: Record<string, unknown>) {
  return catalogProductSchema.parse({
    ...row,
    archived_at:
      row.archived_at == null
        ? null
        : new Date(row.archived_at as string | Date).toISOString(),
  });
}

export async function listProducts(scope: WorkspaceScope, query: CatalogQuery) {
  const conditions = sql`p.workspace_id=${scope.workspaceId}::uuid
    AND (${query.archive}='all' OR (${query.archive}='active' AND p.archived_at IS NULL) OR (${query.archive}='archived' AND p.archived_at IS NOT NULL))
    AND (${query.search}='' OR strpos(lower(p.name),lower(${query.search}))>0 OR strpos(lower(p.sku),lower(${query.search}))>0 OR strpos(lower(l.external_id),lower(${query.search}))>0)
    AND (${query.category === undefined} OR p.category=${query.category ?? ""})`;
  const order =
    query.sort === "name_desc"
      ? sql`p.name DESC, p.id ASC`
      : sql`p.name ASC, p.id ASC`;
  const rows = await scope.execute(
    sql`SELECT ${columns} ${joins} WHERE ${conditions} ORDER BY ${order} LIMIT ${query.pageSize} OFFSET ${(query.page - 1) * query.pageSize}`,
  );
  const total = await scope.execute(
    sql`SELECT count(*)::integer AS count ${joins} WHERE ${conditions}`,
  );
  const categories = await scope.execute(
    sql`SELECT DISTINCT category FROM products WHERE workspace_id=${scope.workspaceId}::uuid ORDER BY category`,
  );
  return catalogListSchema.parse({
    items: rows.rows.map((row) => productResponse(row)),
    total: (total.rows[0] as { count: number }).count,
    categories: categories.rows.map(
      (row) => (row as { category: string }).category,
    ),
  });
}

export async function findProduct(scope: WorkspaceScope, id: string) {
  const result = await scope.execute(
    sql`SELECT ${columns} ${joins} WHERE p.workspace_id=${scope.workspaceId}::uuid AND p.id=${id}::uuid`,
  );
  return result.rows[0] ? productResponse(result.rows[0]) : undefined;
}

export async function setArchived(
  scope: WorkspaceScope,
  id: string,
  archived: boolean,
) {
  const result = await scope.execute(
    sql`UPDATE products SET archived_at=CASE WHEN ${archived} THEN coalesce(archived_at,now()) ELSE NULL END WHERE workspace_id=${scope.workspaceId}::uuid AND id=${id}::uuid RETURNING id`,
  );
  return result.rows.length > 0;
}
