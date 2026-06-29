export interface PromptVariableDefinition {
  key: string;
  label: string;
  description: string;
  example: string;
  required?: boolean;
}

export const PROMPT_VARIABLES: PromptVariableDefinition[] = [
  {
    key: "agent_name",
    label: "Agent name",
    description: "The AI employee name selected on the agent.",
    example: "Sarah",
    required: true,
  },
  {
    key: "company_name",
    label: "Company name",
    description: "The tenant organization or business name.",
    example: "ABC Roofing",
    required: true,
  },
  {
    key: "agent_system_prompt",
    label: "Agent instructions",
    description: "The agent-specific business role, offer, rules, and tone configured on the agent.",
    example: "You represent Zodo CRM for roofing companies and can help generate roof estimates in minutes.",
    required: true,
  },
  { key: "customer_name", label: "Customer name", description: "Resolved customer profile name.", example: "John Smith" },
  { key: "lead_name", label: "Lead name", description: "Lead/contact name for outbound calls.", example: "John Smith" },
  { key: "lead_company", label: "Lead company", description: "Company attached to the lead contact.", example: "ABC Roofing" },
  { key: "lead_phone", label: "Lead phone", description: "Normalized lead phone number.", example: "+14165550100" },
  { key: "lead_email", label: "Lead email", description: "Lead email address.", example: "john@example.com" },
  { key: "lead_source", label: "Lead source", description: "CRM lead source.", example: "IMPORT" },
  { key: "lead_notes", label: "Lead notes", description: "Current lead notes.", example: "Interested in faster estimates." },
  { key: "lead_status", label: "Lead status", description: "Current CRM lead status.", example: "QUALIFIED" },
  { key: "customer_company", label: "Customer company", description: "Company from the unified customer profile.", example: "ABC Roofing" },
  { key: "customer_notes", label: "Customer notes", description: "Notes from the unified customer profile.", example: "Prefers morning calls." },
  { key: "industry", label: "Industry", description: "Organization industry.", example: "Roofing" },
  { key: "business_description", label: "Business description", description: "Tenant-managed business description.", example: "We help roofing companies generate roof estimates quickly." },
  { key: "brand_voice", label: "Brand voice", description: "Tenant-managed voice and tone guidance.", example: "Confident, helpful, and concise." },
  { key: "value_proposition", label: "Value proposition", description: "Tenant-managed core value proposition.", example: "Generate accurate roof estimates in minutes." },
  { key: "organization_prompt_instructions", label: "Organization prompt instructions", description: "Tenant-managed global prompt instructions.", example: "Focus on booking qualified product demos." },
  { key: "campaign_name", label: "Campaign name", description: "Campaign name when the call comes from a campaign.", example: "June roof estimate follow-up" },
  { key: "campaign_description", label: "Campaign description", description: "Campaign description or summary.", example: "Outbound demo campaign for roofing companies." },
  { key: "campaign_prompt_instructions", label: "Campaign prompt instructions", description: "Campaign-specific speaking instructions.", example: "Ask if now is a good time, explain the roof estimate demo, then offer to book." },
  { key: "campaign_offer", label: "Campaign offer", description: "Offer or value proposition for the campaign.", example: "Generate roof estimates in minutes." },
  { key: "campaign_objective", label: "Campaign objective", description: "Business objective for the campaign.", example: "Book a product demo." },
  { key: "campaign_target_audience", label: "Campaign target audience", description: "Audience the campaign is intended for.", example: "Roofing company owners and estimators." },
  { key: "campaign_call_to_action", label: "Campaign call to action", description: "Preferred CTA for the call.", example: "Would you be open to a quick demo?" },
  { key: "campaign_qualification_questions", label: "Campaign qualification questions", description: "Campaign qualification questions as a compact list.", example: "What estimating tool do you use today?; How many estimates do you send weekly?" },
  { key: "campaign_objection_handling", label: "Campaign objection handling", description: "Campaign objection handling rules.", example: "Too busy: Offer a 15-minute demo; Not interested: Ask permission to send details." },
  { key: "appointment_time", label: "Appointment time", description: "Upcoming or relevant appointment time.", example: "June 30 at 10:00 AM" },
  { key: "call_reason", label: "Call reason", description: "Human-readable reason for an outbound call.", example: "Customer requested a roof estimate follow-up." },
  { key: "country", label: "Country", description: "Organization country code.", example: "CA" },
  { key: "timezone", label: "Timezone", description: "Organization timezone.", example: "America/Toronto" },
  { key: "phone_number", label: "Phone number", description: "The number dialed or called.", example: "+14165550100" },
];

export const PROMPT_VARIABLE_KEYS = new Set(PROMPT_VARIABLES.map((variable) => variable.key));

export function extractPromptVariables(input: string): string[] {
  return Array.from(input.matchAll(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g)).map((match) => match[1]);
}
