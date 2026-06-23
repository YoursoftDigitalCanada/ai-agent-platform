import { Injectable, NotFoundException } from "@nestjs/common";
import type {
  CommunicationChannel,
  LeadSource,
  LeadStatus,
  Prisma,
  TimelineEventType,
} from "../../../generated/prisma";
import { CommunicationThreadService } from "../communication/communication-thread.service";
import type { TenantContext } from "../tenant/tenant.service";
import { ContactResolver } from "./contact-resolver.service";
import { LeadTimelineService } from "./lead-timeline.service";
import { LeadRepository } from "./repositories/lead.repository";
import { AnalyticsService } from "../analytics/analytics.service";
import { Optional } from "@nestjs/common";
import { CustomerTimelineService } from "../customer-timeline/customer-timeline.service";
import { AutomationEngineService } from "../automation/automation-engine.service";

export interface CaptureLeadInput {
  conversationId?: string;
  callId?: string;
  agentId?: string;
  name: string;
  phone?: string;
  email?: string;
  company?: string;
  notes?: string;
  source?: string;
}

@Injectable()
export class LeadService {
  constructor(
    private readonly repository: LeadRepository,
    private readonly contacts: ContactResolver,
    private readonly timeline: LeadTimelineService,
    private readonly communicationThreads: CommunicationThreadService,
    @Optional() private readonly analytics?: AnalyticsService,
    @Optional() private readonly customerTimeline?: CustomerTimelineService,
    @Optional() private readonly automations?: AutomationEngineService,
  ) {}

  async capture(context: TenantContext, input: CaptureLeadInput) {
    const source = normalizeLeadSource(input.source);
    const contact = await this.contacts.resolve({
      organizationId: context.organizationId,
      name: input.name,
      phone: input.phone,
      email: input.email,
      company: input.company,
      notes: input.notes,
      metadata: { source },
    });
    const lead = await this.repository.upsertLead({
      organizationId: context.organizationId,
      contactId: contact.id,
      conversationId: input.conversationId,
      callId: input.callId,
      agentId: input.agentId,
      source,
      notes: input.notes,
      scoreDelta: scoreForSource(source),
      metadata: { latestSource: source },
    });
    const event = await this.timeline.create({
      organizationId: context.organizationId,
      leadId: lead.id,
      type: timelineTypeForSource(source),
      title: titleForSource(source),
      description: input.notes,
      referenceType: input.callId
        ? "Call"
        : input.conversationId
          ? "Conversation"
          : "ToolExecution",
      referenceId: input.callId ?? input.conversationId ?? null,
      metadata: {
        source,
        agentId: input.agentId ?? null,
        conversationId: input.conversationId ?? null,
        callId: input.callId ?? null,
      } satisfies Prisma.InputJsonValue,
    });
    await this.communicationThreads.recordMessage({
      organizationId: context.organizationId,
      contactId: contact.id,
      channel: communicationChannelForSource(source),
      direction: "INBOUND",
    });
    await this.analytics?.record({
      organizationId: context.organizationId,
      eventType: "LEAD_CREATED",
      idempotencyKey: `lead:created:${lead.id}`,
      agentId: input.agentId,
      metadata: { source, agentName: undefined },
    });
    await this.customerTimeline?.recordEvent({ organizationId: context.organizationId, contactId: contact.id, eventType: "LEAD_CREATED", sourceEntityType: "Lead", sourceEntityId: lead.id, idempotencyKey: `lead:created:${lead.id}`, description: input.notes ?? `${input.name} became a lead.` });
    const reason = input.notes?.trim() || `New lead ${contact.name} requested information through ${source.toLowerCase().replaceAll("_", " ")}.`;
    await Promise.all([
      this.automations?.trigger({ organizationId: context.organizationId, triggerType: "NEW_LEAD", contactId: contact.id, sourceEntityType: "Lead", sourceEntityId: lead.id, reasonType: "LEAD_FOLLOW_UP", followUpReason: reason, reasonDescription: reason, metadata: { source, agentId: input.agentId ?? null } }),
      this.automations?.trigger({ organizationId: context.organizationId, triggerType: "NO_RESPONSE", contactId: contact.id, sourceEntityType: "Lead", sourceEntityId: lead.id, reasonType: "REACTIVATION", followUpReason: `No response received after lead capture. ${reason}`, reasonDescription: `No response received after lead capture. ${reason}`, metadata: { source, agentId: input.agentId ?? null } }),
    ]);

    return { contact, lead, timelineEvent: event };
  }

  async list(
    context: TenantContext,
    query: {
      limit?: number;
      cursor?: string;
      status?: LeadStatus;
      source?: LeadSource;
      search?: string;
    },
  ) {
    const limit = Math.min(Math.max(query.limit ?? 25, 1), 100);
    const data = await this.repository.listLeads({
      organizationId: context.organizationId,
      limit,
      cursor: query.cursor,
      status: query.status,
      source: query.source,
      search: query.search?.trim() || undefined,
    });
    return {
      data,
      nextCursor: data.length === limit ? (data[data.length - 1]?.id ?? null) : null,
    };
  }

  async getById(context: TenantContext, leadId: string) {
    const lead = await this.repository.findLeadById(context.organizationId, leadId);
    if (!lead) throw new NotFoundException("Lead not found.");
    return lead;
  }

  async delete(context: TenantContext, leadId: string) {
    await this.getById(context, leadId);
    return this.repository.softDeleteLead(context.organizationId, leadId);
  }

  async listContacts(
    context: TenantContext,
    query: { limit?: number; cursor?: string; search?: string },
  ) {
    const limit = Math.min(Math.max(query.limit ?? 25, 1), 100);
    const data = await this.repository.listContacts({
      organizationId: context.organizationId,
      limit,
      cursor: query.cursor,
      search: query.search?.trim() || undefined,
    });
    return {
      data,
      nextCursor: data.length === limit ? (data[data.length - 1]?.id ?? null) : null,
    };
  }

  async getContactById(context: TenantContext, contactId: string) {
    const contact = await this.repository.findContactById(context.organizationId, contactId);
    if (!contact) throw new NotFoundException("Contact not found.");
    return contact;
  }
}

export function normalizeLeadSource(value?: string | null): LeadSource {
  if (value === "VOICE") return "VOICE";
  if (value === "WIDGET") return "WIDGET";
  if (value === "CHAT") return "CHAT";
  if (value === "MANUAL") return "MANUAL";
  if (value === "IMPORT") return "IMPORT";
  return "AI_AGENT";
}

function timelineTypeForSource(source: LeadSource): TimelineEventType {
  if (source === "VOICE") return "CALL";
  if (source === "WIDGET" || source === "CHAT") return "CHAT";
  return "NOTE";
}

function titleForSource(source: LeadSource) {
  if (source === "VOICE") return "Voice lead captured";
  if (source === "WIDGET") return "Widget lead captured";
  if (source === "CHAT") return "Chat lead captured";
  return "Lead captured";
}

function scoreForSource(source: LeadSource) {
  if (source === "VOICE") return 20;
  if (source === "CHAT" || source === "WIDGET") return 15;
  return 5;
}

function communicationChannelForSource(source: LeadSource): CommunicationChannel {
  if (source === "VOICE") return "VOICE";
  if (source === "WIDGET" || source === "CHAT") return "WEB_CHAT";
  return "EMAIL";
}
