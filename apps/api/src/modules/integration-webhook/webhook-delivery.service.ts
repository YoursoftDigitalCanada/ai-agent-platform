import { Injectable, Logger, OnModuleInit } from "@nestjs/common";
import { PrismaService } from "../../database/prisma.service";
import { PortEncryptionService } from "../port-request/port-encryption.service";
import { validateWebhookUrl } from "../integration-client/webhook-url";
import { nextRetryDelayMs, signWebhook } from "./webhook-signature";
import { WebhookQueueService } from "./webhook-queue.service";

const REQUEST_TIMEOUT_MS = 10_000;
const RECOVERY_BATCH = 200;

@Injectable()
export class WebhookDeliveryService implements OnModuleInit {
  private readonly logger = new Logger(WebhookDeliveryService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly queue: WebhookQueueService,
    private readonly encryption: PortEncryptionService,
  ) {}

  onModuleInit() {
    this.queue.setProcessor((deliveryId) => this.deliver(deliveryId));
    // After a restart, make sure overdue pending deliveries are queued again (job ids make this idempotent).
    void this.recoverPending().catch(() => undefined);
  }

  async recoverPending() {
    const pending = await this.prisma.webhookDelivery.findMany({
      where: { status: "PENDING" },
      orderBy: { createdAt: "asc" },
      take: RECOVERY_BATCH,
      select: { id: true, attempts: true, nextAttemptAt: true },
    });
    for (const delivery of pending) {
      const delay = delivery.nextAttemptAt ? delivery.nextAttemptAt.getTime() - Date.now() : 0;
      await this.queue.enqueue(delivery.id, delivery.attempts + 1, delay);
    }
  }

  /** One delivery attempt. Never throws for an HTTP failure: it schedules the retry instead. */
  async deliver(deliveryId: string) {
    const delivery = await this.prisma.webhookDelivery.findUnique({ where: { id: deliveryId } });
    if (!delivery || delivery.status !== "PENDING") return;

    const client = await this.prisma.integrationClient.findFirst({
      where: { id: delivery.integrationClientId, organizationId: delivery.organizationId },
      select: { webhookUrl: true, webhookSecretEncrypted: true },
    });

    let statusCode: number | null = null;
    let error: string | null = null;
    if (!client?.webhookUrl || !client.webhookSecretEncrypted) {
      error = "No webhook URL or secret is configured.";
    } else {
      try {
        const url = validateWebhookUrl(client.webhookUrl);
        const secret = this.encryption.decrypt(client.webhookSecretEncrypted);
        const rawBody = JSON.stringify(delivery.payload);
        const response = await fetch(url, {
          method: "POST",
          redirect: "manual",
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          headers: {
            "content-type": "application/json",
            "user-agent": "zodo-ai-agent-platform-webhooks/1",
            "x-agent-event-id": delivery.eventId,
            "x-agent-signature": signWebhook(secret, rawBody, Math.floor(Date.now() / 1000)),
          },
          body: rawBody,
        });
        statusCode = response.status;
        try {
          await response.body?.cancel();
        } catch {
          // The body is not needed.
        }
        if (response.status < 200 || response.status >= 300) error = `Receiver answered HTTP ${response.status}.`;
      } catch (failure) {
        // Names only: never the URL, secret or payload.
        error = failure instanceof Error ? `Request failed (${failure.name}).` : "Request failed.";
      }
    }

    const attempts = delivery.attempts + 1;
    if (!error) {
      await this.prisma.webhookDelivery.update({
        where: { id: delivery.id },
        data: {
          status: "DELIVERED",
          attempts,
          lastStatusCode: statusCode,
          lastError: null,
          nextAttemptAt: null,
          deliveredAt: new Date(),
        },
      });
      return;
    }

    const delay = nextRetryDelayMs(attempts);
    await this.prisma.webhookDelivery.update({
      where: { id: delivery.id },
      data: {
        attempts,
        lastStatusCode: statusCode,
        lastError: error.slice(0, 500),
        status: delay === null ? "FAILED" : "PENDING",
        nextAttemptAt: delay === null ? null : new Date(Date.now() + delay),
      },
    });
    this.logger.warn(
      `Webhook ${delivery.type} delivery ${delivery.id} attempt ${attempts} failed${delay === null ? "; giving up" : ""}`,
    );
    if (delay !== null) await this.queue.enqueue(delivery.id, attempts + 1, delay);
  }
}
