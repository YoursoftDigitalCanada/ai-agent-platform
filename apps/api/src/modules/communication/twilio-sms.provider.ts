import { Injectable } from "@nestjs/common";
import { TelephonyProviderFactory } from "../telephony/telephony-provider.factory";
import type { SendSmsProviderInput, SendSmsProviderResult, SMSProvider } from "./sms-provider";

@Injectable()
export class TwilioSMSProvider implements SMSProvider {
  readonly name = "TWILIO" as const;

  constructor(private readonly telephony: TelephonyProviderFactory) {}

  async send(input: SendSmsProviderInput): Promise<SendSmsProviderResult> {
    const result = await this.telephony
      .resolve({ organizationCountry: input.from.startsWith("+91") ? "IN" : undefined })
      .sendSms(input);
    return {
      provider: result.provider,
      providerMessageId: result.providerMessageId,
      status: result.status ?? "queued",
    };
  }
}
