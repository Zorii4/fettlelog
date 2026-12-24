import "reflect-metadata";
import { Module } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { DocumentBuilder, SwaggerModule } from "@nestjs/swagger";
import { randomUUID } from "node:crypto";
import { parseEnv } from "./config/env.js";
import { ProblemFilter } from "./common/problem.filter.js";
import { createDatabase, DATABASE } from "./database/database.js";

@Module({})
class AppModule {
  static withDatabase(database: ReturnType<typeof createDatabase>) {
    return {
      module: AppModule,
      providers: [
        { provide: DATABASE, useValue: database.db },
        {
          provide: "DATABASE_SHUTDOWN",
          useValue: { onApplicationShutdown: () => database.close() },
        },
      ],
      exports: [DATABASE],
    };
  }
}

async function bootstrap(): Promise<void> {
  const env = parseEnv(process.env);
  const database = createDatabase(env.DATABASE_URL);
  try {
    await database.verifyRuntimeRole();
  } catch {
    await database.close();
    throw new Error("Database unavailable or runtime role is not permitted");
  }
  const app = await NestFactory.create(AppModule.withDatabase(database));
  app.enableShutdownHooks();
  app.use(
    (
      req: { requestId?: string },
      res: { setHeader(name: string, value: string): void },
      next: () => void,
    ) => {
      req.requestId = randomUUID();
      res.setHeader("x-request-id", req.requestId);
      next();
    },
  );
  app.setGlobalPrefix("api/v1");
  app.useGlobalFilters(new ProblemFilter());
  if (env.NODE_ENV !== "production") {
    const config = new DocumentBuilder()
      .setTitle("FettleLog API")
      .setVersion("1")
      .build();
    SwaggerModule.setup(
      "api/docs",
      app,
      SwaggerModule.createDocument(app, config),
    );
  }
  await app.listen(env.PORT, "127.0.0.1");
}

void bootstrap();
