import { CanActivate, ExecutionContext, Injectable, NotFoundException } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { createHash, timingSafeEqual } from "node:crypto";
import type { FastifyRequest } from "fastify";
import { ProvisioningError } from "../../modules/integration-provisioning/provisioning-errors";
import { ProvisioningRateLimitService } from "../../modules/integration-provisioning/provisioning-rate-limit.service";

export const MIN_PROVISIONING_SECRET_LENGTH = 32;

/**
 * Server-to-server guard for the CRM provisioning routes (`Authorization: Bearer <CRM_PROVISIONING_SECRET>`).
 * The feature is off by default: while the variable is unset or shorter than 32 characters every route
 * answers 404 as if it did not exist. The secret is compared in constant time and is never logged.
 */
@Injectable()
export class CrmProvisioningGuard implements CanActivate {
  constructor(
    private readonly config: ConfigService,
    private readonly limiter: ProvisioningRateLimitService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const secret = (this.config.get<string>("CRM_PROVISIONING_SECRET") ?? "").trim();
    if (secret.length < MIN_PROVISIONING_SECRET_LENGTH) throw new NotFoundException();

    const request = context.switchToHttp().getRequest<FastifyRequest>();
    await this.limiter.assertAllowed(request.ip);

    const rawHeader = request.headers.authorization;
    const header = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
    const presented = header?.startsWith("Bearer ") ? header.slice(7).trim() : "";
    if (!presented || presented.length > 512 || !secretsMatch(presented, secret)) {
      // Wrong-secret attempts are throttled globally on their own counter; a correct caller never reaches it.
      await this.limiter.recordFailure();
      throw new ProvisioningError("UNAUTHORIZED", "Missing or invalid provisioning secret.");
    }
    return true;
  }
}

/** Hashing first gives both sides the same length, so the comparison never leaks the secret's length. */
export function secretsMatch(presented: string, expected: string): boolean {
  const a = createHash("sha256").update(presented).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}
