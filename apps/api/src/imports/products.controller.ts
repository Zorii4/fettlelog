import {
  BadRequestException,
  ConflictException,
  Controller,
  Get,
  Inject,
  Param,
  Post,
  Req,
  UploadedFile,
  UseInterceptors,
} from "@nestjs/common";
import { FileInterceptor } from "@nestjs/platform-express";
import { z } from "zod";
import { sql } from "drizzle-orm";
import type { AuthRequest } from "../auth/auth.guard.js";
import { DATABASE, type createDatabase } from "../database/database.js";
import { createQueue } from "../operations/queue.js";
import { cleanup, confirm, preview } from "./products.js";

@Controller("imports/products")
export class ProductsImportController {
  constructor(
    @Inject(DATABASE)
    private readonly database: ReturnType<typeof createDatabase>,
  ) {}
  @Post("preview")
  @UseInterceptors(
    FileInterceptor("file", {
      limits: { fileSize: 25 * 1024 * 1024, files: 1, fields: 0 },
    }),
  )
  async preview(
    @Req() req: AuthRequest,
    @UploadedFile() file?: { buffer: Buffer; originalname: string },
  ) {
    if (!file) throw new BadRequestException("file_required");
    try {
      return await this.database.withWorkspace(
        req.auth!.workspaceId,
        async (scope) => {
          await cleanup(scope);
          return preview(scope, file.buffer, file.originalname);
        },
      );
    } catch (error) {
      if (
        error instanceof Error &&
        [
          "file_too_large",
          "invalid_encoding",
          "invalid_csv",
          "invalid_headers",
          "too_many_rows",
        ].includes(error.message)
      )
        throw new BadRequestException(error.message);
      throw error;
    }
  }
  @Post(":id/confirm")
  async confirm(@Req() req: AuthRequest, @Param("id") id: string) {
    if (!z.uuid().safeParse(id).success) throw new BadRequestException();
    const boss = createQueue(process.env.DATABASE_URL!);
    try {
      await boss.start();
      return await this.database.withWorkspace(req.auth!.workspaceId, (scope) =>
        confirm(scope, boss, id),
      );
    } catch (error) {
      if (
        error instanceof Error &&
        ["preview_unavailable", "stale_preview", "operation_busy"].includes(
          error.message,
        )
      )
        throw new ConflictException(error.message);
      throw error;
    } finally {
      await boss.stop();
    }
  }
  @Get()
  async history(@Req() req: AuthRequest) {
    return this.database.withWorkspace(req.auth!.workspaceId, async (scope) => {
      await cleanup(scope);
      const result = await scope.execute(
        sql`SELECT i.id,i.filename,CASE WHEN i.state='queued' AND o.state IN ('failed','cancelled') THEN 'failed' ELSE i.state END AS state,i.counts,i.errors,i.operation_id,i.created_at,i.expires_at FROM product_imports i LEFT JOIN operations o ON o.workspace_id=i.workspace_id AND o.id=i.operation_id WHERE i.workspace_id=${scope.workspaceId}::uuid AND i.kind='products' ORDER BY i.created_at DESC LIMIT 50`,
      );
      return result.rows;
    });
  }
  @Get(":id")
  async detail(@Req() req: AuthRequest, @Param("id") id: string) {
    if (!z.uuid().safeParse(id).success) throw new BadRequestException();
    return this.database.withWorkspace(req.auth!.workspaceId, async (scope) => {
      const result = await scope.execute(
        sql`SELECT i.id,i.filename,CASE WHEN i.state='queued' AND o.state IN ('failed','cancelled') THEN 'failed' ELSE i.state END AS state,i.counts,i.errors,i.operation_id,i.created_at,i.expires_at FROM product_imports i LEFT JOIN operations o ON o.workspace_id=i.workspace_id AND o.id=i.operation_id WHERE i.workspace_id=${scope.workspaceId}::uuid AND i.id=${id}::uuid AND i.kind='products'`,
      );
      return result.rows[0] ?? null;
    });
  }
}
