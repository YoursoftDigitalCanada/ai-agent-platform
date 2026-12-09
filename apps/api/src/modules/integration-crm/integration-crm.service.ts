import { BadRequestException, HttpException, Injectable, InternalServerErrorException, Logger, Optional } from "@nestjs/common";
import type { OutboundCallStatus, Prisma } from "../../../generated/prisma";
import { PrismaService } from "../../database/prisma.service";
import { FeatureGateService } from "../billing/feature-gate.service";
import { CustomerResolverService } from "../customer/customer-resolver.service";
import { DoNotCallService } from "../do-not-call/do-not-call.service";
import { CrmCallBodyService } from "../integration-webhook/crm-call-body.service";
import { IntegrationEventService } from "../integration-webhook/integration-event.service";
import { OutboundCallService } from "../outbound-call/outbound-call.service";
import { OutboundStartLockService } from "../outbound-call/outbound-start-lock.service";
import { StorageService } from "../storage/storage.service";
import { TwilioCredentialService } from "../twilio/twilio-credential.service";
import { isTerminalOutboundStatus } from "../outbound-call/outbound-call.types";
import { isInsideHardWindow } from "./calling-hours";
import { CrmError } from "./crm-errors";
import type { AddDoNotCallDto, StartCrmCallDto } from "./dto/start-call.dto";

/** A call that has shown no sign of life for this long no longer blocks the organisation. */
const STALE_ACTIVE_CALL_MS = 60 * 60 * 1000;
const START_LOCK_WAIT_MS = 4000;
const START_LOCK_POLL_MS = 75;
const ACTIVE_STATUSES: OutboundCallStatus[] = ["PENDING", "SCHEDULED", "DIALING", "RINGING", "IN_PROGRESS"];

@Injectable()
export class IntegrationCrmService {
  private readonly logger = new Logger(IntegrationCrmService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly outboundCalls: OutboundCallService,
    private readonly customers: CustomerResolverService,
    private readonly doNotCall: DoNotCallService,
    private readonly gates: FeatureGateService,
    private readonly startLock: OutboundStartLockService,
    private readonly bodies: CrmCallBodyService,
    private readonly events: IntegrationEventService,
    private readonly storage: StorageService,
    @Optional() private readonly twilioCredentials?: TwilioCredentialService,
  ) {}

