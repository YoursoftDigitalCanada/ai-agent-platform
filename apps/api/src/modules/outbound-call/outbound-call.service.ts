import { randomUUID } from "node:crypto";
import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from "@nestjs/common";
import type { OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import type {
  OutboundCallReasonType,
  OutboundCallStatus,
  Prisma,
} from "../../../generated/prisma";
import { PrismaService } from "../../database/prisma.service";
import { AnalyticsService } from "../analytics/analytics.service";
import { CustomerTimelineService } from "../customer-timeline/customer-timeline.service";
import { CustomerResolverService } from "../customer/customer-resolver.service";
import { DoNotCallService } from "../do-not-call/do-not-call.service";
import { IntegrationEventService } from "../integration-webhook/integration-event.service";
import type { TenantContext } from "../tenant/tenant.service";
import { TwilioCredentialService } from "../twilio/twilio-credential.service";
import { UsageService } from "../usage/usage.service";
import { isUnconfirmedError } from "../twilio/twilio-account-errors";
import { OutboundCallUnconfirmedError } from "./outbound-call-unconfirmed.error";
import { OutboundCallProvider } from "./outbound-call.provider";
import { isMachineAnswer, isTerminalOutboundStatus, outboundReasonType } from "./outbound-call.types";

type AutomationExecutionForOutbound = Prisma.AutomationExecutionGetPayload<{
  include: { workflow: true; customerProfile: true };
}>;

/** How long an unconfirmed start waits for its own webhook before Twilio is asked once. */
const UNCONFIRMED_WINDOW_MS = 120_000;
/** If Twilio can not even be asked for this long, the start is settled as failed. */
const UNCONFIRMED_HARD_LIMIT_MS = 600_000;
const SETTLE_SWEEP_MS = 30_000;
const SETTLE_ORGANIZATIONS_PER_SWEEP = 10;
const SETTLE_ORGANIZATION_CANDIDATES = 50;
const SETTLE_PER_ORGANIZATION = 3;
const LOOKUP_TIMEOUT_MS = 15_000;

const ACTIVE_OUTBOUND_STATUSES: OutboundCallStatus[] = [
  "PENDING",
  "SCHEDULED",
  "DIALING",
  "RINGING",
  "IN_PROGRESS",
];

@Injectable()
export class OutboundCallService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(OutboundCallService.name);
  private settleTimer?: NodeJS.Timeout;
  private settling = false;
  /** Organisations whose Twilio look-up failed in the previous sweep. */
  private lookupFailed = new Set<string>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly provider: OutboundCallProvider,
    private readonly customers: CustomerResolverService,
    @Optional() private readonly timeline?: CustomerTimelineService,
    @Optional() private readonly usage?: UsageService,
    @Optional() private readonly analytics?: AnalyticsService,
    @Optional() private readonly doNotCall?: DoNotCallService,
    @Optional() private readonly integrationEvents?: IntegrationEventService,
    @Optional() private readonly twilioCredentials?: TwilioCredentialService,
  ) {}

  async create(
    context: Pick<TenantContext, "organizationId">,
    input: {
      customerProfileId: string;
      agentId: string;
      phoneNumberId?: string;
      reasonType?: OutboundCallReasonType;
      reasonDescription: string;
      source?: "MANUAL" | "CAMPAIGN" | "CRM" | "TEST";
      campaignTargetId?: string;
      /** Set only by the CRM integration. */
      crm?: {
        externalLeadId: string;
        idempotencyKey: string;
        integrationClientId: string;
        data: Prisma.InputJsonObject;
      };
    },
  ) {
    const [customer, agent] = await Promise.all([
      this.prisma.customerProfile.findFirst({
        where: { id: input.customerProfileId, organizationId: context.organizationId },
        select: { id: true, phone: true, contactId: true },
      }),
      this.prisma.agent.findFirst({
        where: {
          id: input.agentId,
          organizationId: context.organizationId,
          status: "ACTIVE",
          deletedAt: null,
        },
        select: { id: true },
      }),
    ]);
    if (!customer) throw new NotFoundException("Customer profile not found.");
    if (!customer.phone) throw new BadRequestException("Customer does not have a callable phone number.");
    if (!agent) throw new NotFoundException("Active AI agent not found.");
    await this.doNotCall?.assertCallable(context.organizationId, customer.phone);

    // A business with its own Twilio account dials only from numbers of that account, and never while it is known to be broken.
    await this.twilioCredentials?.assertUsable(context.organizationId);
    const accountScope = (await this.twilioCredentials?.accountScope(context.organizationId)) ?? null;
    const phoneNumber = input.phoneNumberId
      ? await this.prisma.phoneNumber.findFirst({
          where: {
            id: input.phoneNumberId,
            organizationId: context.organizationId,
            status: "ACTIVE",
            deletedAt: null,
            twilioAccountSid: accountScope,
            OR: [{ agentId: input.agentId }, { agentId: null }],
          },
          select: { id: true, phoneNumber: true },
        })
      : await this.selectOutboundNumber(context.organizationId, input.agentId, accountScope);
    if (!phoneNumber) {
      throw new BadRequestException("No active phone number is available for this agent.");
    }

    const reasonType = input.reasonType ?? "MANUAL_CALL";
    const source = input.source ?? "MANUAL";
    const lead = await this.prisma.lead.findFirst({
      where: {
        organizationId: context.organizationId,
        contactId: customer.contactId,
        deletedAt: null,
      },
      orderBy: { updatedAt: "desc" },
      select: { id: true },
    });
    const attemptNumber = await this.nextAttemptNumber(context.organizationId, lead?.id ?? null, customer.id);
    const outbound = await this.prisma.outboundCall.create({
      data: {
        organizationId: context.organizationId,
        correlationId: randomUUID(),
        customerProfileId: customer.id,
        leadId: lead?.id ?? null,
        agentId: agent.id,
        phoneNumberId: phoneNumber.id,
        reasonType,
        reasonDescription: input.reasonDescription,
        attemptNumber,
        scheduledAt: new Date(),
        ...(input.crm
          ? {
              externalLeadId: input.crm.externalLeadId,
              idempotencyKey: input.crm.idempotencyKey,
              integrationClientId: input.crm.integrationClientId,
            }
          : {}),
        metadata: {
          source,
          voicemailMode: "HANG_UP",
          ...(source === "TEST" ? { testCall: true } : {}),
          ...(input.campaignTargetId ? { campaignTargetId: input.campaignTargetId } : {}),
          ...(input.crm ? { crm: input.crm.data } : {}),
        },
      },
      include: outboundInclude,
    });

    await Promise.all([
      this.timeline?.recordEvent({
        organizationId: outbound.organizationId,
        customerProfileId: outbound.customerProfileId,
        eventType: "OUTBOUND_CALL_CREATED",
        sourceEntityType: "OutboundCall",
        sourceEntityId: outbound.id,
        idempotencyKey: `outbound-call:created:${outbound.id}`,
        description: outbound.reasonDescription,
        metadata: { reasonType, attemptNumber, source },
        occurredAt: outbound.createdAt,
      }),
      this.audit(outbound.organizationId, "outbound_call.created", outbound.id, {
        reasonType,
        attemptNumber,
        source,
      }),
    ]);

    try {
      await this.prisma.outboundCall.update({
        where: { id: outbound.id },
        data: { status: "DIALING" },
      });
      const started = await this.provider.startCall({
        organizationId: context.organizationId,
        to: customer.phone,
        from: phoneNumber.phoneNumber,
        correlationId: outbound.correlationId ?? undefined,
      });
      const call = await this.prisma.call.upsert({
        where: { twilioCallSid: started.providerCallSid },
        create: {
          organizationId: outbound.organizationId,
          agentId: agent.id,
          phoneNumberId: phoneNumber.id,
          twilioCallSid: started.providerCallSid,
          callerNumber: customer.phone,
          calledNumber: phoneNumber.phoneNumber,
          direction: "OUTBOUND",
          status: "RINGING",
          source: "VOICE",
          metadata: {
            outboundCallId: outbound.id,
            reasonType,
            reasonDescription: outbound.reasonDescription,
            source,
            campaignTargetId: input.campaignTargetId ?? null,
            twilioInitialStatus: started.status,
          },
        },
        update: {
          metadata: {
            outboundCallId: outbound.id,
            reasonType,
            reasonDescription: outbound.reasonDescription,
            source,
            campaignTargetId: input.campaignTargetId ?? null,
            twilioInitialStatus: started.status,
          },
        },
      });
      const updated = await this.prisma.outboundCall.update({
        where: { id: outbound.id },
        data: {
          callId: call.id,
          providerCallSid: started.providerCallSid,
          status: mapProviderStatus(started.status),
        },
        include: outboundInclude,
      });
      await Promise.all([
        this.usage?.increment({
          organizationId: outbound.organizationId,
          resourceType: "OUTBOUND_CALLS",
          idempotencyKey: `outbound:call:${outbound.id}`,
        }),
        this.analytics?.record({
          organizationId: outbound.organizationId,
          eventType: "OUTBOUND_CALL_STARTED",
          idempotencyKey: `analytics:outbound-started:${outbound.id}`,
          agentId: agent.id,
          metadata: { reasonType, source },
        }),
      ]);
      return toOutboundCallResponse(updated);
    } catch (error) {
      if (isUnconfirmedError(error)) {
        await this.markUnconfirmed(outbound, phoneNumber.phoneNumber, customer.phone, readError(error));
        throw new OutboundCallUnconfirmedError(outbound.id);
      }
      await this.markFailed(outbound.id, outbound.organizationId, readError(error));
      throw error;
    }
  }

  async startFromAutomation(execution: AutomationExecutionForOutbound) {
    if (execution.actionType !== "CALL") {
      throw new BadRequestException("Automation execution is not a CALL action.");
    }
    if (!execution.customerProfile.phone) {
      throw new BadRequestException("Customer does not have a callable phone number.");
    }
    await this.doNotCall?.assertCallable(execution.organizationId, execution.customerProfile.phone);

    const lead = await this.findLead(execution);
    const agentId =
      execution.workflow.assignedAgentId ??
      lead?.agentId ??
      jsonString(execution.metadata, "triggerMetadata", "agentId") ??
      (await this.defaultAgent(execution.organizationId))?.id;
    if (!agentId) throw new BadRequestException("No active AI agent is available for outbound call.");

    await this.twilioCredentials?.assertUsable(execution.organizationId);
    const phoneNumber = await this.selectOutboundNumber(
      execution.organizationId,
      agentId,
      (await this.twilioCredentials?.accountScope(execution.organizationId)) ?? null,
    );
    if (!phoneNumber) throw new BadRequestException("No active phone number is available for outbound call.");

    const customer = await this.customers.resolveCustomer({
      organizationId: execution.organizationId,
      contactId: execution.customerProfile.contactId,
      name: execution.customerProfile.name,
      phone: execution.customerProfile.phone,
      email: execution.customerProfile.email ?? undefined,
      interaction: "CALL",
    });
    const reasonType = outboundReasonType(execution.reasonType);
    const attemptNumber = await this.nextAttemptNumber(execution.organizationId, lead?.id ?? null, customer.id);

    const outbound = await this.prisma.outboundCall.create({
      data: {
        organizationId: execution.organizationId,
        correlationId: randomUUID(),
        customerProfileId: customer.id,
        leadId: lead?.id ?? null,
        agentId,
        phoneNumberId: phoneNumber.id,
        automationExecutionId: execution.id,
        reasonType,
        reasonDescription: execution.reasonDescription,
        attemptNumber,
        scheduledAt: execution.scheduledFor,
        metadata: {
          automationExecutionId: execution.id,
          workflowId: execution.workflowId,
          ruleId: execution.ruleId,
          triggerType: execution.triggerType,
          source: "AUTOMATION",
          voicemailMode: "HANG_UP",
        },
      },
      include: outboundInclude,
    });

    await Promise.all([
      this.timeline?.recordEvent({
        organizationId: outbound.organizationId,
        customerProfileId: outbound.customerProfileId,
        eventType: "OUTBOUND_CALL_CREATED",
        sourceEntityType: "OutboundCall",
        sourceEntityId: outbound.id,
        idempotencyKey: `outbound-call:created:${outbound.id}`,
        description: outbound.reasonDescription,
        metadata: { reasonType, attemptNumber },
        occurredAt: outbound.createdAt,
      }),
      this.audit(outbound.organizationId, "outbound_call.created", outbound.id, {
        reasonType,
        attemptNumber,
      }),
      this.usage?.increment({
        organizationId: outbound.organizationId,
        resourceType: "QUALIFICATION_ATTEMPTS",
        idempotencyKey: `outbound:qualification:${outbound.id}`,
      }),
    ]);

    try {
      await this.prisma.outboundCall.update({
        where: { id: outbound.id },
        data: { status: "DIALING" },
      });
      const started = await this.provider.startCall({
        organizationId: execution.organizationId,
        to: execution.customerProfile.phone,
        from: phoneNumber.phoneNumber,
        correlationId: outbound.correlationId ?? undefined,
      });
      const call = await this.prisma.call.upsert({
        where: { twilioCallSid: started.providerCallSid },
        create: {
          organizationId: outbound.organizationId,
          agentId,
          phoneNumberId: phoneNumber.id,
          twilioCallSid: started.providerCallSid,
          callerNumber: execution.customerProfile.phone,
          calledNumber: phoneNumber.phoneNumber,
          direction: "OUTBOUND",
          status: "RINGING",
          source: "VOICE",
          metadata: {
            outboundCallId: outbound.id,
            leadId: lead?.id ?? null,
            reasonType,
            reasonDescription: outbound.reasonDescription,
            twilioInitialStatus: started.status,
          },
        },
        update: {
          metadata: {
            outboundCallId: outbound.id,
            leadId: lead?.id ?? null,
            reasonType,
            reasonDescription: outbound.reasonDescription,
            twilioInitialStatus: started.status,
          },
        },
      });
      const updated = await this.prisma.outboundCall.update({
        where: { id: outbound.id },
        data: {
          callId: call.id,
          providerCallSid: started.providerCallSid,
          status: mapProviderStatus(started.status),
        },
        include: outboundInclude,
      });
      await Promise.all([
        this.usage?.increment({
          organizationId: outbound.organizationId,
          resourceType: "OUTBOUND_CALLS",
          idempotencyKey: `outbound:call:${outbound.id}`,
        }),
        this.analytics?.record({
          organizationId: outbound.organizationId,
          eventType: "OUTBOUND_CALL_STARTED",
          idempotencyKey: `analytics:outbound-started:${outbound.id}`,
          agentId,
          metadata: { reasonType, leadId: lead?.id ?? null },
        }),
      ]);
      return updated;
    } catch (error) {
      if (isUnconfirmedError(error)) {
        await this.markUnconfirmed(outbound, phoneNumber.phoneNumber, execution.customerProfile.phone, readError(error));
        throw new OutboundCallUnconfirmedError(outbound.id);
      }
      const reason = readError(error);
      await this.markFailed(outbound.id, outbound.organizationId, reason);
      throw error;
    }
  }

  async handleStatusCallback(input: {
    providerCallSid: string;
    callStatus?: string;
    answeredBy?: string | null;
    durationSeconds?: number | null;
    /** Set for a request signed by a business's own account: the call must be that organisation's. */
    organizationId?: string;
    /** A callback for a call this platform never linked: it may belong to a call start that was never confirmed. */
    adopt?: { organizationId: string; from?: string | null; to?: string | null; correlationId?: string };
  }) {
    let outbound = await this.prisma.outboundCall.findFirst({
      where: {
        providerCallSid: input.providerCallSid,
        ...(input.organizationId ? { organizationId: input.organizationId } : {}),
      },
      include: outboundInclude,
    });
    if (!outbound && input.adopt) {
      await this.adoptUnconfirmed({
        organizationId: input.adopt.organizationId,
        providerCallSid: input.providerCallSid,
        from: input.adopt.from,
        to: input.adopt.to,
        initialStatus: input.callStatus,
        correlationId: input.adopt.correlationId,
      });
      // Also covers another webhook of the same call having linked it a moment ago.
      outbound = await this.prisma.outboundCall.findFirst({
        where: { providerCallSid: input.providerCallSid, organizationId: input.adopt.organizationId },
        include: outboundInclude,
      });
    }
    if (!outbound) throw new NotFoundException("Outbound call not found.");

    const status = isMachineAnswer(input.answeredBy)
      ? "VOICEMAIL"
      : mapProviderStatus(input.callStatus);
    // A terminal status is final: a later callback may repeat it, but never replace it with another status.
    if (isTerminalOutboundStatus(outbound.status) && status !== outbound.status) {
      this.logger.warn(
        `Ignoring stale outbound status callback for ${outbound.id}: ${outbound.status} -> ${status}`,
      );
      return outbound;
    }
    const now = new Date();
    const durationSeconds = input.durationSeconds ?? outbound.durationSeconds ?? null;
    const updated = await this.prisma.outboundCall.update({
      where: { id: outbound.id },
      data: {
        status,
        ...(status === "IN_PROGRESS" && !outbound.startedAt ? { startedAt: now } : {}),
        ...(isTerminalOutboundStatus(status) ? { endedAt: now, durationSeconds } : {}),
      },
      include: outboundInclude,
    });
    await this.updateCallFromOutboundStatus(updated, status, durationSeconds);
    if (status === "IN_PROGRESS" && !outbound.startedAt) await this.recordStarted(updated);
    if (status === "VOICEMAIL") await this.handleVoicemail(updated);
    if (isTerminalOutboundStatus(status)) await this.recordTerminal(updated);
    return updated;
  }

  async list(context: TenantContext, input: { status?: OutboundCallStatus; limit?: number; cursor?: string }) {
    if (!input.status || ACTIVE_OUTBOUND_STATUSES.includes(input.status)) {
      await this.reconcileStaleStatuses(context.organizationId);
    }
    const limit = Math.min(Math.max(input.limit ?? 50, 1), 100);
    const data = await this.prisma.outboundCall.findMany({
      where: { organizationId: context.organizationId, ...(input.status ? { status: input.status } : {}) },
      include: outboundInclude,
      orderBy: [{ scheduledAt: "desc" }, { id: "desc" }],
      take: limit,
      ...(input.cursor ? { cursor: { id: input.cursor }, skip: 1 } : {}),
    });
    return data.map(toOutboundCallResponse);
  }

  async get(context: TenantContext, id: string) {
    await this.reconcileStaleStatuses(context.organizationId);
    const outbound = await this.prisma.outboundCall.findFirst({
      where: { id, organizationId: context.organizationId },
      include: outboundInclude,
    });
    if (!outbound) throw new NotFoundException("Outbound call not found.");
    return toOutboundCallResponse(outbound);
  }

  async cancel(context: Pick<TenantContext, "organizationId">, id: string) {
    const outbound = await this.prisma.outboundCall.findFirst({
      where: { id, organizationId: context.organizationId },
      include: outboundInclude,
    });
    if (!outbound) throw new NotFoundException("Outbound call not found.");
    if (outbound.status === "CANCELLED") return toOutboundCallResponse(outbound);
    if (isTerminalOutboundStatus(outbound.status)) {
      throw new BadRequestException(`A ${outbound.status.toLowerCase()} call cannot be cancelled.`);
    }

    if (outbound.providerCallSid) await this.provider.cancelCall(outbound.providerCallSid);
    const cancelled = await this.prisma.outboundCall.update({
      where: { id: outbound.id },
      data: { status: "CANCELLED", endedAt: new Date() },
      include: outboundInclude,
    });
    await Promise.all([
      this.updateCallFromOutboundStatus(cancelled, "CANCELLED", cancelled.durationSeconds),
      this.timeline?.recordEvent({
        organizationId: cancelled.organizationId,
        customerProfileId: cancelled.customerProfileId,
        eventType: "OUTBOUND_CALL_FAILED",
        sourceEntityType: "OutboundCall",
        sourceEntityId: cancelled.id,
        idempotencyKey: `outbound-call:cancelled:${cancelled.id}`,
        description: "Outbound call cancelled.",
        metadata: { status: "CANCELLED", reasonType: cancelled.reasonType },
      }),
      this.audit(cancelled.organizationId, "outbound_call.cancelled", cancelled.id, {
        providerCallSid: cancelled.providerCallSid,
      }),
    ]);
    await this.integrationEvents?.emitFinished(cancelled.organizationId, cancelled.id, "CANCELLED");
    return toOutboundCallResponse(cancelled);
  }

  private async findLead(execution: AutomationExecutionForOutbound) {
    const sourceEntityType = jsonString(execution.metadata, "sourceEntityType");
    const sourceEntityId = jsonString(execution.metadata, "sourceEntityId");
    if (sourceEntityType === "Lead" && sourceEntityId) {
      return this.prisma.lead.findFirst({
        where: { id: sourceEntityId, organizationId: execution.organizationId, deletedAt: null },
      });
    }
    return this.prisma.lead.findFirst({
      where: {
        organizationId: execution.organizationId,
        contactId: execution.customerProfile.contactId,
        deletedAt: null,
      },
      orderBy: { lastInteractionAt: "desc" },
    });
  }

  private defaultAgent(organizationId: string) {
    return this.prisma.agent.findFirst({
      where: { organizationId, status: "ACTIVE", deletedAt: null },
      select: { id: true },
      orderBy: { createdAt: "asc" },
    });
  }

  private selectOutboundNumber(organizationId: string, agentId: string, accountScope: string | null) {
    return this.prisma.phoneNumber.findFirst({
      where: {
        organizationId,
        status: "ACTIVE",
        deletedAt: null,
        twilioAccountSid: accountScope,
        OR: [{ agentId }, { agentId: null }],
      },
      orderBy: [{ agentId: "desc" }, { createdAt: "asc" }],
      select: { id: true, phoneNumber: true },
    });
  }

  private async nextAttemptNumber(organizationId: string, leadId: string | null, customerProfileId: string) {
    const previous = await this.prisma.outboundCall.count({
      where: { organizationId, ...(leadId ? { leadId } : { customerProfileId }) },
    });
    return previous + 1;
  }

  private async recordStarted(outbound: LoadedOutboundCall) {
    await Promise.all([
      this.timeline?.recordEvent({
        organizationId: outbound.organizationId,
        customerProfileId: outbound.customerProfileId,
        eventType: "OUTBOUND_CALL_STARTED",
        sourceEntityType: "OutboundCall",
        sourceEntityId: outbound.id,
        idempotencyKey: `outbound-call:started:${outbound.id}`,
        description: outbound.reasonDescription,
        metadata: { callId: outbound.callId, reasonType: outbound.reasonType },
        occurredAt: outbound.startedAt ?? new Date(),
      }),
      this.audit(outbound.organizationId, "outbound_call.started", outbound.id, {
        callId: outbound.callId,
      }),
    ]);
  }

  private async recordTerminal(outbound: LoadedOutboundCall) {
    const qualified = await this.inferQualification(outbound);
    const appointmentBooked = await this.hasAppointment(outbound);
    const durationMinutes = outbound.durationSeconds ? Math.ceil(outbound.durationSeconds / 60) : 0;
    const leadStatus = appointmentBooked ? "BOOKED" : qualified ? "QUALIFIED" : outbound.status === "COMPLETED" ? "CONTACTED" : undefined;
    await Promise.all([
      this.prisma.outboundCall.update({
        where: { id: outbound.id },
        data: { qualified, appointmentBooked },
      }),
      outbound.leadId && leadStatus
        ? this.prisma.lead.updateMany({
            where: { id: outbound.leadId, organizationId: outbound.organizationId },
            data: {
              status: leadStatus,
              score: { increment: qualified ? 20 : 5 },
              lastInteractionAt: new Date(),
              callId: outbound.callId ?? undefined,
              agentId: outbound.agentId,
              metadata: mergeJson(outbound.lead?.metadata, {
                outboundQualification: {
                  outboundCallId: outbound.id,
                  status: outbound.status,
                  qualified,
                  appointmentBooked,
                },
              }),
            },
          })
        : undefined,
      qualified
        ? this.timeline?.recordEvent({
            organizationId: outbound.organizationId,
            customerProfileId: outbound.customerProfileId,
            eventType: "LEAD_QUALIFIED",
            sourceEntityType: "OutboundCall",
            sourceEntityId: outbound.id,
            idempotencyKey: `outbound-call:qualified:${outbound.id}`,
            description: outbound.reasonDescription,
            metadata: { leadId: outbound.leadId, callId: outbound.callId },
          })
        : undefined,
      this.timeline?.recordEvent({
        organizationId: outbound.organizationId,
        customerProfileId: outbound.customerProfileId,
        eventType:
          outbound.status === "COMPLETED" ? "OUTBOUND_CALL_COMPLETED" : "OUTBOUND_CALL_FAILED",
        sourceEntityType: "OutboundCall",
        sourceEntityId: outbound.id,
        idempotencyKey: `outbound-call:terminal:${outbound.id}:${outbound.status}`,
        description: outbound.reasonDescription,
        metadata: {
          status: outbound.status,
          reasonType: outbound.reasonType,
          durationSeconds: outbound.durationSeconds,
          appointmentBooked,
          qualified,
        },
        occurredAt: outbound.endedAt ?? new Date(),
      }),
      durationMinutes
        ? this.usage?.increment({
            organizationId: outbound.organizationId,
            resourceType: "OUTBOUND_MINUTES",
            quantity: durationMinutes,
            idempotencyKey: `outbound:minutes:${outbound.id}`,
          })
        : undefined,
      this.analytics?.record({
        organizationId: outbound.organizationId,
        eventType: "OUTBOUND_CALL_COMPLETED",
        idempotencyKey: `analytics:outbound-completed:${outbound.id}:${outbound.status}`,
        agentId: outbound.agentId,
        metadata: {
          status: outbound.status,
          reasonType: outbound.reasonType,
          qualified,
          appointmentBooked,
          durationSeconds: outbound.durationSeconds,
        },
      }),
      this.audit(outbound.organizationId, "outbound_call.completed", outbound.id, {
        status: outbound.status,
        qualified,
        appointmentBooked,
      }),
    ]);
    // Tells the CRM the call ended. Sends nothing unless the call came from the CRM integration.
    await this.integrationEvents?.emitFinished(outbound.organizationId, outbound.id, outbound.status);
  }

  private async handleVoicemail(outbound: LoadedOutboundCall) {
    const voicemailMode = jsonString(outbound.metadata, "voicemailMode") === "LEAVE_MESSAGE" ? "LEAVE_MESSAGE" : "HANG_UP";
    if (!outbound.providerCallSid) return;
    await this.provider.leaveVoicemailOrHangUp({
      providerCallSid: outbound.providerCallSid,
      mode: voicemailMode,
      message: "Hi, this is a quick follow-up. Please call us back when you have a moment. Thank you.",
    });
  }

  private async updateCallFromOutboundStatus(
    outbound: LoadedOutboundCall,
    status: OutboundCallStatus,
    durationSeconds: number | null,
  ) {
    if (!outbound.callId) return;
    const callStatus = status === "IN_PROGRESS" ? "CONNECTED" : status === "COMPLETED" ? "COMPLETED" : ["BUSY", "NO_ANSWER", "VOICEMAIL"].includes(status) ? "MISSED" : ["FAILED", "CANCELLED"].includes(status) ? "FAILED" : "RINGING";
    await this.prisma.call.updateMany({
      where: { id: outbound.callId, organizationId: outbound.organizationId },
      data: {
        status: callStatus,
        ...(callStatus === "CONNECTED" ? { answeredAt: new Date() } : {}),
        ...(isTerminalOutboundStatus(status)
          ? { endedAt: new Date(), durationSeconds: durationSeconds ?? undefined }
          : {}),
      },
    });
  }

  private async reconcileStaleStatuses(organizationId: string) {
    const now = new Date();
    await this.prisma.$transaction([
      this.prisma.outboundCall.updateMany({
        where: {
          organizationId,
          status: { in: ACTIVE_OUTBOUND_STATUSES },
          call: { is: { status: "COMPLETED" } },
        },
        data: { status: "COMPLETED", endedAt: now },
      }),
      this.prisma.outboundCall.updateMany({
        where: {
          organizationId,
          status: { in: ACTIVE_OUTBOUND_STATUSES },
          call: { is: { status: "FAILED" } },
        },
        data: { status: "FAILED", endedAt: now },
      }),
      this.prisma.outboundCall.updateMany({
        where: {
          organizationId,
          status: { in: ACTIVE_OUTBOUND_STATUSES },
          call: { is: { status: "MISSED" } },
        },
        data: { status: "NO_ANSWER", endedAt: now },
      }),
    ]);
  }

  private async inferQualification(outbound: LoadedOutboundCall) {
    if (outbound.appointmentBooked) return true;
    if (outbound.lead?.status === "QUALIFIED" || outbound.lead?.status === "BOOKED") return true;
    if (!outbound.callId) return false;
    const summary = await this.prisma.callSummary.findUnique({ where: { callId: outbound.callId } });
    if (summary?.outcome === "QUALIFIED_LEAD" || summary?.outcome === "BOOKED_APPOINTMENT") {
      await this.prisma.outboundCall.update({
        where: { id: outbound.id },
        data: { summaryId: summary.id },
      });
      return true;
    }
    return false;
  }

  private async hasAppointment(outbound: LoadedOutboundCall) {
    if (!outbound.callId) return false;
    const appointment = await this.prisma.appointment.findFirst({
      where: { organizationId: outbound.organizationId, callId: outbound.callId },
      select: { id: true },
    });
    return Boolean(appointment);
  }

  // ----- unconfirmed call starts ------------------------------------------------------------------------------------

  onModuleInit() {
    this.settleTimer = setInterval(() => {
      if (this.settling) return; // never overlaps itself
      this.settling = true;
      this.settleExpiredUnconfirmed()
        .catch((error) => this.logger.warn(`Settling unconfirmed calls failed: ${readError(error)}`))
        .finally(() => {
          this.settling = false;
        });
    }, SETTLE_SWEEP_MS);
    this.settleTimer.unref();
  }

  onModuleDestroy() {
    if (this.settleTimer) clearInterval(this.settleTimer);
  }

  /**
   * Twilio gave no readable answer to the call start, so the call may exist. It stays DIALING, is marked unconfirmed
   * (dedicated columns), and the CRM is told nothing yet: the webhook or status callback carrying its correlation id
   * links it, otherwise it settles after a bounded window.
   */
  private async markUnconfirmed(outbound: { id: string; organizationId: string }, from: string, to: string, reason: string) {
    await this.prisma.outboundCall.update({
      where: { id: outbound.id },
      data: {
        status: "DIALING",
        unconfirmed: true,
        unconfirmedAt: new Date(),
        unconfirmedFrom: from,
        unconfirmedTo: to,
        lastError: reason.slice(0, 500),
      },
    });
    await this.audit(outbound.organizationId, "outbound_call.unconfirmed", outbound.id, { reason: reason.slice(0, 300) });
  }

  /**
   * A webhook or callback arrived for a Twilio call this platform has no record of: link it if it is an unconfirmed
   * start. The correlation id of the call's own address decides exactly which; only without it are the numbers used
   * (oldest unconfirmed start first).
   */
  async adoptUnconfirmed(input: {
    organizationId: string;
    providerCallSid: string;
    from?: string | null;
    to?: string | null;
    initialStatus?: string | null;
    correlationId?: string | null;
  }): Promise<string | null> {
    if (await this.prisma.outboundCall.findFirst({ where: { providerCallSid: input.providerCallSid }, select: { id: true } })) {
      return null; // already belongs to a call
    }
    const base = { organizationId: input.organizationId, unconfirmed: true, providerCallSid: null, status: "DIALING" as const };
    let candidates: LoadedOutboundCall[];
    if (input.correlationId) {
      candidates = await this.prisma.outboundCall.findMany({
        where: { ...base, correlationId: input.correlationId },
        include: outboundInclude,
      });
    } else {
      if (!input.from || !input.to) return null;
      candidates = await this.prisma.outboundCall.findMany({
        where: { ...base, unconfirmedFrom: input.from, unconfirmedTo: input.to },
        orderBy: { createdAt: "asc" },
        take: 3,
        include: outboundInclude,
      });
    }
    for (const row of candidates) {
      try {
        const linked = await this.linkUnconfirmed(row, input.providerCallSid, input.initialStatus ?? "ringing");
        if (linked) return linked;
      } catch (error) {
        this.logger.warn(`Could not link unconfirmed call ${row.id}: ${readError(error)}`);
      }
    }
    return null;
  }

  private async linkUnconfirmed(row: LoadedOutboundCall, providerCallSid: string, initialStatus: string): Promise<string | null> {
    const mapped = mapProviderStatus(initialStatus);
    const claimed = await this.prisma.outboundCall.updateMany({
      where: { id: row.id, providerCallSid: null, status: "DIALING", unconfirmed: true },
      data: {
        providerCallSid,
        unconfirmed: false,
        status: mapped === "DIALING" ? "RINGING" : mapped,
        lastError: null,
      },
    });
    if (!claimed.count) return null; // settled or linked by someone else first
    const callMetadata = {
      outboundCallId: row.id,
      reasonType: row.reasonType,
      reasonDescription: row.reasonDescription,
      linkedAfterUnconfirmed: true,
    };
    const call = await this.prisma.call.upsert({
      where: { twilioCallSid: providerCallSid },
      create: {
        organizationId: row.organizationId,
        agentId: row.agentId as string,
        phoneNumberId: row.phoneNumberId as string,
        twilioCallSid: providerCallSid,
        callerNumber: row.unconfirmedTo ?? row.customerProfile.phone ?? "",
        calledNumber: row.unconfirmedFrom ?? "",
        direction: "OUTBOUND",
        status: "RINGING",
        source: "VOICE",
        metadata: callMetadata,
      },
      update: { metadata: callMetadata },
    });
    await this.prisma.outboundCall.update({ where: { id: row.id }, data: { callId: call.id } });
    await Promise.all([
      this.usage?.increment({ organizationId: row.organizationId, resourceType: "OUTBOUND_CALLS", idempotencyKey: `outbound:call:${row.id}` }),
      this.analytics?.record({
        organizationId: row.organizationId,
        eventType: "OUTBOUND_CALL_STARTED",
        idempotencyKey: `analytics:outbound-started:${row.id}`,
        agentId: row.agentId ?? undefined,
        metadata: { reasonType: row.reasonType, linkedAfterUnconfirmed: true },
      }),
      this.audit(row.organizationId, "outbound_call.linked_after_unconfirmed", row.id, { providerCallSid }),
    ]);
    return row.id;
  }

  /**
   * What the voice webhook may do for an outbound call: KNOWN (this platform started it), ADOPTED (it was an unconfirmed
   * start and is now linked) or UNKNOWN (nothing of ours: the webhook must hang up and never run the AI).
   */
  async confirmOutboundVoiceWebhook(input: {
    organizationId: string;
    twilioCallSid: string;
    from: string;
    to: string;
    correlationId?: string;
  }): Promise<"KNOWN" | "ADOPTED" | "UNKNOWN"> {
    const isKnown = async () =>
      Boolean(
        (await this.prisma.call.findFirst({
          where: { twilioCallSid: input.twilioCallSid, organizationId: input.organizationId, direction: "OUTBOUND" },
          select: { id: true },
        })) ||
          (await this.prisma.outboundCall.findFirst({
            where: { providerCallSid: input.twilioCallSid, organizationId: input.organizationId },
            select: { id: true },
          })),
      );
    if (await isKnown()) return "KNOWN";
    const adopted = await this.adoptUnconfirmed({
      organizationId: input.organizationId,
      providerCallSid: input.twilioCallSid,
      from: input.from,
      to: input.to,
      initialStatus: "ringing",
      correlationId: input.correlationId,
    });
    if (adopted) return "ADOPTED";
    // Another webhook of the same call may have linked it a moment ago.
    return (await isKnown()) ? "KNOWN" : "UNKNOWN";
  }

  /**
   * Settles unconfirmed starts older than the window. Fair across organisations (each gets a small share per sweep and is
   * handled independently, so one business whose Twilio is down delays no other): link the call if Twilio has it,
   * otherwise fail it, once. Returns how many were settled.
   */
  async settleExpiredUnconfirmed(now = new Date()): Promise<number> {
    const expired = {
      unconfirmed: true,
      providerCallSid: null,
      status: "DIALING" as const,
      unconfirmedAt: { lte: new Date(now.getTime() - UNCONFIRMED_WINDOW_MS) },
    };
    const organisations = await this.prisma.outboundCall.groupBy({
      by: ["organizationId"],
      where: expired,
      _min: { unconfirmedAt: true },
      orderBy: { _min: { unconfirmedAt: "asc" } },
      take: SETTLE_ORGANIZATION_CANDIDATES,
    });
    // Organisations whose look-up failed in the previous sweep go to the back, so a few down ones cannot hold every slot.
    const ordered = [
      ...organisations.filter((o) => !this.lookupFailed.has(o.organizationId)),
      ...organisations.filter((o) => this.lookupFailed.has(o.organizationId)),
    ].slice(0, SETTLE_ORGANIZATIONS_PER_SWEEP);
    const failedNow = new Set<string>();
    const settled = await Promise.all(
      ordered.map(async ({ organizationId }) => {
        const rows = await this.prisma.outboundCall.findMany({
          where: { ...expired, organizationId },
          orderBy: { unconfirmedAt: "asc" },
          take: SETTLE_PER_ORGANIZATION,
          include: outboundInclude,
        });
        let count = 0;
        let twilioDown = false;
        for (const row of rows) {
          try {
            const result = await this.settleUnconfirmed(row, now, twilioDown);
            if (result.twilioDown) {
              twilioDown = true;
              failedNow.add(organizationId);
            }
            if (result.settled) count += 1;
          } catch (error) {
            this.logger.warn(`Could not settle unconfirmed call ${row.id}: ${readError(error)}`);
          }
        }
        return count;
      }),
    );
    this.lookupFailed = failedNow;
    return settled.reduce((sum, value) => sum + value, 0);
  }

  private async settleUnconfirmed(row: LoadedOutboundCall, now: Date, skipLookup: boolean): Promise<{ settled: boolean; twilioDown: boolean }> {
    const since = row.unconfirmedAt ?? row.createdAt;
    let candidates: Array<{ providerCallSid: string; status: string }> | undefined;
    let twilioDown = skipLookup;
    if (!skipLookup) {
      try {
        candidates = await withTimeout(
          this.provider.findCall({
            organizationId: row.organizationId,
            from: row.unconfirmedFrom ?? "",
            to: row.unconfirmedTo ?? "",
            since: row.createdAt,
          }),
          LOOKUP_TIMEOUT_MS,
        );
      } catch {
        twilioDown = true; // Twilio could not be asked right now
      }
    }
    if (candidates) {
      const taken = new Set(
        (
          await this.prisma.outboundCall.findMany({
            where: { providerCallSid: { in: candidates.map((c) => c.providerCallSid) } },
            select: { providerCallSid: true },
          })
        ).map((r) => r.providerCallSid),
      );
      for (const found of candidates.filter((c) => !taken.has(c.providerCallSid))) {
        try {
          if (await this.linkUnconfirmed(row, found.providerCallSid, found.status)) {
            await this.handleStatusCallback({ providerCallSid: found.providerCallSid, callStatus: found.status, organizationId: row.organizationId }).catch(
              (error) => this.logger.warn(`Status after linking ${row.id} failed: ${readError(error)}`),
            );
            return { settled: true, twilioDown };
          }
          break; // settled by someone else in the meantime
        } catch (error) {
          this.logger.warn(`Could not link unconfirmed call ${row.id}: ${readError(error)}`);
        }
      }
    }
    // Twilio answered and has no usable call for it: fail now. Twilio could not be asked: wait, but never past the hard limit.
    const answered = candidates !== undefined;
    if (!answered && now.getTime() - since.getTime() < UNCONFIRMED_HARD_LIMIT_MS) return { settled: false, twilioDown };
    return { settled: await this.failUnconfirmed(row, now), twilioDown };
  }

  /** The final outcome of a start that was never confirmed: failed, once, with one final webhook; its campaign target is released. */
  private async failUnconfirmed(row: LoadedOutboundCall, now: Date): Promise<boolean> {
    const reason = "The phone provider never confirmed this call.";
    const claimed = await this.prisma.outboundCall.updateMany({
      where: { id: row.id, providerCallSid: null, status: "DIALING", unconfirmed: true },
      data: { status: "FAILED", unconfirmed: false, endedAt: now, lastError: reason },
    });
    if (!claimed.count) return false;
    await this.prisma.campaignTarget.updateMany({
      where: { outboundCallId: row.id, status: "CALL_CREATED" },
      data: { status: "FAILED", completedAt: now, failureReason: "CALL_NOT_CONFIRMED" },
    });
    await this.markFailed(row.id, row.organizationId, reason);
    return true;
  }

  private async markFailed(outboundCallId: string, organizationId: string, reason: string) {
    const outbound = await this.prisma.outboundCall.update({
      where: { id: outboundCallId },
      data: { status: "FAILED", endedAt: new Date(), lastError: reason.slice(0, 1000) },
      include: outboundInclude,
    });
    await Promise.all([
      this.timeline?.recordEvent({
        organizationId,
        customerProfileId: outbound.customerProfileId,
        eventType: "OUTBOUND_CALL_FAILED",
        sourceEntityType: "OutboundCall",
        sourceEntityId: outbound.id,
        idempotencyKey: `outbound-call:failed:${outbound.id}`,
        description: reason.slice(0, 500),
      }),
      this.audit(organizationId, "outbound_call.failed", outbound.id, { reason: reason.slice(0, 500) }),
    ]);
    await this.integrationEvents?.emitFinished(organizationId, outbound.id, "FAILED");
  }

  private audit(organizationId: string, action: string, entityId: string, metadata?: Prisma.InputJsonValue) {
    return this.prisma.auditEvent.create({
      data: { organizationId, action, entityType: "OutboundCall", entityId, metadata },
    });
  }
}

