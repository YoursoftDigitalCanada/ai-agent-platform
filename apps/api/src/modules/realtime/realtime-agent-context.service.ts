import { Injectable, NotFoundException, Optional } from "@nestjs/common";
import { MemoryService } from "../memory/memory.service";
import { CustomerMemoryContextService } from "../customer-memory/customer-memory-context.service";
import { GreetingService } from "../customer-memory/greeting.service";
import { PromptMemoryBuilder } from "../customer-memory/prompt-memory.builder";
import type { TenantContext } from "../tenant/tenant.service";
import type { CrmSalesCallContext, RealtimeAgentContext, RealtimeVoice } from "./realtime.types";
import { RealtimeSessionRepository } from "./repositories/realtime-session.repository";

@Injectable()
export class RealtimeAgentContextService {
  constructor(
    private readonly sessions: RealtimeSessionRepository,
    private readonly memory: MemoryService,
    @Optional() private readonly customerMemory?: CustomerMemoryContextService,
    @Optional() private readonly memoryPrompts?: PromptMemoryBuilder,
    @Optional() private readonly greetings?: GreetingService,
  ) {}

  async load(streamSid: string) {
    const callSession = await this.sessions.findCallSessionByStreamSid(streamSid);
    if (
      !callSession ||
      callSession.organizationId !== callSession.call.organizationId ||
      callSession.call.agent.status !== "ACTIVE" ||
      callSession.call.agent.deletedAt
    ) {
      throw new NotFoundException("Active agent context not found for media stream.");
    }

    const agent = callSession.call.agent;
    const context: RealtimeAgentContext = {
      organizationId: callSession.organizationId,
      callId: callSession.callId,
      callSessionId: callSession.id,
      callerNumber: callSession.call.callerNumber,
      calledNumber: callSession.call.calledNumber,
      callDirection: callSession.call.direction,
      outboundReasonType:
        callSession.call.outboundCall?.reasonType ?? jsonString(callSession.call.metadata, "reasonType"),
      outboundReasonDescription:
        callSession.call.outboundCall?.reasonDescription ??
        jsonString(callSession.call.metadata, "reasonDescription"),
      organizationName: callSession.call.organization.name,
      organizationIndustry: callSession.call.organization.industry,
      organizationCountry: callSession.call.organization.country,
      organizationTimezone: callSession.call.organization.timezone,
      organizationBusinessDescription: callSession.call.organization.businessDescription,
      organizationBrandVoice: callSession.call.organization.brandVoice,
      organizationValueProposition: callSession.call.organization.valueProposition,
      organizationPromptInstructions: callSession.call.organization.promptInstructions,
      customerName:
        callSession.call.outboundCall?.lead?.contact.name ??
        safePersonName(callSession.call.outboundCall?.customerProfile?.name) ??
        null,
      customerCompany: callSession.call.outboundCall?.customerProfile?.company ?? null,
      customerNotes: callSession.call.outboundCall?.customerProfile?.notes ?? null,
      customerRecognized: Boolean(
        callSession.call.outboundCall?.lead?.contact.name ??
          safePersonName(callSession.call.outboundCall?.customerProfile?.name),
      ),
      leadId: callSession.call.outboundCall?.lead?.id ?? null,
      leadName: callSession.call.outboundCall?.lead?.contact.name ?? null,
      leadCompany: callSession.call.outboundCall?.lead?.contact.company ?? null,
      leadPhone: callSession.call.outboundCall?.lead?.contact.phone ?? null,
      leadEmail: callSession.call.outboundCall?.lead?.contact.email ?? null,
      leadSource: callSession.call.outboundCall?.lead?.source ?? null,
      leadNotes: callSession.call.outboundCall?.lead?.notes ?? null,
      leadStatus: callSession.call.outboundCall?.lead?.status ?? null,
      campaignName: callSession.call.outboundCall?.campaignTarget?.campaign.name ?? null,
      campaignType: callSession.call.outboundCall?.campaignTarget?.campaign.campaignType ?? null,
      campaignDescription: callSession.call.outboundCall?.campaignTarget?.campaign.description ?? null,
      campaignPromptInstructions: callSession.call.outboundCall?.campaignTarget?.campaign.promptInstructions ?? null,
      campaignOffer: callSession.call.outboundCall?.campaignTarget?.campaign.offer ?? null,
      campaignObjective: callSession.call.outboundCall?.campaignTarget?.campaign.callObjective ?? null,
      campaignTargetAudience: callSession.call.outboundCall?.campaignTarget?.campaign.targetAudience ?? null,
      campaignCallToAction: callSession.call.outboundCall?.campaignTarget?.campaign.callToAction ?? null,
      campaignQualificationQuestions: jsonStringArray(
        callSession.call.outboundCall?.campaignTarget?.campaign.qualificationQuestions,
      ),
      campaignObjectionHandling: jsonRecord(
        callSession.call.outboundCall?.campaignTarget?.campaign.objectionHandling,
      ),
      upcomingAppointmentAt:
        callSession.call.appointments[0]?.startTime.toISOString() ?? null,
      ...crmSalesCallField(callSession.call.outboundCall?.metadata),
      ...(callSession.call.outboundCall?.integrationClientId &&
      jsonRecord(callSession.call.outboundCall.metadata)?.crm
        ? {
            crmCall: {
              outboundCallId: callSession.call.outboundCall.id,
              integrationClientId: callSession.call.outboundCall.integrationClientId,
              externalLeadId: callSession.call.outboundCall.externalLeadId ?? null,
            },
          }
        : {}),
      ...(jsonRecord(callSession.call.outboundCall?.metadata)?.testCall === true ? { testCall: true } : {}),
      agentId: agent.id,
      agentName: agent.name,
      agentUpdatedAt: agent.updatedAt?.toISOString(),
      systemPrompt: agent.systemPrompt,
      language: agent.language,
      voice: mapRealtimeVoice(agent.voice),
      knowledgeBaseIds: agent.knowledgeBases.map((knowledgeBase) => knowledgeBase.id),
      knowledgeBaseUpdatedAt: agent.knowledgeBases
        .map((knowledgeBase) => knowledgeBase.updatedAt?.toISOString())
        .filter((value): value is string => Boolean(value)),
    };

    return context;
  }

