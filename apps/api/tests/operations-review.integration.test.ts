import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { PgBoss } from "pg-boss";
import { Client } from "pg";
import { expect, it, vi } from "vitest";
import {
  createDatabase,
  type WorkspaceScope,
} from "../src/database/database.js";
import { migrate } from "../src/database/migrate.js";
import {
  admitUnit,
  beginOperation,
  enqueueOperation,
  finishOperation,
  OPERATION_QUEUE,
  saveUnit,
  stopOperation,
  type OperationJob,
} from "../src/operations/operations.js";
import {
  reconcileFailedJobs,
  startOperationWorker,
} from "../src/operations/worker.js";
import { withTestDatabase } from "../../../tests/helpers/test-database.js";

type Fixture = {
  db: ReturnType<typeof createDatabase>;
  boss: PgBoss;
  admin: Client;
  schema: string;
  queueSchema: string;
  workspace: string;
  url: string;
};
async function fixture(run: (f: Fixture) => Promise<void>) {
  await withTestDatabase(process.env, async (url) => {
    const suffix = randomUUID().replaceAll("-", "");
    const schema = `review_${suffix}`,
      queueSchema = `jobs_${suffix}`,
      role = `worker_${suffix}`;
    const workspace = randomUUID();
    const admin = new Client({ connectionString: url });
    await admin.connect();
    const boss = new PgBoss({
      connectionString: url,
      schema: queueSchema,
      supervise: false,
    });
    const errors: Error[] = [];
    boss.on("error", (error) => errors.push(error));
    let db: ReturnType<typeof createDatabase> | undefined;
    try {
      await admin.query(`CREATE SCHEMA "${schema}"`);
      const runtimeUrl = new URL(url);
      runtimeUrl.searchParams.set("options", `-c search_path=${schema}`);
      await migrate(runtimeUrl.toString());
      await boss.start();
      await boss.createQueue(OPERATION_QUEUE, { retryDelay: 0, retryLimit: 2 });
      await admin.query(
        `CREATE ROLE "${role}" LOGIN PASSWORD 'synthetic_test_only'`,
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
        `GRANT EXECUTE ON FUNCTION "${schema}".active_operation_refs() TO "${role}"`,
      );
      await admin.query(`INSERT INTO "${schema}".workspaces (id) VALUES ($1)`, [
        workspace,
      ]);
      runtimeUrl.username = role;
      runtimeUrl.password = "synthetic_test_only";
      db = createDatabase(runtimeUrl.toString());
      await run({
        db,
        boss,
        admin,
        schema,
        queueSchema,
        workspace,
        url: runtimeUrl.toString(),
      });
      expect(errors).toEqual([]);
    } finally {
      if (db) await db.close();
      await boss.stop();
      await admin.query(`DROP SCHEMA IF EXISTS "${queueSchema}" CASCADE`);
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.query(`DROP ROLE IF EXISTS "${role}"`);
      await admin.end();
    }
  });
}
async function state(f: Fixture, job: OperationJob) {
  return (
    await f.db.withWorkspace(f.workspace, (scope) =>
      scope.execute(
        sql`SELECT state, succeeded, failed FROM operations WHERE id = ${job.operationId}::uuid`,
      ),
    )
  ).rows[0] as { state: string; succeeded: number; failed: number };
}

async function createSubjectResults(f: Fixture) {
  await f.admin.query(
    `CREATE TABLE "${f.schema}".unit_results (workspace_id uuid NOT NULL, operation_id uuid NOT NULL, unit_key text NOT NULL, outcome text NOT NULL, PRIMARY KEY (workspace_id, operation_id, unit_key))`,
  );
  await f.admin.query(
    `ALTER TABLE "${f.schema}".unit_results ENABLE ROW LEVEL SECURITY`,
  );
  await f.admin.query(
    `CREATE POLICY workspace_isolation ON "${f.schema}".unit_results USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)`,
  );
  await f.admin.query(
    `GRANT SELECT, INSERT ON "${f.schema}".unit_results TO "${new URL(f.url).username}"`,
  );
}

async function saveSubject(
  f: Fixture,
  job: OperationJob,
  key: string,
  attempt: number,
  outcome: "succeeded" | "failed",
) {
  return f.db.withWorkspace(f.workspace, (scope) =>
    saveUnit(
      scope,
      job,
      key,
      attempt,
      outcome,
      subjectWriter(f, job, key, outcome),
    ),
  );
}

function subjectWriter(
  f: Fixture,
  job: OperationJob,
  key: string,
  outcome: "succeeded" | "failed",
) {
  return async (tx: WorkspaceScope) => {
    await tx.execute(
      sql`INSERT INTO unit_results (workspace_id, operation_id, unit_key, outcome) VALUES (${f.workspace}::uuid, ${job.operationId}::uuid, ${key}, ${outcome})`,
    );
  };
}

