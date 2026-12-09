import { Module } from "@nestjs/common";
import { AuthModule } from "../auth/auth.module";
import { PortEncryptionService } from "../port-request/port-encryption.service";
import { TenantModule } from "../tenant/tenant.module";
import { TwilioConnectionRepository } from "./repositories/twilio-connection.repository";
import { TwilioCredentialService } from "./twilio-credential.service";
import { TwilioWebhookAuthService } from "./twilio-webhook-auth.service";
import { TwilioConnectionService } from "./twilio-connection.service";
import { TwilioController } from "./twilio.controller";
import { TwilioSignatureService } from "./twilio-signature.service";
import { TwilioService } from "./twilio.service";

@Module({
  imports: [AuthModule, TenantModule],
  controllers: [TwilioController],
  providers: [
    TwilioService,
    TwilioConnectionService,
    TwilioConnectionRepository,
    TwilioSignatureService,
    PortEncryptionService,
    TwilioCredentialService,
    TwilioWebhookAuthService,
  ],
  exports: [
    TwilioService,
    TwilioConnectionService,
    TwilioSignatureService,
    TwilioCredentialService,
    TwilioWebhookAuthService,
  ],
})
export class TwilioModule {}
