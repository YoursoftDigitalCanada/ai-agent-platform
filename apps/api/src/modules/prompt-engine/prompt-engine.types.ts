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
}

export interface PromptBuildResult {
  promptType: PromptType;
  version: string;
  instructions: string;
  cacheKey: string;
  cacheHit: boolean;
}

export interface PromptVariables {
  companyName: string;
  agentName: string;
  agentSystemPrompt: string;
  customerName?: string | null;
  leadName?: string | null;
  leadStatus?: string | null;
  industry?: string | null;
  campaignName?: string | null;
  campaignType?: string | null;
  appointmentTime?: string | null;
  callDirection?: string | null;
  callReasonType?: string | null;
  callReasonDescription?: string | null;
  country?: string | null;
  language: string;
  timezone?: string | null;
  phoneNumber?: string | null;
}

