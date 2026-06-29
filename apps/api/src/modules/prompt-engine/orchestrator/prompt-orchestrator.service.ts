import { Injectable } from "@nestjs/common";
import { businessPrompt } from "../templates/shared/business.prompt";
import { conversationRulesPrompt } from "../templates/shared/conversation-rules.prompt";
import type { PromptBuildInput, PromptBuildResult } from "../prompt-engine.types";
import { PromptAuditService } from "../audit/prompt-audit.service";
import { PromptCacheService } from "../cache/prompt-cache.service";
import { PromptComplianceService } from "../compliance/prompt-compliance.service";
import { PromptMemoryInjector } from "../memory/prompt-memory-injector.service";
import { PromptTemplateService } from "../templates/prompt-template.service";
import { PromptVariableService } from "../variables/prompt-variable.service";
import { PromptVersionService } from "../versioning/prompt-version.service";
import { PromptResolver } from "./prompt-resolver.service";

@Injectable()
export class PromptOrchestrator {
  constructor(
    private readonly resolver: PromptResolver,
    private readonly templates: PromptTemplateService,
    private readonly variables: PromptVariableService,
    private readonly memory: PromptMemoryInjector,
    private readonly compliance: PromptComplianceService,
    private readonly cache: PromptCacheService,
    private readonly audit: PromptAuditService,
    private readonly versions: PromptVersionService,
  ) {}

  async build(input: PromptBuildInput): Promise<PromptBuildResult> {
    const promptType = this.resolver.resolve(input.context);
    const variables = this.variables.build(input.context);
    const version = this.versions.current();
    const cacheKey = this.cache.key([
      input.context.organizationId,
      input.context.agentId,
      input.context.agentUpdatedAt ?? "agent",
      promptType,
      variables.language,
      variables.industry ?? "industry",
      version,
    ]);

    let cacheHit = false;
    let base = await this.cache.get(cacheKey);
    if (base) {
      cacheHit = true;
    } else {
      base = [
        this.templates.render(promptType, variables),
        businessPrompt(variables),
        conversationRulesPrompt(variables),
        this.compliance.instructions(),
      ].join("\n\n");
      await this.cache.set(cacheKey, base);
    }

    const instructions = [
      base,
      this.memory.inject({
        memoryInstructions: input.memoryInstructions,
        startupKnowledge: input.startupKnowledge,
      }),
      "Current task: continue this live conversation naturally and accomplish the selected prompt objective.",
      "Output rules: speak only what the customer should hear. Never narrate internal actions.",
    ]
      .filter(Boolean)
      .join("\n\n");

    void this.audit
      .record({
        organizationId: input.context.organizationId,
        callId: input.context.callId,
        promptType,
        version,
        cacheHit,
      })
      .catch(() => undefined);

    return { promptType, version, instructions, cacheKey, cacheHit };
  }
}

