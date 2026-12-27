import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { PgBoss } from "pg-boss";
import { Client } from "pg";
import { expect, it } from "vitest";
import { createDatabase } from "../src/database/database.js";
import { migrate } from "../src/database/migrate.js";
import {
  admitUnit,
  beginOperation,
  enqueueOperation,
  failOperation,
  finishOperation,
  OPERATION_QUEUE,
  resetWorkspace,
  saveUnit,
  stopOperation,
} from "../src/operations/operations.js";
import {
  reconcileFailedJobs,
  startOperationWorker,
  type OperationHandler,
} from "../src/operations/worker.js";
import { withTestDatabase } from "../../../tests/helpers/test-database.js";

it("persists operation progress, deduplicates results and fences reset", async () => {
  await withTestDatabase(process.env, async (url) => {
    const suffix = randomUUID().replaceAll("-", "");
    const schema = `op_${suffix}`;
    const queueSchema = `queue_${suffix}`;
    const role = `role_${suffix}`;
    const workspace = randomUUID();
    const otherWorkspace = randomUUID();
    const admin = new Client({ connectionString: url });
    await admin.connect();
    const boss = new PgBoss({ connectionString: url, schema: queueSchema });
    const errors: Error[] = [];
    boss.on("error", (error) => errors.push(error));
    try {
      await admin.query(`CREATE SCHEMA "${schema}"`);
      const runtimeUrl = new URL(url);
      runtimeUrl.searchParams.set("options", `-c search_path=${schema}`);
      await migrate(runtimeUrl.toString());
      await boss.start();
      await boss.createQueue(OPERATION_QUEUE);
      await admin.query(
        `CREATE ROLE "${role}" LOGIN PASSWORD 'synthetic_test_only'`,
      );
      await admin.query(
        `GRANT EXECUTE ON FUNCTION "${schema}".active_operation_refs() TO "${role}"`,
      );
      await admin.query(
        `GRANT USAGE ON SCHEMA "${schema}", "${queueSchema}" TO "${role}"`,
      );
      await admin.query(
        `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA "${schema}", "${queueSchema}" TO "${role}"`,
      );
      await admin.query(
        `REVOKE INSERT, UPDATE, DELETE ON "${queueSchema}".version, "${queueSchema}".bam FROM "${role}"`,
      );
      await admin.query(
        `GRANT UPDATE (cron_on, flow_on, reindex_on, monitor_backoff_on) ON "${queueSchema}".version TO "${role}"`,
      );
      await admin.query(
        `INSERT INTO "${schema}".workspaces (id) VALUES ($1), ($2)`,
        [workspace, otherWorkspace],
      );
      runtimeUrl.username = role;
      runtimeUrl.password = "synthetic_test_only";
      const db = createDatabase(runtimeUrl.toString());
      const runtimeBoss = new PgBoss({
        connectionString: runtimeUrl.toString(),
        schema: queueSchema,
        migrate: false,
      });
      let restartedBoss: PgBoss | undefined;
      runtimeBoss.on("error", (error) => errors.push(error));
      try {
        await runtimeBoss.start();
        await expect(
          db.withWorkspace(workspace, async (scope) => {
            await enqueueOperation(scope, runtimeBoss, "test", 2);
            throw new Error("abort");
          }),
        ).rejects.toThrow("abort");
        expect(await boss.findJobs(OPERATION_QUEUE)).toHaveLength(0);
        const job = await db.withWorkspace(workspace, (scope) =>
          enqueueOperation(scope, runtimeBoss, "test", 2),
        );
        await expect(
          db.withWorkspace(workspace, (scope) =>
            enqueueOperation(scope, runtimeBoss, "other", 1),
          ),
        ).rejects.toMatchObject({
          cause: expect.objectContaining({ code: "23505" }),
        });
        expect(
          (
            await db.withWorkspace(otherWorkspace, (scope) =>
              scope.execute(sql`SELECT * FROM operations`),
            )
          ).rows,
        ).toHaveLength(0);
        expect(
          await db.withWorkspace(otherWorkspace, (scope) =>
            beginOperation(scope, job, 0),
          ),
        ).toBe(false);
        expect(
          await db.withWorkspace(workspace, (scope) =>
            beginOperation(scope, job, 0),
          ),
        ).toBe(true);
        expect(
          await admitUnit(db, job, "one", 0, (start) => start(() => {})),
        ).toBe(true);
        const write = async (scope: Parameters<typeof saveUnit>[0]) => {
          await scope.execute(
            sql`INSERT INTO products (workspace_id, name) VALUES (${workspace}::uuid, 'synthetic')`,
          );
        };
        expect(
          await db.withWorkspace(workspace, (scope) =>
            saveUnit(scope, job, "one", 0, "succeeded", write),
          ),
        ).toBe(true);
        expect(
          await db.withWorkspace(workspace, (scope) =>
            saveUnit(scope, job, "one", 0, "succeeded", write),
          ),
        ).toBe(false);
        expect(
          await admitUnit(db, job, "two", 0, (start) => start(() => {})),
        ).toBe(true);
        expect(
          await db.withWorkspace(workspace, (scope) =>
            stopOperation(scope, job),
          ),
        ).toBe(true);
        let dispatchedAfterStop = false;
        expect(
          await admitUnit(db, job, "two", 0, (start) =>
            start(() => {
              dispatchedAfterStop = true;
            }),
          ),
        ).toBe(false);
        expect(dispatchedAfterStop).toBe(false);
        expect(
          await db.withWorkspace(workspace, (scope) =>
            saveUnit(scope, job, "two", 0, "succeeded", write),
          ),
        ).toBe(true);
        expect(
          await db.withWorkspace(workspace, (scope) =>
            finishOperation(scope, job),
          ),
        ).toBe(true);
        const rows = await db.withWorkspace(workspace, (scope) =>
          scope.execute(sql`SELECT state, succeeded FROM operations`),
        );
        expect(rows.rows).toMatchObject([{ state: "cancelled", succeeded: 2 }]);
        await db.withWorkspace(workspace, (scope) =>
          resetWorkspace(scope, async (tx) => {
            await tx.execute(sql`DELETE FROM products`);
          }),
        );
        expect(
          await db.withWorkspace(workspace, (scope) =>
            saveUnit(scope, job, "late", 0, "succeeded", write),
          ),
        ).toBe(false);
        expect(
          (
            await db.withWorkspace(workspace, (scope) =>
              scope.execute(sql`SELECT * FROM products`),
            )
          ).rows,
        ).toHaveLength(0);
        expect(
          (
            await db.withWorkspace(workspace, (scope) =>
              scope.execute(sql`SELECT * FROM operation_unit_attempts`),
            )
          ).rows,
        ).toHaveLength(0);
        const raceJob = await db.withWorkspace(workspace, (scope) =>
          enqueueOperation(scope, runtimeBoss, "race", 1),
        );
        await db.withWorkspace(workspace, (scope) =>
          beginOperation(scope, raceJob, 0),
        );
        await admitUnit(db, raceJob, "race-unit", 0, (start) =>
          start(() => {}),
        );
        let entered!: () => void;
        let release!: () => void;
        const writing = new Promise<void>((resolve) => {
          entered = resolve;
        });
        const continueWrite = new Promise<void>((resolve) => {
          release = resolve;
        });
        const save = db.withWorkspace(workspace, (scope) =>
          saveUnit(scope, raceJob, "race-unit", 0, "succeeded", async (tx) => {
            entered();
            await continueWrite;
            await write(tx);
          }),
        );
        await writing;
        let resetFinished = false;
        const reset = db
          .withWorkspace(workspace, (scope) =>
            resetWorkspace(scope, async (tx) => {
              await tx.execute(sql`DELETE FROM products`);
            }),
          )
          .then(() => {
            resetFinished = true;
          });
        await new Promise((resolve) => setTimeout(resolve, 100));
        const resetWasBlocked = !resetFinished;
        release();
        await Promise.all([save, reset]);
        expect(resetWasBlocked).toBe(true);
        expect(
          (
            await db.withWorkspace(workspace, (scope) =>
              scope.execute(sql`SELECT * FROM products`),
            )
          ).rows,
        ).toHaveLength(0);
        await boss.deleteAllJobs(OPERATION_QUEUE);
        const failedJob = await db.withWorkspace(workspace, (scope) =>
          enqueueOperation(scope, runtimeBoss, "failed-test", 1),
        );
        await db.withWorkspace(workspace, (scope) =>
          beginOperation(scope, failedJob, 0),
        );
        for (let attempt = 0; attempt < 3; attempt++) {
          const deadline = Date.now() + 10000;
          let [delivery] = await boss.fetch(OPERATION_QUEUE);
          while (!delivery && Date.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, 100));
            [delivery] = await boss.fetch(OPERATION_QUEUE);
          }
          expect(delivery).toBeDefined();
          await boss.fail(OPERATION_QUEUE, delivery!.id);
        }
        await reconcileFailedJobs(runtimeBoss, db);
        expect(
          (
            await db.withWorkspace(workspace, (scope) =>
              scope.execute(
                sql`SELECT state FROM operations WHERE id = ${failedJob.operationId}::uuid`,
              ),
            )
          ).rows,
        ).toMatchObject([{ state: "failed" }]);
        const savedJob = await db.withWorkspace(workspace, (scope) =>
          enqueueOperation(scope, runtimeBoss, "saved-test", 1),
        );
        await db.withWorkspace(workspace, (scope) =>
          beginOperation(scope, savedJob, 0),
        );
        await admitUnit(db, savedJob, "saved", 0, (start) => start(() => {}));
        await db.withWorkspace(workspace, (scope) =>
          saveUnit(scope, savedJob, "saved", 0, "succeeded", async () => {}),
        );
        await db.withWorkspace(workspace, (scope) =>
          failOperation(scope, savedJob),
        );
        expect(
          (
            await db.withWorkspace(workspace, (scope) =>
              scope.execute(
                sql`SELECT state FROM operations WHERE id = ${savedJob.operationId}::uuid`,
              ),
            )
          ).rows,
        ).toMatchObject([{ state: "completed" }]);
        const retryJob = await db.withWorkspace(workspace, (scope) =>
          enqueueOperation(scope, runtimeBoss, "retry-test", 1),
        );
        let attempts = 0;
        let firstAttemptDone!: () => void;
        const firstAttempt = new Promise<void>((resolve) => {
          firstAttemptDone = resolve;
        });
        const handlers: Record<string, OperationHandler> = {
          "retry-test": async (delivery, _signal, deliveryAttempt) => {
            attempts++;
            const admitted = await admitUnit(
              db,
              delivery,
              "unit",
              deliveryAttempt,
              (start) => start(() => {}),
            );
            if (admitted)
              await db.withWorkspace(workspace, (scope) =>
                saveUnit(
                  scope,
                  delivery,
                  "unit",
                  deliveryAttempt,
                  "succeeded",
                  write,
                ),
              );
            if (attempts === 1) {
              firstAttemptDone();
              throw new Error("failure after save");
            }
          },
        };
        await startOperationWorker(runtimeBoss, db, handlers);
        let attemptTimer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            firstAttempt,
            new Promise<never>((_, reject) => {
              attemptTimer = setTimeout(
                () => reject(new Error("first attempt timed out")),
                10000,
              );
            }),
          ]);
        } finally {
          clearTimeout(attemptTimer);
        }
        await runtimeBoss.stop();
        restartedBoss = new PgBoss({
          connectionString: runtimeUrl.toString(),
          schema: queueSchema,
          migrate: false,
        });
        restartedBoss.on("error", (error) => errors.push(error));
        await restartedBoss.start();
        await startOperationWorker(restartedBoss, db, handlers);
        const deadline = Date.now() + 15000;
        let state: unknown;
        do {
          const result = await db.withWorkspace(workspace, (scope) =>
            scope.execute(
              sql`SELECT state FROM operations WHERE id = ${retryJob.operationId}::uuid`,
            ),
          );
          state = (result.rows[0] as { state: string }).state;
          if (state === "completed") break;
          await new Promise((resolve) => setTimeout(resolve, 100));
        } while (Date.now() < deadline);
        expect(state).toBe("completed");
        expect(attempts).toBe(2);
        expect(
          (
            await db.withWorkspace(workspace, (scope) =>
              scope.execute(sql`SELECT * FROM products`),
            )
          ).rows,
        ).toHaveLength(1);
        expect(errors).toEqual([]);
      } finally {
        if (restartedBoss) await restartedBoss.stop();
        await runtimeBoss.stop();
        await db.close();
      }
    } finally {
      await boss.stop();
      await admin.query(`DROP SCHEMA IF EXISTS "${queueSchema}" CASCADE`);
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.query(`DROP ROLE IF EXISTS "${role}"`);
      await admin.end();
    }
  });
}, 30000);