  async memoryInstructions(
    context: TenantContext,
    conversationId: string,
    realtime?: RealtimeAgentContext,
  ) {
    return (await this.memoryBundle(context, conversationId, realtime)).instructions;
  }

  async memoryBundle(
    context: TenantContext,
    conversationId: string,
    realtime?: RealtimeAgentContext,
  ) {
    const [memory, priorSummaries] = await Promise.all([
      this.memory.getPromptMemory(context, conversationId),
      realtime?.callerNumber && !this.customerMemory
        ? this.sessions.recentCustomerSummaries(
            context.organizationId,
            realtime.callerNumber,
            realtime.callId,
          )
        : Promise.resolve([]),
    ]);
    const customer =
      realtime?.callerNumber && this.customerMemory
        ? await this.customerMemory.buildForPhone({
            organizationId: context.organizationId,
            phone: realtime.callerNumber,
            interactionId: realtime.callId,
            excludeCallId: realtime.callId,
            channel: "VOICE",
          })
        : null;
    const facts = memory.facts.map((fact) => `${fact.factKey}: ${fact.factValue}`).join("\n");
    const priorCalls = priorSummaries
      .map(
        (summary) =>
          `${summary.generatedAt.toISOString()}: ${summary.summary} Intent: ${summary.intent}. Outcome: ${summary.outcome}.${summary.nextAction ? ` Next action: ${summary.nextAction}` : ""}`,
      )
      .join("\n");

    const instructions = [
      memory.summary ? `Conversation memory:\n${memory.summary}` : "",
      facts ? `Known facts:\n${facts}` : "",
      customer?.recognized ? customer.promptContext : "",
      priorCalls
        ? `Recent customer call context:\n${priorCalls}\nUse this only for relevant personalization. Do not assume old details are still current.`
        : "",
    ]
      .filter(Boolean)
      .join("\n\n");
    const greetingDecision =
      this.greetings && realtime
        ? await this.greetings.build({
            organizationId: context.organizationId,
            interactionId: realtime.callId,
            channel: "VOICE",
            memory: customer,
          })
        : null;
    return {
      instructions,
      customerMemory: customer,
      greetingInstructions: greetingDecision?.instructions ?? (
        customer?.recognized && this.memoryPrompts
          ? this.memoryPrompts.personalizedGreeting(customer)
          : null
      ),
      greetingDecision,
    };
  }

  async recordMemoryPromptInjection(
    realtime: RealtimeAgentContext,
    customerProfileId: string,
    personalizedGreeting: boolean,
  ) {
    await this.customerMemory?.recordPromptInjection({
      organizationId: realtime.organizationId,
      customerProfileId,
      interactionId: realtime.callId,
      channel: "VOICE",
      personalizedGreeting,
    });
  }
}

function crmSalesCallField(metadata: unknown): { crmSalesCall?: CrmSalesCallContext } {
  const crm = jsonRecord(jsonRecord(metadata)?.crm);
  if (!crm) return {};
  const context = jsonRecord(crm.context) ?? {};
  const lead = jsonRecord(crm.lead) ?? {};
  return {
    crmSalesCall: {
      callerName: jsonString(context, "callerName"),
      leadName: jsonString(lead, "name"),
      leadCompany: jsonString(lead, "company"),
      product: jsonString(context, "product"),
      productDetails: jsonString(context, "productDetails"),
      pitch: jsonString(context, "pitch"),
      offers: jsonStringArray(context.offers) ?? [],
      faqs: jsonPairs(context.faqs, "question", "answer"),
      objections: jsonPairs(context.objections, "objection", "answer").map(({ question, answer }) => ({
        objection: question,
        answer,
      })),
      callToAction: jsonString(context, "callToAction"),
      history: jsonString(context, "history"),
      neverSay: jsonStringArray(context.neverSay) ?? [],
    },
  };
}

function jsonPairs(value: unknown, questionKey: string, answerKey: string) {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    const record = jsonRecord(item);
    const question = record ? jsonString(record, questionKey) : null;
    const answer = record ? jsonString(record, answerKey) : null;
    return question && answer ? [{ question, answer }] : [];
  });
}

function jsonString(value: unknown, key: string) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const result = (value as Record<string, unknown>)[key];
  return typeof result === "string" ? result : null;
}

function jsonStringArray(value: unknown) {
  if (!Array.isArray(value)) return null;
  return value.filter((item): item is string => typeof item === "string" && Boolean(item.trim()));
}

function jsonRecord(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function safePersonName(value?: string | null) {
  const name = value?.trim();
  if (!name) return null;
  const digits = name.replace(/[^\d]/g, "");
  return digits.length >= 7 && /^[+\d().\s-]+$/.test(name) ? null : name;
}

export function mapRealtimeVoice(voice: string): RealtimeVoice {
  const normalized = voice.toLowerCase();
  if (
    normalized === "alloy" ||
    normalized === "echo" ||
    normalized === "shimmer" ||
    normalized === "verse" ||
    normalized === "cedar" ||
    normalized === "coral"
  ) {
    return normalized;
  }

  const legacyMap: Record<string, RealtimeVoice> = {
    fable: "verse",
    onyx: "cedar",
    nova: "coral",
  };
  return legacyMap[normalized] ?? "alloy";
}
