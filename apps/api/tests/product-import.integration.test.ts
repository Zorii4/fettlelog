import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { sql } from "drizzle-orm";
import { expect, it } from "vitest";
import { migrate } from "../src/database/migrate.js";
import { createDatabase } from "../src/database/database.js";
import {
  preview,
  applyImport,
  confirm,
  cleanup,
} from "../src/imports/products.js";
import { resetWorkspace } from "../src/operations/operations.js";
import {
  findProduct,
  listProducts,
  setArchived,
} from "../src/catalog/catalog.js";
import { withTestDatabase } from "../../../tests/helpers/test-database.js";
import { historyHttp } from "../src/imports/http.js";

it("previews and applies valid products once while retaining errors and identity", async () => {
  await withTestDatabase(process.env, async (url) => {
    const schema = `imp_${randomUUID().replaceAll("-", "")}`;
    const role = `role_${randomUUID().replaceAll("-", "")}`;
    const workspace = randomUUID();
    const admin = new Client({ connectionString: url });
    await admin.connect();
    try {
      await admin.query(`CREATE SCHEMA "${schema}"`);
      const scoped = new URL(url);
      scoped.searchParams.set("options", `-c search_path=${schema}`);
      await migrate(scoped.toString());
      await admin.query(
        `CREATE ROLE "${role}" LOGIN PASSWORD 'synthetic_test_only'`,
      );
      await admin.query(`GRANT USAGE ON SCHEMA "${schema}" TO "${role}"`);
      await admin.query(
        `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA "${schema}" TO "${role}"`,
      );
      await admin.query(
        `GRANT EXECUTE ON FUNCTION "${schema}".cleanup_product_import_staging() TO "${role}"`,
      );
      await admin.query(`INSERT INTO "${schema}".workspaces(id) VALUES($1)`, [
        workspace,
      ]);
      scoped.username = role;
      scoped.password = "synthetic_test_only";
      const db = createDatabase(scoped.toString());
      try {
        const bytes = new TextEncoder().encode(
          `product_id,name,sku,category,brand,description,image_url,attributes_json\n001,First,,,,,,\n002,,,,,,,\n${"a".repeat(3000)},Long,,,,,,\n003,Ba\0d,,,,,,\n004,Bad JSON,,,,,,"{""nested"": [""\\ud800""]}"`,
        );
        const plan = await db.withWorkspace(workspace, (scope) =>
          preview(scope, bytes, "products.csv"),
        );
        expect(plan.counts).toMatchObject({ created: 1, rejected: 4 });
        const request = { auth: { workspaceId: workspace } } as never;
        expect(
          (await historyHttp(db, request, "products")).find(
            (row) => row.id === plan.id,
          ),
        ).toMatchObject({ planned_counts: plan.counts, saved_counts: null });
        const job = {
          workspaceId: workspace,
          operationId: randomUUID(),
          queueJobId: randomUUID(),
          generation: 0,
        };
        await db.withWorkspace(workspace, async (scope) => {
          await scope.execute(
            sql`INSERT INTO operations(id,workspace_id,queue_job_id,generation,kind,state,total) VALUES(${job.operationId}::uuid,${workspace}::uuid,${job.queueJobId}::uuid,0,'product-import','running',1)`,
          );
          await scope.execute(
            sql`UPDATE product_imports SET operation_id=${job.operationId}::uuid,state='queued' WHERE id=${plan.id}::uuid`,
          );
        });
        await db.withWorkspace(workspace, (scope) => applyImport(scope, job));
        await db.withWorkspace(workspace, (scope) => applyImport(scope, job));
        expect(
          (await historyHttp(db, request, "products")).find(
            (row) => row.id === plan.id,
          ),
        ).toMatchObject({
          planned_counts: plan.counts,
          saved_counts: { created: 1, updated: 0 },
        });
        const result = await db.withWorkspace(workspace, (scope) =>
          scope.execute(
            sql`SELECT l.external_id,p.name FROM product_listings l JOIN products p ON p.id=l.product_id WHERE l.workspace_id=${workspace}::uuid`,
          ),
        );
        expect(result.rows).toEqual([{ external_id: "001", name: "First" }]);
        const otherWorkspace = randomUUID();
        const otherProduct = randomUUID();
        const otherSource = randomUUID();
        await admin.query(`INSERT INTO "${schema}".workspaces(id) VALUES($1)`, [
          otherWorkspace,
        ]);
        await admin.query(
          `INSERT INTO "${schema}".data_sources(id,workspace_id,name) VALUES($1,$2,'Other')`,
          [otherSource, otherWorkspace],
        );
        await admin.query(
          `INSERT INTO "${schema}".products(id,workspace_id,name,category) VALUES($1,$2,'Private','Other')`,
          [otherProduct, otherWorkspace],
        );
        await admin.query(
          `INSERT INTO "${schema}".product_listings(workspace_id,product_id,source_id,external_id) VALUES($1,$2,$3,'secret')`,
          [otherWorkspace, otherProduct, otherSource],
        );
        const view = await db.withWorkspace(workspace, (scope) =>
          listProducts(scope, {
            search: "",
            category: undefined,
            archive: "all",
            sort: "name",
            page: 1,
            pageSize: 25,
          }),
        );
        expect(view.total).toBe(1);
        expect(view.categories).not.toContain("Other");
        expect(
          await db.withWorkspace(workspace, (scope) =>
            findProduct(scope, otherProduct),
          ),
        ).toBeUndefined();
        expect(
          await db.withWorkspace(workspace, (scope) =>
            setArchived(scope, otherProduct, true),
          ),
        ).toBe(false);
        const repeat = await db.withWorkspace(workspace, (scope) =>
          preview(scope, bytes, "repeat.csv"),
        );
        expect(repeat.counts).toMatchObject({
          created: 0,
          updated: 0,
          unchanged: 1,
          rejected: 4,
        });
        await db.withWorkspace(workspace, (scope) =>
          scope.execute(
            sql`UPDATE products SET name='Changed' WHERE workspace_id=${workspace}::uuid`,
          ),
        );
        await expect(
          db.withWorkspace(workspace, (scope) =>
            confirm(scope, {} as never, repeat.id as string),
          ),
        ).rejects.toThrow("stale_preview");
        const original = await db.withWorkspace(workspace, (scope) =>
          scope.execute(
            sql`SELECT id FROM products WHERE workspace_id=${workspace}::uuid`,
          ),
        );
        const originalId = (original.rows[0] as { id: string }).id;
        await db.withWorkspace(workspace, (scope) =>
          scope.execute(
            sql`UPDATE operations SET state='completed' WHERE id=${job.operationId}::uuid`,
          ),
        );
        await db.withWorkspace(workspace, (scope) =>
          setArchived(scope, originalId, true),
        );
        const changed = await db.withWorkspace(workspace, (scope) =>
          preview(
            scope,
            new TextEncoder().encode(
              "product_id,name,sku,category,brand,description,image_url,attributes_json\n001,Renamed,,,,,,",
            ),
            "changed.csv",
          ),
        );
        const changedJob = {
          workspaceId: workspace,
          operationId: randomUUID(),
          queueJobId: randomUUID(),
          generation: 0,
        };
        await db.withWorkspace(workspace, async (scope) => {
          await scope.execute(
            sql`INSERT INTO operations(id,workspace_id,queue_job_id,generation,kind,state,total) VALUES(${changedJob.operationId}::uuid,${workspace}::uuid,${changedJob.queueJobId}::uuid,0,'product-import','running',1)`,
          );
          await scope.execute(
            sql`UPDATE product_imports SET operation_id=${changedJob.operationId}::uuid,state='queued' WHERE id=${changed.id}::uuid`,
          );
        });
        await db.withWorkspace(workspace, (scope) =>
          applyImport(scope, changedJob),
        );
        await db.withWorkspace(workspace, (scope) =>
          scope.execute(
            sql`UPDATE operations SET state='completed' WHERE id=${changedJob.operationId}::uuid`,
          ),
        );
        const updated = await db.withWorkspace(workspace, (scope) =>
          findProduct(scope, originalId),
        );
        expect(updated).toMatchObject({
          id: originalId,
          external_id: "001",
          name: "Renamed",
        });
        expect(updated?.archived_at).not.toBeNull();
        await db.withWorkspace(workspace, async (scope) => {
          await scope.execute(
            sql`UPDATE operations SET state='completed' WHERE id=${job.operationId}::uuid`,
          );
          await scope.execute(
            sql`UPDATE product_imports SET expires_at=now()-interval '1 minute' WHERE id=${repeat.id}::uuid`,
          );
          await cleanup(scope);
          const expired = await scope.execute(
            sql`SELECT state,rows,errors FROM product_imports WHERE id=${repeat.id}::uuid`,
          );
          expect(expired.rows[0]).toMatchObject({
            state: "failed",
            rows: [],
            errors: [],
          });
        });
        const failedPlan = await db.withWorkspace(workspace, (scope) =>
          preview(scope, bytes, "failed.csv"),
        );
        const failedId = randomUUID();
        await db.withWorkspace(workspace, async (scope) => {
          await scope.execute(
            sql`INSERT INTO operations(id,workspace_id,queue_job_id,generation,kind,state,total) VALUES(${failedId}::uuid,${workspace}::uuid,${randomUUID()}::uuid,0,'product-import','failed',1)`,
          );
          await scope.execute(
            sql`UPDATE product_imports SET operation_id=${failedId}::uuid,state='queued' WHERE id=${failedPlan.id}::uuid`,
          );
        });
        await db.cleanupProductImportStaging();
        expect(
          (await historyHttp(db, request, "products")).find(
            (row) => row.id === failedPlan.id,
          ),
        ).toMatchObject({
          planned_counts: failedPlan.counts,
          saved_counts: { created: 0, updated: 0 },
        });
        const cleaned = await db.withWorkspace(workspace, (scope) =>
          scope.execute(
            sql`SELECT state,rows,errors FROM product_imports WHERE id=${failedPlan.id}::uuid`,
          ),
        );
        expect(cleaned.rows[0]).toMatchObject({ state: "failed", rows: [] });
        expect((cleaned.rows[0] as { errors: unknown[] }).errors).toHaveLength(
          4,
        );
        const precisionBytes = new TextEncoder().encode(
          'product_id,name,sku,category,brand,description,image_url,attributes_json\n001,Must not overwrite,,,,,,"{""n"":[9007199254740993]}"\nprecision,Valid,,,,,,"{""nested"":[0.1,1.20,-0]}"',
        );
        const precision = await db.withWorkspace(workspace, (scope) =>
          preview(scope, precisionBytes, "precision.csv"),
        );
        expect(precision.counts).toMatchObject({ created: 1, rejected: 1 });
        expect(precision.errors).toMatchObject([
          { reason: "invalid_attribute_number" },
        ]);
        const precisionJob = {
          workspaceId: workspace,
          operationId: randomUUID(),
          queueJobId: randomUUID(),
          generation: 0,
        };
        await db.withWorkspace(workspace, async (scope) => {
          await scope.execute(
            sql`INSERT INTO operations(id,workspace_id,queue_job_id,generation,kind,state,total) VALUES(${precisionJob.operationId}::uuid,${workspace}::uuid,${precisionJob.queueJobId}::uuid,0,'product-import','running',1)`,
          );
          await scope.execute(
            sql`UPDATE product_imports SET operation_id=${precisionJob.operationId}::uuid,state='queued' WHERE id=${precision.id}::uuid`,
          );
        });
        await db.withWorkspace(workspace, (scope) =>
          applyImport(scope, precisionJob),
        );
        await db.withWorkspace(workspace, (scope) =>
          scope.execute(
            sql`UPDATE operations SET state='completed' WHERE id=${precisionJob.operationId}::uuid`,
          ),
        );
        const precisionResult = await db.withWorkspace(workspace, (scope) =>
          scope.execute(
            sql`SELECT l.external_id,p.name,p.attributes FROM product_listings l JOIN products p ON p.workspace_id=l.workspace_id AND p.id=l.product_id WHERE l.workspace_id=${workspace}::uuid ORDER BY l.external_id`,
          ),
        );
        expect(precisionResult.rows).toEqual([
          { external_id: "001", name: "Renamed", attributes: null },
          {
            external_id: "precision",
            name: "Valid",
            attributes: { nested: [0.1, 1.2, 0] },
          },
        ]);
        const precisionRepeat = await db.withWorkspace(workspace, (scope) =>
          preview(scope, precisionBytes, "precision.csv"),
        );
        expect(precisionRepeat.counts).toMatchObject({
          created: 0,
          updated: 0,
          unchanged: 1,
          rejected: 1,
        });
        const activePlan = await db.withWorkspace(workspace, (scope) =>
          preview(
            scope,
            new TextEncoder().encode(
              "product_id,name,sku,category,brand,description,image_url,attributes_json\nnew,New,,,,,,",
            ),
            "active.csv",
          ),
        );
        const late = {
          workspaceId: workspace,
          operationId: randomUUID(),
          queueJobId: randomUUID(),
          generation: 0,
        };
        await db.withWorkspace(workspace, async (scope) => {
          await scope.execute(
            sql`INSERT INTO operations(id,workspace_id,queue_job_id,generation,kind,state,total) VALUES(${late.operationId}::uuid,${workspace}::uuid,${late.queueJobId}::uuid,0,'product-import','running',1)`,
          );
          await scope.execute(
            sql`UPDATE product_imports SET operation_id=${late.operationId}::uuid,state='queued' WHERE id=${activePlan.id}::uuid`,
          );
          await scope.execute(
            sql`INSERT INTO product_imports(workspace_id,filename,state,rows,errors,counts,baseline,kind,attributes_number_contract,created_at) SELECT ${workspace}::uuid,'newer.csv','preview','[]'::jsonb,'[]'::jsonb,'{}'::jsonb,'{}'::jsonb,'products',1,now()+interval '1 minute' FROM generate_series(1,50)`,
          );
        });
        const activeHistory = await historyHttp(db, request, "products");
        expect(activeHistory).toHaveLength(50);
        expect(activeHistory[0]).toMatchObject({
          id: activePlan.id,
          state: "queued",
        });
        await db.withWorkspace(workspace, (scope) =>
          scope.execute(
            sql`UPDATE product_imports SET state='completed' WHERE id=${activePlan.id}::uuid`,
          ),
        );
        expect(
          (await historyHttp(db, request, "products")).some(
            (row) => row.id === activePlan.id,
          ),
        ).toBe(false);
        await db.withWorkspace(workspace, async (scope) => {
          await scope.execute(
            sql`UPDATE product_imports SET state='queued' WHERE id=${activePlan.id}::uuid`,
          );
          await resetWorkspace(scope, async (tx) => {
            await tx.execute(
              sql`DELETE FROM product_imports WHERE workspace_id=${workspace}::uuid`,
            );
            await tx.execute(
              sql`DELETE FROM product_listings WHERE workspace_id=${workspace}::uuid`,
            );
            await tx.execute(
              sql`DELETE FROM products WHERE workspace_id=${workspace}::uuid`,
            );
            await tx.execute(
              sql`DELETE FROM data_sources WHERE workspace_id=${workspace}::uuid`,
            );
          });
        });
        await db.withWorkspace(workspace, (scope) => applyImport(scope, late));
        const after = await db.withWorkspace(workspace, (scope) =>
          scope.execute(
            sql`SELECT count(*)::integer AS count FROM products WHERE workspace_id=${workspace}::uuid`,
          ),
        );
        expect(after.rows[0]).toMatchObject({ count: 0 });
      } finally {
        await db.close();
      }
    } finally {
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.query(`DROP ROLE IF EXISTS "${role}"`);
      await admin.end();
    }
  });
});
