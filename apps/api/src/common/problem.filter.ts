import {
  type ArgumentsHost,
  Catch,
  HttpException,
  type ExceptionFilter,
} from "@nestjs/common";
import { STATUS_CODES } from "node:http";
import { randomUUID } from "node:crypto";

@Catch()
export class ProblemFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost): void {
    const context = host.switchToHttp();
    const request = context.getRequest<{ requestId?: string }>();
    const response = context.getResponse<{
      status(code: number): {
        type(value: string): { json(body: unknown): void };
      };
    }>();
    const status =
      exception instanceof HttpException ? exception.getStatus() : 500;
    const safeStatus = status >= 400 && status <= 599 ? status : 500;
    const title = STATUS_CODES[safeStatus] ?? "Error";
    response
      .status(safeStatus)
      .type("application/problem+json")
      .json({
        type: "about:blank",
        title,
        status: safeStatus,
        code: `HTTP_${safeStatus}`,
        requestId: request.requestId ?? randomUUID(),
      });
  }
}