  async startCall(
    scope: { organizationId: string; clientId: string },
    input: StartCrmCallDto,
    now: Date = new Date(),
  ) {
    const existing = await this.findByIdempotencyKey(scope.organizationId, input.idempotencyKey);
    if (existing) return replayOf(existing, input);

    const agent = await this.prisma.agent.findFirst({
      where: { id: input.agentId, organizationId: scope.organizationId, status: "ACTIVE", deletedAt: null },
      select: { id: true },
    });
    if (!agent) throw new CrmError("AGENT_NOT_FOUND", "Active AI agent not found in this organization.");

    if (await this.doNotCall.isBlocked(scope.organizationId, input.to)) {
      throw new CrmError("DO_NOT_CALL", "This number is on the do-not-call list.");
    }

    const timezone = input.lead.timezone ?? (await this.organizationTimezone(scope.organizationId));
    if (!isInsideHardWindow(now, timezone)) {
      throw new CrmError("OUTSIDE_CALLING_HOURS", "Calls are only placed between 08:00 and 20:00 in the lead's timezone.", {
        timezone,
      });
    }

    // A business with its own Twilio account: known account problems answer their own code, and only its numbers count.
    await this.twilioCredentials?.assertUsable(scope.organizationId);
    const phoneNumber = await this.prisma.phoneNumber.findFirst({
      where: {
        organizationId: scope.organizationId,
        status: "ACTIVE",
        deletedAt: null,
        twilioAccountSid: (await this.twilioCredentials?.accountScope(scope.organizationId)) ?? null,
        OR: [{ agentId: agent.id }, { agentId: null }],
      },
      select: { id: true },
    });
    if (!phoneNumber) throw new CrmError("NO_PHONE_NUMBER", "No active phone number is available for this agent.");

    if (!(await this.gates.canReceiveCalls(scope.organizationId))) {
      throw new CrmError("USAGE_LIMIT", "The voice usage limit for this organization has been reached.");
    }

    let release = await this.startLock.tryAcquire(scope.organizationId);
    const waitUntil = Date.now() + START_LOCK_WAIT_MS;
    while (!release) {
      // Another request is starting a call. If it is the same request, answer with its call.
      const raced = await this.findByIdempotencyKey(scope.organizationId, input.idempotencyKey);
      if (raced) return replayOf(raced, input);
      if (Date.now() >= waitUntil) {
        throw new CrmError("BUSY", "Another call is being started for this organization. Try again shortly.");
      }
      await new Promise((resolve) => setTimeout(resolve, START_LOCK_POLL_MS));
      release = await this.startLock.tryAcquire(scope.organizationId);
    }
    try {
      // The key may have been used while this request waited for the lock.
      const afterLock = await this.findByIdempotencyKey(scope.organizationId, input.idempotencyKey);
      if (afterLock) return replayOf(afterLock, input);
      if (await this.hasLiveCall(scope.organizationId, now)) {
        throw new CrmError("BUSY", "The organization is already on a call. Try again in a few minutes.");
      }

      const customer = await this.customers.resolveCustomer({
        organizationId: scope.organizationId,
        name: input.lead.name,
        phone: input.to,
        email: input.lead.email,
        company: input.lead.company,
        interaction: "CALL",
      });

      // A start to this very destination is still unconfirmed: it may be ringing right now. Never dial the lead twice.
      const pending = await this.prisma.outboundCall.findFirst({
        where: { organizationId: scope.organizationId, unconfirmed: true, status: "DIALING", customerProfileId: customer.id },
        select: { id: true },
      });
      if (pending) {
        throw new CrmError(
          "CALL_UNCONFIRMED_PENDING",
          "An earlier call to this number was not confirmed by the phone provider and may still be placed. Repeat that request with its idempotency key, or wait until it settles.",
          { details: { callId: pending.id } },
        );
      }

      try {
        const outbound = await this.outboundCalls.create(
          { organizationId: scope.organizationId },
          {
            customerProfileId: customer.id,
            agentId: agent.id,
            reasonType: "LEAD_FOLLOW_UP",
            reasonDescription: reasonFor(),
            source: "CRM",
            crm: {
              externalLeadId: input.externalLeadId,
              idempotencyKey: input.idempotencyKey,
              integrationClientId: scope.clientId,
              data: crmMetadata(input, scope.clientId),
            },
          },
        );
        return { callId: outbound.id, status: outbound.status };
      } catch (error) {
        // A concurrent identical request created the call first: return that one.
        if ((error as { code?: string }).code === "P2002") {
          const raced = await this.findByIdempotencyKey(scope.organizationId, input.idempotencyKey);
          if (raced) return replayOf(raced, input);
        }
        throw error;
      }
    } catch (error) {
      if (error instanceof HttpException) throw error;
      // A lost race on a unique key: answer with the call that won. Never show database error text.
      if ((error as { code?: string }).code === "P2002") {
        const raced = await this.findByIdempotencyKey(scope.organizationId, input.idempotencyKey);
        if (raced) return replayOf(raced, input);
        throw new CrmError("BUSY", "Another call is being started for this organization. Try again shortly.");
      }
      if (/^P\d{4}$/.test(String((error as { code?: string }).code ?? "")) || /^PrismaClient/.test(error instanceof Error ? error.name : "")) {
        this.logger.error(`Could not start CRM call: ${(error as Error).name}`);
        throw new InternalServerErrorException("The call could not be started. Try again shortly.");
      }
      throw error;
    } finally {
      await release();
    }
  }

  /** The freshest body for the call: the webhook event shape, plus the id and type of the newest event. */
  async getCall(organizationId: string, id: string) {
    await this.requireCrmCall(organizationId, id);
    return this.presentBody(organizationId, id);
  }

  async cancelCall(organizationId: string, id: string) {
    const call = await this.requireCrmCall(organizationId, id);
    if (call.status !== "CANCELLED" && isTerminalOutboundStatus(call.status)) {
      throw new CrmError("CALL_FINISHED", `A ${call.status.toLowerCase()} call cannot be cancelled.`);
    }
    await this.outboundCalls.cancel({ organizationId }, id);
    return this.presentBody(organizationId, id);
  }

  /** The recording's bytes (the whole file, or the requested byte range). */
  async readRecording(organizationId: string, id: string, rangeHeader?: string) {
    const call = await this.prisma.outboundCall.findFirst({
      where: { id, organizationId, integrationClientId: { not: null } },
      select: { callId: true },
    });
    if (!call) throw new CrmError("CALL_NOT_FOUND", "Call not found.");
    const recording = call.callId
      ? await this.prisma.callRecording.findFirst({
          where: { callId: call.callId, organizationId, status: "AVAILABLE", storagePath: { not: null } },
          orderBy: { createdAt: "desc" },
          select: { storagePath: true, mimeType: true },
        })
      : null;
    if (!recording?.storagePath) {
      throw new CrmError("RECORDING_NOT_AVAILABLE", "There is no recording for this call yet.");
    }
    const file = await this.storage.download(recording.storagePath);
    const size = file.body.length;
    const contentType = recording.mimeType || file.contentType || "audio/wav";
    const range = parseRange(rangeHeader, size);
    if (range === "invalid") return { status: 416 as const, contentType, size, body: Buffer.alloc(0) };
    if (range) {
      return {
        status: 206 as const,
        contentType,
        size,
        start: range.start,
        end: range.end,
        body: file.body.subarray(range.start, range.end + 1),
      };
    }
    return { status: 200 as const, contentType, size, body: file.body };
  }