async function subjectRows(f: Fixture, job: OperationJob) {
  return (
    await f.db.withWorkspace(f.workspace, (scope) =>
      scope.execute(
        sql`SELECT unit_key, outcome FROM unit_results WHERE operation_id = ${job.operationId}::uuid ORDER BY unit_key`,
      ),
    )
  ).rows;
}

async function attemptRows(f: Fixture, job: OperationJob) {
  return (
    await f.db.withWorkspace(f.workspace, (scope) =>
      scope.execute(
        sql`SELECT unit_key, delivery_attempt, state FROM operation_unit_attempts WHERE operation_id = ${job.operationId}::uuid ORDER BY unit_key, delivery_attempt`,
      ),
    )
  ).rows;
}

it(
  "finishes an operation after its queued or failed job is removed",
  async () =>
    fixture(async (f) => {
      const queued = await f.db.withWorkspace(f.workspace, (scope) =>
        enqueueOperation(scope, f.boss, "test", 1),
      );
      const [ref] = await f.db.activeOperationRefs();
      await f.admin.query(
        `UPDATE "${f.queueSchema}".job_common SET keep_until = now() - interval '1 day' WHERE id = $1`,
        [ref!.queueJobId],
      );
      await f.boss.supervise(OPERATION_QUEUE);
      expect(
        await f.boss.findJobs(OPERATION_QUEUE, { id: ref!.queueJobId }),
      ).toHaveLength(0);
      await reconcileFailedJobs(f.boss, f.db);
      expect((await state(f, queued)).state).toBe("failed");
      const next = await f.db.withWorkspace(f.workspace, (scope) =>
        enqueueOperation(scope, f.boss, "test", 1),
      );
      const [nextRef] = await f.db.activeOperationRefs();
      for (let attempt = 0; attempt < 3; attempt++) {
        const [delivery] = await f.boss.fetch(OPERATION_QUEUE);
        expect(delivery?.id).toBe(nextRef!.queueJobId);
        await f.boss.fail(OPERATION_QUEUE, delivery!.id);
      }
      expect(
        (await f.boss.findJobs(OPERATION_QUEUE, { id: nextRef!.queueJobId }))[0]
          ?.state,
      ).toBe("failed");
      await f.boss.deleteJob(OPERATION_QUEUE, nextRef!.queueJobId);
      await reconcileFailedJobs(f.boss, f.db);
      expect((await state(f, next)).state).toBe("failed");
      await expect(
        f.db.withWorkspace(f.workspace, (scope) =>
          enqueueOperation(scope, f.boss, "test", 1),
        ),
      ).resolves.toBeDefined();
    }),
  30000,
);

it(
  "keeps cancelling while an earlier worker saves an in-flight result",
  async () =>
    fixture(async (f) => {
      const first = new PgBoss({
        connectionString: f.url,
        schema: f.queueSchema,
        migrate: false,
        supervise: false,
      });
      const second = new PgBoss({
        connectionString: f.url,
        schema: f.queueSchema,
        migrate: false,
        supervise: false,
      });
      const errors: Error[] = [];
      first.on("error", (error) => errors.push(error));
      second.on("error", (error) => errors.push(error));
      let release!: () => void;
      let started!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const admitted = new Promise<void>((resolve) => {
        started = resolve;
      });
      let sends = 0;
      let saved: boolean | undefined;
      try {
        await first.start();
        await second.start();
        const job = await f.db.withWorkspace(f.workspace, (scope) =>
          enqueueOperation(scope, f.boss, "test", 1),
        );
        const [ref] = await f.db.activeOperationRefs();
        await startOperationWorker(first, f.db, {
          test: async (delivery, _signal, attempt) => {
            await admitUnit(f.db, delivery, "one", attempt, (start) =>
              start(() => {
                sends++;
              }),
            );
            started();
            await gate;
            saved = await f.db.withWorkspace(f.workspace, (scope) =>
              saveUnit(
                scope,
                delivery,
                "one",
                attempt,
                "succeeded",
                async () => {},
              ),
            );
          },
        });
        await Promise.race([
          admitted,
          new Promise<never>((_, reject) => {
            const timer = setTimeout(
              () => reject(new Error("first worker did not start")),
              10000,
            );
            timer.unref();
          }),
        ]);
        await f.db.withWorkspace(f.workspace, (scope) =>
          stopOperation(scope, job),
        );
        await f.boss.fail(OPERATION_QUEUE, ref!.queueJobId);
        await startOperationWorker(second, f.db, {
          test: async () => {
            sends++;
          },
        });
        const deadline = Date.now() + 10000;
        let retryCount = 0;
        do {
          retryCount =
            (await f.boss.findJobs(OPERATION_QUEUE, { id: ref!.queueJobId }))[0]
              ?.retryCount ?? 0;
          if (retryCount >= 1) break;
          await new Promise((resolve) => setTimeout(resolve, 100));
        } while (Date.now() < deadline);
        expect(retryCount).toBeGreaterThanOrEqual(1);
        expect(await state(f, job)).toMatchObject({
          state: "cancelling",
          succeeded: 0,
        });
        expect(sends).toBe(1);
        release();
        const savedDeadline = Date.now() + 5000;
        while (saved === undefined && Date.now() < savedDeadline)
          await new Promise((resolve) => setTimeout(resolve, 50));
        expect(saved).toBe(true);
        await f.db.withWorkspace(f.workspace, (scope) =>
          finishOperation(scope, job),
        );
        expect(await state(f, job)).toMatchObject({
          state: "cancelled",
          succeeded: 1,
        });
        expect(errors).toEqual([]);
      } finally {
        release();
        await first.stop();
        await second.stop();
      }
    }),
  30000,
);

