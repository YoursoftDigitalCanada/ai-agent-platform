import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from "@nestjs/common";
import type { FastifyRequest } from "fastify";
import { PrismaService } from "../../database/prisma.service";
import type { JwtPayload } from "../../modules/auth/auth.types";
import { hashIntegrationKey, INTEGRATION_KEY_PREFIX } from "../../modules/integration-client/integration-key";

export interface IntegrationContext {
  clientId: string;
  organizationId: string;
}

export type IntegrationRequest = FastifyRequest & {
  user?: JwtPayload;
  integration?: IntegrationContext;
};

const LAST_USED_REFRESH_MS = 60_000;

/**
 * Authenticates a server-to-server integration key (`Authorization: Bearer zak_live_...`).
 * The organisation always comes from the key's own row, never from the request.
 */
@Injectable()
export class IntegrationKeyGuard implements CanActivate {
  constructor(private readonly prisma: PrismaService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<IntegrationRequest>();
    const rawHeader = request.headers.authorization;
    const header = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
    const key = header?.startsWith("Bearer ") ? header.slice(7).trim() : null;
    if (!key || !key.startsWith(INTEGRATION_KEY_PREFIX) || key.length > 200) {
      throw new UnauthorizedException("Missing or invalid integration key");
    }

    const client = await this.prisma.integrationClient.findUnique({
      where: { keyHash: hashIntegrationKey(key) },
      select: {
        id: true,
        organizationId: true,
        active: true,
        lastUsedAt: true,
        organization: { select: { status: true, deletedAt: true } },
      },
    });
    if (
      !client ||
      !client.active ||
      client.organization.deletedAt ||
      !["ACTIVE", "TRIAL_EXPIRED"].includes(client.organization.status)
    ) {
      throw new UnauthorizedException("Missing or invalid integration key");
    }

    request.integration = { clientId: client.id, organizationId: client.organizationId };
    // Same tenant context the JWT guard sets, so tenant-aware code works unchanged.
    request.user = {
      userId: `integration:${client.id}`,
      organizationId: client.organizationId,
      email: "integration@system.local",
      role: "MEMBER",
    };

    if (!client.lastUsedAt || Date.now() - client.lastUsedAt.getTime() > LAST_USED_REFRESH_MS) {
      void this.prisma.integrationClient
        .update({ where: { id: client.id }, data: { lastUsedAt: new Date() } })
        .catch(() => undefined);
    }
    return true;
  }
}
