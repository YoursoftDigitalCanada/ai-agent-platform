import { Injectable, NotFoundException } from "@nestjs/common";
import { PrismaService } from "../../../database/prisma.service";
import type { TenantContext } from "../../tenant/tenant.service";
import { ToolRegistryService } from "../../tool/tool-registry.service";
import type { RealtimeAgentContext, RealtimeVoice } from "../../realtime/realtime.types";
import type { PreviewRealtimePromptDto } from "../dto/prompt-template.dto";
import { PromptOrchestrator } from "../orchestrator/prompt-orchestrator.service";
import { PromptVariableService } from "../variables/prompt-variable.service";

@Injectable()
export class RealtimePromptPreviewService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly orchestrator: PromptOrchestrator,
    private readonly variables: PromptVariableService,
    private readonly toolRegistry: ToolRegistryService,
  ) {}

  async preview(context: TenantContext, input: PreviewRealtimePromptDto) {
    const realtime = await this.buildContext(context, input);
    const availableToolNames = this.toolRegistry.all().map((tool) => tool.name);
    const result = await this.orchestrator.build({
      context: realtime,
      memoryInstructions: previewMemory(realtime),
      startupKnowledge: previewKnowledge(realtime),
      availableToolNames,
      audit: false,
      cache: false,
    });
    const variables = this.variables.build(realtime);

    return {
      promptType: result.promptType,
      version: result.version,
      layers: result.layers ?? [],
      finalInstructions: result.instructions,
      variables,
      warnings: warningsFor(realtime, input),
    };
  }

  private async buildContext(context: TenantContext, input: PreviewRealtimePromptDto): Promise<RealtimeAgentContext> {
    const [organization, agent, campaign, lead, customer] = await Promise.all([
      this.prisma.organization.findFirst({
        where: { id: context.organizationId, deletedAt: null },
        select: {
          id: true,
          name: true,
          industry: true,
          country: true,
          timezone: true,
          businessDescription: true,
          brandVoice: true,
          valueProposition: true,
          promptInstructions: true,
        },
      }),
      this.prisma.agent.findFirst({
        where: { id: input.agentId, organizationId: context.organizationId, deletedAt: null },
        select: {
          id: true,
          name: true,
          systemPrompt: true,
          language: true,
          voice: true,
          updatedAt: true,
          knowledgeBases: {
            where: { deletedAt: null, status: "ACTIVE" },
            select: { id: true, updatedAt: true },
          },
        },
      }),
      input.campaignId
        ? this.prisma.campaign.findFirst({
            where: { id: input.campaignId, organizationId: context.organizationId },
            select: {
              id: true,
              name: true,
              description: true,
              campaignType: true,
              promptInstructions: true,
              offer: true,
              callObjective: true,
              targetAudience: true,
              qualificationQuestions: true,
              objectionHandling: true,
              callToAction: true,
            },
          })
        : Promise.resolve(null),
      input.leadId
        ? this.prisma.lead.findFirst({
            where: { id: input.leadId, organizationId: context.organizationId, deletedAt: null },
            select: {
              id: true,
              status: true,
              source: true,
              notes: true,
              contact: { select: { name: true, phone: true, email: true, company: true } },
            },
          })
        : Promise.resolve(null),
      input.customerProfileId
        ? this.prisma.customerProfile.findFirst({
            where: { id: input.customerProfileId, organizationId: context.organizationId },
            select: { id: true, name: true, phone: true, email: true, company: true, notes: true, leadStatus: true },
          })
        : Promise.resolve(null),
    ]);

    if (!organization) throw new NotFoundException("Organization not found.");
    if (!agent) throw new NotFoundException("Agent not found.");
    if (input.campaignId && !campaign) throw new NotFoundException("Campaign not found.");
    if (input.leadId && !lead) throw new NotFoundException("Lead not found.");
    if (input.customerProfileId && !customer) throw new NotFoundException("Customer not found.");

    return {
      organizationId: organization.id,
      callId: "preview-call",
      callSessionId: "preview-session",
      callerNumber: lead?.contact.phone ?? customer?.phone ?? "+14165550100",
      calledNumber: "+14165550111",
      callDirection: input.callDirection,
      outboundReasonType: input.outboundReasonType ?? (campaign ? "SYSTEM_TRIGGER" : null),
      outboundReasonDescription: campaign ? `${campaign.campaignType.toLowerCase().replaceAll("_", " ")} campaign: ${campaign.name}` : null,
      organizationName: organization.name,
      organizationIndustry: organization.industry,
      organizationCountry: organization.country,
      organizationTimezone: organization.timezone,
      organizationBusinessDescription: organization.businessDescription,
      organizationBrandVoice: organization.brandVoice,
      organizationValueProposition: organization.valueProposition,
      organizationPromptInstructions: organization.promptInstructions,
      customerName: customer?.name ?? lead?.contact.name ?? null,
      customerRecognized: Boolean(customer),
      customerCompany: customer?.company ?? null,
      customerNotes: customer?.notes ?? null,
      leadId: lead?.id ?? null,
      leadName: lead?.contact.name ?? null,
      leadCompany: lead?.contact.company ?? null,
      leadPhone: lead?.contact.phone ?? null,
      leadEmail: lead?.contact.email ?? null,
      leadSource: lead?.source ?? null,
      leadNotes: lead?.notes ?? null,
      leadStatus: lead?.status ?? customer?.leadStatus ?? null,
      campaignName: campaign?.name ?? null,
      campaignType: campaign?.campaignType ?? input.campaignType ?? null,
      campaignDescription: campaign?.description ?? null,
      campaignPromptInstructions: campaign?.promptInstructions ?? null,
      campaignOffer: campaign?.offer ?? null,
      campaignObjective: campaign?.callObjective ?? null,
      campaignTargetAudience: campaign?.targetAudience ?? null,
      campaignCallToAction: campaign?.callToAction ?? null,
      campaignQualificationQuestions: jsonStringArray(campaign?.qualificationQuestions),
      campaignObjectionHandling: jsonRecord(campaign?.objectionHandling),
      agentId: agent.id,
      agentName: agent.name,
      agentUpdatedAt: agent.updatedAt?.toISOString(),
      systemPrompt: agent.systemPrompt,
      language: agent.language,
      voice: mapPreviewVoice(agent.voice),
      knowledgeBaseIds: agent.knowledgeBases.map((knowledgeBase) => knowledgeBase.id),
      knowledgeBaseUpdatedAt: agent.knowledgeBases
        .map((knowledgeBase) => knowledgeBase.updatedAt?.toISOString())
        .filter((value): value is string => Boolean(value)),
    };
  }
}