const outboundInclude = {
  customerProfile: { select: { id: true, name: true, phone: true, email: true } },
  lead: { select: { id: true, status: true, score: true, metadata: true } },
  agent: { select: { id: true, name: true, status: true } },
  call: { select: { id: true, status: true, durationSeconds: true, callTranscriptId: true } },
  summary: { select: { id: true, outcome: true, sentiment: true, summary: true } },
  recording: { select: { id: true, status: true } },
  transcript: { select: { id: true, status: true } },
} satisfies Prisma.OutboundCallInclude;

type LoadedOutboundCall = Prisma.OutboundCallGetPayload<{ include: typeof outboundInclude }>;

function mapProviderStatus(status?: string | null): OutboundCallStatus {
  const normalized = status?.toLowerCase().trim();
  const compact = normalized?.replace(/[\s_-]+/g, "-");
  if (compact === "queued" || compact === "initiated" || compact === "dialing") return "DIALING";
  if (normalized === "ringing") return "RINGING";
  if (compact === "in-progress" || compact === "answered" || compact === "inprogress") return "IN_PROGRESS";
  if (normalized === "completed") return "COMPLETED";
  if (normalized === "busy") return "BUSY";
  if (compact === "no-answer" || compact === "not-answered" || compact === "noanswer") return "NO_ANSWER";
  if (compact === "canceled" || compact === "cancelled") return "CANCELLED";
  if (normalized === "failed") return "FAILED";
  return "DIALING";
}

