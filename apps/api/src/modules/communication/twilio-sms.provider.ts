import { Injectable, ServiceUnavailableException } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import type { SendSmsProviderInput, SendSmsProviderResult, SMSProvider } from "./sms-provider";

interface TwilioMessageResponse {
  sid: string;
  status?: string;
}

@Injectable()
export class TwilioSMSProvider implements SMSProvider {
  readonly name = "TWILIO" as const;

  constructor(private readonly config: ConfigService) {}

  async send(input: SendSmsProviderInput): Promise<SendSmsProviderResult> {
    if (!this.accountSid || !this.authSecret) {
      throw new ServiceUnavailableException("Twilio SMS credentials are not configured.");
    }
    const body = new URLSearchParams({
      To: input.to,
      From: input.from,
      Body: input.body,
      StatusCallback: input.statusCallbackUrl,
    });
    const response = await fetch(
      `https://api.twilio.com/2010-04-01/Accounts/${this.accountSid}/Messages.json`,
      {
        method: "POST",
        headers: {
          Authorization: `Basic ${Buffer.from(`${this.authUsername}:${this.authSecret}`).toString("base64")}`,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body,
        signal: AbortSignal.timeout(10_000),
      },
    );
    if (!response.ok) {
      throw new ServiceUnavailableException(
        `Twilio SMS request failed with status ${response.status}.`,
      );
    }
    const result = (await response.json()) as TwilioMessageResponse;
    return { provider: "TWILIO", providerMessageId: result.sid, status: result.status ?? "queued" };
  }

  private get accountSid() {
    return this.config.get<string>("twilio.accountSid") ?? "";
  }

  private get authUsername() {
    return this.config.get<string>("twilio.apiKey") || this.accountSid;
  }

  private get authSecret() {
    return (
      this.config.get<string>("twilio.apiSecret") ||
      this.config.get<string>("twilio.authToken") ||
      ""
    );
  }
}
