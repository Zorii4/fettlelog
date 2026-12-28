import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "pg";
import { expect, it } from "vitest";
import { configureOwner } from "../src/auth/owner-cli.js";
import { createDatabase } from "../src/database/database.js";
import { migrate } from "../src/database/migrate.js";
import { applyImport } from "../src/imports/products.js";
import { applyReviewImport } from "../src/imports/reviews.js";
import { createQueue, migrateQueue } from "../src/operations/queue.js";
import { startOperationWorker } from "../src/operations/worker.js";
import { withTestDatabase } from "../../../tests/helpers/test-database.js";

it("imports through authenticated HTTP, real queue and retrying worker", async () => {
  await withTestDatabase(process.env, async (url) => {
    const schema = `import_http_${randomUUID().replaceAll("-", "")}`;
    const role = `import_role_${randomUUID().replaceAll("-", "")}`;
    const admin = new Client({ connectionString: url });
    await admin.connect();
    const dir = await mkdtemp(join(tmpdir(), "fettle-import-http-"));
    const names = [
      "DATABASE_URL",
      "NODE_ENV",
      "APP_MODE",
      "APP_ORIGIN",
      "PORT",
      "MASTER_KEY_FILE",
      "MASTER_KEY_VERSION",
    ] as const;
    const previous = Object.fromEntries(
      names.map((name) => [name, process.env[name]]),
    );
    let app:
      | Awaited<ReturnType<(typeof import("../src/main.js"))["bootstrap"]>>
      | undefined;
    let worker: ReturnType<typeof createQueue> | undefined;
    let db: ReturnType<typeof createDatabase> | undefined;
    try {
      await admin.query(`CREATE SCHEMA "${schema}"`);
      const scoped = new URL(url);
      scoped.searchParams.set("options", `-c search_path=${schema}`);
      await migrate(scoped.toString());
      await configureOwner(scoped.toString(), "create", "synthetic-password");
      await migrateQueue(url);
      await admin.query(
        `CREATE ROLE "${role}" LOGIN PASSWORD 'synthetic_test_only'`,
      );
      await admin.query(
        `GRANT USAGE ON SCHEMA "${schema}",pgboss TO "${role}"`,
      );
      await admin.query(
        `GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA "${schema}",pgboss TO "${role}"`,
      );
      await admin.query(
        `REVOKE ALL ON "${schema}".schema_migrations FROM "${role}"`,
      );
      await admin.query(
        `REVOKE INSERT,UPDATE,DELETE ON pgboss.version,pgboss.bam FROM "${role}"`,
      );
      await admin.query(
        `GRANT UPDATE (cron_on,flow_on,reindex_on,monitor_backoff_on) ON pgboss.version TO "${role}"`,
      );
      await admin.query(
        `GRANT EXECUTE ON FUNCTION "${schema}".active_operation_refs() TO "${role}"`,
      );
      scoped.username = role;
      scoped.password = "synthetic_test_only";
      const port = 35000 + Math.floor(Math.random() * 20000);
      const keyPath = join(dir, "key");
      await writeFile(keyPath, randomBytes(32).toString("base64"));
      Object.assign(process.env, {
        DATABASE_URL: scoped.toString(),
        NODE_ENV: "test",
        APP_MODE: "self-hosted",
        APP_ORIGIN: "http://127.0.0.1:" + port,
        PORT: String(port),
        MASTER_KEY_FILE: keyPath,
        MASTER_KEY_VERSION: "1",
      });
      const { bootstrap: bootstrapWorker } = await import("../src/worker.js");
      await expect(bootstrapWorker()).rejects.toMatchObject({ code: "42501" });
      await admin.query(
        `GRANT EXECUTE ON FUNCTION "${schema}".cleanup_product_import_staging() TO "${role}"`,
      );
      const workerApp = await bootstrapWorker();
      await workerApp.close();
      const { bootstrap } = await import("../src/main.js");
      app = await bootstrap();
      const base = `http://127.0.0.1:${port}/api/v1`;
      const initial = await fetch(`${base}/auth/csrf`);
      const csrf = ((await initial.json()) as { csrfToken: string }).csrfToken;
      const login = await fetch(`${base}/auth/login`, {
        method: "POST",
        headers: {
          origin: process.env.APP_ORIGIN!,
          cookie: initial.headers.getSetCookie()[0]!.split(";")[0]!,
          "x-csrf-token": csrf,
          "content-type": "application/json",
        },
        body: JSON.stringify({ password: "synthetic-password" }),
      });
      expect(login.status).toBe(200);
      const cookie = login.headers
        .getSetCookie()
        .map((value) => value.split(";")[0])
        .join("; ");
      const token = ((await login.json()) as { csrfToken: string }).csrfToken;
      const headers = {
        origin: process.env.APP_ORIGIN!,
        cookie,
        "x-csrf-token": token,
      };
      async function preview(name: string) {
        const form = new FormData();
        form.set(
          "file",
          new Blob(
            [
              "product_id,name,sku,category,brand,description,image_url,attributes_json\n001,First,,,,,,\n002,,,,,,,",
            ],
            { type: "text/csv" },
          ),
          name,
        );
        const response = await fetch(`${base}/imports/products/preview`, {
          method: "POST",
          headers,
          body: form,
        });
        expect(response.status).toBe(201);
        return (await response.json()) as { id: string };
      }
      const a = await preview("a.csv"),
        b = await preview("b.csv");
      const confirms = await Promise.all(
        [a, b].map((plan) =>
          fetch(`${base}/imports/products/${plan.id}/confirm`, {
            method: "POST",
            headers,
          }),
        ),
      );
      expect(confirms.map((response) => response.status).sort()).toEqual([
        201, 409,
      ]);
      db = createDatabase(scoped.toString());
      worker = createQueue(scoped.toString());
      await worker.start();
      let attempts = 0;
      await startOperationWorker(worker, db, {
        "review-import": async (job) => {
          await db!.withWorkspace(job.workspaceId, (scope) =>
            applyReviewImport(scope, job),
          );
        },
        "product-import": async (job) => {
          attempts++;
          await db!.withWorkspace(job.workspaceId, (scope) =>
            applyImport(scope, job),
          );
          throw new Error("synthetic worker interruption");
        },
      });
      for (let i = 0; i < 100 && attempts === 0; i++)
        await new Promise((resolve) => setTimeout(resolve, 20));
      expect(attempts).toBe(1);
      await worker.stop();
      worker = createQueue(scoped.toString());
      await worker.start();
      await startOperationWorker(worker, db, {
        "review-import": async (job) => {
          await db!.withWorkspace(job.workspaceId, (scope) =>
            applyReviewImport(scope, job),
          );
        },
        "product-import": async (job) => {
          attempts++;
          await db!.withWorkspace(job.workspaceId, (scope) =>
            applyImport(scope, job),
          );
        },
      });
      const accepted = (await confirms
        .find((response) => response.status === 201)!
        .json()) as { operationId: string };
      let completed = false;
      for (let i = 0; i < 100; i++) {
        const result = await admin.query(
          `SELECT state FROM "${schema}".operations WHERE id=$1`,
          [accepted.operationId],
        );
        if (result.rows[0]?.state === "completed") {
          completed = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(completed).toBe(true);
      expect(attempts).toBeGreaterThanOrEqual(2);
      const products = await admin.query(
        `SELECT l.external_id,p.name FROM "${schema}".product_listings l JOIN "${schema}".products p ON p.id=l.product_id`,
      );
      expect(products.rows).toEqual([{ external_id: "001", name: "First" }]);
      const before = await admin.query(
        `SELECT xmin::text AS version,id,archived_at FROM "${schema}".products`,
      );
      const productId = before.rows[0]!.id as string;
      const catalogue = await fetch(`${base}/products?search=001&pageSize=25`, {
        headers,
      });
      expect(catalogue.status).toBe(200);
      expect(await catalogue.json()).toMatchObject({
        total: 1,
        items: [{ id: productId, external_id: "001" }],
      });
      expect(
        await fetch(`${base}/products?search=missing`, { headers }).then((r) =>
          r.json(),
        ),
      ).toMatchObject({ total: 0 });
      expect(
        (
          await fetch(`${base}/products/${productId}/archive`, {
            method: "POST",
            headers,
          })
        ).status,
      ).toBe(201);
      expect(
        await fetch(`${base}/products`, { headers }).then((r) => r.json()),
      ).toMatchObject({ total: 0 });
      expect(
        await fetch(`${base}/products?archive=archived`, { headers }).then(
          (r) => r.json(),
        ),
      ).toMatchObject({ total: 1, items: [{ id: productId }] });
      expect(
        await fetch(`${base}/products/${productId}`, { headers }).then((r) =>
          r.json(),
        ),
      ).toMatchObject({ id: productId, external_id: "001" });
      expect(
        (
          await fetch(`${base}/products/${productId}/restore`, {
            method: "POST",
            headers: { cookie },
          })
        ).status,
      ).toBe(403);
      const repeat = await preview("repeat.csv");
      const repeatConfirm = await fetch(
        `${base}/imports/products/${repeat.id}/confirm`,
        { method: "POST", headers },
      );
      expect(repeatConfirm.status).toBe(201);
      const repeatJob = (await repeatConfirm.json()) as { operationId: string };
      let repeatDone = false;
      for (let i = 0; i < 100; i++) {
        const status = await admin.query(
          `SELECT state FROM "${schema}".operations WHERE id=$1`,
          [repeatJob.operationId],
        );
        if (status.rows[0]?.state === "completed") {
          repeatDone = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(repeatDone).toBe(true);
      const after = await admin.query(
        `SELECT xmin::text AS version,id,archived_at FROM "${schema}".products`,
      );
      expect(after.rows[0]).toMatchObject({ id: productId });
      expect(after.rows[0].archived_at).not.toBeNull();
      expect(
        (
          await fetch(`${base}/products/${productId}/restore`, {
            method: "POST",
            headers,
          })
        ).status,
      ).toBe(201);
      expect(
        await fetch(`${base}/products`, { headers }).then((r) => r.json()),
      ).toMatchObject({ total: 1 });
      const reviewForm = new FormData();
      reviewForm.set(
        "file",
        new Blob(
          [
            "review_id,product_id,date,rating,text,pros,cons\n0001,001,2025-01-01,5,,,\n0002,unknown,2025-01-01,,text,,",
          ],
          { type: "text/csv" },
        ),
        "reviews.csv",
      );
      const reviewPreview = await fetch(`${base}/imports/reviews/preview`, {
        method: "POST",
        headers,
        body: reviewForm,
      });
      expect(reviewPreview.status).toBe(201);
      const reviewPlan = (await reviewPreview.json()) as {
        id: string;
        counts: Record<string, number>;
      };
      expect(reviewPlan.counts).toMatchObject({ created: 1, rejected: 1 });
      const reviewConfirm = await fetch(
        `${base}/imports/reviews/${reviewPlan.id}/confirm`,
        { method: "POST", headers },
      );
      expect(reviewConfirm.status).toBe(201);
      const reviewOperation = (await reviewConfirm.json()) as {
        operationId: string;
      };
      let reviewDone = false;
      for (let i = 0; i < 100; i++) {
        const status = await admin.query(
          `SELECT state FROM "${schema}".operations WHERE id=$1`,
          [reviewOperation.operationId],
        );
        if (status.rows[0]?.state === "completed") {
          reviewDone = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(reviewDone).toBe(true);
      const reviewList = await fetch(
        `${base}/reviews?product=${productId}&status=no_text`,
        { headers },
      );
      expect(reviewList.status).toBe(200);
      expect(await reviewList.json()).toMatchObject({
        total: 1,
        items: [
          {
            external_id: "0001",
            product_id: productId,
            rating: 5,
            analysis_status: "no_text",
          },
        ],
      });
      expect(
        await fetch(`${base}/reviews?productExternal=001&rating=5`, {
          headers,
        }).then((r) => r.json()),
      ).toMatchObject({ total: 1 });
      expect(
        await fetch(`${base}/reviews?productExternal=999`, { headers }).then(
          (r) => r.json(),
        ),
      ).toMatchObject({ total: 0 });
    } finally {
      if (worker) await worker.stop();
      if (db) await db.close();
      if (app) await app.close();
      for (const name of names) {
        if (previous[name] === undefined)
          Reflect.deleteProperty(process.env, name);
        else process.env[name] = previous[name];
      }
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.query(`DROP OWNED BY "${role}"`);
      await admin.query(`DROP ROLE IF EXISTS "${role}"`);
      await admin.end();
      await rm(dir, { recursive: true, force: true });
    }
  });
}, 30000);
