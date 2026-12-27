import { sql, type SQL } from "drizzle-orm";
import { fromDrizzle, type PgBoss } from "pg-boss";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import type { createDatabase, WorkspaceScope } from "../database/database.js";

export const OPERATION_QUEUE = "fettlelog-operation";
export type OperationJob = {
  workspaceId: string;
  operationId: string;
  generation: number;
  queueJobId: string;
};
export type OperationPayload = Omit<OperationJob, "queueJobId">;
type Row = {
  generation: number;
  state: string;
  total: number;
  succeeded: number;
  failed: number;
  delivery_attempt: number;
  recovery_deadline: Date | null;
};

// Every operation write and reset locks this same row first. The lock must be held
// through the dependent business write, so a reset cannot race a late result.
async function lockWorkspace(scope: WorkspaceScope): Promise<number> {
  const result = await scope.execute(
    sql`SELECT generation FROM workspaces WHERE id = ${scope.workspaceId}::uuid FOR UPDATE`,
  );
  const row = result.rows[0] as { generation: number } | undefined;
  if (!row) throw new Error("Workspace is unavailable");
  return row.generation;
}
async function lockOperation(
  scope: WorkspaceScope,
  job: OperationJob,
): Promise<Row | undefined> {
  const generation = await lockWorkspace(scope);
  if (generation !== job.generation || job.workspaceId !== scope.workspaceId)
    return undefined;
  const result = await scope.execute(
    sql`SELECT generation, state, total, succeeded, failed, delivery_attempt, recovery_deadline FROM operations WHERE id = ${job.operationId}::uuid AND workspace_id = ${scope.workspaceId}::uuid AND queue_job_id = ${job.queueJobId}::uuid FOR UPDATE`,
  );
  const row = result.rows[0] as Row | undefined;
  return row?.generation === generation ? row : undefined;
}
export const jobSchema = z
  .object({
    workspaceId: z.uuid(),
    operationId: z.uuid(),
    generation: z.number().int().nonnegative(),
  })
  .strict();

export async function enqueueOperation(
  scope: WorkspaceScope,
  boss: PgBoss,
  kind: string,
  total: number,
): Promise<OperationJob> {
  z.string().trim().min(1).parse(kind);
  z.number().int().nonnegative().parse(total);
  const generation = await lockWorkspace(scope);
  const queueJobId = randomUUID();
  const result = await scope.execute(
    sql`INSERT INTO operations (workspace_id, queue_job_id, generation, kind, state, total) VALUES (${scope.workspaceId}::uuid, ${queueJobId}::uuid, ${generation}, ${kind}, 'queued', ${total}) RETURNING id`,
  );
  const operationId = (result.rows[0] as { id: string }).id;
  const payload: OperationPayload = {
    workspaceId: scope.workspaceId,
    operationId,
    generation,
  };
  const job = { ...payload, queueJobId };
  const id = await boss.send(OPERATION_QUEUE, payload, {
    id: queueJobId,
    db: fromDrizzle({ execute: (query) => scope.execute(query as SQL) }, sql),
  });
  if (!id) throw new Error("Queue did not accept operation");
  return job;
}

export async function beginOperation(
  scope: WorkspaceScope,
  job: OperationJob,
  deliveryAttempt: number,
): Promise<boolean> {
  z.number().int().nonnegative().parse(deliveryAttempt);
  const row = await lockOperation(scope, job);
  if (
    !row ||
    !["queued", "running"].includes(row.state) ||
    row.recovery_deadline ||
    deliveryAttempt < row.delivery_attempt
  )
    return false;
  await scope.execute(
    sql`UPDATE operations SET state = 'running', delivery_attempt = ${deliveryAttempt}, updated_at = now() WHERE id = ${job.operationId}::uuid`,
  );
  return true;
}