it(
  "marks an interrupted in-flight result unknown only after the recovery deadline",
  async () =>
    fixture(async (f) => {
      const job = await f.db.withWorkspace(f.workspace, (scope) =>
        enqueueOperation(scope, f.boss, "test", 1),
      );
      await f.db.withWorkspace(f.workspace, (scope) =>
        beginOperation(scope, job, 0),
      );
      await admitUnit(f.db, job, "one", 0, (start) => start(() => {}));
      await f.db.withWorkspace(f.workspace, (scope) =>
        stopOperation(scope, job),
      );
      expect(
        await f.db.withWorkspace(f.workspace, (scope) =>
          finishOperation(scope, job),
        ),
      ).toBe(false);
      const [ref] = await f.db.activeOperationRefs();
      await f.boss.deleteJob(OPERATION_QUEUE, ref!.queueJobId);
      await reconcileFailedJobs(f.boss, f.db);
      expect((await state(f, job)).state).toBe("cancelling");
      await f.db.withWorkspace(f.workspace, (scope) =>
        scope.execute(
          sql`UPDATE operations SET recovery_deadline = now() - interval '1 second' WHERE id = ${job.operationId}::uuid`,
        ),
      );
      await reconcileFailedJobs(f.boss, f.db);
      expect(
        (
          await f.db.withWorkspace(f.workspace, (scope) =>
            scope.execute(
              sql`SELECT outcome FROM operation_units WHERE operation_id = ${job.operationId}::uuid`,
            ),
          )
        ).rows,
      ).toMatchObject([{ outcome: "unknown" }]);
      expect(
        (
          await f.db.withWorkspace(f.workspace, (scope) =>
            scope.execute(
              sql`SELECT state FROM operation_unit_attempts WHERE operation_id = ${job.operationId}::uuid`,
            ),
          )
        ).rows,
      ).toMatchObject([{ state: "unknown" }]);
      expect(await state(f, job)).toMatchObject({
        state: "cancelled",
        succeeded: 0,
        failed: 0,
      });
      expect(
        await f.db.withWorkspace(f.workspace, (scope) =>
          saveUnit(scope, job, "one", 0, "succeeded", async () => {}),
        ),
      ).toBe(false);
    }),
  30000,
);

it(
  "skips malformed failed jobs and still reconciles valid operations",
  async () =>
    fixture(async (f) => {
      const badId = await f.boss.send(
        OPERATION_QUEUE,
        { invalid: "synthetic" },
        { retryLimit: 0 },
      );
      const [bad] = await f.boss.fetch(OPERATION_QUEUE);
      expect(bad?.id).toBe(badId);
      await f.boss.fail(OPERATION_QUEUE, bad!.id);
      const job = await f.db.withWorkspace(f.workspace, (scope) =>
        enqueueOperation(scope, f.boss, "test", 1),
      );
      const [ref] = await f.db.activeOperationRefs();
      for (let attempt = 0; attempt < 3; attempt++) {
        const [delivery] = await f.boss.fetch(OPERATION_QUEUE);
        await f.boss.fail(OPERATION_QUEUE, delivery!.id);
      }
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        await reconcileFailedJobs(f.boss, f.db);
        expect(log).toHaveBeenCalledWith(
          `Invalid durable operation job: ${badId}`,
        );
        expect(await state(f, job)).toMatchObject({ state: "failed" });
        expect(
          (await f.boss.findJobs(OPERATION_QUEUE, { id: ref!.queueJobId }))[0]
            ?.state,
        ).toBe("failed");
      } finally {
        log.mockRestore();
      }
    }),
  30000,
);

