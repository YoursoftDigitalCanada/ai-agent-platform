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
  { key: "lead_status", label: "Lead status", description: "Current CRM lead status.", example: "QUALIFIED" },
  { key: "industry", label: "Industry", description: "Organization industry.", example: "Roofing" },
  { key: "campaign_name", label: "Campaign name", description: "Campaign name when the call comes from a campaign.", example: "June roof estimate follow-up" },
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
