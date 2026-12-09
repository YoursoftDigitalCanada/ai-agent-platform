import { ForbiddenException, Injectable } from "@nestjs/common";
import { PrismaService } from "../../database/prisma.service";
import { normalizeE164 } from "../voice/e164";
import { TwilioCredentialService } from "./twilio-credential.service";
import { TwilioSignatureService } from "./twilio-signature.service";

export type TwilioWebhookParams = Record<string, string | string[] | undefined>;

export interface TwilioWebhookAuthResult {
  /** Which account signed the request. */
  source: "PLATFORM" | "ORGANIZATION";
  /** The organisation that owns the call, number or message the request is about (null when nothing is known yet). */
  organizationId: string | null;
}

/**
 * Validates an incoming Twilio webhook with the token of the account that OWNS what the request is about.
 *
 *  - The call, message or number in the request decides the organisation (never the signature header, never a header at all).
 *  - An organisation with its own Twilio account accepts only requests whose AccountSid is that account and whose
 *    signature matches that account's token. The platform token never validates them.
 *  - Everything else is validated with the platform token exactly as before, and a request that claims some
 *    organisation's own account (its AccountSid) is refused, whoever signed it.
 * So a request signed with business A's token can never act on business B's call or number.
 */
@Injectable()
export class TwilioWebhookAuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly credentials: TwilioCredentialService,
    private readonly signatures: TwilioSignatureService,
  ) {}

  /** Returns null when the request must be refused. */
  async authenticate(input: {
    url: string;
    params: TwilioWebhookParams;
    signature?: string | null;
  }): Promise<TwilioWebhookAuthResult | null> {
    const owner = await this.ownerOf(input.params);
    const accountSid = single(input.params.AccountSid);

    const own = owner.organizationId ? await this.credentials.findRow(owner.organizationId) : null;
    if (own) {
      if (!accountSid || accountSid !== own.accountSid) return null;
      const token = this.credentials.toCredentials(own).authToken;
      return this.signatures.validateWithToken(input, token)
        ? { source: "ORGANIZATION", organizationId: own.organizationId }
        : null;
    }

    if (accountSid && (await this.credentials.isOrganizationAccount(accountSid))) return null;
    return this.signatures.validateRequest(input)
      ? { source: "PLATFORM", organizationId: owner.organizationId }
      : null;
  }

  /**
   * A media stream was authenticated by the account whose token signed its handshake (`credentialId`, or null for the
   * platform account). The call it starts for must be a call of exactly that account.
   */
  async assertStreamOwner(
    auth: { credentialId: string | null } | undefined,
    callSid: string,
    streamAccountSid?: string,
  ): Promise<void> {
    const call = await this.prisma.call.findUnique({ where: { twilioCallSid: callSid }, select: { organizationId: true } });
    if (!call) return; // an unknown call is refused by the stream start itself
    const own = await this.credentials.findRow(call.organizationId);
    if (own) {
      if (auth?.credentialId !== own.id || (streamAccountSid && streamAccountSid !== own.accountSid)) {
        throw new ForbiddenException("The media stream does not belong to this call's account.");
      }
      return;
    }
    if (auth?.credentialId || (streamAccountSid && (await this.credentials.isOrganizationAccount(streamAccountSid)))) {
      throw new ForbiddenException("The media stream does not belong to this call's account.");
    }
  }

  /**
   * The organisation that owns the call or message the request refers to; when none exists yet (a new call), the
   * owner of the number involved. A known call or message always wins over the numbers in the request.
   */
  private async ownerOf(params: TwilioWebhookParams): Promise<{ organizationId: string | null }> {
    let organizationId: string | null = null;

    const callSid = single(params.CallSid);
    if (callSid) {
      const call = await this.prisma.call.findUnique({ where: { twilioCallSid: callSid }, select: { organizationId: true } });
      if (call) organizationId = call.organizationId;
    }
    const messageSid = single(params.MessageSid);
    if (messageSid) {
      const message = await this.prisma.communicationMessage.findFirst({
        where: { providerMessageId: messageSid },
        select: { organizationId: true },
      });
      if (message && !organizationId) organizationId = message.organizationId;
    }
    if (!organizationId) {
      const outbound = (single(params.Direction) ?? "").toLowerCase().startsWith("outbound");
      const numberOf = single(outbound ? params.From : params.To);
      const phoneNumber = numberOf ? await this.findNumber(numberOf) : null;
      organizationId = phoneNumber?.organizationId ?? null;
    }
    return { organizationId };
  }

  private async findNumber(value: string) {
    let e164: string;
    try {
      e164 = normalizeE164(value);
    } catch {
      return null;
    }
    return this.prisma.phoneNumber.findUnique({ where: { phoneNumber: e164 }, select: { organizationId: true } });
  }
}

function single(value: string | string[] | undefined): string | undefined {
  const text = Array.isArray(value) ? value[0] : value;
  return text && text.trim() ? text.trim() : undefined;
}
