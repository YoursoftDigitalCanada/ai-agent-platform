import { Module } from "@nestjs/common";
import { IntegrationKeyGuard } from "../../common/guards/integration-key.guard";
import { AuthModule } from "../auth/auth.module";
import { PortEncryptionService } from "../port-request/port-encryption.service";
import { TenantModule } from "../tenant/tenant.module";
import { IntegrationClientController } from "./integration-client.controller";
import { IntegrationClientService } from "./integration-client.service";

@Module({
  imports: [AuthModule, TenantModule],
  controllers: [IntegrationClientController],
  providers: [IntegrationClientService, PortEncryptionService, IntegrationKeyGuard],
  exports: [IntegrationClientService, IntegrationKeyGuard, PortEncryptionService],
})
export class IntegrationClientModule {}
