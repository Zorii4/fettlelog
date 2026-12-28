import "reflect-metadata";
import { applyReviewImport } from "./imports/reviews.js";
import { applyImport } from "./imports/products.js";
import { Module } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { fileURLToPath } from "node:url";
import { parseEnv } from "./config/env.js";
import { createDatabase } from "./database/database.js";
import { createQueue } from "./operations/queue.js";
import {
  reconcileFailedJobs,
  startOperationWorker,
} from "./operations/worker.js";

export async function bootstrap() {
  const env = parseEnv(process.env);
  if (env.APP_MODE !== "self-hosted") throw new Error("Unsupported APP_MODE");
  const database = createDatabase(env.DATABASE_URL);
  const boss = createQueue(env.DATABASE_URL);
  let started = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  try {
    await database.verifyRuntimeRole();
    await boss.start();
    started = true;
    await reconcileFailedJobs(boss, database);
    await database.cleanupProductImportStaging();
    await startOperationWorker(boss, database, {
      "review-import": async (job) =>
        database.withWorkspace(job.workspaceId, (scope) =>
          applyReviewImport(scope, job),
        ),
      "product-import": async (job) =>
        database.withWorkspace(job.workspaceId, (scope) =>
          applyImport(scope, job),
        ),
    });
    let reconciliation: Promise<void> | undefined;
    timer = setInterval(() => {
      if (reconciliation) return;
      reconciliation = reconcileFailedJobs(boss, database)
        .then(() => database.cleanupProductImportStaging())
        .catch(() => {
          console.error("Queue reconciliation failed");
        })
        .finally(() => {
          reconciliation = undefined;
        });
    }, 30000);
    @Module({
      providers: [
        {
          provide: "WORKER_SHUTDOWN",
          useValue: {
            async onApplicationShutdown() {
              clearInterval(timer);
              await reconciliation;
              await boss.stop();
              await database.close();
            },
          },
        },
      ],
    })
    class RuntimeWorkerModule {}
    const app = await NestFactory.createApplicationContext(RuntimeWorkerModule);
    app.enableShutdownHooks();
    return app;
  } catch (error) {
    clearInterval(timer);
    if (started) await boss.stop();
    await database.close();
    throw error;
  }
}
if (process.argv[1] === fileURLToPath(import.meta.url)) void bootstrap();
