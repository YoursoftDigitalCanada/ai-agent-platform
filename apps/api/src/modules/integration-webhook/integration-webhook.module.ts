import { Module } from "@nestjs/common";
import { IntegrationClientModule } from "../integration-client/integration-client.module";
import { CrmCallBodyService } from "./crm-call-body.service";
import { IntegrationEventService } from "./integration-event.service";
import { WebhookDeliveryService } from "./webhook-delivery.service";
import { WebhookQueueService } from "./webhook-queue.service";

@Module({
  imports: [IntegrationClientModule],
  providers: [CrmCallBodyService, WebhookQueueService, WebhookDeliveryService, IntegrationEventService],
  exports: [IntegrationEventService, CrmCallBodyService],
})
export class IntegrationWebhookModule {}
