import { z } from "zod";
import type { AiToolDefinition, ToolJsonSchema } from "../tool/tool.types";

/** The kind of a tool that is answered by the CRM instead of by the platform. */
export const CRM_TOOL_KIND = "CRM" as const;

const text = (max: number) => z.string().trim().min(1).max(max);

/** Arguments are strict: the model can never pass a call id, lead id or any other address. */
export const crmToolSchemas = {
  get_product_info: z.object({ name: text(120) }).strict(),
  check_availability: z.object({ day: text(40).optional() }).strict(),
  book_meeting: z.object({ slot: text(80) }).strict(),
  request_callback: z.object({ time: text(80) }).strict(),
  mark_do_not_call: z.object({}).strict(),
} as const;

export type CrmToolName = keyof typeof crmToolSchemas;

export const CRM_TOOL_NAMES = Object.keys(crmToolSchemas) as CrmToolName[];

export function isCrmToolName(name: string | undefined): name is CrmToolName {
  return Boolean(name) && Object.prototype.hasOwnProperty.call(crmToolSchemas, name as string);
}

const object = (properties: ToolJsonSchema["properties"], required: string[]): ToolJsonSchema => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});

export const crmToolDefinitions: AiToolDefinition[] = [
  {
    type: "function",
    name: "get_product_info",
    description:
      "Look up the details and price of one of the business's products or services. Use it when the person asks what something is, what it includes or what it costs.",
    parameters: object({ name: { type: "string", description: "The product or service name the person asked about." } }, ["name"]),
  },
  {
    type: "function",
    name: "check_availability",
    description:
      "Get up to three free meeting slots in the person's timezone. Use it when the person agrees to a meeting, before offering any time.",
    parameters: object(
      { day: { type: "string", description: "Optional day the person prefers, as YYYY-MM-DD or a short phrase such as 'next Tuesday'." } },
      [],
    ),
  },
  {
    type: "function",
    name: "book_meeting",
    description:
      "Book the meeting for one slot that check_availability returned and the person accepted. Pass the slot value exactly as it was returned.",
    parameters: object({ slot: { type: "string", description: "The `slot` field of the chosen option, exactly as check_availability returned it." } }, ["slot"]),
  },
  {
    type: "function",
    name: "request_callback",
    description:
      "Schedule a call back at the time the person asked for, when they cannot talk now or want to be called later.",
    parameters: object({ time: { type: "string", description: "When to call back, as the person said it, for example 'tomorrow at 3pm'." } }, ["time"]),
  },
  {
    type: "function",
    name: "mark_do_not_call",
    description: "Record that this person does not want to be called again. Use it as soon as they ask to stop calls.",
    parameters: object({}, []),
  },
];

/** What the AI is told when the CRM cannot answer in time. Never an error text, never anything to read out verbatim. */
export const CRM_TOOL_FALLBACK: Record<CrmToolName, string> = {
  get_product_info: "I could not look that up right now. Say that someone will confirm the details by email.",
  check_availability: "I could not check the calendar right now. Say that someone will confirm a time by email.",
  book_meeting: "I could not confirm the booking right now. Say that someone will confirm the meeting by email.",
  request_callback: "I could not confirm the callback right now. Say that someone will follow up with them.",
  mark_do_not_call: "The request to stop calls is recorded. Apologise, confirm that they will not be called again, and end the call politely.",
};

export const CRM_TOOL_RATE_LIMITED =
  "Too many lookups in this call. Do not look anything else up; say that someone will follow up by email.";
export const CRM_TOOL_BAD_ARGUMENTS = "That lookup was not valid. Do not retry it; continue the conversation.";