it(
  "restricts recovery enumeration to explicitly granted roles",
  async () =>
    fixture(async (f) => {
      const outsider = `ungranted_${randomUUID().replaceAll("-", "")}`;
      try {
        await f.admin.query(`CREATE ROLE "${outsider}"`);
        await f.admin.query(
          `GRANT USAGE ON SCHEMA "${f.schema}" TO "${outsider}"`,
        );
        const access = await f.admin.query<{ allowed: boolean }>(
          "SELECT has_function_privilege($1, $2, 'EXECUTE') AS allowed",
          [outsider, `${f.schema}.active_operation_refs()`],
        );
        expect(access.rows[0]?.allowed).toBe(false);
        const publicAccess = await f.admin.query<{ allowed: boolean }>(
          `SELECT EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace, LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) acl WHERE n.nspname = $1 AND p.proname = 'active_operation_refs' AND acl.grantee = 0 AND acl.privilege_type = 'EXECUTE') AS allowed`,
          [f.schema],
        );
        expect(publicAccess.rows[0]?.allowed).toBe(false);
        const definition = await f.admin.query<{
          secure: boolean;
          settings: string[];
        }>(
          "SELECT prosecdef AS secure, proconfig AS settings FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = $1 AND p.proname = 'active_operation_refs'",
          [f.schema],
        );
        expect(definition.rows[0]).toMatchObject({
          secure: true,
          settings: ["search_path=pg_catalog, pg_temp"],
        });
      } finally {
        await f.admin.query(
          `REVOKE USAGE ON SCHEMA "${f.schema}" FROM "${outsider}"`,
        );
        await f.admin.query(`DROP ROLE IF EXISTS "${outsider}"`);
      }
    }),
  30000,
);

it(
  "retains a pending admission if dispatch fails after the external request starts",
  async () =>
    fixture(async (f) => {
      const job = await f.db.withWorkspace(f.workspace, (scope) =>
        enqueueOperation(scope, f.boss, "test", 1),
      );
      await f.db.withWorkspace(f.workspace, (scope) =>
        beginOperation(scope, job, 0),
      );
      let sends = 0;
      await expect(
        admitUnit(f.db, job, "one", 0, (start) =>
          start(() => {
            sends++;
            throw new Error("synthetic dispatch failure");
          }),
        ),
      ).rejects.toThrow("synthetic dispatch failure");
      expect(
        await admitUnit(f.db, job, "one", 0, (start) =>
          start(() => {
            sends++;
          }),
        ),
      ).toBe(false);
      await f.db.withWorkspace(f.workspace, (scope) =>
        beginOperation(scope, job, 1),
      );
      expect(
        await admitUnit(f.db, job, "one", 1, (start) =>
          start(() => {
            sends++;
          }),
        ),
      ).toBe(false);
      expect(sends).toBe(1);
      expect(
        (
          await f.db.withWorkspace(f.workspace, (scope) =>
            scope.execute(
              sql`SELECT outcome FROM operation_units WHERE operation_id = ${job.operationId}::uuid`,
            ),
          )
        ).rows,
      ).toMatchObject([{ outcome: "pending" }]);
      expect(
        (
          await f.db.withWorkspace(f.workspace, (scope) =>
            scope.execute(
              sql`SELECT state, delivery_attempt FROM operation_unit_attempts WHERE operation_id = ${job.operationId}::uuid`,
            ),
          )
        ).rows,
      ).toMatchObject([{ state: "reserved", delivery_attempt: 0 }]);
    }),
  30000,
);

it(
  "continues reconciliation if retention removes the diagnostic cursor",
  async () =>
    fixture(async (f) => {
      const job = await f.db.withWorkspace(f.workspace, (scope) =>
        enqueueOperation(scope, f.boss, "test", 1),
      );
      const [ref] = await f.db.activeOperationRefs();
      await f.boss.deleteJob(OPERATION_QUEUE, ref!.queueJobId);
      const diagnostics = vi
        .spyOn(f.boss, "findJobs")
        .mockRejectedValueOnce(
          new Error("findJobs: after names a row that no longer exists"),
        );
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        await reconcileFailedJobs(f.boss, f.db);
        expect(await state(f, job)).toMatchObject({ state: "failed" });
        expect(log).toHaveBeenCalledWith("Could not inspect failed queue jobs");
      } finally {
        diagnostics.mockRestore();
        log.mockRestore();
      }
    }),
  30000,
);

