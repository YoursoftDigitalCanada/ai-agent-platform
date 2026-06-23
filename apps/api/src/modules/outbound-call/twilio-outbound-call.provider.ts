import { Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { TwilioService } from "../twilio/twilio.service";
import { OutboundCallProvider, StartOutboundCallInput } from "./outbound-call.provider";

@Injectable()
export class TwilioOutboundCallProvider extends OutboundCallProvider {
  constructor(
    private readonly config: ConfigService,
    private readonly twilio: TwilioService,
  ) {
    super();
  }

  startCall(input: StartOutboundCallInput) {
    return this.twilio.startOutboundCall({
      to: input.to,
      from: input.from,
      voiceUrl: `${this.baseUrl}/api/v1/webhooks/twilio/voice`,
      statusCallbackUrl: this.statusCallbackUrl,
    });
  }

  cancelCall(providerCallSid: string) {
    return this.twilio.cancelOutboundCall(providerCallSid);
  }

  leaveVoicemailOrHangUp(input: {
    providerCallSid: string;
    mode: "LEAVE_MESSAGE" | "HANG_UP";
    message: string;
  }) {
    const message =
      input.mode === "LEAVE_MESSAGE"
        ? input.message
        : "Sorry we missed you. We will try again later.";
    return this.twilio.endCallWithMessage(input.providerCallSid, message);
  }

  private get statusCallbackUrl() {
    return `${this.baseUrl}/api/v1/webhooks/twilio/outbound-status`;
  }

  private get baseUrl() {
    return (
      this.config.get<string>("voice.webhookBaseUrl") ??
      this.config.get<string>("api.appUrl") ??
      "http://localhost:4000"
    ).replace(/\/$/, "");
  }
}
