import { Module } from "@nestjs/common";
import { DoNotCallModule } from "../do-not-call/do-not-call.module";
import { IntegrationClientModule } from "../integration-client/integration-client.module";
import { IntegrationWebhookModule } from "../integration-webhook/integration-webhook.module";
import { CrmToolService } from "./crm-tool.service";

@Module({
  imports: [IntegrationClientModule, IntegrationWebhookModule, DoNotCallModule],
  providers: [CrmToolService],
  exports: [CrmToolService],
})
export class CrmToolModule {}