// Pause exactly after the reservation has committed and before its dispatch check.
function pauseDispatch(db: Fixture["db"]) {
  let transactions = 0;
  let arrived!: () => void;
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => {
    arrived = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const wrapped = new Proxy(db, {
    get(target, property, receiver) {
      if (property !== "withWorkspace")
        return Reflect.get(target, property, receiver);
      return async (...args: Parameters<typeof db.withWorkspace>) => {
        transactions++;
        if (transactions === 2) {
          arrived();
          await gate;
        }
        return target.withWorkspace(...args);
      };
    },
  });
  return { wrapped, waiting, release };
}

it(
  "removes an unsent first reservation without creating an unknown outcome",
  async () =>
    fixture(async (f) => {
      const job = await f.db.withWorkspace(f.workspace, (scope) =>
        enqueueOperation(scope, f.boss, "test", 1),
      );
      await f.db.withWorkspace(f.workspace, (scope) =>
        beginOperation(scope, job, 0),
      );
      let sends = 0;
      const pause = pauseDispatch(f.db);
      const admission = admitUnit(pause.wrapped, job, "one", 0, (start) =>
        start(() => {
          sends++;
        }),
      );
      try {
        await pause.waiting;
        await f.db.withWorkspace(f.workspace, (scope) =>
          stopOperation(scope, job),
        );
        pause.release();
        expect(await admission).toBe(false);
        expect(sends).toBe(0);
        expect(await state(f, job)).toMatchObject({
          state: "cancelled",
          succeeded: 0,
          failed: 0,
        });
        expect(
          (
            await f.db.withWorkspace(f.workspace, (scope) =>
              scope.execute(
                sql`SELECT * FROM operation_units WHERE operation_id = ${job.operationId}::uuid`,
              ),
            )
          ).rows,
        ).toHaveLength(0);
        await expect(
          f.db.withWorkspace(f.workspace, (scope) =>
            enqueueOperation(scope, f.boss, "next", 1),
          ),
        ).resolves.toBeDefined();
      } finally {
        pause.release();
      }
    }),
  30000,
);

it(
  "rejects a delivery whose ID belongs to another workspace's operation",
  async () =>
    fixture(async (f) => {
      const otherWorkspace = randomUUID();
      await f.admin.query(
        `INSERT INTO "${f.schema}".workspaces (id) VALUES ($1)`,
        [otherWorkspace],
      );
      const first = await f.db.withWorkspace(f.workspace, (scope) =>
        enqueueOperation(scope, f.boss, "test", 0),
      );
      const second = await f.db.withWorkspace(otherWorkspace, (scope) =>
        enqueueOperation(scope, f.boss, "test", 0),
      );
      expect(
        await f.db.withWorkspace(otherWorkspace, (scope) =>
          beginOperation(scope, { ...second, queueJobId: first.queueJobId }, 0),
        ),
      ).toBe(false);
      await f.admin.query(
        `UPDATE "${f.queueSchema}".job_common SET data = $1::jsonb WHERE id = $2`,
        [
          JSON.stringify({
            workspaceId: second.workspaceId,
            operationId: second.operationId,
            generation: second.generation,
          }),
          first.queueJobId,
        ],
      );
      await f.admin.query(
        `UPDATE "${f.queueSchema}".job_common SET start_after = now() + interval '1 hour' WHERE id = $1`,
        [second.queueJobId],
      );
      const worker = new PgBoss({
        connectionString: f.url,
        schema: f.queueSchema,
        migrate: false,
        supervise: false,
      });
      const errors: Error[] = [];
      worker.on("error", (error) => errors.push(error));
      let calls = 0;
      try {
        await worker.start();
        await startOperationWorker(worker, f.db, {
          test: async () => {
            calls++;
          },
        });
        const deadline = Date.now() + 10000;
        let firstState: string | undefined;
        do {
          firstState = (
            await f.boss.findJobs(OPERATION_QUEUE, { id: first.queueJobId })
          )[0]?.state;
          if (firstState === "completed") break;
          await new Promise((resolve) => setTimeout(resolve, 100));
        } while (Date.now() < deadline);
        expect(firstState).toBe("completed");
        expect(calls).toBe(0);
        const otherState = await f.db.withWorkspace(otherWorkspace, (scope) =>
          scope.execute(
            sql`SELECT state, succeeded, failed FROM operations WHERE id = ${second.operationId}::uuid`,
          ),
        );
        expect(otherState.rows).toMatchObject([
          { state: "queued", succeeded: 0, failed: 0 },
        ]);
        expect(
          (await f.boss.findJobs(OPERATION_QUEUE, { id: second.queueJobId }))[0]
            ?.state,
        ).toBe("created");
        await reconcileFailedJobs(f.boss, f.db);
        expect(await state(f, first)).toMatchObject({ state: "failed" });
        expect(
          (
            await f.db.withWorkspace(otherWorkspace, (scope) =>
              scope.execute(
                sql`SELECT state FROM operations WHERE id = ${second.operationId}::uuid`,
              ),
            )
          ).rows,
        ).toMatchObject([{ state: "queued" }]);
        expect(errors).toEqual([]);
      } finally {
        await worker.stop();
      }
    }),
  30000,
);

it(
  "isolates attempt records and links between workspaces",
  async () =>
    fixture(async (f) => {
      const otherWorkspace = randomUUID();
      await f.admin.query(
        `INSERT INTO "${f.schema}".workspaces (id) VALUES ($1)`,
        [otherWorkspace],
      );
      const job = await f.db.withWorkspace(f.workspace, (scope) =>
        enqueueOperation(scope, f.boss, "test", 1),
      );
      await f.db.withWorkspace(f.workspace, (scope) =>
        beginOperation(scope, job, 0),
      );
      await admitUnit(f.db, job, "one", 0, (start) => start(() => {}));
      expect(
        (
          await f.db.withWorkspace(otherWorkspace, (scope) =>
            scope.execute(sql`SELECT * FROM operation_unit_attempts`),
          )
        ).rows,
      ).toHaveLength(0);
      expect(
        (
          await f.db.withWorkspace(otherWorkspace, (scope) =>
            scope.execute(
              sql`UPDATE operation_unit_attempts SET state = 'failed' WHERE operation_id = ${job.operationId}::uuid RETURNING state`,
            ),
          )
        ).rows,
      ).toHaveLength(0);
      await expect(
        f.db.withWorkspace(otherWorkspace, (scope) =>
          scope.execute(
            sql`INSERT INTO operation_unit_attempts (workspace_id, operation_id, unit_key, delivery_attempt, state) VALUES (${otherWorkspace}::uuid, ${job.operationId}::uuid, 'one', 1, 'reserved')`,
          ),
        ),
      ).rejects.toMatchObject({
        cause: expect.objectContaining({ code: "23503" }),
      });
      expect(
        (
          await f.db.withWorkspace(f.workspace, (scope) =>
            scope.execute(sql`SELECT state FROM operation_unit_attempts`),
          )
        ).rows,
      ).toMatchObject([{ state: "started" }]);
    }),
  30000,
);

it(
  "admits one dispatch for a unit across queue deliveries and commits one subject result",
  async () =>
    fixture(async (f) => {
      await createSubjectResults(f);
      const job = await f.db.withWorkspace(f.workspace, (scope) =>
        enqueueOperation(scope, f.boss, "test", 1),
      );
      await f.db.withWorkspace(f.workspace, (scope) =>
        beginOperation(scope, job, 0),
      );
      let sends = 0;
      const admissions = await Promise.all(
        Array.from({ length: 10 }, () =>
          admitUnit(f.db, job, "one", 0, (start) =>
            start(() => {
              sends++;
            }),
          ),
        ),
      );
      expect(admissions.filter(Boolean)).toHaveLength(1);
      await f.db.withWorkspace(f.workspace, (scope) =>
        beginOperation(scope, job, 1),
      );
      expect(
        await admitUnit(f.db, job, "one", 1, (start) =>
          start(() => {
            sends++;
          }),
        ),
      ).toBe(false);
      expect(sends).toBe(1);
      const saved = await Promise.all(
        Array.from({ length: 7 }, () =>
          saveSubject(f, job, "one", 0, "failed"),
        ),
      );
      expect(saved.filter(Boolean)).toHaveLength(1);
      expect(await subjectRows(f, job)).toMatchObject([
        { unit_key: "one", outcome: "failed" },
      ]);
      expect(await attemptRows(f, job)).toMatchObject([
        { delivery_attempt: 0, state: "failed" },
      ]);
      expect(
        await f.db.withWorkspace(f.workspace, (scope) =>
          finishOperation(scope, job),
        ),
      ).toBe(true);
      expect(await state(f, job)).toMatchObject({ state: "failed", failed: 1 });
      // A later operation can retry failed work without reusing its queue job.
      const next = await f.db.withWorkspace(f.workspace, (scope) =>
        enqueueOperation(scope, f.boss, "test", 1),
      );
      await f.db.withWorkspace(f.workspace, (scope) =>
        beginOperation(scope, next, 0),
      );
      expect(
        await admitUnit(f.db, next, "one", 0, (start) =>
          start(() => {
            sends++;
          }),
        ),
      ).toBe(true);
      expect(await saveSubject(f, next, "one", 0, "succeeded")).toBe(true);
      expect(await subjectRows(f, next)).toMatchObject([
        { unit_key: "one", outcome: "succeeded" },
      ]);
    }),
  30000,
);

it(
  "a redelivery cannot reserve a unit while its first admission is in progress",
  async () =>
    fixture(async (f) => {
      const job = await f.db.withWorkspace(f.workspace, (scope) =>
        enqueueOperation(scope, f.boss, "test", 1),
      );
      await f.db.withWorkspace(f.workspace, (scope) =>
        beginOperation(scope, job, 0),
      );
      const pause = pauseDispatch(f.db);
      let sends = 0;
      const first = admitUnit(pause.wrapped, job, "one", 0, (start) =>
        start(() => {
          sends++;
        }),
      );
      try {
        await pause.waiting;
        await f.db.withWorkspace(f.workspace, (scope) =>
          beginOperation(scope, job, 1),
        );
        expect(
          await admitUnit(f.db, job, "one", 1, (start) =>
            start(() => {
              sends++;
            }),
          ),
        ).toBe(false);
        await f.db.withWorkspace(f.workspace, (scope) =>
          stopOperation(scope, job),
        );
        pause.release();
        expect(await first).toBe(false);
        expect(sends).toBe(0);
        expect(await attemptRows(f, job)).toHaveLength(0);
        expect(await state(f, job)).toMatchObject({
          state: "cancelled",
          succeeded: 0,
          failed: 0,
        });
      } finally {
        pause.release();
      }
    }),
  30000,
);

it.each(["stop-first", "result-first"])(
  "saves a failed subject result once when stop and result arrive %s",
  async (order) =>
    fixture(async (f) => {
      await createSubjectResults(f);
      const job = await f.db.withWorkspace(f.workspace, (scope) =>
        enqueueOperation(scope, f.boss, "test", 1),
      );
      await f.db.withWorkspace(f.workspace, (scope) =>
        beginOperation(scope, job, 0),
      );
      let sends = 0;
      await admitUnit(f.db, job, "one", 0, (start) =>
        start(() => {
          sends++;
        }),
      );
      if (order === "stop-first")
        await f.db.withWorkspace(f.workspace, (scope) =>
          stopOperation(scope, job),
        );
      expect(await saveSubject(f, job, "one", 0, "failed")).toBe(true);
      if (order === "result-first")
        await f.db.withWorkspace(f.workspace, (scope) =>
          stopOperation(scope, job),
        );
      expect(
        await f.db.withWorkspace(f.workspace, (scope) =>
          finishOperation(scope, job),
        ),
      ).toBe(true);
      expect(await state(f, job)).toMatchObject({
        state: "cancelled",
        failed: 1,
      });
      expect(await subjectRows(f, job)).toMatchObject([{ outcome: "failed" }]);
      expect(await attemptRows(f, job)).toMatchObject([{ state: "failed" }]);
      expect(sends).toBe(1);
    }),
  30000,
);

it(
  "rolls back a failed subject write and can persist the same known result without resending",
  async () =>
    fixture(async (f) => {
      await createSubjectResults(f);
      const job = await f.db.withWorkspace(f.workspace, (scope) =>
        enqueueOperation(scope, f.boss, "test", 1),
      );
      await f.db.withWorkspace(f.workspace, (scope) =>
        beginOperation(scope, job, 0),
      );
      let sends = 0;
      await admitUnit(f.db, job, "one", 0, (start) =>
        start(() => {
          sends++;
        }),
      );
      await expect(
        f.db.withWorkspace(f.workspace, (scope) =>
          saveUnit(scope, job, "one", 0, "failed", async (tx) => {
            await subjectWriter(f, job, "one", "failed")(tx);
            throw new Error("synthetic write failure");
          }),
        ),
      ).rejects.toThrow("synthetic write failure");
      expect(await subjectRows(f, job)).toHaveLength(0);
      expect(await attemptRows(f, job)).toMatchObject([{ state: "started" }]);
      expect(await state(f, job)).toMatchObject({
        state: "running",
        failed: 0,
      });
      await f.db.withWorkspace(f.workspace, (scope) =>
        stopOperation(scope, job),
      );
      expect(await saveSubject(f, job, "one", 0, "failed")).toBe(true);
      expect(await subjectRows(f, job)).toMatchObject([{ outcome: "failed" }]);
      expect(await state(f, job)).toMatchObject({
        state: "cancelling",
        failed: 1,
      });
      expect(sends).toBe(1);
    }),
  30000,
);

it(
  "a queue retry can persist a reconstructible failed result without another dispatch",
  async () =>
    fixture(async (f) => {
      await createSubjectResults(f);
      const job = await f.db.withWorkspace(f.workspace, (scope) =>
        enqueueOperation(scope, f.boss, "test", 1),
      );
      const worker = new PgBoss({
        connectionString: f.url,
        schema: f.queueSchema,
        migrate: false,
        supervise: false,
      });
      const errors: Error[] = [];
      worker.on("error", (error) => errors.push(error));
      let sends = 0;
      let writes = 0;
      try {
        await worker.start();
        await startOperationWorker(worker, f.db, {
          test: async (delivery, _signal, deliveryAttempt) => {
            const admitted = await admitUnit(
              f.db,
              delivery,
              "one",
              deliveryAttempt,
              (start) =>
                start(() => {
                  sends++;
                }),
            );
            if (admitted) {
              await f.db.withWorkspace(f.workspace, (scope) =>
                saveUnit(
                  scope,
                  delivery,
                  "one",
                  deliveryAttempt,
                  "failed",
                  async (tx) => {
                    await subjectWriter(f, delivery, "one", "failed")(tx);
                    writes++;
                    if (writes === 1)
                      throw new Error("synthetic write failure");
                  },
                ),
              );
            } else {
              // The synthetic error is reproducible from the unit key. No
              // external request or in-memory response is needed on delivery.
              await saveSubject(f, delivery, "one", 0, "failed");
            }
          },
        });
        const deadline = Date.now() + 10000;
        do {
          const delivery = (
            await f.boss.findJobs(OPERATION_QUEUE, { id: job.queueJobId })
          )[0];
          if (delivery?.state === "completed") break;
          await new Promise((resolve) => setTimeout(resolve, 100));
        } while (Date.now() < deadline);
        expect(
          (await f.boss.findJobs(OPERATION_QUEUE, { id: job.queueJobId }))[0]
            ?.state,
        ).toBe("completed");
        expect(sends).toBe(1);
        expect(writes).toBe(1);
        expect(await state(f, job)).toMatchObject({
          state: "failed",
          failed: 1,
        });
        expect(await subjectRows(f, job)).toMatchObject([
          { outcome: "failed" },
        ]);
        expect(await attemptRows(f, job)).toMatchObject([{ state: "failed" }]);
        expect(errors).toEqual([]);
      } finally {
        await worker.stop();
      }
    }),
  30000,
);

it(
  "records unknown if a failed subject write is never committed",
  async () =>
    fixture(async (f) => {
      await createSubjectResults(f);
      const job = await f.db.withWorkspace(f.workspace, (scope) =>
        enqueueOperation(scope, f.boss, "test", 1),
      );
      await f.db.withWorkspace(f.workspace, (scope) =>
        beginOperation(scope, job, 0),
      );
      let sends = 0;
      await admitUnit(f.db, job, "one", 0, (start) =>
        start(() => {
          sends++;
        }),
      );
      await expect(
        f.db.withWorkspace(f.workspace, (scope) =>
          saveUnit(scope, job, "one", 0, "failed", async (tx) => {
            await subjectWriter(f, job, "one", "failed")(tx);
            throw new Error("synthetic write failure");
          }),
        ),
      ).rejects.toThrow("synthetic write failure");
      await f.db.withWorkspace(f.workspace, (scope) =>
        stopOperation(scope, job),
      );
      await f.boss.deleteJob(OPERATION_QUEUE, job.queueJobId);
      await reconcileFailedJobs(f.boss, f.db);
      expect(await state(f, job)).toMatchObject({
        state: "cancelling",
        failed: 0,
      });
      await f.admin.query(
        `UPDATE "${f.schema}".operations SET recovery_deadline = now() - interval '1 second' WHERE id = $1`,
        [job.operationId],
      );
      await reconcileFailedJobs(f.boss, f.db);
      expect(await state(f, job)).toMatchObject({
        state: "cancelled",
        failed: 0,
      });
      expect(await subjectRows(f, job)).toHaveLength(0);
      expect(await attemptRows(f, job)).toMatchObject([{ state: "unknown" }]);
      expect(sends).toBe(1);
    }),
  30000,
);

it("rejects async and deferred dispatch before any send after stop", async () =>
  fixture(async (f) => {
    const job = await f.db.withWorkspace(f.workspace, (scope) =>
      enqueueOperation(scope, f.boss, "test", 3),
    );
    await f.db.withWorkspace(f.workspace, (scope) =>
      beginOperation(scope, job, 0),
    );
    let sends = 0;
    await expect(
      admitUnit(f.db, job, "async", 0, async (start) => {
        await Promise.resolve();
        start(() => sends++);
      }),
    ).rejects.toThrow("Dispatch callback must be synchronous");
    await expect(
      admitUnit(f.db, job, "async-send", 0, (start) =>
        start(async () => {
          await Promise.resolve();
          sends++;
        }),
      ),
    ).rejects.toThrow("Dispatch send must start synchronously");
    let lateStart: (() => void) | undefined;
    await expect(
      admitUnit(f.db, job, "deferred", 0, (start) => {
        lateStart = () => start(() => sends++);
      }),
    ).rejects.toThrow("Dispatch did not start synchronously");
    await f.db.withWorkspace(f.workspace, (scope) => stopOperation(scope, job));
    expect(lateStart).toBeDefined();
    expect(lateStart).toThrow("Dispatch start is no longer available");
    expect(sends).toBe(0);
    const attempts = await f.db.withWorkspace(f.workspace, (scope) =>
      scope.execute(
        sql`SELECT unit_key, state FROM operation_unit_attempts WHERE operation_id=${job.operationId}::uuid ORDER BY unit_key`,
      ),
    );
    expect(attempts.rows).toEqual([
      { unit_key: "async", state: "reserved" },
      { unit_key: "async-send", state: "reserved" },
      { unit_key: "deferred", state: "reserved" },
    ]);
  }));
