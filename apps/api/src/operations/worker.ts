import type { PgBoss } from "pg-boss";
import type { createDatabase } from "../database/database.js";
import {
  beginOperation,
  failOperation,
  finishOperation,
  getOperation,
  jobSchema,
  operationKind,
  OPERATION_QUEUE,
  type OperationJob,
  type OperationPayload,
} from "./operations.js";
import { OPERATION_RETRY_LIMIT } from "./queue.js";

type Database = ReturnType<typeof createDatabase>;
// Feature modules register concrete handlers when they introduce their operations.
export type OperationHandler = (
  job: OperationJob,
  signal: AbortSignal,
  deliveryAttempt: number,
) => Promise<void>;

// pg-boss can exhaust retries after a worker process dies, without invoking a
// handler's catch block. Reconcile that durable queue state on worker restart.
export async function reconcileFailedJobs(
  boss: PgBoss,
  database: Database,
): Promise<void> {
  try {
    let after: string | undefined;
    do {
      const jobs = await boss.findJobs<OperationPayload>(OPERATION_QUEUE, {
        where: { state: "failed" },
        limit: 1000,
        after,
      });
      for (const delivery of jobs) {
        const parsed = jobSchema.safeParse(delivery.data);
        if (!parsed.success) {
          console.error(`Invalid durable operation job: ${delivery.id}`);
        }
      }
      after = jobs.length === 1000 ? jobs[jobs.length - 1]?.id : undefined;
    } while (after);
  } catch (error) {
    // Diagnostics must not stop recovery, including when a retention pass
    // removes a pagination cursor while this scan is in progress.
    if (
      !(error instanceof Error) ||
      error.message !== "findJobs: after names a row that no longer exists"
    )
      throw error;
    console.error("Could not inspect failed queue jobs");
  }
  // These references come from a narrowly scoped migration-owned function.
  // The job ID is persisted atomically with the operation and enqueue.
  for (const ref of await database.activeOperationRefs()) {
    const job = {
      workspaceId: ref.workspaceId,
      operationId: ref.operationId,
      generation: ref.generation,
      queueJobId: ref.queueJobId,
    };
    const [delivery] = await boss.findJobs<OperationPayload>(OPERATION_QUEUE, {
      id: ref.queueJobId,
    });
    if (
      !delivery ||
      ["failed", "cancelled", "completed"].includes(delivery.state)
    ) {
      try {
        await database.withWorkspace(job.workspaceId, (scope) =>
          failOperation(scope, job),
        );
      } catch (error) {
        if (
          !(error instanceof Error) ||
          error.message !== "Workspace is unavailable"
        )
          throw error;
      }
    }
  }
}

export async function startOperationWorker(
  boss: PgBoss,
  database: Database,
  handlers: Readonly<Record<string, OperationHandler>>,
): Promise<void> {
  await boss.work<OperationPayload>(
    OPERATION_QUEUE,
    { localConcurrency: 1, includeMetadata: true },
    async (jobs) => {
      for (const delivery of jobs) {
        const job = {
          ...jobSchema.parse(delivery.data),
          queueJobId: delivery.id,
        };
        const kind = await database.withWorkspace(job.workspaceId, (scope) =>
          operationKind(scope, job),
        );
        if (!kind) continue;
        const started = await database.withWorkspace(job.workspaceId, (scope) =>
          beginOperation(scope, job, delivery.retryCount),
        );
        if (!started) {
          const finished = await database.withWorkspace(
            job.workspaceId,
            (scope) => finishOperation(scope, job),
          );
          if (!finished) {
            const current = await database.withWorkspace(
              job.workspaceId,
              (scope) => getOperation(scope, job.operationId),
            );
            if (current?.state === "cancelling")
              throw new Error("Operation has in-flight units");
          }
          continue;
        }
        try {
          const handler = handlers[kind];
          if (!handler) throw new Error(`Unsupported operation kind: ${kind}`);
          await handler(job, delivery.signal, delivery.retryCount);
          await database.withWorkspace(job.workspaceId, (scope) =>
            finishOperation(scope, job),
          );
        } catch (error) {
          if (delivery.retryCount >= OPERATION_RETRY_LIMIT) {
            await database.withWorkspace(job.workspaceId, (scope) =>
              failOperation(scope, job),
            );
          }
          throw error;
        }
      }
    },
  );
}
