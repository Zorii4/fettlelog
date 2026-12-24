import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import * as schema from "./schema.js";

export const DATABASE = Symbol("DATABASE");

export function createDatabase(connectionString: string) {
  const pool = new Pool({ connectionString });
  return {
    db: drizzle(pool, { schema }),
    async verifyRuntimeRole() {
      const result = await pool.query<{ unsafe: boolean }>(`SELECT
        EXISTS (SELECT 1 FROM pg_roles privileged WHERE
          (privileged.rolsuper OR privileged.rolbypassrls OR privileged.rolcreaterole OR privileged.rolcreatedb OR privileged.rolname IN ('pg_read_all_data', 'pg_write_all_data', 'pg_database_owner'))
          AND pg_has_role(current_user, privileged.oid, 'MEMBER')) OR
        EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = current_schema() AND c.relname IN ('workspaces', 'owners', 'products', 'data_sources', 'product_listings') AND pg_has_role(current_user, c.relowner, 'MEMBER')) OR
        to_regclass(format('%I.schema_migrations', current_schema())) IS NULL OR
        COALESCE(has_table_privilege(current_user, to_regclass(format('%I.schema_migrations', current_schema())), 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER'), true) OR
        COALESCE(has_any_column_privilege(current_user, to_regclass(format('%I.schema_migrations', current_schema())), 'SELECT, INSERT, UPDATE, REFERENCES'), true) OR
        EXISTS (SELECT 1 FROM pg_class c WHERE c.oid = to_regclass(format('%I.schema_migrations', current_schema())) AND pg_has_role(current_user, c.relowner, 'MEMBER')) OR
        (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = current_schema() AND c.relkind = 'r' AND c.relname IN ('workspaces', 'owners', 'products', 'data_sources', 'product_listings')) <> 5 AS unsafe
        FROM pg_roles rol WHERE rol.rolname = current_user`);
      if (result.rows[0]?.unsafe !== false)
        throw new Error(
          "DATABASE_URL must use an unprivileged runtime role separate from the table owner",
        );
    },
    close: () => pool.end(),
  };
}
