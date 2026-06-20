import { Module } from "@nestjs/common";
import { AuthModule } from "../auth/auth.module";
import { TenantModule } from "../tenant/tenant.module";
import { BILLING_PROVIDER } from "./billing.provider";
import { BillingQueueService } from "./billing-queue.service";
import { BillingRepository } from "./billing.repository";
import { BillingController } from "./billing.controller";
import { BillingService } from "./billing.service";
import { FeatureGateService } from "./feature-gate.service";
import { StripeProvider } from "./stripe.provider";
import { StripeWebhookController } from "./stripe-webhook.controller";
import { StripeWebhookService } from "./stripe-webhook.service";
import { SubscriptionService } from "./subscription.service";
import { UsageModule } from "../usage/usage.module";
import { UsageController } from "../usage/usage.controller";

@Module({
  imports: [AuthModule, TenantModule, UsageModule],
  controllers: [BillingController, StripeWebhookController, UsageController],
  providers: [
    BillingRepository,
    StripeProvider,
    { provide: BILLING_PROVIDER, useExisting: StripeProvider },
    SubscriptionService,
    BillingQueueService,
    StripeWebhookService,
    FeatureGateService,
    BillingService,
  ],
  exports: [BillingService, FeatureGateService],
})
export class BillingModule {}