function jsonString(value: Prisma.JsonValue, ...path: string[]) {
  let current: unknown = value;
  for (const key of path) {
    if (!current || typeof current !== "object" || Array.isArray(current)) return null;
    current = (current as Record<string, unknown>)[key];
  }
  return typeof current === "string" ? current : null;
}

function mergeJson(
  existing: Prisma.JsonValue | undefined,
  patch: Record<string, Prisma.InputJsonValue | null>,
) {
  return {
    ...((existing && typeof existing === "object" && !Array.isArray(existing) ? existing : {}) as Record<string, Prisma.InputJsonValue | null>),
    ...patch,
  } as Prisma.InputJsonObject;
}

function readError(error: unknown) {
  return error instanceof Error ? error.message : "Outbound call failed.";
}

export function toOutboundCallResponse(outbound: LoadedOutboundCall) {
  return {
    id: outbound.id,
    organizationId: outbound.organizationId,
    customerProfileId: outbound.customerProfileId,
    leadId: outbound.leadId,
    callId: outbound.callId,
    agentId: outbound.agentId,
    reasonType: outbound.reasonType,
    reasonDescription: outbound.reasonDescription,
    status: outbound.status,
    attemptNumber: outbound.attemptNumber,
    scheduledAt: outbound.scheduledAt,
    startedAt: outbound.startedAt,
    endedAt: outbound.endedAt,
    durationSeconds: outbound.durationSeconds,
    appointmentBooked: outbound.appointmentBooked,
    qualified: outbound.qualified,
    summaryId: outbound.summaryId,
    recordingId: outbound.recordingId,
    transcriptId: outbound.transcriptId,
    provider: outbound.provider,
    providerCallSid: outbound.providerCallSid,
    lastError: outbound.lastError,
    customer: outbound.customerProfile,
    lead: outbound.lead,
    agent: outbound.agent,
    call: outbound.call,
    summary: outbound.summary,
    recording: outbound.recording,
    transcript: outbound.transcript,
    createdAt: outbound.createdAt,
    updatedAt: outbound.updatedAt,
  };
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error("The look-up took too long.")), ms);
    timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
