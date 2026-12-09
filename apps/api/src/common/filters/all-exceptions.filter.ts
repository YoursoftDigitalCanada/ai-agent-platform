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

    const details = exception instanceof HttpException ? readDetails(exception.getResponse()) : undefined;

    response.status(status).send({
      ...(details ?? {}),
      ...(details ? { details } : {}),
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

const RESERVED = new Set(["statusCode", "code", "message", "path", "requestId", "timestamp", "details"]);

/** Only a `details` object (set deliberately by ProvisioningError) of plain values passes through; never anything else of the body. */
function readDetails(body: unknown): Record<string, unknown> | undefined {
  if (!body || typeof body !== "object") return undefined;
  const details = (body as { details?: unknown }).details;
  if (!details || typeof details !== "object" || Array.isArray(details)) return undefined;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(details)) {
    if (RESERVED.has(key)) continue;
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean" || value === null) out[key] = value;
    else if (Array.isArray(value) && value.every((item) => typeof item === "string")) out[key] = value;
  }
  return Object.keys(out).length ? out : undefined;
}
