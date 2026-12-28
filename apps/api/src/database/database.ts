import { drizzle } from "drizzle-orm/node-postgres";
import { sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import { Pool } from "pg";
import * as schema from "./schema.js";

export const DATABASE = Symbol("DATABASE");

export function createDatabase(
  connectionString: string,
  options?: { max?: number },
) {
  const pool = new Pool({ connectionString, ...options });
  const db = drizzle(pool, { schema });
  return {
    async activeOperationRefs(): Promise<
      Array<{
        workspaceId: string;
        operationId: string;
        generation: number;
        queueJobId: string;
      }>
    > {
      const result = await pool.query<{
        workspace_id: string;
        operation_id: string;
        generation: number;
        queue_job_id: string;
      }>("SELECT * FROM active_operation_refs()");
      return result.rows.map((row) => ({
        workspaceId: row.workspace_id,
        operationId: row.operation_id,
        generation: row.generation,
        queueJobId: row.queue_job_id,
      }));
    },
    // The caller must resolve this ID from a verified server session or a
    // validated durable job, never from an HTTP request parameter.
    async withWorkspace<T>(
      workspaceId: string,
      run: (scope: WorkspaceScope) => Promise<T>,
    ): Promise<T> {
      const id = z.uuid().parse(workspaceId);
      return db.transaction(async (tx) => {
        await tx.execute(
          sql`select set_config('app.workspace_id', ${id}, true)`,
        );
        const workspace = await tx
          .select({ id: schema.workspaces.id })
          .from(schema.workspaces);
        if (workspace.length !== 1) throw new Error("Workspace is unavailable");
        let active = true;
        const pending = new Set<Promise<unknown>>();
        const scope: WorkspaceScope = {
          workspaceId: id,
          execute(query) {
            if (!active)
              return Promise.reject(
                new Error("Workspace transaction is closed"),
              );
            const operation = Promise.resolve().then(() => {
              if (!active) throw new Error("Workspace transaction is closed");
              return tx.execute(query);
            });
            pending.add(operation);
            void operation.then(
              () => pending.delete(operation),
              () => pending.delete(operation),
            );
            return operation;
          },
        };
        try {
          const result = await run(scope);
          active = false;
          if (pending.size > 0) {
            await Promise.allSettled(pending);
            throw new Error("Workspace transaction has unfinished queries");
          }
          return result;
        } catch (error) {
          active = false;
          await Promise.allSettled(pending);
          throw error;
        }
      });
    },
    async cleanupProductImportStaging() {
      await pool.query("SELECT cleanup_product_import_staging()");
    },
    async verifyRuntimeRole() {
      const result = await pool.query<{ unsafe: boolean }>(`SELECT
        EXISTS (SELECT 1 FROM pg_roles other WHERE other.oid <> (SELECT oid FROM pg_roles WHERE rolname = current_user)
          AND pg_has_role(current_user, other.oid, 'MEMBER')) OR
        EXISTS (SELECT 1 FROM pg_roles privileged WHERE
          (privileged.rolsuper OR privileged.rolbypassrls OR privileged.rolcreaterole OR privileged.rolcreatedb OR privileged.rolname IN ('pg_read_all_data', 'pg_write_all_data', 'pg_database_owner'))
          AND pg_has_role(current_user, privileged.oid, 'MEMBER')) OR
        EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = current_schema() AND c.relname IN ('workspaces', 'owners', 'products', 'data_sources', 'product_listings', 'sessions', 'encrypted_secrets', 'operations', 'operation_units', 'operation_unit_attempts', 'product_imports', 'reviews', 'review_revisions') AND pg_has_role(current_user, c.relowner, 'MEMBER')) OR
        (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = current_schema() AND c.relkind = 'r' AND c.relname IN ('workspaces', 'products', 'data_sources', 'product_listings', 'encrypted_secrets', 'operations', 'operation_units', 'operation_unit_attempts', 'product_imports', 'reviews', 'review_revisions') AND c.relrowsecurity) <> 11 OR
        EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = current_schema() AND c.relname IN ('workspaces', 'products', 'data_sources', 'product_listings', 'encrypted_secrets', 'sessions', 'operations', 'operation_units', 'operation_unit_attempts', 'product_imports', 'reviews', 'review_revisions') AND has_table_privilege(current_user, c.oid, 'TRUNCATE')) OR
        to_regclass(format('%I.schema_migrations', current_schema())) IS NULL OR
        COALESCE(has_table_privilege(current_user, to_regclass(format('%I.schema_migrations', current_schema())), 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER'), true) OR
        COALESCE(has_any_column_privilege(current_user, to_regclass(format('%I.schema_migrations', current_schema())), 'SELECT, INSERT, UPDATE, REFERENCES'), true) OR
        EXISTS (SELECT 1 FROM pg_class c WHERE c.oid = to_regclass(format('%I.schema_migrations', current_schema())) AND pg_has_role(current_user, c.relowner, 'MEMBER')) OR
        (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = current_schema() AND c.relkind = 'r' AND c.relname IN ('workspaces', 'owners', 'products', 'data_sources', 'product_listings', 'sessions', 'encrypted_secrets', 'operations', 'operation_units', 'operation_unit_attempts', 'product_imports', 'reviews', 'review_revisions')) <> 13 AS unsafe
        FROM pg_roles rol WHERE rol.rolname = current_user`);
      if (result.rows[0]?.unsafe !== false)
        throw new Error(
          "DATABASE_URL must use an unprivileged runtime role separate from the table owner",
        );
    },
    close: () => pool.end(),
  };
}

export type WorkspaceTransaction = Parameters<
  Parameters<ReturnType<typeof drizzle<typeof schema>>["transaction"]>[0]
>[0];
export type WorkspaceScope = {
  readonly workspaceId: string;
  execute(
    query: SQL,
  ): Promise<Awaited<ReturnType<WorkspaceTransaction["execute"]>>>;
};
