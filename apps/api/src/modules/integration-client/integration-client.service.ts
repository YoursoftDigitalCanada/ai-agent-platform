import { Injectable, NotFoundException } from "@nestjs/common";
import { PrismaService } from "../../database/prisma.service";
import { PortEncryptionService } from "../port-request/port-encryption.service";
import type { TenantContext } from "../tenant/tenant.service";
import type { CreateIntegrationClientDto, UpdateIntegrationClientDto } from "./dto/integration-client.dto";
import { generateIntegrationKey, generateWebhookSecret } from "./integration-key";
import { validateWebhookUrl } from "./webhook-url";

const publicSelect = {
  id: true,
  organizationId: true,
  name: true,
  keyPrefix: true,
  webhookUrl: true,
  webhookSecretEncrypted: true,
  active: true,
  lastUsedAt: true,
  revokedAt: true,
  createdAt: true,
  updatedAt: true,
} as const;

type ClientRow = {
  id: string;
  organizationId: string;
  name: string;
  keyPrefix: string;
  webhookUrl: string | null;
  webhookSecretEncrypted: string | null;
  active: boolean;
  lastUsedAt: Date | null;
  revokedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

@Injectable()
export class IntegrationClientService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly encryption: PortEncryptionService,
  ) {}

  /** The full key and the webhook secret are returned here and never again. */
  async create(context: TenantContext, input: CreateIntegrationClientDto) {
    const webhookUrl = input.webhookUrl ? validateWebhookUrl(input.webhookUrl) : null;
    const { key, keyPrefix, keyHash } = generateIntegrationKey();
    const webhookSecret = generateWebhookSecret();
    const client = await this.prisma.integrationClient.create({
      data: {
        organizationId: context.organizationId,
        name: input.name.trim(),
        keyPrefix,
        keyHash,
        webhookUrl,
        webhookSecretEncrypted: this.encryption.encrypt(webhookSecret),
        createdByUserId: context.userId,
      },
      select: publicSelect,
    });
    await this.audit(context, "integration_client.created", client.id, { name: client.name });
    return { ...present(client), key, webhookSecret };
  }

  async list(context: TenantContext) {
    const clients = await this.prisma.integrationClient.findMany({
      where: { organizationId: context.organizationId },
      orderBy: { createdAt: "desc" },
      select: publicSelect,
    });
    return clients.map(present);
  }

  async update(context: TenantContext, id: string, input: UpdateIntegrationClientDto) {
    await this.findOwned(context, id);
    const data: { name?: string; webhookUrl?: string | null } = {};
    if (input.name !== undefined) data.name = input.name.trim();
    if (input.webhookUrl !== undefined) {
      data.webhookUrl = input.webhookUrl === null || !input.webhookUrl.trim() ? null : validateWebhookUrl(input.webhookUrl);
    }
    const client = await this.prisma.integrationClient.update({
      where: { id },
      data,
      select: publicSelect,
    });
    await this.audit(context, "integration_client.updated", id, {
      changed: Object.keys(data),
    });
    return present(client);
  }

  async revoke(context: TenantContext, id: string) {
    const existing = await this.findOwned(context, id);
    if (!existing.active) return present(existing);
    const client = await this.prisma.integrationClient.update({
      where: { id },
      data: { active: false, revokedAt: new Date() },
      select: publicSelect,
    });
    // Deliveries still queued for this client are dropped.
    await this.prisma.webhookDelivery.updateMany({
      where: { integrationClientId: id, organizationId: context.organizationId, status: "PENDING" },
      data: { status: "FAILED", lastError: "The integration client was revoked.", nextAttemptAt: null },
    });
    await this.audit(context, "integration_client.revoked", id, { name: client.name });
    return present(client);
  }

  /** Issues a new webhook secret; the CRM must be updated with it. Shown once. */
  async rotateWebhookSecret(context: TenantContext, id: string) {
    await this.findOwned(context, id);
    const webhookSecret = generateWebhookSecret();
    const client = await this.prisma.integrationClient.update({
      where: { id },
      data: { webhookSecretEncrypted: this.encryption.encrypt(webhookSecret) },
      select: publicSelect,
    });
    await this.audit(context, "integration_client.webhook_secret_rotated", id, {});
    return { ...present(client), webhookSecret };
  }

  private async findOwned(context: TenantContext, id: string): Promise<ClientRow> {
    const client = await this.prisma.integrationClient.findFirst({
      where: { id, organizationId: context.organizationId },
      select: publicSelect,
    });
    if (!client) throw new NotFoundException("Integration client not found.");
    return client;
  }

  private audit(context: TenantContext, action: string, entityId: string, metadata: Record<string, string | string[]>) {
    return this.prisma.auditEvent.create({
      data: {
        organizationId: context.organizationId,
        actorUserId: context.userId,
        action,
        entityType: "IntegrationClient",
        entityId,
        metadata,
      },
    });
  }
}

function present(client: ClientRow) {
  const { webhookSecretEncrypted, ...rest } = client;
  return { ...rest, webhookSecretConfigured: Boolean(webhookSecretEncrypted) };
}
