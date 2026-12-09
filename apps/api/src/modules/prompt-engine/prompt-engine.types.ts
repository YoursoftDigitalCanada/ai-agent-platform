import type { RealtimeAgentContext } from "../realtime/realtime.types";

export type PromptType =
  | "INBOUND_RECEPTIONIST"
  | "INBOUND_SUPPORT"
  | "INBOUND_BOOKING"
  | "OUTBOUND_LEAD_QUALIFICATION"
  | "APPOINTMENT_REMINDER"
  | "QUOTE_FOLLOW_UP"
  | "REVIEW_REQUEST"
  | "MISSED_CALL_CALLBACK"
  | "RE_ENGAGEMENT"
  | "SALES_OUTREACH"
  | "CUSTOMER_SATISFACTION"
  | "GENERAL_CONVERSATION";

export interface PromptBuildInput {
  context: RealtimeAgentContext;
  memoryInstructions?: string | null;
  startupKnowledge?: string | null;
  availableToolNames?: string[];
  audit?: boolean;
  cache?: boolean;
}

export interface PromptLayer {
  key:
    | "base_platform"
    | "organization"
    | "agent_role"
    | "workflow"
    | "campaign"
    | "sales_call"
    | "lead_customer_context"
    | "tool_instructions"
    | "memory_knowledge"
    | "final_output_rules";
  title: string;
  content: string;
  source: string;
  enabled: boolean;
}

export interface PromptBuildResult {
  promptType: PromptType;
  version: string;
  instructions: string;
  cacheKey: string;
  cacheHit: boolean;
  layers?: PromptLayer[];
}

export interface PromptVariables {
  companyName: string;
  agentName: string;
  agentSystemPrompt: string;
  customerName?: string | null;
  leadName?: string | null;
  leadStatus?: string | null;
  industry?: string | null;
  businessDescription?: string | null;
  brandVoice?: string | null;
  valueProposition?: string | null;
  organizationPromptInstructions?: string | null;
  campaignName?: string | null;
  campaignType?: string | null;
  campaignDescription?: string | null;
  campaignPromptInstructions?: string | null;
  campaignOffer?: string | null;
  campaignObjective?: string | null;
  campaignTargetAudience?: string | null;
  campaignCallToAction?: string | null;
  campaignQualificationQuestions?: string[] | null;
  campaignObjectionHandling?: Record<string, unknown> | null;
  appointmentTime?: string | null;
  callDirection?: string | null;
  callReasonType?: string | null;
  callReasonDescription?: string | null;
  leadCompany?: string | null;
  leadPhone?: string | null;
  leadEmail?: string | null;
  leadSource?: string | null;
  leadNotes?: string | null;
  customerCompany?: string | null;
  customerNotes?: string | null;
  country?: string | null;
  language: string;
  timezone?: string | null;
  phoneNumber?: string | null;
}
