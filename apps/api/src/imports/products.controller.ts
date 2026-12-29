import {
  BadRequestException,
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
import {
  confirmHttp,
  historyHttp,
  importCountsColumns,
  previewHttp,
  uploadOptions,
} from "./http.js";
import { confirm, preview } from "./products.js";

@Controller("imports/products")
export class ProductsImportController {
  constructor(
    @Inject(DATABASE)
    private readonly database: ReturnType<typeof createDatabase>,
  ) {}
  @Post("preview")
  @UseInterceptors(FileInterceptor("file", uploadOptions))
  preview(
    @Req() req: AuthRequest,
    @UploadedFile() file?: { buffer: Buffer; originalname: string },
  ) {
    return previewHttp(this.database, req, file, preview);
  }
  @Post(":id/confirm")
  confirm(@Req() req: AuthRequest, @Param("id") id: string) {
    return confirmHttp(this.database, req, id, confirm);
  }
  @Get()
  history(@Req() req: AuthRequest) {
    return historyHttp(this.database, req, "products");
  }
  @Get(":id")
  async detail(@Req() req: AuthRequest, @Param("id") id: string) {
    if (!z.uuid().safeParse(id).success) throw new BadRequestException();
    return this.database.withWorkspace(req.auth!.workspaceId, async (scope) => {
      const result = await scope.execute(
        sql`SELECT i.id,i.filename,CASE WHEN i.state='queued' AND o.state IN ('failed','cancelled') THEN 'failed' ELSE i.state END AS state,${importCountsColumns},i.errors,i.operation_id,i.created_at,i.expires_at FROM product_imports i LEFT JOIN operations o ON o.workspace_id=i.workspace_id AND o.id=i.operation_id WHERE i.workspace_id=${scope.workspaceId}::uuid AND i.id=${id}::uuid AND i.kind='products'`,
      );
      return result.rows[0] ?? null;
    });
  }
}
