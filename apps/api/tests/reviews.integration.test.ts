import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { sql } from "drizzle-orm";
import { expect, it } from "vitest";
import { migrate } from "../src/database/migrate.js";
import { createDatabase } from "../src/database/database.js";
import { applyReviewImport, previewReviews } from "../src/imports/reviews.js";
import { withTestDatabase } from "../../../tests/helpers/test-database.js";

it("imports partial rows, retains revisions and identity, rejects reassignment and isolates workspaces", async () => {
  await withTestDatabase(process.env, async (url) => {
    const schema = `reviews_${randomUUID().replaceAll("-", "")}`;
    const role = `role_${randomUUID().replaceAll("-", "")}`;
    const workspace = randomUUID();
    const other = randomUUID();
    const source = randomUUID();
    const product = randomUUID();
    const otherProduct = randomUUID();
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
        `GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA "${schema}" TO "${role}"`,
      );
      await admin.query(
        `INSERT INTO "${schema}".workspaces(id) VALUES ($1),($2)`,
        [workspace, other],
      );
      await admin.query(
        `INSERT INTO "${schema}".data_sources(id,workspace_id,name,kind) VALUES($1,$2,'CSV','canonical_csv')`,
        [source, workspace],
      );
      await admin.query(
        `INSERT INTO "${schema}".products(id,workspace_id,name,archived_at) VALUES($1,$2,'Archived',now()),($3,$2,'Other',null)`,
        [product, workspace, otherProduct],
      );
      await admin.query(
        `INSERT INTO "${schema}".product_listings(workspace_id,source_id,product_id,external_id) VALUES($1,$2,$3,'001'),($1,$2,$4,'002')`,
        [workspace, source, product, otherProduct],
      );
      scoped.username = role;
      scoped.password = "synthetic_test_only";
      const db = createDatabase(scoped.toString());
      try {
        const input = (lines: string) =>
          new TextEncoder().encode(
            `review_id,product_id,date,rating,text,pros,cons\n${lines}`,
          );
        async function apply(bytes: Uint8Array) {
          const plan = await db.withWorkspace(workspace, (s) =>
            previewReviews(s, bytes, "reviews.csv"),
          );
          const job = {
            workspaceId: workspace,
            operationId: randomUUID(),
            queueJobId: randomUUID(),
            generation: 0,
          };
          await db.withWorkspace(workspace, async (s) => {
            await s.execute(
              sql`INSERT INTO operations(id,workspace_id,queue_job_id,generation,kind,state,total) VALUES(${job.operationId}::uuid,${workspace}::uuid,${job.queueJobId}::uuid,0,'review-import','running',1)`,
            );
            await s.execute(
              sql`UPDATE product_imports SET state='queued',operation_id=${job.operationId}::uuid WHERE id=${plan.id}::uuid`,
            );
          });
          await db.withWorkspace(workspace, (s) => applyReviewImport(s, job));
          await db.withWorkspace(workspace, (s) => applyReviewImport(s, job));
          await db.withWorkspace(workspace, (s) =>
            s.execute(
              sql`UPDATE operations SET state='completed' WHERE id=${job.operationId}::uuid`,
            ),
          );
          return plan;
        }
        const bytes = input(
          "r01,001,2025-01-01,5,,,\nr02,001,2025-01-02,,Original,,\nr03,missing,2025-01-01,3,,,\nr04,001,2025-01-01,9,,,",
        );
        const first = await apply(bytes);
        expect(first.counts).toMatchObject({ created: 2, rejected: 2 });
        const same = await apply(bytes);
        expect(same.counts).toMatchObject({
          created: 0,
          unchanged: 2,
          rejected: 2,
        });
        const changed = await apply(
          input("r02,001,2025-01-02,,Changed,,\nr01,002,2025-01-01,5,,,"),
        );
        expect(changed.counts).toMatchObject({ updated: 1, rejected: 1 });
        expect(changed.errors).toMatchObject([{ reason: "product_conflict" }]);
        const data = await db.withWorkspace(workspace, (s) =>
          s.execute(
            sql`SELECT r.id,r.external_id,r.current_revision,v.body FROM reviews r JOIN review_revisions v ON v.workspace_id=r.workspace_id AND v.review_id=r.id WHERE r.workspace_id=${workspace}::uuid ORDER BY r.external_id,v.revision`,
          ),
        );
        expect(
          data.rows.map((r) => [r.external_id, r.current_revision, r.body]),
        ).toEqual([
          ["r01", 1, ""],
          ["r02", 2, "Original"],
          ["r02", 2, "Changed"],
        ]);
        const isolated = await db.withWorkspace(other, (s) =>
          s.execute(sql`SELECT * FROM reviews`),
        );
        expect(isolated.rows).toEqual([]);
      } finally {
        await db.close();
      }
    } finally {
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.query(`DROP ROLE IF EXISTS "${role}"`);
      await admin.end();
    }
  });
}, 30000);
