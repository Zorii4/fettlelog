import "reflect-metadata";
import { Module } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { parseEnv } from "./config/env.js";
import { createDatabase } from "./database/database.js";
import { createQueue } from "./operations/queue.js";
import {
  reconcileFailedJobs,
  startOperationWorker,
} from "./operations/worker.js";

async function bootstrap() {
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
    await startOperationWorker(boss, database, {});
    let reconciliation: Promise<void> | undefined;
    timer = setInterval(() => {
      if (reconciliation) return;
      reconciliation = reconcileFailedJobs(boss, database)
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
  } catch (error) {
    clearInterval(timer);
    if (started) await boss.stop();
    await database.close();
    throw error;
  }
}
void bootstrap();
