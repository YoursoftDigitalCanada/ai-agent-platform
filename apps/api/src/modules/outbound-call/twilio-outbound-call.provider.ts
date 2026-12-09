import { BadRequestException, Injectable } from "@nestjs/common";
import { PrismaService } from "../../database/prisma.service";
import { TelephonyProviderFactory } from "../telephony/telephony-provider.factory";
import { VoiceWebhookUrlService } from "../voice/voice-webhook-url.service";
import { OutboundCallProvider, StartOutboundCallInput } from "./outbound-call.provider";

@Injectable()
export class TwilioOutboundCallProvider extends OutboundCallProvider {
  constructor(
    private readonly telephony: TelephonyProviderFactory,
    private readonly prisma: PrismaService,
    private readonly webhookUrls: VoiceWebhookUrlService,
  ) {
    super();
  }

  async startCall(input: StartOutboundCallInput) {
    const provider = await this.providerForFromNumber(input.organizationId, input.from);
    return provider.createOutboundCall({
      to: input.to,
      from: input.from,
      voiceUrl:
        provider.name === "EXOTEL"
          ? this.webhookUrls.mediaStreamUrl("EXOTEL")
          : withCorrelation(this.webhookUrls.voiceUrl("TWILIO"), input.correlationId),
      statusCallbackUrl: withCorrelation(this.webhookUrls.outboundStatusUrl(provider.name), provider.name === "EXOTEL" ? undefined : input.correlationId),
    });
  }

  async findCall(input: { organizationId: string; from: string; to: string; since: Date }) {
    const number = await this.prisma.phoneNumber.findFirst({
      where: { phoneNumber: input.from, organizationId: input.organizationId },
      select: { provider: true, countryCode: true, country: true },
    });
    const provider = await this.telephony.forOrganization(input.organizationId, {
      provider: number?.provider ?? "TWILIO",
      organizationCountry: number?.countryCode ?? number?.country ?? undefined,
    });
    const finder = (provider as unknown as { findRecentCall?: (i: { from: string; to: string; since: Date }) => Promise<Array<{ providerCallSid: string; status: string }>> }).findRecentCall;
    if (!finder) return [];
    return finder.call(provider, { from: input.from, to: input.to, since: input.since });
  }

  async cancelCall(providerCallSid: string) {
    const provider = await this.providerForCallSid(providerCallSid);
    return provider.endCall(providerCallSid, { status: "canceled" });
  }

  async leaveVoicemailOrHangUp(input: {
    providerCallSid: string;
    mode: "LEAVE_MESSAGE" | "HANG_UP";
    message: string;
  }) {
    const message =
      input.mode === "LEAVE_MESSAGE"
        ? input.message
        : "Sorry we missed you. We will try again later.";
    const provider = await this.providerForCallSid(input.providerCallSid);
    return provider.endCall(input.providerCallSid, { message });
  }

  private async providerForFromNumber(organizationId: string, phoneNumber: string) {
    const record = await this.prisma.phoneNumber.findFirst({
      where: { phoneNumber, deletedAt: null },
      select: { organizationId: true, provider: true, countryCode: true, country: true },
      orderBy: { createdAt: "desc" },
    });
    // The number must be the calling organisation's own: its account is the one that dials.
    if (record && record.organizationId !== organizationId) {
      throw new BadRequestException("The caller number does not belong to this organization.");
    }
    return this.telephony.forOrganization(organizationId, {
      provider: record?.provider,
      organizationCountry: record ? (record.countryCode ?? record.country) : undefined,
    });
  }

  private async providerForCallSid(providerCallSid: string) {
    const outbound = await this.prisma.outboundCall.findFirst({
      where: { providerCallSid },
      select: {
        organizationId: true,
        phoneNumber: { select: { provider: true, countryCode: true, country: true } },
      },
    });
    if (!outbound) return this.telephony.resolve();
    return this.telephony.forOrganization(outbound.organizationId, {
      provider: outbound.phoneNumber?.provider,
      organizationCountry: outbound.phoneNumber ? (outbound.phoneNumber.countryCode ?? outbound.phoneNumber.country) : undefined,
    });
  }
}

/** The address Twilio is given: the correlation id is part of the URL it signs and calls back. */
function withCorrelation(url: string, correlationId?: string): string {
  return correlationId ? `${url}?oc=${encodeURIComponent(correlationId)}` : url;
}
