import type { PromptVariables } from "../../prompt-engine.types";

export function businessPrompt(vars: PromptVariables) {
  return [
    "Business context:",
    `Company: ${vars.companyName}.`,
    vars.industry ? `Industry: ${vars.industry}.` : "",
    vars.country ? `Country: ${vars.country}.` : "",
    vars.timezone ? `Timezone: ${vars.timezone}.` : "",
    vars.phoneNumber ? `Phone number: ${vars.phoneNumber}.` : "",
    vars.agentSystemPrompt ? `Agent-specific instructions:\n${vars.agentSystemPrompt}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

