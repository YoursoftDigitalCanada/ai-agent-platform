import { Module } from "@nestjs/common";
import { BillingModule } from "../billing/billing.module";
import { CustomerModule } from "../customer/customer.module";
import { DoNotCallModule } from "../do-not-call/do-not-call.module";
import { IntegrationClientModule } from "../integration-client/integration-client.module";
import { IntegrationWebhookModule } from "../integration-webhook/integration-webhook.module";
import { OutboundCallModule } from "../outbound-call/outbound-call.module";
import { StorageModule } from "../storage/storage.module";
import { TwilioModule } from "../twilio/twilio.module";
import { IntegrationCrmController } from "./integration-crm.controller";
import { IntegrationCrmService } from "./integration-crm.service";

@Module({
  imports: [IntegrationClientModule, OutboundCallModule, CustomerModule, DoNotCallModule, BillingModule, IntegrationWebhookModule, StorageModule, TwilioModule],
  controllers: [IntegrationCrmController],
  providers: [IntegrationCrmService],
})
export class IntegrationCrmModule {}
