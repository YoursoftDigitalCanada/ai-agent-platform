import { Global, Module } from "@nestjs/common";
import { PromptAuditService } from "./audit/prompt-audit.service";
import { PromptCacheService } from "./cache/prompt-cache.service";
import { PromptComplianceService } from "./compliance/prompt-compliance.service";
import { PromptMemoryInjector } from "./memory/prompt-memory-injector.service";
import { PromptOrchestrator } from "./orchestrator/prompt-orchestrator.service";
import { PromptResolver } from "./orchestrator/prompt-resolver.service";
import { PromptTemplateService } from "./templates/prompt-template.service";
import { PromptVariableService } from "./variables/prompt-variable.service";
import { PromptVersionService } from "./versioning/prompt-version.service";

@Global()
@Module({
  providers: [
    PromptOrchestrator,
    PromptResolver,
    PromptTemplateService,
    PromptVariableService,
    PromptMemoryInjector,
    PromptComplianceService,
    PromptCacheService,
    PromptAuditService,
    PromptVersionService,
  ],
  exports: [
    PromptOrchestrator,
    PromptResolver,
    PromptTemplateService,
    PromptVariableService,
    PromptMemoryInjector,
    PromptComplianceService,
    PromptCacheService,
    PromptAuditService,
    PromptVersionService,
  ],
})
export class PromptEngineModule {}

