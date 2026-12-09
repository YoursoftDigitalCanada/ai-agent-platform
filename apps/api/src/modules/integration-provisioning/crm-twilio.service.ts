import { BadRequestException, HttpException, Injectable, Logger } from "@nestjs/common";
import type { Prisma } from "../../../generated/prisma";
import { PrismaService } from "../../database/prisma.service";
import { FeatureGateService } from "../billing/feature-gate.service";
import { CustomerResolverService } from "../customer/customer-resolver.service";
import { DoNotCallService } from "../do-not-call/do-not-call.service";
import { isInsideHardWindow } from "../integration-crm/calling-hours";
import { OutboundCallService } from "../outbound-call/outbound-call.service";
import { OutboundStartLockService } from "../outbound-call/outbound-start-lock.service";
import { TwilioAccountProblemError, maskSid } from "../twilio/twilio-account-errors";
import { TwilioCredentialService, type TwilioCredentials } from "../twilio/twilio-credential.service";
import { TwilioService, type TwilioNumberVoiceConfig, type TwilioOwnedNumber } from "../twilio/twilio.service";
import { UsageService } from "../usage/usage.service";
import { CallRoutingService } from "../voice/call-routing.service";
import { normalizeE164 } from "../voice/e164";
import { VoiceWebhookUrlService } from "../voice/voice-webhook-url.service";
import { CrmProvisioningService, maskPhoneNumber } from "./crm-provisioning.service";
import type { ConnectTwilioDto, TestCallDto } from "./dto/provisioning.dto";
import { ProvisioningError } from "./provisioning-errors";

const TEST_CALLS_PER_HOUR = 5;
const TEST_CALL_WINDOW_MS = 60 * 60 * 1000;
const STALE_ACTIVE_CALL_MS = 60 * 60 * 1000;
const START_LOCK_WAIT_MS = 4000;
const START_LOCK_POLL_MS = 75;
const ACTIVE_STATUSES = ["PENDING", "SCHEDULED", "DIALING", "RINGING", "IN_PROGRESS"] as const;
const EMPTY_CONFIG: TwilioNumberVoiceConfig = {
  voiceUrl: null,
  voiceMethod: null,
  voiceApplicationSid: null,
  statusCallback: null,
  statusCallbackMethod: null,
};

type Stage = "account" | "number" | "configure";

/**
 * Connects a business's own Twilio account and number, disconnects them again, and places the owner's test call.
 * Every Twilio request here is made with the business's own credentials, only for the one number being set up.
 */
@Injectable()
export class CrmTwilioService {
  private readonly logger = new Logger(CrmTwilioService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly provisioning: CrmProvisioningService,
    private readonly credentials: TwilioCredentialService,
    private readonly twilio: TwilioService,
    private readonly webhookUrls: VoiceWebhookUrlService,
    private readonly routing: CallRoutingService,
    private readonly gates: FeatureGateService,
    private readonly usage: UsageService,
    private readonly outboundCalls: OutboundCallService,
    private readonly startLock: OutboundStartLockService,
    private readonly doNotCall: DoNotCallService,
    private readonly customers: CustomerResolverService,
  ) {}

  // ----- connect ------------------------------------------------------------------------------------------------

  connect(externalTenantId: string, input: ConnectTwilioDto) {
    return this.provisioning.withTenantLock(externalTenantId, () => this.connectLocked(externalTenantId, input));
  }

