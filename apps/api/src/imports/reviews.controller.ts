import {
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
import type { AuthRequest } from "../auth/auth.guard.js";
import { DATABASE, type createDatabase } from "../database/database.js";
import {
  confirmHttp,
  historyHttp,
  previewHttp,
  uploadOptions,
} from "./http.js";
import { confirmReviews, previewReviews } from "./reviews.js";
@Controller("imports/reviews")
export class ReviewsImportController {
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
    return previewHttp(this.database, req, file, previewReviews);
  }
  @Post(":id/confirm")
  confirm(@Req() req: AuthRequest, @Param("id") id: string) {
    return confirmHttp(this.database, req, id, confirmReviews);
  }
  @Get()
  history(@Req() req: AuthRequest) {
    return historyHttp(this.database, req, "reviews");
  }
}
