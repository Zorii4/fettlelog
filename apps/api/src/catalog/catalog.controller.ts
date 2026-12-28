import {
  BadRequestException,
  Controller,
  Get,
  Inject,
  NotFoundException,
  Param,
  Post,
  Query,
  Req,
} from "@nestjs/common";
import { z } from "zod";
import type { AuthRequest } from "../auth/auth.guard.js";
import { DATABASE, type createDatabase } from "../database/database.js";
import { findProduct, listProducts, setArchived } from "./catalog.js";

const listSchema = z.strictObject({
  search: z.string().max(500).default(""),
  category: z.string().max(10000).optional(),
  archive: z.enum(["active", "archived", "all"]).default("active"),
  sort: z
    .enum([
      "priority",
      "name",
      "name_desc",
      "rating",
      "rating_desc",
      "reviews",
      "reviews_desc",
    ])
    .default("priority"),
  page: z.coerce.number().int().min(1).max(100000).default(1),
  pageSize: z
    .enum(["25", "50", "100"])
    .default("25")
    .transform((s) => Number(s) as 25 | 50 | 100),
});

@Controller("products")
export class CatalogController {
  constructor(
    @Inject(DATABASE)
    private readonly database: ReturnType<typeof createDatabase>,
  ) {}

  @Get()
  async list(@Req() req: AuthRequest, @Query() query: unknown) {
    const parsed = listSchema.safeParse(query);
    if (!parsed.success) throw new BadRequestException();
    return this.database.withWorkspace(req.auth!.workspaceId, (scope) =>
      listProducts(scope, parsed.data),
    );
  }

  @Get(":id")
  async detail(@Req() req: AuthRequest, @Param("id") id: string) {
    if (!z.uuid().safeParse(id).success) throw new NotFoundException();
    const result = await this.database.withWorkspace(
      req.auth!.workspaceId,
      (scope) => findProduct(scope, id),
    );
    if (!result) throw new NotFoundException();
    return result;
  }

  @Post(":id/archive")
  async archive(@Req() req: AuthRequest, @Param("id") id: string) {
    return this.updateArchive(req, id, true);
  }

  @Post(":id/restore")
  async restore(@Req() req: AuthRequest, @Param("id") id: string) {
    return this.updateArchive(req, id, false);
  }

  private async updateArchive(req: AuthRequest, id: string, archived: boolean) {
    if (!z.uuid().safeParse(id).success) throw new NotFoundException();
    const updated = await this.database.withWorkspace(
      req.auth!.workspaceId,
      (scope) => setArchived(scope, id, archived),
    );
    if (!updated) throw new NotFoundException();
    return { id, archived };
  }
}
