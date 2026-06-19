import { Inject, Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import type { Prisma } from "../../../generated/prisma";
import { MessageRepository } from "./repositories/message.repository";
import { SMS_PROVIDER, type SMSProvider } from "./sms-provider";

@Injectable()
export class MessageDeliveryService {
  constructor(
    private readonly messages: MessageRepository,
    private readonly config: ConfigService,
    @Inject(SMS_PROVIDER) private readonly provider: SMSProvider,
  ) {}

  async deliver(organizationId: string, messageId: string, retryAttempt = 0) {
    const message = await this.messages.findScoped(organizationId, messageId);
    if (!message) throw new Error("SMS message was not found for this tenant.");
    if (["SENT", "DELIVERED", "READ"].includes(message.status)) return message;
    const configuredNumber = await this.messages.sendingNumber(organizationId);
    const from = configuredNumber?.phoneNumber || this.config.get<string>("twilio.phoneNumber");
    if (!from) throw new Error("No active SMS-capable sender is configured.");

    await this.messages.markSending(organizationId, messageId);
    if (retryAttempt > 0) {
      await this.audit(organizationId, "sms.retried", messageId, { retryAttempt });
    }
    try {
      const result = await this.provider.send({
        to: message.phone,
        from,
        body: message.body,
        statusCallbackUrl: `${this.webhookBaseUrl}/api/v1/webhooks/twilio/sms/status`,
      });
      const sent = await this.messages.markSent(
        organizationId,
        messageId,
        result.providerMessageId,
      );
      await this.audit(organizationId, "sms.sent", messageId, {
        provider: result.provider,
        providerMessageId: result.providerMessageId,
      });
      return sent;
    } catch (error) {
      const reason = error instanceof Error ? error.message : "SMS provider failed.";
      await this.messages.markFailed(organizationId, messageId, reason);
      await this.audit(organizationId, "sms.failed", messageId, { retryAttempt, reason });
      throw error;
    }
  }

  private audit(
    organizationId: string,
    action: string,
    entityId: string,
    metadata?: Prisma.InputJsonValue,
  ) {
    return this.messages.audit({ organizationId, action, entityId, metadata });
  }

  private get webhookBaseUrl() {
    return this.config.getOrThrow<string>("voice.webhookBaseUrl").replace(/\/$/, "");
  }
}