// A reservation is distinct from a dispatched attempt. The reservation commits
// before any external call; a crash or exception after dispatch is therefore
// conservatively retained as an uncertain attempt rather than retried blindly.
// dispatch must call start synchronously; a deferred start is rejected. The
// send callback must initiate the request before returning. Stop closes
// admission under the same workspace lock. A unit is admitted once per
// operation, including across queue redeliveries.
export async function admitUnit(
  database: ReturnType<typeof createDatabase>,
  job: OperationJob,
  key: string,
  deliveryAttempt: number,
  dispatch: (start: (send: () => void) => void) => void,
): Promise<boolean> {
  z.string().min(1).parse(key);
  z.number().int().nonnegative().parse(deliveryAttempt);
  const reserved = await database.withWorkspace(
    job.workspaceId,
    async (scope) => {
      const row = await lockOperation(scope, job);
      if (
        !row ||
        row.state !== "running" ||
        row.recovery_deadline ||
        row.delivery_attempt !== deliveryAttempt
      )
        return false;
      const existing = await scope.execute(
        sql`SELECT 1 FROM operation_units WHERE workspace_id = ${scope.workspaceId}::uuid AND operation_id = ${job.operationId}::uuid AND unit_key = ${key}`,
      );
      if (existing.rows.length) return false;
      const count = await scope.execute(
        sql`SELECT count(*)::integer AS count FROM operation_units WHERE workspace_id = ${scope.workspaceId}::uuid AND operation_id = ${job.operationId}::uuid`,
      );
      if ((count.rows[0] as { count: number }).count >= row.total) return false;
      await scope.execute(
        sql`INSERT INTO operation_units (workspace_id, operation_id, unit_key, outcome) VALUES (${scope.workspaceId}::uuid, ${job.operationId}::uuid, ${key}, 'pending')`,
      );
      await scope.execute(
        sql`INSERT INTO operation_unit_attempts (workspace_id, operation_id, unit_key, delivery_attempt, state) VALUES (${scope.workspaceId}::uuid, ${job.operationId}::uuid, ${key}, ${deliveryAttempt}, 'reserved')`,
      );
      return true;
    },
  );
  if (!reserved) return false;
  return database.withWorkspace(job.workspaceId, async (scope) => {
    const row = await lockOperation(scope, job);
    if (!row) return false; // Reset removes both the unit and its reservation.
    const unit = await scope.execute(
      sql`SELECT outcome FROM operation_units WHERE workspace_id = ${scope.workspaceId}::uuid AND operation_id = ${job.operationId}::uuid AND unit_key = ${key}`,
    );
    if (
      row.state !== "running" ||
      row.recovery_deadline ||
      row.delivery_attempt !== deliveryAttempt ||
      (unit.rows[0] as { outcome: string } | undefined)?.outcome !== "pending"
    ) {
      await discardUnsentReservation(scope, job, key, deliveryAttempt);
      if (row.state === "cancelling") await finishOperation(scope, job);
      return false;
    }
    const started = await scope.execute(
      sql`UPDATE operation_unit_attempts SET state = 'started' WHERE workspace_id = ${scope.workspaceId}::uuid AND operation_id = ${job.operationId}::uuid AND unit_key = ${key} AND delivery_attempt = ${deliveryAttempt} AND state = 'reserved' RETURNING unit_key`,
    );
    if (!started.rows.length) return false;
    // The capability expires when dispatch returns, before the transaction
    // releases its stop lock. An async callback or a timer cannot start later.
    // If send throws, the committed reservation records an uncertain outcome.
    let open = true;
    let startedSend = false;
    const start = (send: () => void) => {
      if (!open || startedSend)
        throw new Error("Dispatch start is no longer available");
      if (send.constructor.name === "AsyncFunction")
        throw new Error("Dispatch send must start synchronously");
      startedSend = true;
      send();
    };
    try {
      if (dispatch.constructor.name === "AsyncFunction")
        throw new Error("Dispatch callback must be synchronous");
      const result: unknown = dispatch(start);
      if (result && typeof (result as { then?: unknown }).then === "function")
        throw new Error("Dispatch callback must be synchronous");
      if (!startedSend) throw new Error("Dispatch did not start synchronously");
    } finally {
      open = false;
    }
    return true;
  });
}

