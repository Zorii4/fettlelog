import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { PgBoss, fromDrizzle } from "pg-boss";
import { Pool } from "pg";
import { expect, it } from "vitest";
import { withTestDatabase } from "../../../tests/helpers/test-database.js";

it("commits and rolls back a pg-boss job with the Drizzle transaction", async () => {
  await withTestDatabase(process.env, async (connectionString) => {
    const schema = `queue_spike_${randomUUID().replaceAll("-", "")}`;
    const pool = new Pool({ connectionString });
    const db = drizzle(pool);
    const boss = new PgBoss({ connectionString, schema });
    const errors: Error[] = [];
    boss.on("error", (error) => errors.push(error));
    try {
      await boss.start();
      await boss.createQueue("spike");
      await pool.query(
        `CREATE TABLE "${schema}".operations (id uuid PRIMARY KEY)`,
      );
      const rolledBack = randomUUID();
      await expect(
        db.transaction(async (tx) => {
          await tx.execute(
            sql`INSERT INTO ${sql.identifier(schema)}.operations VALUES (${rolledBack}::uuid)`,
          );
          await boss.send(
            "spike",
            { operationId: rolledBack },
            { db: fromDrizzle(tx, sql) },
          );
          throw new Error("rollback");
        }),
      ).rejects.toThrow("rollback");
      expect(
        (await pool.query(`SELECT id FROM "${schema}".operations`)).rows,
      ).toHaveLength(0);
      expect(await boss.findJobs("spike")).toHaveLength(0);
      const committed = randomUUID();
      await db.transaction(async (tx) => {
        await tx.execute(
          sql`INSERT INTO ${sql.identifier(schema)}.operations VALUES (${committed}::uuid)`,
        );
        await boss.send(
          "spike",
          { operationId: committed },
          { db: fromDrizzle(tx, sql) },
        );
      });
      expect(
        (await pool.query(`SELECT id FROM "${schema}".operations`)).rows,
      ).toHaveLength(1);
      expect(await boss.findJobs("spike")).toHaveLength(1);
      expect(errors).toEqual([]);
    } finally {
      await boss.stop();
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await pool.end();
    }
  });
});

it("recovers an unacknowledged job after the worker process is killed", async () => {
  await withTestDatabase(process.env, async (connectionString) => {
    const { spawn } = await import("node:child_process");
    const { once } = await import("node:events");
    const schema = `queue_crash_${randomUUID().replaceAll("-", "")}`;
    const pool = new Pool({ connectionString });
    const boss = new PgBoss({
      connectionString,
      schema,
      supervise: false,
      monitorIntervalSeconds: 1,
      superviseIntervalSeconds: 1,
    });
    const errors: Error[] = [];
    boss.on("error", (error) => errors.push(error));
    let child: ReturnType<typeof spawn> | undefined;
    try {
      await boss.start();
      await boss.createQueue("crash", { expireInSeconds: 2, retryLimit: 2 });
      await pool.query(`CREATE TABLE "${schema}".saved (id text PRIMARY KEY)`);
      await boss.send("crash", { id: "synthetic" });
      const script = `
        import { PgBoss } from 'pg-boss';
        import { Client } from 'pg';
        const boss = new PgBoss({connectionString: process.env.C105_URL, schema: process.env.C105_SCHEMA, migrate: false});
        boss.on('error', () => process.exit(1));
        await boss.start();
        await boss.work('crash', {pollingIntervalSeconds: 0.5}, async ([job]) => {
          const client = new Client({connectionString: process.env.C105_URL});
          await client.connect();
          await client.query('INSERT INTO "' + process.env.C105_SCHEMA + '".saved VALUES ($1)', [job.data.id]);
          await client.end();
          process.send('saved');
          await new Promise(() => {});
        });`;
      child = spawn(process.execPath, ["--input-type=module", "-e", script], {
        cwd: new URL("..", import.meta.url),
        env: { C105_URL: connectionString, C105_SCHEMA: schema },
        stdio: ["ignore", "ignore", "pipe", "ipc"],
      });
      const message = await Promise.race([
        once(child, "message"),
        new Promise<never>((_, reject) => {
          const timer = setTimeout(
            () => reject(new Error("worker did not save")),
            10000,
          );
          timer.unref();
        }),
        once(child, "exit").then(() => {
          throw new Error("worker exited before saving");
        }),
      ]);
      expect(message[0]).toBe("saved");
      const exited = once(child, "exit");
      child.kill("SIGKILL");
      await exited;
      child = undefined;
      const deadline = Date.now() + 10000;
      let retry: { id: string; data: { id: string } } | undefined;
      do {
        await boss.supervise("crash");
        [retry] = await boss.fetch<{ id: string }>("crash");
        if (retry) break;
        await new Promise((resolve) => setTimeout(resolve, 200));
      } while (Date.now() < deadline);
      expect(retry?.data.id).toBe("synthetic");
      expect(
        (await pool.query(`SELECT * FROM "${schema}".saved`)).rows,
      ).toHaveLength(1);
      await boss.complete("crash", retry!.id);
      expect((await boss.findJobs("crash"))[0]?.state).toBe("completed");
      expect(errors).toEqual([]);
    } finally {
      if (child) child.kill("SIGKILL");
      await boss.stop();
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await pool.end();
    }
  });
}, 30000);
