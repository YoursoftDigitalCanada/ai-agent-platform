import { Global, Module } from "@nestjs/common";
import { AuthModule } from "../auth/auth.module";
import { TenantModule } from "../tenant/tenant.module";
import { CustomerMemoryContextService } from "./customer-memory-context.service";
import { CustomerMemoryController } from "./customer-memory.controller";
import { PromptMemoryBuilder } from "./prompt-memory.builder";

@Global()
@Module({
  imports: [AuthModule, TenantModule],
  controllers: [CustomerMemoryController],
  providers: [CustomerMemoryContextService, PromptMemoryBuilder],
  exports: [CustomerMemoryContextService, PromptMemoryBuilder],
})
export class CustomerMemoryModule {}