async function discardUnsentReservation(
  scope: WorkspaceScope,
  job: OperationJob,
  key: string,
  deliveryAttempt: number,
): Promise<void> {
  const deleted = await scope.execute(
    sql`DELETE FROM operation_unit_attempts WHERE workspace_id = ${scope.workspaceId}::uuid AND operation_id = ${job.operationId}::uuid AND unit_key = ${key} AND delivery_attempt = ${deliveryAttempt} AND state = 'reserved' RETURNING unit_key`,
  );
  if (!deleted.rows.length) return;
  await scope.execute(
    sql`DELETE FROM operation_units WHERE workspace_id = ${scope.workspaceId}::uuid AND operation_id = ${job.operationId}::uuid AND unit_key = ${key} AND outcome = 'pending'`,
  );
}

// A true result means the attempt outcome, subject write, unit outcome and
// operation counter committed together. A failed write rolls all four back.
// Retry a failed write only while the result is available, without redispatch;
// a lost result is eventually unknown. Callers provide the transactional write.
export async function saveUnit(
  scope: WorkspaceScope,
  job: OperationJob,
  key: string,
  deliveryAttempt: number,
  outcome: "succeeded" | "failed",
  write: (scope: WorkspaceScope) => Promise<void>,
): Promise<boolean> {
  z.string().min(1).parse(key);
  z.number().int().nonnegative().parse(deliveryAttempt);
  const row = await lockOperation(scope, job);
  if (!row || !["running", "cancelling"].includes(row.state)) return false;
  const result = await scope.execute(
    sql`SELECT outcome FROM operation_units WHERE workspace_id = ${scope.workspaceId}::uuid AND operation_id = ${job.operationId}::uuid AND unit_key = ${key}`,
  );
  const unit = result.rows[0] as { outcome: string } | undefined;
  if (!unit || unit.outcome !== "pending") return false;
  const changed = await scope.execute(
    sql`UPDATE operation_unit_attempts SET state = ${outcome} WHERE workspace_id = ${scope.workspaceId}::uuid AND operation_id = ${job.operationId}::uuid AND unit_key = ${key} AND delivery_attempt = ${deliveryAttempt} AND state IN ('reserved', 'started') RETURNING unit_key`,
  );
  if (!changed.rows.length) return false;
  if (row.succeeded + row.failed >= row.total)
    throw new Error("Operation total exceeded");
  await write(scope);
  await scope.execute(
    sql`UPDATE operation_units SET outcome = ${outcome} WHERE workspace_id = ${scope.workspaceId}::uuid AND operation_id = ${job.operationId}::uuid AND unit_key = ${key}`,
  );
  await scope.execute(
    outcome === "succeeded"
      ? sql`UPDATE operations SET succeeded = succeeded + 1, updated_at = now() WHERE id = ${job.operationId}::uuid`
      : sql`UPDATE operations SET failed = failed + 1, updated_at = now() WHERE id = ${job.operationId}::uuid`,
  );
  return true;
}
export async function stopOperation(
  scope: WorkspaceScope,
  job: OperationJob,
): Promise<boolean> {
  const row = await lockOperation(scope, job);
  if (!row || !["queued", "running", "cancelling"].includes(row.state))
    return false;
  const state = row.state === "queued" ? "cancelled" : "cancelling";
  await scope.execute(
    sql`UPDATE operations SET state = ${state}, recovery_deadline = CASE WHEN ${state} = 'cancelling' THEN COALESCE(recovery_deadline, now() + interval '5 minutes') ELSE recovery_deadline END, updated_at = now() WHERE id = ${job.operationId}::uuid`,
  );
  return true;
}
export async function finishOperation(
  scope: WorkspaceScope,
  job: OperationJob,
): Promise<boolean> {
  const row = await lockOperation(scope, job);
  if (!row || !["running", "cancelling"].includes(row.state)) return false;
  if (row.state === "running" && row.succeeded + row.failed !== row.total)
    throw new Error("Operation has unfinished units");
  if (!(await settlePending(scope, job))) return false;
  const state =
    row.state === "cancelling"
      ? "cancelled"
      : row.failed === 0
        ? "completed"
        : row.succeeded === 0
          ? "failed"
          : "partial";
  await scope.execute(
    sql`UPDATE operations SET state = ${state}, updated_at = now() WHERE id = ${job.operationId}::uuid`,
  );
  return true;
}

