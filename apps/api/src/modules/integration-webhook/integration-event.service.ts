import { Injectable, Logger } from "@nestjs/common";
import { createHash } from "node:crypto";
import type { Prisma } from "../../../generated/prisma";
import { PrismaService } from "../../database/prisma.service";
import { CrmCallBodyService } from "./crm-call-body.service";
import { WebhookQueueService } from "./webhook-queue.service";

export type CrmEventType = "call.finished" | "call.summarized" | "call.follow_up_needed";

/** Creates webhook deliveries for calls placed through the CRM integration. Other calls send nothing. */
@Injectable()
export class IntegrationEventService {
  private readonly logger = new Logger(IntegrationEventService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly bodies: CrmCallBodyService,
    private readonly queue: WebhookQueueService,
  ) {}

  /** The call reached a terminal status. Deterministic id per status, so repeated provider callbacks send one event. */
  emitFinished(organizationId: string, outboundCallId: string, status: string) {
    return this.emit(organizationId, { outboundCallId }, "call.finished", `finished:${outboundCallId}:${status}`);
  }

  /** The summary was saved (or regenerated). One event per generated summary. */
  emitSummarized(organizationId: string, callId: string, generatedAt: Date) {
    return this.emit(organizationId, { callId }, "call.summarized", `summarized:${callId}:${generatedAt.getTime()}`);
  }

  /**
   * A CRM tool could not be answered during the live call (slow, down or an unusable answer): the CRM must follow the
   * lead up itself. One event per call and tool.
   */
  emitFollowUp(organizationId: string, outboundCallId: string, tool: string, reason: "TIMEOUT" | "ERROR" | "BAD_ANSWER" | "RATE_LIMITED") {
    return this.emit(organizationId, { outboundCallId }, "call.follow_up_needed", `followup:${outboundCallId}:${tool}`, {
      followUp: { tool, reason },
    });
  }

  private async emit(
    organizationId: string,
    where: { outboundCallId?: string; callId?: string },
    type: CrmEventType,
    idSeed: string,
    extra: Record<string, unknown> = {},
  ) {
    try {
      const outbound = await this.prisma.outboundCall.findFirst({
        where: {
          organizationId,
          integrationClientId: { not: null },
          ...(where.outboundCallId ? { id: where.outboundCallId } : { callId: where.callId }),
        },
        select: { id: true, integrationClientId: true, metadata: true },
      });
      if (!outbound?.integrationClientId || !hasCrmMetadata(outbound.metadata)) return null;

      const client = await this.prisma.integrationClient.findFirst({
        where: { id: outbound.integrationClientId, organizationId },
        select: { webhookUrl: true, webhookSecretEncrypted: true, active: true },
      });
      // A revoked client gets nothing new.
      if (!client || client.active === false || !client.webhookUrl || !client.webhookSecretEncrypted) return null;

      const body = await this.bodies.build(organizationId, outbound.id);
      if (!body) return null;
      const eventId = `evt_${createHash("sha256").update(idSeed).digest("hex").slice(0, 32)}`;
      const payload = { id: eventId, type, ...body, ...extra } as unknown as Prisma.InputJsonObject;

      let delivery;
      try {
        delivery = await this.prisma.webhookDelivery.create({
          data: {
            organizationId,
            integrationClientId: outbound.integrationClientId,
            eventId,
            type,
            callId: outbound.id,
            payload,
            nextAttemptAt: new Date(),
          },
          select: { id: true },
        });
      } catch (error) {
        if ((error as { code?: string }).code === "P2002") return null; // already emitted
        throw error;
      }
      await this.queue.enqueue(delivery.id, 1, 0);
      return { eventId, deliveryId: delivery.id };
    } catch (error) {
      // A webhook problem must never break call handling.
      this.logger.warn(`Could not create ${type} webhook: ${error instanceof Error ? error.name : "error"}`);
      return null;
    }
  }

  /** The id and type of the newest event for a call, shown on GET /calls/:id. */
  async latestEvent(organizationId: string, outboundCallId: string) {
    return this.prisma.webhookDelivery.findFirst({
      // Follow-up requests are not call results: GET /calls/:id keeps showing finished/summarized events only.
      where: { organizationId, callId: outboundCallId, type: { in: ["call.finished", "call.summarized"] } },
      orderBy: { createdAt: "desc" },
      select: { eventId: true, type: true },
    });
  }
}

function hasCrmMetadata(metadata: unknown) {
  return Boolean(
    metadata &&
      typeof metadata === "object" &&
      !Array.isArray(metadata) &&
      (metadata as Record<string, unknown>).crm,
  );
}
