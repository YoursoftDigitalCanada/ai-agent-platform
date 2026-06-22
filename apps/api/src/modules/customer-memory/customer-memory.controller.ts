import { Controller, Get, Param, ParseUUIDPipe, UseGuards } from "@nestjs/common";
import { CurrentUser } from "../../common/decorators/current-user.decorator";
import { JwtAuthGuard } from "../../common/guards/jwt-auth.guard";
import type { JwtPayload } from "../auth/auth.types";
import { TenantService } from "../tenant/tenant.service";
import { CustomerMemoryContextService } from "./customer-memory-context.service";

@UseGuards(JwtAuthGuard)
@Controller("customers/:id/memory-context")
export class CustomerMemoryController {
  constructor(
    private readonly memory: CustomerMemoryContextService,
    private readonly tenant: TenantService,
  ) {}

  @Get()
  get(@CurrentUser() user: JwtPayload, @Param("id", ParseUUIDPipe) id: string) {
    const context = this.tenant.fromUser(user);
    return this.memory.buildContext({
      organizationId: context.organizationId,
      customerProfileId: id,
      interactionId: `dashboard:${id}`,
      channel: "ADMIN",
      track: false,
    });
  }
}
