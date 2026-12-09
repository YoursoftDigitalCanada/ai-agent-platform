import { Module } from "@nestjs/common";
import { CrmProvisioningGuard } from "../../common/guards/crm-provisioning.guard";
import { AgentModule } from "../agent/agent.module";
import { BillingModule } from "../billing/billing.module";
import { PortEncryptionService } from "../port-request/port-encryption.service";
import { TelephonyModule } from "../telephony/telephony.module";
import { VoiceModule } from "../voice/voice.module";
import { CustomerModule } from "../customer/customer.module";
import { DoNotCallModule } from "../do-not-call/do-not-call.module";
import { OutboundCallModule } from "../outbound-call/outbound-call.module";
import { UsageModule } from "../usage/usage.module";
import { CrmProvisioningController } from "./crm-provisioning.controller";
import { CrmProvisioningService } from "./crm-provisioning.service";
import { CrmTwilioService } from "./crm-twilio.service";
import { ProvisioningRateLimitService } from "./provisioning-rate-limit.service";

@Module({
  imports: [AgentModule, BillingModule, TelephonyModule, VoiceModule, OutboundCallModule, DoNotCallModule, CustomerModule, UsageModule],
  controllers: [CrmProvisioningController],
  providers: [CrmProvisioningService, CrmTwilioService, CrmProvisioningGuard, ProvisioningRateLimitService, PortEncryptionService],
})
export class CrmProvisioningModule {}