  private async connectLocked(externalTenantId: string, input: ConnectTwilioDto) {
    const organization = await this.provisioning.requireOrganization(externalTenantId);
    const agent = await this.provisioning.activeAgent(organization.id);
    if (!agent) {
      throw new ProvisioningError("AGENT_MISSING", "This organization has no active AI agent. Provision the tenant first.");
    }
    let e164: string;
    try {
      e164 = normalizeE164(input.phoneNumber);
    } catch {
      throw new BadRequestException("phoneNumber must be a valid E.164 number.");
    }
    // Twilio SIDs are lower-case hex after the prefix; the stored value is compared with what Twilio sends.
    const accountSid = `AC${input.accountSid.slice(2).toLowerCase()}`;

    // 1. Ask Twilio, with the supplied credentials only. Nothing is saved before every check has passed.
    const candidate = this.credentials.unsaved(accountSid, input.authToken);
    const client = this.twilio.scoped(candidate);
    let found: TwilioOwnedNumber | null;
    let stage: Stage = "account";
    try {
      const account = await client.fetchAccount();
      stage = "number";
      if (`AC${account.accountSid.slice(2).toLowerCase()}` !== accountSid) {
        throw new ProvisioningError("TWILIO_CREDENTIALS_INVALID", "Twilio did not accept this Account SID with this Auth Token.");
      }
      if ((account.status ?? "active").toLowerCase() !== "active") {
        throw new ProvisioningError("TWILIO_ACCOUNT_PROBLEM", "The Twilio account is not active (it may be suspended or closed).");
      }
      found = await client.findIncomingNumber(e164);
    } catch (error) {
      throw this.mapTwilioError(error, stage);
    }
    if (!found) {
      throw new ProvisioningError("PHONE_NUMBER_NOT_ON_ACCOUNT", "This number is not on that Twilio account.");
    }
    if (!found.capabilities.voice) {
      throw new ProvisioningError("PHONE_NUMBER_NOT_VOICE_CAPABLE", "This number cannot make voice calls.");
    }
    if (found.trunkSid) {
      throw new ProvisioningError(
        "PHONE_NUMBER_NOT_VOICE_CAPABLE",
        "This number is attached to a SIP trunk, so Twilio would ignore its voice webhook. Detach it from the trunk first.",
      );
    }

    // 2. The platform's own checks (only after the owner has proved the number is theirs).
    const taken = await this.prisma.phoneNumber.findUnique({
      where: { phoneNumber: e164 },
      select: { id: true, organizationId: true, twilioAccountSid: true, twilioPreviousConfig: true, deletedAt: true },
    });
    if (taken && taken.organizationId !== organization.id) {
      throw new ProvisioningError("PHONE_NUMBER_UNAVAILABLE", "This number is already used by another organization on this platform.");
    }
    const oldCredentialRow = await this.credentials.findRow(organization.id);
    const others = await this.prisma.phoneNumber.findMany({
      where: { organizationId: organization.id, deletedAt: null, phoneNumber: { not: e164 } },
      select: { id: true, phoneNumber: true, twilioSid: true, twilioAccountSid: true, twilioPreviousConfig: true, isPurchased: true },
    });
    const removable = others.filter((row) => row.twilioAccountSid !== null || !row.isPurchased);
    const needsRow = !taken || taken.deletedAt !== null;
    const net = (needsRow ? 1 : 0) - removable.length;
    if (net > 0) {
      await this.provisioning.assertPhoneCapacity(organization.id, net);
    }

    // 3. Remember what the number looked like, then claim it in the database (its unique key settles races).
    const ours = { voiceUrl: this.webhookUrls.voiceUrl("TWILIO"), statusCallback: this.webhookUrls.outboundStatusUrl("TWILIO") };
    const alreadyOurs = found.config.voiceUrl === ours.voiceUrl && found.config.statusCallback === ours.statusCallback;
    const stored = taken && taken.twilioAccountSid === accountSid ? asConfig(taken.twilioPreviousConfig) : null;
    const previous = alreadyOurs ? (stored ?? EMPTY_CONFIG) : found.config;
    const rowData = {
      organizationId: organization.id,
      agentId: agent.id,
      phoneNumber: e164,
      friendlyName: found.friendlyName,
      country: found.country,
      countryCode: found.country,
      capabilities: found.capabilities as Prisma.InputJsonValue,
      provider: "TWILIO" as const,
      status: "ACTIVE" as const,
      twilioSid: found.providerSid,
      twilioAccountSid: accountSid,
      twilioPreviousConfig: previous as unknown as Prisma.InputJsonValue,
      voiceWebhookUrl: ours.voiceUrl,
      smsWebhookUrl: null,
      deletedAt: null,
      releasedAt: null,
    };
    let rowId: string;
    let createdRow = false;
    if (taken) {
      rowId = taken.id;
      await this.prisma.phoneNumber.update({ where: { id: taken.id }, data: rowData });
    } else {
      try {
        rowId = (await this.prisma.phoneNumber.create({ data: rowData, select: { id: true } })).id;
        createdRow = true;
      } catch (error) {
        if ((error as { code?: string }).code === "P2002") {
          throw new ProvisioningError("PHONE_NUMBER_UNAVAILABLE", "This number is already used by another organization on this platform.");
        }
        throw error;
      }
    }

    // 4. Point the number's voice and status webhooks at the platform, on the owner's account.
    try {
      if (!alreadyOurs) await client.setNumberVoiceConfig(found.providerSid, ours);
    } catch (error) {
      if (createdRow) await this.prisma.phoneNumber.delete({ where: { id: rowId } }).catch(() => undefined);
      else if (taken) await this.restoreRow(taken.id, taken).catch(() => undefined);
      throw this.mapTwilioError(error, "configure");
    }

    // 5. Save the credentials. From here on the business's account is used for everything.
    try {
      await this.credentials.save(organization.id, { accountSid: accountSid, authToken: input.authToken });
    } catch (error) {
      if (!alreadyOurs) await client.restoreNumberVoiceConfig(found.providerSid, previous).catch(() => undefined);
      if (createdRow) await this.prisma.phoneNumber.delete({ where: { id: rowId } }).catch(() => undefined);
      throw error;
    }

    // 6. The previous number (or the previous account's webhooks) is cleaned up and no longer used.
    let previousCleanup: "none" | "restored" | "failed" = "none";
    const oldCredentials = oldCredentialRow ? this.safeCredentials(oldCredentialRow) : null;
    for (const row of removable) {
      if (row.twilioAccountSid !== null && row.twilioSid) {
        previousCleanup = (await this.restoreOwnerNumber(oldCredentials, row.twilioSid, asConfig(row.twilioPreviousConfig))) ? "restored" : "failed";
      }
      await this.detachRow(row.id);
      this.routing.invalidate(row.phoneNumber);
      await this.usage.decrement({
        organizationId: organization.id,
        resourceType: "PHONE_NUMBERS",
        idempotencyKey: `phone-number:release:${row.id}`,
        metadata: { phoneNumberId: row.id },
      });
    }
    if (taken && taken.twilioAccountSid && taken.twilioAccountSid !== accountSid && taken.twilioPreviousConfig) {
      // The same number moved to another Twilio account: the old account's webhooks are put back if that is still possible.
      const sid = (await this.prisma.phoneNumber.findUnique({ where: { id: rowId }, select: { twilioSid: true } }))?.twilioSid;
      if (sid) previousCleanup = (await this.restoreOwnerNumber(oldCredentials, sid, asConfig(taken.twilioPreviousConfig))) ? "restored" : "failed";
    }

    this.routing.invalidate(e164);
    if (needsRow) {
      await this.usage.increment({
        organizationId: organization.id,
        resourceType: "PHONE_NUMBERS",
        idempotencyKey: `phone-number:create:${rowId}`,
      });
    }
    await this.provisioning.audit(organization.id, "provisioning.twilio_connected", "PhoneNumber", rowId, {
      accountSid: maskSid(accountSid),
      phoneNumber: maskPhoneNumber(e164),
      agentId: agent.id,
      replacedCredentials: Boolean(oldCredentialRow),
      previousCleanup,
    });
    return {
      organizationId: organization.id,
      connected: true,
      twilioAccountSid: maskSid(accountSid),
      outboundNumber: maskPhoneNumber(e164),
      previousCleanup,
      readiness: await this.provisioning.readinessOf(organization.id),
    };
  }

