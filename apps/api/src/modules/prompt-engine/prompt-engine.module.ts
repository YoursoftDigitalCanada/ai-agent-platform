import { Global, Module } from "@nestjs/common";
import { AuthModule } from "../auth/auth.module";
import { TenantModule } from "../tenant/tenant.module";
import { ToolModule } from "../tool/tool.module";
import { PromptAuditService } from "./audit/prompt-audit.service";
import { PromptCacheService } from "./cache/prompt-cache.service";
import { PromptMemoryInjector } from "./memory/prompt-memory-injector.service";
import { PromptOrchestrator } from "./orchestrator/prompt-orchestrator.service";
import { PromptTemplateController } from "./prompt-template.controller";
import { PromptResolver } from "./orchestrator/prompt-resolver.service";
import { PromptTemplateService } from "./templates/prompt-template.service";
import { PromptVariableService } from "./variables/prompt-variable.service";
import { PromptVersionService } from "./versioning/prompt-version.service";
import { RealtimePromptPreviewService } from "./preview/realtime-prompt-preview.service";

@Global()
@Module({
  imports: [AuthModule, TenantModule, ToolModule],
  controllers: [PromptTemplateController],
  providers: [
    PromptOrchestrator,
    PromptResolver,
    PromptTemplateService,
    PromptVariableService,
    PromptMemoryInjector,
    PromptCacheService,
    PromptAuditService,
    PromptVersionService,
    RealtimePromptPreviewService,
  ],
  exports: [
    PromptOrchestrator,
    PromptResolver,
    PromptTemplateService,
    PromptVariableService,
    PromptMemoryInjector,
    PromptCacheService,
    PromptAuditService,
    PromptVersionService,
    RealtimePromptPreviewService,
  ],
})
export class PromptEngineModule {}