function previewMemory(context: RealtimeAgentContext) {
  return [
    context.customerName ? `Preview customer: ${context.customerName}` : "",
    context.leadName ? `Preview lead: ${context.leadName}` : "",
    context.leadStatus ? `Preview lead status: ${context.leadStatus}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

function previewKnowledge(context: RealtimeAgentContext) {
  return context.knowledgeBaseIds.length
    ? `Preview has ${context.knowledgeBaseIds.length} active knowledge base${context.knowledgeBaseIds.length === 1 ? "" : "s"}.`
    : null;
}

function warningsFor(context: RealtimeAgentContext, input: PreviewRealtimePromptDto) {
  return [
    input.callDirection === "OUTBOUND" && !input.leadId && !input.customerProfileId
      ? "Outbound previews are more accurate with a leadId or customerProfileId."
      : "",
    !input.campaignId && (input.campaignType || input.outboundReasonType)
      ? "No campaignId was provided, so campaign-specific prompt fields are omitted."
      : "",
    !context.organizationBusinessDescription && !context.organizationPromptInstructions
      ? "Organization prompt fields are empty."
      : "",
    context.campaignName && !context.campaignOffer && !context.campaignObjective
      ? "Campaign offer/objective fields are empty."
      : "",
  ].filter(Boolean);
}

function jsonStringArray(value: unknown) {
  if (!Array.isArray(value)) return null;
  return value.filter((item): item is string => typeof item === "string" && Boolean(item.trim()));
}

function jsonRecord(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function mapPreviewVoice(value: string): RealtimeVoice {
  if (["alloy", "echo", "shimmer", "verse", "cedar", "coral"].includes(value)) return value as RealtimeVoice;
  return "alloy";
}