  // ----- disconnect -----------------------------------------------------------------------------------------------

  disconnect(externalTenantId: string) {
    return this.provisioning.withTenantLock(externalTenantId, () => this.disconnectLocked(externalTenantId));
  }

  private async disconnectLocked(externalTenantId: string) {
    const organization = await this.provisioning.requireOrganization(externalTenantId);
    const row = await this.credentials.findRow(organization.id);
    if (!row) {
      return { organizationId: organization.id, disconnected: false, webhooksRestored: false, readiness: await this.provisioning.readinessOf(organization.id) };
    }
    const credentials = this.credentials.toCredentials(row);
    const numbers = await this.prisma.phoneNumber.findMany({
      where: { organizationId: organization.id, deletedAt: null, twilioAccountSid: { not: null } },
      select: { id: true, phoneNumber: true, twilioSid: true, twilioPreviousConfig: true },
    });
    let restored = true;
    for (const number of numbers) {
      if (!number.twilioSid) continue;
      try {
        await this.twilio.scoped(credentials).restoreNumberVoiceConfig(number.twilioSid, asConfig(number.twilioPreviousConfig) ?? EMPTY_CONFIG);
      } catch (error) {
        // Twilio could not be reached: change nothing, so the owner can simply try again.
        if (isUnavailable(error)) {
          throw new ProvisioningError("TELEPHONY_UNAVAILABLE", "Twilio could not be reached, so the number's webhooks were not restored. Nothing was changed. Try again shortly.");
        }
        // The account no longer allows it (credentials revoked, number released): disconnecting is still right.
        restored = false;
        this.logger.warn(`Could not restore webhooks on disconnect: ${error instanceof Error ? error.name : "error"}`);
      }
    }
    for (const number of numbers) {
      await this.detachRow(number.id);
      this.routing.invalidate(number.phoneNumber);
      await this.usage.decrement({
        organizationId: organization.id,
        resourceType: "PHONE_NUMBERS",
        idempotencyKey: `phone-number:release:${number.id}`,
        metadata: { phoneNumberId: number.id },
      });
    }
    await this.credentials.remove(organization.id);
    await this.provisioning.audit(organization.id, "provisioning.twilio_disconnected", "Organization", organization.id, {
      accountSid: maskSid(row.accountSid),
      numbers: numbers.length,
      webhooksRestored: restored,
    });
    return {
      organizationId: organization.id,
      disconnected: true,
      webhooksRestored: restored,
      readiness: await this.provisioning.readinessOf(organization.id),
    };
  }

