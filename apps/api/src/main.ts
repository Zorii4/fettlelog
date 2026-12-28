import "reflect-metadata";
import { Module } from "@nestjs/common";
import { APP_GUARD, NestFactory } from "@nestjs/core";
import { DocumentBuilder, SwaggerModule } from "@nestjs/swagger";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { isIP } from "node:net";
import helmet from "helmet";
import { ThrottlerGuard, ThrottlerModule } from "@nestjs/throttler";
import { ReviewsController } from "./reviews/reviews.controller.js";
import { ReviewsImportController } from "./imports/reviews.controller.js";
import { CatalogController } from "./catalog/catalog.controller.js";
import { ProductsImportController } from "./imports/products.controller.js";
import { AuthController } from "./auth/auth.controller.js";
import { AuthService } from "./auth/auth.service.js";
import { AuthGuard } from "./auth/auth.guard.js";
import { SecretStore } from "./security/secret-store.js";
import { keyVersion, readMasterKey } from "./security/master-key.js";
import { parseEnv } from "./config/env.js";
import { ProblemFilter } from "./common/problem.filter.js";
import { createDatabase, DATABASE } from "./database/database.js";

@Module({})
export class AppModule {
  static withDatabase(
    database: ReturnType<typeof createDatabase>,
    secrets: SecretStore,
  ) {
    return {
      module: AppModule,
      imports: [ThrottlerModule.forRoot([{ ttl: 60000, limit: 120 }])],
      controllers: [
        AuthController,
        ProductsImportController,
        CatalogController,
        ReviewsImportController,
        ReviewsController,
      ],
      providers: [
        AuthService,
        { provide: SecretStore, useValue: secrets },
        { provide: APP_GUARD, useClass: ThrottlerGuard },
        { provide: APP_GUARD, useClass: AuthGuard },
        { provide: DATABASE, useValue: database },
        {
          provide: "DATABASE_SHUTDOWN",
          useValue: { onApplicationShutdown: () => database.close() },
        },
      ],
      exports: [DATABASE, SecretStore],
    };
  }
}

export async function bootstrap() {
  const env = parseEnv(process.env);
  if (env.APP_MODE !== "self-hosted") throw new Error("Unsupported APP_MODE");
  const origin = process.env.APP_ORIGIN;
  if (
    !origin ||
    !URL.canParse(origin) ||
    new URL(origin).origin !== origin ||
    !["http:", "https:"].includes(new URL(origin).protocol) ||
    (env.NODE_ENV === "production" && !origin.startsWith("https://"))
  )
    throw new Error("Invalid APP_ORIGIN");
  if (!process.env.MASTER_KEY_FILE)
    throw new Error("MASTER_KEY_FILE is required");
  const masterKey = await readMasterKey(process.env.MASTER_KEY_FILE);
  const version = keyVersion(process.env.MASTER_KEY_VERSION);
  const database = createDatabase(env.DATABASE_URL);
  try {
    await database.verifyRuntimeRole();
  } catch {
    await database.close();
    throw new Error("Database unavailable or runtime role is not permitted");
  }
  const app = await NestFactory.create(
    AppModule.withDatabase(database, new SecretStore(masterKey, version)),
  );
  if (process.env.TRUST_PROXY_IP) {
    if (!isIP(process.env.TRUST_PROXY_IP))
      throw new Error("Invalid TRUST_PROXY_IP");
    app
      .getHttpAdapter()
      .getInstance()
      .set("trust proxy", process.env.TRUST_PROXY_IP);
  }
  app.enableShutdownHooks();
  app.use(helmet());
  app.use(
    (
      req: { requestId?: string },
      res: { setHeader(name: string, value: string): void },
      next: () => void,
    ) => {
      req.requestId = randomUUID();
      res.setHeader("x-request-id", req.requestId);
      res.setHeader("cache-control", "no-store");
      next();
    },
  );
  app.setGlobalPrefix("api/v1");
  app.useGlobalFilters(new ProblemFilter());
  if (env.NODE_ENV !== "production") {
    const config = new DocumentBuilder()
      .setTitle("FettleLog API")
      .setVersion("1")
      .addCookieAuth(
        "fettle_session",
        { type: "apiKey", in: "cookie" },
        "session",
      )
      .build();
    SwaggerModule.setup(
      "api/docs",
      app,
      SwaggerModule.createDocument(app, config),
    );
  }
  await app.listen(env.PORT, env.API_HOST);
  return app;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) void bootstrap();
