import { Module } from "@nestjs/common";
import { AnalyticsModule } from "../analytics/analytics.module";
import { AuthModule } from "../auth/auth.module";
import { CustomerModule } from "../customer/customer.module";
import { DoNotCallModule } from "../do-not-call/do-not-call.module";
import { IntegrationWebhookModule } from "../integration-webhook/integration-webhook.module";
import { CustomerTimelineModule } from "../customer-timeline/customer-timeline.module";
import { OpenAiModule } from "../openai/openai.module";
import { TenantModule } from "../tenant/tenant.module";
import { UsageModule } from "../usage/usage.module";
import { CallSummaryController } from "./call-summary.controller";
import { CallSummaryService } from "./call-summary.service";
import { CallSummaryRepository } from "./repositories/call-summary.repository";
import { SummaryGenerationWorker } from "./summary-generation.worker";

@Module({
  imports: [
    AuthModule,
    TenantModule,
    OpenAiModule,
    CustomerModule,
    CustomerTimelineModule,
    UsageModule,
    AnalyticsModule,
    DoNotCallModule,
    IntegrationWebhookModule,
  ],
  controllers: [CallSummaryController],
  providers: [CallSummaryService, CallSummaryRepository, SummaryGenerationWorker],
  exports: [CallSummaryService, SummaryGenerationWorker],
})
export class CallSummaryModule {}