  // ----- test call ------------------------------------------------------------------------------------------------

  async testCall(externalTenantId: string, input: TestCallDto) {
    const organization = await this.provisioning.requireOrganization(externalTenantId);
    const agent = await this.provisioning.activeAgent(organization.id);
    if (!agent) throw new ProvisioningError("AGENT_MISSING", "This organization has no active AI agent. Provision the tenant first.");
    const row = await this.credentials.findRow(organization.id);
    if (!row) throw new ProvisioningError("TWILIO_NOT_CONNECTED", "Connect the business's Twilio account and number first.");
    await this.credentials.assertUsable(organization.id);
    let to: string;
    try {
      to = normalizeE164(input.to);
    } catch {
      throw new BadRequestException("to must be a valid E.164 number.");
    }

    if (await this.doNotCall.isBlocked(organization.id, to)) {
      throw new ProvisioningError("DO_NOT_CALL", "This number is on the do-not-call list.");
    }
    if (!isInsideHardWindow(new Date(), organization.timezone)) {
      throw new ProvisioningError("OUTSIDE_CALLING_HOURS", "Calls are only placed between 08:00 and 20:00 in the business's timezone.", {
        timezone: organization.timezone,
      });
    }
    const number = await this.prisma.phoneNumber.findFirst({
      where: {
        organizationId: organization.id,
        status: "ACTIVE",
        deletedAt: null,
        twilioAccountSid: row.accountSid,
        OR: [{ agentId: agent.id }, { agentId: null }],
      },
      select: { id: true },
    });
    if (!number) throw new ProvisioningError("NO_PHONE_NUMBER", "No active phone number is available for this agent.");
    if (!(await this.gates.canReceiveCalls(organization.id))) {
      throw new ProvisioningError("USAGE_LIMIT", "The voice usage limit for this organization has been reached.");
    }

    const release = await this.acquireStartLock(organization.id);
    try {
      const now = Date.now();
      const live = await this.prisma.outboundCall.findFirst({
        where: {
          organizationId: organization.id,
          status: { in: [...ACTIVE_STATUSES] },
          createdAt: { gt: new Date(now - STALE_ACTIVE_CALL_MS) },
        },
        select: { id: true },
      });
      if (live) throw new ProvisioningError("BUSY", "The organization is already on a call. Try again in a few minutes.");
      // Counted under the start lock, so two requests can not both take the last slot.
      const recent = await this.prisma.outboundCall.count({
        where: {
          organizationId: organization.id,
          createdAt: { gt: new Date(now - TEST_CALL_WINDOW_MS) },
          metadata: { path: ["source"], equals: "TEST" },
        },
      });
      if (recent >= TEST_CALLS_PER_HOUR) {
        throw new ProvisioningError("TEST_CALL_LIMIT", `At most ${TEST_CALLS_PER_HOUR} test calls can be placed per hour.`);
      }
      const customer = await this.customers.resolveCustomer({
        organizationId: organization.id,
        name: "AI call test",
        phone: to,
        interaction: "CALL",
      });
      try {
        const outbound = await this.outboundCalls.create(
          { organizationId: organization.id },
          {
            customerProfileId: customer.id,
            agentId: agent.id,
            reasonType: "MANUAL_CALL",
            reasonDescription: "Connection test call placed from the business's own Twilio number.",
            source: "TEST",
          },
        );
        return { callId: outbound.id, status: outbound.status };
      } catch (error) {
        if (error instanceof TwilioAccountProblemError || error instanceof ProvisioningError) throw error;
        if (error instanceof HttpException && error.getStatus() === 503) {
          throw new ProvisioningError("TELEPHONY_UNAVAILABLE", "Twilio could not be reached. Try again shortly.");
        }
        throw error;
      }
    } finally {
      await release();
    }
  }

