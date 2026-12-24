import { sql } from "drizzle-orm";
import { products } from "./schema.js";
import type { WorkspaceScope } from "./database.js";

// A small isolation spike: repositories receive the transaction and its scope together.
export async function scopedProducts(scope: WorkspaceScope) {
  const result = await scope.execute(
    sql`select * from ${products} where ${products.workspaceId} = ${scope.workspaceId}::uuid`,
  );
  return result.rows;
}
