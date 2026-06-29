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
      campaignName: context.campaignName,
      campaignType: context.campaignType,
      appointmentTime: context.upcomingAppointmentAt,
      callDirection: context.callDirection,
      callReasonType: context.outboundReasonType,
      callReasonDescription: context.outboundReasonDescription,
      country: context.organizationCountry,
      language: context.language || "en",
      timezone: context.organizationTimezone,
      phoneNumber: context.calledNumber,
    };
  }
}