  private async acquireStartLock(organizationId: string) {
    let release = await this.startLock.tryAcquire(organizationId);
    const waitUntil = Date.now() + START_LOCK_WAIT_MS;
    while (!release) {
      if (Date.now() >= waitUntil) {
        throw new ProvisioningError("BUSY", "Another call is being started for this organization. Try again shortly.");
      }
      await new Promise((resolve) => setTimeout(resolve, START_LOCK_POLL_MS));
      release = await this.startLock.tryAcquire(organizationId);
    }
    return release;
  }

  // ----- pieces ------------------------------------------------------------------------------------------------

  /** The row is kept for the call history, but the number is no longer the business's outbound number. */
  private detachRow(id: string) {
    return this.prisma.phoneNumber.update({
      where: { id },
      data: { status: "INACTIVE", agentId: null, deletedAt: new Date(), twilioPreviousConfig: undefined },
    });
  }

  private restoreRow(id: string, previous: { twilioAccountSid: string | null; twilioPreviousConfig: Prisma.JsonValue | null; deletedAt: Date | null }) {
    return this.prisma.phoneNumber.update({
      where: { id },
      data: {
        twilioAccountSid: previous.twilioAccountSid,
        twilioPreviousConfig: previous.twilioPreviousConfig === null ? undefined : (previous.twilioPreviousConfig as Prisma.InputJsonValue),
        deletedAt: previous.deletedAt,
      },
    });
  }

  private safeCredentials(row: Parameters<TwilioCredentialService["toCredentials"]>[0]): TwilioCredentials | null {
    try {
      return this.credentials.toCredentials(row);
    } catch {
      return null;
    }
  }

  /** Best effort, with the OLD credentials: puts an old number's webhooks back. Never throws. */
  private async restoreOwnerNumber(credentials: TwilioCredentials | null, sid: string, previous: TwilioNumberVoiceConfig | null) {
    if (!credentials) return false;
    try {
      await this.twilio.scoped(credentials).restoreNumberVoiceConfig(sid, previous ?? EMPTY_CONFIG);
      return true;
    } catch (error) {
      this.logger.warn(`Could not clean up an old number: ${error instanceof Error ? error.name : "error"}`);
      return false;
    }
  }

  /** Fail closed: anything that is not clearly "the credentials are wrong" or "the account has a problem" is "try again". */
  private mapTwilioError(error: unknown, stage: Stage): Error {
    if (error instanceof ProvisioningError) return error;
    if (error instanceof TwilioAccountProblemError) {
      if (stage === "account" && (error.twilioCode === null || error.twilioCode === 20003)) {
        return new ProvisioningError("TWILIO_CREDENTIALS_INVALID", "Twilio did not accept this Account SID and Auth Token.");
      }
      return new ProvisioningError("TWILIO_ACCOUNT_PROBLEM", error.message);
    }
    if (error instanceof BadRequestException && stage === "account") {
      return new ProvisioningError("TWILIO_CREDENTIALS_INVALID", "Twilio did not accept this Account SID and Auth Token.");
    }
    if (error instanceof HttpException) {
      return new ProvisioningError("TELEPHONY_UNAVAILABLE", "Could not verify the Twilio account right now. Nothing was saved. Try again shortly.");
    }
    throw error;
  }
}

function isUnavailable(error: unknown) {
  return error instanceof HttpException && error.getStatus() >= 500;
}

function asConfig(value: Prisma.JsonValue | null | undefined): TwilioNumberVoiceConfig | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const text = (key: string) => (typeof record[key] === "string" && record[key] ? (record[key] as string) : null);
  return {
    voiceUrl: text("voiceUrl"),
    voiceMethod: text("voiceMethod"),
    voiceApplicationSid: text("voiceApplicationSid"),
    statusCallback: text("statusCallback"),
    statusCallbackMethod: text("statusCallbackMethod"),
  };
}
