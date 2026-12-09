import { Injectable } from "@nestjs/common";
import { VoiceWebhookUrlService } from "./voice-webhook-url.service";
import type { TelephonyProviderName } from "../telephony/providers/telephony-provider.interface";

@Injectable()
export class TwiMLResponseService {
  constructor(private readonly urls: VoiceWebhookUrlService) {}

  routing(provider: TelephonyProviderName = "TWILIO", streamCredentialId?: string | null): string {
    const streamUrl = streamCredentialId
      ? this.urls.mediaStreamUrl(provider, streamCredentialId)
      : this.urls.mediaStreamUrl(provider);
    return [
      '<?xml version="1.0" encoding="UTF-8"?>',
      "<Response>",
      "<Connect>",
      `<Stream url="${escapeXml(streamUrl)}" />`,
      "</Connect>",
      "</Response>",
    ].join("");
  }

  /** Ends the call at once, with nothing spoken and nothing connected. */
  hangup(): string {
    return ['<?xml version="1.0" encoding="UTF-8"?>', "<Response>", "<Hangup/>", "</Response>"].join("");
  }

  unavailable(): string {
    return [
      '<?xml version="1.0" encoding="UTF-8"?>',
      "<Response>",
      "<Say>We are unable to take your call at the moment.</Say>",
      "<Hangup/>",
      "</Response>",
    ].join("");
  }
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}
