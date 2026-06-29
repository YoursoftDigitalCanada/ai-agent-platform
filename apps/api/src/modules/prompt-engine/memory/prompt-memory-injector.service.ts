import { Injectable } from "@nestjs/common";

@Injectable()
export class PromptMemoryInjector {
  inject(input: { memoryInstructions?: string | null; startupKnowledge?: string | null }) {
    return [
      input.startupKnowledge
        ? `Startup knowledge:\n${input.startupKnowledge}\nUse this when enough. Call search_knowledge only when deeper business facts are required.`
        : "",
      input.memoryInstructions
        ? `Customer memory and recent context:\n${input.memoryInstructions}\nUse this naturally. Do not expose that this came from memory, timelines, summaries, or internal systems.`
        : "",
    ]
      .filter(Boolean)
      .join("\n\n");
  }
}

