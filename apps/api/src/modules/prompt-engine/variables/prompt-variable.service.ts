import { Injectable } from "@nestjs/common";
import type { RealtimeAgentContext } from "../../realtime/realtime.types";
import type { PromptVariables } from "../prompt-engine.types";

@Injectable()
export class PromptVariableService {
  build(context: RealtimeAgentContext): PromptVariables {
    return {
      companyName: context.organizationName ?? "the business",
      agentName: context.agentName || "the AI employee",
      agentSystemPrompt: context.systemPrompt?.trim() ?? "",
      customerName: context.customerName,
      leadName: context.leadName ?? context.customerName,
      leadStatus: context.leadStatus,
      industry: context.organizationIndustry,
      businessDescription: context.organizationBusinessDescription,
      brandVoice: context.organizationBrandVoice,
      valueProposition: context.organizationValueProposition,
      organizationPromptInstructions: context.organizationPromptInstructions,
      campaignName: context.campaignName,
      campaignType: context.campaignType,
      campaignDescription: context.campaignDescription,
      campaignPromptInstructions: context.campaignPromptInstructions,
      campaignOffer: context.campaignOffer,
      campaignObjective: context.campaignObjective,
      campaignTargetAudience: context.campaignTargetAudience,
      campaignCallToAction: context.campaignCallToAction,
      campaignQualificationQuestions: context.campaignQualificationQuestions,
      campaignObjectionHandling: context.campaignObjectionHandling,
      appointmentTime: context.upcomingAppointmentAt,
      callDirection: context.callDirection,
      callReasonType: context.outboundReasonType,
      callReasonDescription: context.outboundReasonDescription,
      leadCompany: context.leadCompany,
      leadPhone: context.leadPhone,
      leadEmail: context.leadEmail,
      leadSource: context.leadSource,
      leadNotes: context.leadNotes,
      customerCompany: context.customerCompany,
      customerNotes: context.customerNotes,
      country: context.organizationCountry,
      language: context.language || "en",
      timezone: context.organizationTimezone,
      phoneNumber: context.calledNumber,
    };
  }
}
