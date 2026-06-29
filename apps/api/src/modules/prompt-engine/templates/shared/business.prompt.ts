import type { PromptVariables } from "../../prompt-engine.types";

export function businessPrompt(vars: PromptVariables) {
  return [
    "Authoritative business and offer context:",
    vars.agentSystemPrompt
      ? [
          "The following agent-specific instructions are the source of truth for what this agent sells, how the offer is positioned, and what business outcomes to emphasize.",
          "If these instructions conflict with a generic company description, campaign reason, memory, or startup knowledge, follow these agent-specific instructions.",
          `Agent-specific instructions:\n${vars.agentSystemPrompt}`,
        ].join("\n")
      : "",
    "Resolved runtime context:",
    `Company: ${vars.companyName}.`,
    vars.industry ? `Industry: ${vars.industry}.` : "",
    vars.country ? `Country: ${vars.country}.` : "",
    vars.timezone ? `Timezone: ${vars.timezone}.` : "",
    vars.phoneNumber ? `Phone number: ${vars.phoneNumber}.` : "",
  ]
    .filter(Boolean)
    .join("\n");
}
