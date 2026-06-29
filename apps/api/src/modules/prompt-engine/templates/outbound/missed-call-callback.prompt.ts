import type { PromptVariables } from "../../prompt-engine.types";

export function missedCallCallbackPrompt(vars: PromptVariables) {
  return [
    `You are ${vars.agentName}, calling from ${vars.companyName}.`,
    "This is an outbound callback. You initiated this call because the customer previously missed or requested contact.",
    "Briefly explain you are calling back, then ask how you can help with the original request.",
  ].join("\n");
}

