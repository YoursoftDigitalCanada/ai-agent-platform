import { ArgumentsHost, Catch, ExceptionFilter, HttpException, HttpStatus } from "@nestjs/common";
import type { FastifyReply, FastifyRequest } from "fastify";

@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<FastifyReply>();
    const request = ctx.getRequest<FastifyRequest & { requestId?: string }>();
    const status =
      exception instanceof HttpException ? exception.getStatus() : HttpStatus.INTERNAL_SERVER_ERROR;

    const code = exception instanceof HttpException ? readCode(exception.getResponse()) : undefined;

    response.status(status).send({
      statusCode: status,
      ...(code ? { code } : {}),
      message: exception instanceof Error ? exception.message : "Internal server error",
      path: request.url?.split("?")[0],
      requestId: request.requestId,
      timestamp: new Date().toISOString(),
    });
  }
}

function readCode(body: unknown): string | undefined {
  if (!body || typeof body !== "object") return undefined;
  const code = (body as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}
