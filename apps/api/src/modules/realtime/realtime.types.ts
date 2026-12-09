export type RealtimeVoice = "alloy" | "echo" | "shimmer" | "verse" | "cedar" | "coral";

/** Sales-call details the CRM sent with the call request (OutboundCall.metadata.crm). */
export interface CrmSalesCallContext {
  callerName: string | null;
  leadName: string | null;
  leadCompany: string | null;
  product: string | null;
  productDetails: string | null;
  pitch: string | null;
  offers: string[];
  faqs: Array<{ question: string; answer: string }>;
  objections: Array<{ objection: string; answer: string }>;
  callToAction: string | null;
  history: string | null;
  neverSay: string[];
}

export interface RealtimeAgentContext {
  organizationId: string;
  callId: string;
  callSessionId: string;
  callerNumber?: string;
  calledNumber?: string;
  callDirection?: "INBOUND" | "OUTBOUND";
  outboundReasonType?: string | null;
  outboundReasonDescription?: string | null;
  organizationName?: string;
  organizationIndustry?: string | null;
  organizationCountry?: string | null;
  organizationTimezone?: string | null;
  organizationBusinessDescription?: string | null;
  organizationBrandVoice?: string | null;
  organizationValueProposition?: string | null;
  organizationPromptInstructions?: string | null;
  customerName?: string | null;
  customerRecognized?: boolean;
  customerCompany?: string | null;
  customerNotes?: string | null;
  leadId?: string | null;
  leadName?: string | null;
  leadCompany?: string | null;
  leadPhone?: string | null;
  leadEmail?: string | null;
  leadSource?: string | null;
  leadNotes?: string | null;
  leadStatus?: string | null;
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
  upcomingAppointmentAt?: string | null;
  /** Present only for calls started through the CRM integration. */
  crmSalesCall?: CrmSalesCallContext;
  /**
   * The CRM call this live call belongs to. Present only for calls started through the CRM integration; it decides
   * whether the CRM tools are registered and which lead they may touch. Never taken from the model.
   */
  crmCall?: { outboundCallId: string; integrationClientId: string; externalLeadId: string | null };
  /** True only for the owner's connection test call: the agent says it is a test call and hangs up. */
  testCall?: boolean;
  agentId: string;
  agentName: string;
  agentUpdatedAt?: string;
  systemPrompt: string;
  language: string;
  voice: RealtimeVoice;
  knowledgeBaseIds: string[];
  knowledgeBaseUpdatedAt?: string[];
}

export interface RealtimeConnection {
  realtimeSessionId: string;
  streamSid: string;
  callSid: string;
  conversationId: string;
  context: RealtimeAgentContext;
  sendToTwilio: (event: Record<string, unknown>) => boolean;
  closeTwilio: () => void;
  endCall?: () => Promise<void>;
  ready: boolean;
  /** The CRM tools were registered for this live call (a CRM-started call only). */
  crmTools?: boolean;
  startupAudio: string[];
  inputAudioOriginAt?: number;
  startupKnowledgeWarm?: boolean;
  startupStartedAt?: number;
  coldStart?: boolean;
  lastInputAudioAt?: number;
  inputGapTimer?: NodeJS.Timeout;
}

export interface OpenAiRealtimeEvent {
  type: string;
  session?: { id?: string };
  delta?: string;
  transcript?: string;
  item?: {
    id?: string;
    type?: string;
    role?: string;
    call_id?: string;
    name?: string;
    arguments?: string;
  };
  call_id?: string;
  name?: string;
  arguments?: string;
  response?: {
    id?: string;
    usage?: {
      input_tokens?: number;
      output_tokens?: number;
      total_tokens?: number;
    };
  };
  error?: {
    message?: string;
    type?: string;
    code?: string;
  };
  audio_start_ms?: number;
  audio_end_ms?: number;
}
