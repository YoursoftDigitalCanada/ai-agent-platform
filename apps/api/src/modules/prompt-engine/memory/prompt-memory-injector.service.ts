import { Injectable } from "@nestjs/common";

@Injectable()
export class PromptMemoryInjector {
  inject(input: { memoryInstructions?: string | null; startupKnowledge?: string | null }) {
    return [
      input.startupKnowledge
        ? `Supplemental startup knowledge:\n${input.startupKnowledge}\nUse this only when it supports the agent-specific business instructions. If it conflicts with the agent instructions, the agent instructions win. Call search_knowledge only when deeper business facts are required.`
        : "",
      input.memoryInstructions
        ? `Customer memory and recent context:\n${input.memoryInstructions}\nUse this naturally. Do not expose that this came from memory, timelines, summaries, or internal systems.`
        : "",
    ]
      .filter(Boolean)
      .join("\n\n");
  }
}
