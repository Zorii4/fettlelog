import { PgBoss } from "pg-boss";
import { OPERATION_QUEUE } from "./operations.js";

export const OPERATION_RETRY_LIMIT = 2;

export function createQueue(connectionString: string, migrate = false): PgBoss {
  const boss = new PgBoss({ connectionString, schema: "pgboss", migrate });
  boss.on("error", () => console.error("Queue error"));
  return boss;
}

// Run once with the migration role before starting any API or worker process.
export async function migrateQueue(connectionString: string): Promise<void> {
  const boss = createQueue(connectionString, true);
  try {
    await boss.start();
    await boss.createQueue(OPERATION_QUEUE, {
      retryLimit: OPERATION_RETRY_LIMIT,
      retryDelay: 2,
      retryBackoff: true,
      retryDelayMax: 30,
      expireInSeconds: 300,
      heartbeatSeconds: 30,
    });
  } finally {
    await boss.stop();
  }
}
