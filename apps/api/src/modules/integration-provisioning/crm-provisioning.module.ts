import { Module } from "@nestjs/common";
import { CrmProvisioningGuard } from "../../common/guards/crm-provisioning.guard";
import { AgentModule } from "../agent/agent.module";
import { BillingModule } from "../billing/billing.module";
import { PortEncryptionService } from "../port-request/port-encryption.service";
import { TelephonyModule } from "../telephony/telephony.module";
import { VoiceModule } from "../voice/voice.module";
import { CrmProvisioningController } from "./crm-provisioning.controller";
import { CrmProvisioningService } from "./crm-provisioning.service";
import { ProvisioningRateLimitService } from "./provisioning-rate-limit.service";

@Module({
  imports: [AgentModule, BillingModule, TelephonyModule, VoiceModule],
  controllers: [CrmProvisioningController],
  providers: [CrmProvisioningService, CrmProvisioningGuard, ProvisioningRateLimitService, PortEncryptionService],
})
export class CrmProvisioningModule {}
