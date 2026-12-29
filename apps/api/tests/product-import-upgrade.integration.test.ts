import { createHash, randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { Client } from "pg";
import { PgBoss } from "pg-boss";
import { expect, it } from "vitest";
import { createDatabase } from "../src/database/database.js";
import { migrate } from "../src/database/migrate.js";
import { applyImport, confirm, preview } from "../src/imports/products.js";
import { stable } from "../src/imports/pipeline.js";
import { historyHttp } from "../src/imports/http.js";
import { OPERATION_RETRY_LIMIT } from "../src/operations/queue.js";
import { OPERATION_QUEUE } from "../src/operations/operations.js";
import { startOperationWorker } from "../src/operations/worker.js";
import { withTestDatabase } from "../../../tests/helpers/test-database.js";

it("retires old preview and queued number plans during upgrade without changing products", async () => {
  await withTestDatabase(process.env, async (url) => {
    const schema = `upgrade_${randomUUID().replaceAll("-", "")}`;
    const queueSchema = `queue_${randomUUID().replaceAll("-", "")}`;
    const role = `role_${randomUUID().replaceAll("-", "")}`;
    const admin = new Client({ connectionString: url });
    let boss: PgBoss | undefined;
    await admin.connect();
    try {
      await admin.query(`CREATE SCHEMA "${schema}"`);
      await admin.query(`SET search_path TO "${schema}"`);
      await admin.query(
        "CREATE TABLE schema_migrations (name text PRIMARY KEY, checksum text NOT NULL)",
      );
      const migrations = new URL("../migrations/", import.meta.url);
      for (const name of (await readdir(migrations))
        .filter((file) => /^\d{4}_.+\.sql$/.test(file) && file < "0013_")
        .sort()) {
        const source = await readFile(new URL(name, migrations), "utf8");
        await admin.query(source);
        await admin.query("INSERT INTO schema_migrations VALUES ($1,$2)", [
          name,
          createHash("sha256").update(source).digest("hex"),
        ]);
      }
      const fixtures: Array<{
        workspace: string;
        product: string;
        plan: string;
        operation: string;
        queue: string;
        state: string;
      }> = [];
      for (const numeric of ["9007199254740993", "1e400"]) {
        for (const state of ["preview", "queued"]) {
          const workspace = randomUUID(),
            product = randomUUID(),
            source = randomUUID(),
            plan = randomUUID(),
            operation = randomUUID(),
            queue = randomUUID();
          await admin.query("INSERT INTO workspaces(id) VALUES($1)", [
            workspace,
          ]);
          await admin.query(
            "INSERT INTO data_sources(id,workspace_id,name,kind) VALUES($1,$2,'CSV','canonical_csv')",
            [source, workspace],
          );
          await admin.query(
            "INSERT INTO products(id,workspace_id,name,attributes) VALUES($1,$2,'Original',$3::jsonb)",
            [product, workspace, '{"v":0.1}'],
          );
          await admin.query(
            "INSERT INTO product_listings(workspace_id,product_id,source_id,external_id) VALUES($1,$2,$3,'001')",
            [workspace, product, source],
          );
          if (state === "queued")
            await admin.query(
              "INSERT INTO operations(id,workspace_id,queue_job_id,generation,kind,state,total) VALUES($1,$2,$3,0,'product-import','running',1)",
              [operation, workspace, queue],
            );
          // Reproduce the previous JSON.parse + JSON.stringify staging conversion.
          const attrs = JSON.parse(`{"v":${numeric}}`);
          const staged = [
            {
              product: {
                externalId: "001",
                name: "Original",
                sku: "",
                category: "",
                brand: "",
                description: "",
                imageUrl: "",
                attributes: attrs,
              },
            },
          ];
          const baseline = {
            "001": stable({ ...staged[0]!.product, attributes: { v: 0.1 } }),
          };
          await admin.query(
            "INSERT INTO product_imports(id,workspace_id,filename,state,rows,errors,counts,baseline,operation_id,kind) VALUES($1,$2,'old.csv',$3,$4::jsonb,'[]','{}',$6::jsonb,$5,'products')",
            [
              plan,
              workspace,
              state,
              JSON.stringify(staged),
              state === "queued" ? operation : null,
              JSON.stringify(baseline),
            ],
          );
          fixtures.push({ workspace, product, plan, operation, queue, state });
        }
      }
      const reviewPlan = randomUUID();
      const completedPlan = randomUUID();
      await admin.query(
        "INSERT INTO product_imports(id,workspace_id,filename,state,rows,errors,counts,baseline,kind) VALUES($1,$3,'reviews.csv','preview','[]','[]','{}','{}','reviews'),($2,$3,'completed.csv','completed','[]','[]','{}','{}','products')",
        [reviewPlan, completedPlan, fixtures[0]!.workspace],
      );
      const legacy = fixtures.find((f) => f.state === "queued")!;
      boss = new PgBoss({ connectionString: url, schema: queueSchema });
      const queueErrors: Error[] = [];
      boss.on("error", (error) => queueErrors.push(error));
      await boss.start();
      await boss.createQueue(OPERATION_QUEUE, {
        retryLimit: OPERATION_RETRY_LIMIT,
        retryDelay: 2,
        retryBackoff: true,
        retryDelayMax: 30,
        expireInSeconds: 300,
        heartbeatSeconds: 30,
      });
      await boss.send(
        OPERATION_QUEUE,
        {
          workspaceId: legacy.workspace,
          operationId: legacy.operation,
          generation: 0,
        },
        { id: legacy.queue },
      );
      const scoped = new URL(url);
      scoped.searchParams.set("options", `-c search_path=${schema}`);
      await migrate(scoped.toString());
      expect(
        (
          await admin.query(
            "SELECT state,kind FROM product_imports WHERE id=$1",
            [reviewPlan],
          )
        ).rows[0],
      ).toEqual({ state: "preview", kind: "reviews" });
      expect(
        (
          await admin.query(
            "SELECT state,kind FROM product_imports WHERE id=$1",
            [completedPlan],
          )
        ).rows[0],
      ).toEqual({ state: "completed", kind: "products" });
      await admin.query(
        `CREATE ROLE "${role}" LOGIN PASSWORD 'synthetic_test_only'`,
      );
      await admin.query(
        `GRANT USAGE ON SCHEMA "${schema}","${queueSchema}" TO "${role}"`,
      );
      await admin.query(
        `GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA "${schema}","${queueSchema}" TO "${role}"`,
      );
      await admin.query(
        `GRANT EXECUTE ON FUNCTION "${schema}".cleanup_product_import_staging() TO "${role}"`,
      );
      scoped.username = role;
      scoped.password = "synthetic_test_only";
      const db = createDatabase(scoped.toString());
      try {
        for (const f of fixtures) {
          expect(
            (
              await admin.query(
                "SELECT state,attributes_number_contract FROM product_imports WHERE id=$1",
                [f.plan],
              )
            ).rows[0],
          ).toEqual({ state: "failed", attributes_number_contract: 0 });
          expect(
            (
              await historyHttp(
                db,
                { auth: { workspaceId: f.workspace } } as never,
                "products",
              )
            ).find((item) => item.id === f.plan),
          ).toMatchObject({
            state: "failed",
            requires_new_preview: true,
            saved_counts: { created: 0, updated: 0 },
          });
          if (f.state === "preview") {
            await expect(
              db.withWorkspace(f.workspace, (scope) =>
                confirm(scope, {} as never, f.plan),
              ),
            ).rejects.toThrow("preview_unavailable");
            await expect(
              admin.query(
                "UPDATE product_imports SET state='preview' WHERE id=$1",
                [f.plan],
              ),
            ).rejects.toMatchObject({ code: "23514" });
          } else {
            await expect(
              db.withWorkspace(f.workspace, (scope) =>
                applyImport(scope, {
                  workspaceId: f.workspace,
                  operationId: f.operation,
                  queueJobId: f.queue,
                  generation: 0,
                }),
              ),
            ).rejects.toThrow("Import unavailable");
            // An old worker or API cannot re-queue an unmarked plan either.
            await expect(
              admin.query(
                "UPDATE product_imports SET state='queued' WHERE id=$1",
                [f.plan],
              ),
            ).rejects.toMatchObject({ code: "23514" });
          }
          expect(
            (
              await admin.query(
                "SELECT name,attributes FROM products WHERE id=$1",
                [f.product],
              )
            ).rows[0],
          ).toEqual({ name: "Original", attributes: { v: 0.1 } });
          const fresh = await db.withWorkspace(f.workspace, (scope) =>
            preview(
              scope,
              new TextEncoder().encode(
                'product_id,name,sku,category,brand,description,image_url,attributes_json\n001,Original,,,,,,"{""v"":0.1}"',
              ),
              "new.csv",
            ),
          );
          expect(fresh.counts).toMatchObject({ unchanged: 1, rejected: 0 });
        }
        const replacement = await db.withWorkspace(legacy.workspace, (scope) =>
          preview(
            scope,
            new TextEncoder().encode(
              'product_id,name,sku,category,brand,description,image_url,attributes_json\n001,Original,,,,,,"{""v"":0.2}"',
            ),
            "replacement.csv",
          ),
        );
        await expect(
          db.withWorkspace(legacy.workspace, (scope) =>
            confirm(scope, boss!, replacement.id as string),
          ),
        ).rejects.toThrow("operation_busy");
        await startOperationWorker(boss, db, {
          "product-import": async (job) =>
            db.withWorkspace(job.workspaceId, (scope) =>
              applyImport(scope, job),
            ),
        });
        async function waitForState(operation: string, state: string) {
          for (let i = 0; i < 300; i++) {
            const result = await admin.query(
              "SELECT state FROM operations WHERE id=$1",
              [operation],
            );
            if (result.rows[0]?.state === state) return;
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          throw new Error(`Operation ${operation} did not reach ${state}`);
        }
        await waitForState(legacy.operation, "failed");
        await db.cleanupProductImportStaging();
        expect(
          (
            await admin.query(
              "SELECT state,rows,baseline FROM product_imports WHERE id=$1",
              [legacy.plan],
            )
          ).rows[0],
        ).toEqual({ state: "failed", rows: [], baseline: {} });
        expect(
          (
            await admin.query("SELECT attributes FROM products WHERE id=$1", [
              legacy.product,
            ])
          ).rows[0],
        ).toEqual({ attributes: { v: 0.1 } });
        const accepted = await db.withWorkspace(legacy.workspace, (scope) =>
          confirm(scope, boss!, replacement.id as string),
        );
        await waitForState(accepted.operationId, "completed");
        expect(
          (
            await admin.query("SELECT attributes FROM products WHERE id=$1", [
              legacy.product,
            ])
          ).rows[0],
        ).toEqual({ attributes: { v: 0.2 } });
        expect(queueErrors).toEqual([]);
      } finally {
        await boss.stop();
        boss = undefined;
        await db.close();
      }
    } finally {
      if (boss) await boss.stop();
      await admin.query(`DROP SCHEMA IF EXISTS "${queueSchema}" CASCADE`);
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      if (
        (await admin.query("SELECT 1 FROM pg_roles WHERE rolname=$1", [role]))
          .rowCount
      )
        await admin.query(`DROP OWNED BY "${role}"`);
      await admin.query(`DROP ROLE IF EXISTS "${role}"`);
      await admin.end();
    }
  });
}, 60000);