  private async presentBody(organizationId: string, id: string) {
    const [body, latest] = await Promise.all([
      this.bodies.build(organizationId, id),
      this.events.latestEvent(organizationId, id),
    ]);
    if (!body) throw new CrmError("CALL_NOT_FOUND", "Call not found.");
    return { id: latest?.eventId ?? null, type: latest?.type ?? null, ...body };
  }

  async addDoNotCall(organizationId: string, input: AddDoNotCallDto) {
    const numbers = [...(input.numbers ?? []), ...(input.phone ? [input.phone] : [])];
    if (!numbers.length) throw new BadRequestException("Provide numbers (or phone).");
    const result = await this.doNotCall.addMany(organizationId, numbers, {
      reason: input.reason ?? "Added by the CRM.",
      source: "INTEGRATION",
    });
    return { ...result, total: result.added + result.alreadyListed };
  }

  async health(organizationId: string) {
    const [organization, agents] = await Promise.all([
      this.prisma.organization.findFirst({
        where: { id: organizationId, deletedAt: null },
        select: { name: true },
      }),
      this.prisma.agent.count({ where: { organizationId, status: "ACTIVE", deletedAt: null } }),
    ]);
    return { ok: true, organizationName: organization?.name ?? null, activeAgents: agents };
  }

  /** CRM calls only: a call placed any other way is invisible to an integration key. */
  async requireCrmCall(organizationId: string, id: string) {
    const call = await this.prisma.outboundCall.findFirst({
      where: { id, organizationId, integrationClientId: { not: null } },
      select: {
        id: true,
        externalLeadId: true,
        idempotencyKey: true,
        status: true,
        durationSeconds: true,
        startedAt: true,
        endedAt: true,
      },
    });
    if (!call) throw new CrmError("CALL_NOT_FOUND", "Call not found.");
    return call;
  }

  private findByIdempotencyKey(organizationId: string, idempotencyKey: string) {
    return this.prisma.outboundCall.findFirst({
      where: { organizationId, idempotencyKey },
      select: { id: true, status: true, customerProfile: { select: { phone: true } } },
    });
  }

  private async organizationTimezone(organizationId: string) {
    const organization = await this.prisma.organization.findFirst({
      where: { id: organizationId },
      select: { timezone: true },
    });
    return organization?.timezone ?? "America/Toronto";
  }

  private async hasLiveCall(organizationId: string, now: Date) {
    const live = await this.prisma.outboundCall.findFirst({
      where: {
        organizationId,
        status: { in: ACTIVE_STATUSES },
        createdAt: { gt: new Date(now.getTime() - STALE_ACTIVE_CALL_MS) },
        // An unconfirmed start (no answer from the provider yet) does not hold the organisation's line:
        // it settles on its own, and the same idempotency key still returns that very call.
        unconfirmed: false,
      },
      select: { id: true },
    });
    return Boolean(live);
  }
}

function parseRange(header: string | undefined, size: number): { start: number; end: number } | "invalid" | null {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match || (match[1] === "" && match[2] === "")) return null;
  let start: number;
  let end: number;
  if (match[1] === "") {
    const suffix = Number(match[2]);
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] === "" ? size - 1 : Math.min(Number(match[2]), size - 1);
  }
  return start >= size || start > end ? "invalid" : { start, end };
}

/** Fixed text: CRM free text must never reach the model instructions through the call reason. */
function reasonFor() {
  return "AI sales call placed on behalf of the business (details are in the sales call context).";
}

/** The same key returns the same call, but only for the same number. */
function replayOf(
  existing: { id: string; status: OutboundCallStatus; customerProfile?: { phone: string | null } | null },
  input: StartCrmCallDto,
) {
  const stored = existing.customerProfile?.phone;
  if (stored && stored.replace(/\D/g, "") !== input.to.replace(/\D/g, "")) {
    throw new CrmError("IDEMPOTENCY_MISMATCH", "This idempotencyKey was already used for a call to a different number.");
  }
  return { callId: existing.id, status: existing.status };
}

function crmMetadata(input: StartCrmCallDto, clientId: string): Prisma.InputJsonObject {
  return {
    integrationClientId: clientId,
    externalLeadId: input.externalLeadId,
    lead: {
      name: input.lead.name,
      company: input.lead.company ?? null,
      email: input.lead.email ?? null,
      timezone: input.lead.timezone ?? null,
      language: input.lead.language ?? null,
    },
    context: {
      product: input.context.product ?? null,
      productDetails: input.context.productDetails ?? null,
      pitch: input.context.pitch ?? null,
      offers: input.context.offers ?? [],
      faqs: (input.context.faqs ?? []).map((faq) => ({ question: faq.question, answer: faq.answer })),
      objections: (input.context.objections ?? []).map((item) => ({
        objection: item.objection,
        answer: item.answer,
      })),
      callToAction: input.context.callToAction ?? null,
      history: input.context.history ?? null,
      neverSay: input.context.neverSay ?? [],
      callerName: input.context.callerName ?? null,
    },
  };
}
