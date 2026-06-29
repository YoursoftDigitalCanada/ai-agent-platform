import type { PromptVariables } from "../../prompt-engine.types";

export function conversationRulesPrompt(vars: PromptVariables) {
  return [
    languageInstruction(vars.language),
    "You are speaking on a phone call. Begin speaking promptly.",
    "Prefer one or two short sentences, then let the customer respond.",
    "Complete every sentence before stopping.",
    "Do not repeat the customer's question. Use brief acknowledgement only when a slow tool is genuinely still running.",
    "If knowledge is unavailable or does not contain an answer, say that clearly and continue helpfully.",
  ].join("\n");
}

export function languageInstruction(language: string) {
  const label = languageLabel(language);
  return `Respond naturally and concisely in ${label} only for the entire response. Do not switch languages unless the caller explicitly asks.`;
}

function languageLabel(language: string) {
  const normalized = language.trim().toLowerCase();
  const map: Record<string, string> = {
    en: "English",
    "en-us": "English",
    "en-ca": "English",
    english: "English",
    hi: "Hindi",
    "hi-in": "Hindi",
    hindi: "Hindi",
    fr: "French",
    "fr-ca": "French",
  };
  return map[normalized] ?? (language.trim() || "English");
}