// Reset callers must delete data in this callback, in the same transaction.
export async function resetWorkspace(
  scope: WorkspaceScope,
  wipe: (scope: WorkspaceScope) => Promise<void>,
): Promise<void> {
  await lockWorkspace(scope);
  await scope.execute(
    sql`UPDATE workspaces SET generation = generation + 1 WHERE id = ${scope.workspaceId}::uuid`,
  );
  await scope.execute(
    sql`DELETE FROM operations WHERE workspace_id = ${scope.workspaceId}::uuid`,
  );
  await wipe(scope);
}

export async function operationKind(
  scope: WorkspaceScope,
  job: OperationJob,
): Promise<string | undefined> {
  const row = await lockOperation(scope, job);
  if (!row) return undefined;
  const result = await scope.execute(
    sql`SELECT kind FROM operations WHERE id = ${job.operationId}::uuid`,
  );
  return (result.rows[0] as { kind: string } | undefined)?.kind;
}

export async function failOperation(
  scope: WorkspaceScope,
  job: OperationJob,
): Promise<void> {
  const row = await lockOperation(scope, job);
  if (!row || !["queued", "running", "cancelling"].includes(row.state)) return;
  await scope.execute(
    sql`UPDATE operations SET recovery_deadline = COALESCE(recovery_deadline, now() + interval '5 minutes') WHERE id = ${job.operationId}::uuid`,
  );
  if (!(await settlePending(scope, job))) return;
  const state =
    row.state === "cancelling"
      ? "cancelled"
      : row.total > 0 &&
          row.succeeded + row.failed === row.total &&
          row.failed === 0
        ? "completed"
        : row.succeeded > 0
          ? "partial"
          : "failed";
  await scope.execute(
    sql`UPDATE operations SET state = ${state}, updated_at = now() WHERE id = ${job.operationId}::uuid`,
  );
}

// In-flight work may still save during this bounded recovery window. Expiry is
// recorded as unknown, never as a successful or definite failed request.
async function settlePending(
  scope: WorkspaceScope,
  job: OperationJob,
): Promise<boolean> {
  const result = await scope.execute(
    sql`SELECT (SELECT count(*)::integer FROM operation_units WHERE workspace_id = ${scope.workspaceId}::uuid AND operation_id = ${job.operationId}::uuid AND outcome = 'pending') AS units, (SELECT count(*)::integer FROM operation_unit_attempts WHERE workspace_id = ${scope.workspaceId}::uuid AND operation_id = ${job.operationId}::uuid AND state IN ('reserved', 'started')) AS attempts, recovery_deadline <= now() AS expired FROM operations WHERE workspace_id = ${scope.workspaceId}::uuid AND id = ${job.operationId}::uuid`,
  );
  const pending = result.rows[0] as {
    units: number;
    attempts: number;
    expired: boolean | null;
  };
  if (!pending.units && !pending.attempts) return true;
  if (!pending.expired) {
    await scope.execute(
      sql`UPDATE operations SET recovery_deadline = COALESCE(recovery_deadline, now() + interval '5 minutes') WHERE workspace_id = ${scope.workspaceId}::uuid AND id = ${job.operationId}::uuid`,
    );
    return false;
  }
  await scope.execute(
    sql`UPDATE operation_unit_attempts SET state = 'unknown' WHERE workspace_id = ${scope.workspaceId}::uuid AND operation_id = ${job.operationId}::uuid AND state IN ('reserved', 'started')`,
  );
  await scope.execute(
    sql`UPDATE operation_units SET outcome = 'unknown' WHERE workspace_id = ${scope.workspaceId}::uuid AND operation_id = ${job.operationId}::uuid AND outcome = 'pending'`,
  );
  return true;
}

export async function getOperation(
  scope: WorkspaceScope,
  operationId: string,
): Promise<Record<string, unknown> | undefined> {
  z.uuid().parse(operationId);
  const result = await scope.execute(
    sql`SELECT o.id, o.kind, o.state, o.total, o.succeeded, o.failed, o.created_at, o.updated_at,
      (SELECT count(*)::integer FROM operation_units u WHERE u.workspace_id = o.workspace_id AND u.operation_id = o.id AND u.outcome = 'unknown') AS unknown
      FROM operations o WHERE o.workspace_id = ${scope.workspaceId}::uuid AND o.id = ${operationId}::uuid`,
  );
  return result.rows[0];
}
