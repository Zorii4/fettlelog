import {
  BadRequestException,
  Controller,
  Get,
  Inject,
  Param,
  Query,
  Req,
} from "@nestjs/common";
import { sql } from "drizzle-orm";
import { z } from "zod";
import type { AuthRequest } from "../auth/auth.guard.js";
import { DATABASE, type createDatabase } from "../database/database.js";

const querySchema = z.strictObject({
  search: z.string().max(500).default(""),
  timezone: z
    .string()
    .max(100)
    .default("UTC")
    .refine((value) => {
      try {
        new Intl.DateTimeFormat("en", { timeZone: value });
        return true;
      } catch {
        return false;
      }
    }),
  product: z.uuid().optional(),
  productExternal: z.string().max(1024).optional(),
  category: z.string().max(10000).optional(),
  rating: z.enum(["1", "2", "3", "4", "5"]).optional(),
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
  text: z.enum(["all", "yes", "no"]).default("all"),
  status: z.enum(["all", "pending", "no_text"]).default("all"),
  archive: z.enum(["active", "all", "archived"]).default("active"),
  page: z.coerce.number().int().min(1).max(100000).default(1),
  pageSize: z
    .enum(["25", "50", "100"])
    .default("25")
    .transform((v) => Number(v)),
});
@Controller("reviews")
export class ReviewsController {
  constructor(
    @Inject(DATABASE)
    private readonly database: ReturnType<typeof createDatabase>,
  ) {}
  @Get()
  async list(@Req() req: AuthRequest, @Query() input: unknown) {
    const parsed = querySchema.safeParse(input);
    if (!parsed.success) throw new BadRequestException();
    const q = parsed.data;
    if (q.from && q.to && q.from > q.to) throw new BadRequestException();
    return this.database.withWorkspace(req.auth!.workspaceId, async (scope) => {
      const hasText = sql`review_has_text(v.body,v.pros,v.cons)`;
      // A date-only publication has no time of day; place it after timed
      // publications on the same local day, then use the stable review ID.
      const publicationDay = sql`(CASE WHEN v.publication_kind='date' THEN v.publication_date ELSE (v.published_at AT TIME ZONE ${q.timezone})::date END)`;
      const publicationTime = sql`(CASE WHEN v.publication_kind='date' THEN NULL ELSE v.published_at END)`;
      const join = sql`FROM reviews r JOIN review_revisions v ON v.workspace_id=r.workspace_id AND v.review_id=r.id AND v.revision=r.current_revision JOIN products p ON p.workspace_id=r.workspace_id AND p.id=r.product_id`;
      const where = sql`r.workspace_id=${scope.workspaceId}::uuid AND (${q.archive}='all' OR (${q.archive}='active' AND p.archived_at IS NULL) OR (${q.archive}='archived' AND p.archived_at IS NOT NULL)) AND (${q.search}='' OR strpos(lower(p.name),lower(${q.search}))>0 OR strpos(lower(v.body),lower(${q.search}))>0 OR strpos(lower(v.pros),lower(${q.search}))>0 OR strpos(lower(v.cons),lower(${q.search}))>0) AND (${q.product ?? null}::uuid IS NULL OR p.id=${q.product ?? null}::uuid) AND (${q.productExternal ?? ""}='' OR EXISTS (SELECT 1 FROM product_listings l WHERE l.workspace_id=r.workspace_id AND l.product_id=r.product_id AND l.external_id=${q.productExternal ?? ""})) AND (${q.category === undefined} OR p.category=${q.category ?? ""}) AND (${q.rating ?? null}::integer IS NULL OR v.rating=${q.rating ?? null}::integer) AND (${q.from ?? null}::date IS NULL OR ${publicationDay}>=${q.from ?? null}::date) AND (${q.to ?? null}::date IS NULL OR ${publicationDay}<=${q.to ?? null}::date) AND (${q.text}='all' OR (${q.text}='yes' AND ${hasText}) OR (${q.text}='no' AND NOT ${hasText})) AND (${q.status}='all' OR (${q.status}='pending' AND ${hasText}) OR (${q.status}='no_text' AND NOT ${hasText}))`;
      const result = await scope.execute(
        sql`SELECT r.id,r.external_id,r.product_id,r.current_revision,p.name AS product_name,p.category,p.archived_at,v.published_at,v.publication_kind,v.publication_date::text AS publication_date,v.rating,v.body,v.pros,v.cons,CASE WHEN ${hasText} THEN 'pending' ELSE 'no_text' END AS analysis_status ${join} WHERE ${where} ORDER BY ${publicationDay} DESC,${publicationTime} DESC NULLS LAST,r.id ASC LIMIT ${q.pageSize} OFFSET ${(q.page - 1) * q.pageSize}`,
      );
      const total = await scope.execute(
        sql`SELECT count(*)::integer AS count ${join} WHERE ${where}`,
      );
      return {
        items: result.rows,
        total: (total.rows[0] as { count: number }).count,
      };
    });
  }
  @Get(":id")
  async detail(@Req() req: AuthRequest, @Param("id") id: string) {
    if (!z.uuid().safeParse(id).success) throw new BadRequestException();
    return this.database.withWorkspace(req.auth!.workspaceId, async (scope) => {
      const result = await scope.execute(
        sql`SELECT r.id,r.external_id,r.product_id,r.current_revision,p.name AS product_name,p.category,p.archived_at,v.published_at,v.publication_kind,v.publication_date::text AS publication_date,v.rating,v.body,v.pros,v.cons,CASE WHEN review_has_text(v.body,v.pros,v.cons) THEN 'pending' ELSE 'no_text' END AS analysis_status FROM reviews r JOIN review_revisions v ON v.workspace_id=r.workspace_id AND v.review_id=r.id AND v.revision=r.current_revision JOIN products p ON p.workspace_id=r.workspace_id AND p.id=r.product_id WHERE r.workspace_id=${scope.workspaceId}::uuid AND r.id=${id}::uuid`,
      );
      return result.rows[0] ?? null;
    });
  }
}
