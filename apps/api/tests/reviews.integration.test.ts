import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Client } from "pg";
import { sql } from "drizzle-orm";
import { expect, it } from "vitest";
import { migrate } from "../src/database/migrate.js";
import { createDatabase } from "../src/database/database.js";
import {
  applyReviewImport,
  confirmReviews,
  previewReviews,
} from "../src/imports/reviews.js";
import {
  applyImport,
  confirm as confirmProducts,
  preview as previewProducts,
} from "../src/imports/products.js";
import { listProducts } from "../src/catalog/catalog.js";
import { ReviewsController } from "../src/reviews/reviews.controller.js";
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
        await apply(input("r05,001,2025-01-01,3,,,"));
        const catalogue = await db.withWorkspace(workspace, (scope) =>
          listProducts(scope, {
            search: "",
            archive: "all",
            sort: "rating_desc",
            page: 1,
            pageSize: 25,
          }),
        );
        expect(catalogue.items[0]).toMatchObject({
          id: product,
          review_count: 3,
          average_rating: 4,
        });
        expect(catalogue.items[1]).toMatchObject({
          id: otherProduct,
          review_count: 0,
          average_rating: null,
        });
        await apply(
          input(
            "r06,001,2025-01-01T01:00:00Z,5,,,\nr07,001,2025-01-01T03:00:00Z,5,,,\nr08,001,2025-01-01T03:00:00Z,5,,,",
          ),
        );
        const controller = new ReviewsController(db);
        const req = { auth: { workspaceId: workspace } } as never;
        const query = { archive: "all", from: "2025-01-01", to: "2025-01-01" };
        const la = await controller.list(req, {
          ...query,
          timezone: "America/Los_Angeles",
        });
        const tokyo = await controller.list(req, {
          ...query,
          timezone: "Asia/Tokyo",
        });
        expect(la.items.map((row) => row.external_id).sort()).toEqual([
          "r01",
          "r05",
        ]);
        expect(tokyo.items.map((row) => row.external_id).sort()).toEqual([
          "r01",
          "r05",
          "r06",
          "r07",
          "r08",
        ]);
        const tied = await db.withWorkspace(workspace, (scope) =>
          scope.execute(
            sql`SELECT id,external_id FROM reviews WHERE workspace_id=${workspace}::uuid AND external_id IN ('r01','r05','r07','r08') ORDER BY id`,
          ),
        );
        const tieOrder = (ids: string[]) =>
          tied.rows
            .filter((row) => ids.includes(row.external_id as string))
            .map((row) => row.external_id);
        const dateOnly = tieOrder(["r01", "r05"]);
        const sameTime = tieOrder(["r07", "r08"]);
        const laAll = await controller.list(req, {
          archive: "all",
          timezone: "America/Los_Angeles",
        });
        const tokyoAll = await controller.list(req, {
          archive: "all",
          timezone: "Asia/Tokyo",
        });
        expect(laAll.items.map((row) => row.external_id)).toEqual([
          "r02",
          ...dateOnly,
          ...sameTime,
          "r06",
        ]);
        expect(tokyoAll.items.map((row) => row.external_id)).toEqual([
          "r02",
          ...sameTime,
          "r06",
          ...dateOnly,
        ]);
        for (const whitespace of ["\t", "\n", "\u00a0"]) {
          for (let field = 0; field < 3; field++) {
            const fields = ["", "", ""];
            fields[field] = whitespace;
            const result = await db.withWorkspace(workspace, (scope) =>
              scope.execute(
                sql`SELECT review_has_text(${fields[0]},${fields[1]},${fields[2]}) AS has_text`,
              ),
            );
            expect(result.rows[0]).toMatchObject({ has_text: false });
          }
        }
        await expect(
          db.withWorkspace(workspace, async (scope) => {
            const invalidId = randomUUID();
            await scope.execute(
              sql`INSERT INTO reviews(id,workspace_id,source_id,product_id,external_id,current_revision) VALUES(${invalidId}::uuid,${workspace}::uuid,${source}::uuid,${product}::uuid,'invalid-whitespace',1)`,
            );
            await scope.execute(
              sql`INSERT INTO review_revisions(workspace_id,review_id,revision,published_at,rating,body) VALUES(${workspace}::uuid,${invalidId}::uuid,1,'2025-01-01T00:00:00Z',null,${"\t"})`,
            );
          }),
        ).rejects.toThrow();
        const whitespaceRows: string[] = [];
        let whitespaceId = 0;
        for (const whitespace of ["\t", "\n", "\u00a0"]) {
          for (let field = 0; field < 3; field++) {
            const fields = ["", "", ""];
            fields[field] = whitespace;
            whitespaceRows.push(
              `space${whitespaceId++},001,2025-01-04,5,${fields.map((v) => `"${v}"`).join(",")}`,
            );
          }
        }
        expect(
          (await apply(input(whitespaceRows.join("\n")))).counts,
        ).toMatchObject({ created: 9 });
        const noText = await controller.list(req, {
          archive: "all",
          status: "no_text",
          text: "no",
          from: "2025-01-04",
          to: "2025-01-04",
        });
        expect(noText.total).toBe(9);
        expect(
          noText.items.every((item) => item.analysis_status === "no_text"),
        ).toBe(true);
        expect(
          noText.items.map((item) =>
            [item.body, item.pros, item.cons].join(""),
          ),
        ).toEqual(expect.arrayContaining(["\t", "\n", "\u00a0"]));
        const productCsv = new TextEncoder().encode(
          "product_id,name,sku,category,brand,description,image_url,attributes_json\n001,Changed product,,,,,,",
        );
        const reviewCsv = input("r01,001,2025-01-01,4,,,");
        const productPlan = await db.withWorkspace(workspace, (scope) =>
          previewProducts(scope, productCsv, "products.csv"),
        );
        const reviewPlan = await db.withWorkspace(workspace, (scope) =>
          previewReviews(scope, reviewCsv, "reviews.csv"),
        );
        await db.withWorkspace(workspace, async (scope) => {
          await scope.execute(
            sql`UPDATE products SET name='Different' WHERE workspace_id=${workspace}::uuid AND id=${product}::uuid`,
          );
          await scope.execute(
            sql`UPDATE review_revisions SET rating=2 WHERE workspace_id=${workspace}::uuid AND review_id=(SELECT id FROM reviews WHERE workspace_id=${workspace}::uuid AND external_id='r01') AND revision=1`,
          );
        });
        await expect(
          db.withWorkspace(workspace, (scope) =>
            confirmProducts(scope, {} as never, productPlan.id as string),
          ),
        ).rejects.toThrow("stale_preview");
        await expect(
          db.withWorkspace(workspace, (scope) =>
            confirmReviews(scope, {} as never, reviewPlan.id as string),
          ),
        ).rejects.toThrow("stale_preview");
        for (const [kind, makePlan, confirm, applyJob] of [
          [
            "products",
            () =>
              db.withWorkspace(workspace, (scope) =>
                previewProducts(scope, productCsv, "products.csv"),
              ),
            confirmProducts,
            applyImport,
          ],
          [
            "reviews",
            () =>
              db.withWorkspace(workspace, (scope) =>
                previewReviews(scope, reviewCsv, "reviews.csv"),
              ),
            confirmReviews,
            applyReviewImport,
          ],
        ] as const) {
          const plan = await makePlan();
          const job = {
            workspaceId: workspace,
            operationId: randomUUID(),
            queueJobId: randomUUID(),
            generation: 0,
          };
          await db.withWorkspace(workspace, (scope) =>
            scope.execute(
              sql`INSERT INTO operations(id,workspace_id,queue_job_id,generation,kind,state,total) VALUES(${job.operationId}::uuid,${workspace}::uuid,${job.queueJobId}::uuid,0,${kind},'running',1)`,
            ),
          );
          await expect(
            db.withWorkspace(workspace, (scope) =>
              confirm(scope, {} as never, plan.id as string),
            ),
          ).rejects.toThrow("operation_busy");
          await db.withWorkspace(workspace, (scope) =>
            scope.execute(
              sql`UPDATE product_imports SET state='queued',operation_id=${job.operationId}::uuid WHERE id=${plan.id}::uuid`,
            ),
          );
          await db.withWorkspace(workspace, (scope) =>
            kind === "products"
              ? scope.execute(
                  sql`UPDATE products SET name='Worker change' WHERE workspace_id=${workspace}::uuid AND id=${product}::uuid`,
                )
              : scope.execute(
                  sql`UPDATE review_revisions SET rating=1 WHERE workspace_id=${workspace}::uuid AND review_id=(SELECT id FROM reviews WHERE workspace_id=${workspace}::uuid AND external_id='r01') AND revision=1`,
                ),
          );
          await expect(
            db.withWorkspace(workspace, (scope) => applyJob(scope, job)),
          ).rejects.toThrow("stale_preview");
          await db.withWorkspace(workspace, (scope) =>
            scope.execute(
              sql`UPDATE operations SET state='failed' WHERE id=${job.operationId}::uuid`,
            ),
          );
          const expired = await makePlan();
          await db.withWorkspace(workspace, (scope) =>
            scope.execute(
              sql`UPDATE product_imports SET expires_at=now()-interval '1 minute' WHERE id=${expired.id}::uuid`,
            ),
          );
          await expect(
            db.withWorkspace(workspace, (scope) =>
              confirm(scope, {} as never, expired.id as string),
            ),
          ).rejects.toThrow("preview_unavailable");
        }
        const oldPreview = await db.withWorkspace(workspace, (scope) =>
          previewReviews(
            scope,
            input("old-preview,001,2025-01-01,5,,,"),
            "old.csv",
          ),
        );
        await db.withWorkspace(workspace, (scope) =>
          scope.execute(
            sql`UPDATE product_imports SET rows=jsonb_set(rows,'{0,review}',(rows->0->'review')-'publicationKind'-'publicationDate') WHERE id=${oldPreview.id}::uuid`,
          ),
        );
        await expect(
          db.withWorkspace(workspace, (scope) =>
            confirmReviews(scope, {} as never, oldPreview.id as string),
          ),
        ).rejects.toThrow("stale_preview");
        const legacy = randomUUID();
        await db.withWorkspace(workspace, async (scope) => {
          await scope.execute(
            sql`INSERT INTO reviews(id,workspace_id,source_id,product_id,external_id,current_revision) VALUES(${legacy}::uuid,${workspace}::uuid,${source}::uuid,${product}::uuid,'legacy',1)`,
          );
          await scope.execute(
            sql`INSERT INTO review_revisions(workspace_id,review_id,revision,published_at,rating) VALUES(${workspace}::uuid,${legacy}::uuid,1,'2025-01-01T00:00:00Z',5)`,
          );
        });
        const legacyRows = await db.withWorkspace(workspace, (scope) =>
          scope.execute(
            sql`SELECT publication_kind,publication_date FROM review_revisions WHERE workspace_id=${workspace}::uuid AND review_id=${legacy}::uuid`,
          ),
        );
        expect(legacyRows.rows[0]).toMatchObject({
          publication_kind: "unknown",
          publication_date: null,
        });
        const clarified = await apply(input("legacy,001,2025-01-01,5,,,"));
        expect(clarified.counts).toMatchObject({ updated: 1 });
        const revisions = await db.withWorkspace(workspace, (scope) =>
          scope.execute(
            sql`SELECT publication_kind,publication_date::text AS publication_date FROM review_revisions WHERE workspace_id=${workspace}::uuid AND review_id=${legacy}::uuid ORDER BY revision`,
          ),
        );
        expect(revisions.rows).toEqual([
          { publication_kind: "unknown", publication_date: null },
          { publication_kind: "date", publication_date: "2025-01-01" },
        ]);
        const productTemplate = await readFile(
          new URL("../../web/public/templates/products.csv", import.meta.url),
        );
        const reviewTemplate = await readFile(
          new URL("../../web/public/templates/reviews.csv", import.meta.url),
        );
        const templatePlan = await db.withWorkspace(workspace, (s) =>
          previewProducts(s, productTemplate, "products.csv"),
        );
        expect(templatePlan.counts).toMatchObject({ created: 1, rejected: 0 });
        const templateJob = {
          workspaceId: workspace,
          operationId: randomUUID(),
          queueJobId: randomUUID(),
          generation: 0,
        };
        await db.withWorkspace(workspace, async (s) => {
          await s.execute(
            sql`INSERT INTO operations(id,workspace_id,queue_job_id,generation,kind,state,total) VALUES(${templateJob.operationId}::uuid,${workspace}::uuid,${templateJob.queueJobId}::uuid,0,'product-import','running',1)`,
          );
          await s.execute(
            sql`UPDATE product_imports SET state='queued',operation_id=${templateJob.operationId}::uuid WHERE id=${templatePlan.id}::uuid`,
          );
        });
        await db.withWorkspace(workspace, (s) => applyImport(s, templateJob));
        await db.withWorkspace(workspace, (s) =>
          s.execute(
            sql`UPDATE operations SET state='completed' WHERE id=${templateJob.operationId}::uuid`,
          ),
        );
        expect((await apply(reviewTemplate)).counts).toMatchObject({
          created: 1,
          rejected: 0,
        });
        expect((await apply(reviewTemplate)).counts).toMatchObject({
          created: 0,
          unchanged: 1,
          rejected: 0,
        });
        const templateReviews = await db.withWorkspace(workspace, (s) =>
          s.execute(
            sql`SELECT r.external_id, l.external_id AS product_external_id FROM reviews r JOIN product_listings l ON l.workspace_id=r.workspace_id AND l.product_id=r.product_id WHERE r.workspace_id=${workspace}::uuid AND r.external_id='review-001'`,
          ),
        );
        expect(templateReviews.rows).toEqual([
          { external_id: "review-001", product_external_id: "000123" },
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
