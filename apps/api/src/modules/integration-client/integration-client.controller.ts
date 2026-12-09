import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post, UseGuards } from "@nestjs/common";
import { CurrentUser } from "../../common/decorators/current-user.decorator";
import { Roles } from "../../common/decorators/roles.decorator";
import { JwtAuthGuard } from "../../common/guards/jwt-auth.guard";
import { RolesGuard } from "../../common/guards/roles.guard";
import type { JwtPayload } from "../auth/auth.types";
import { TenantService } from "../tenant/tenant.service";
import { CreateIntegrationClientDto, UpdateIntegrationClientDto } from "./dto/integration-client.dto";
import { IntegrationClientService } from "./integration-client.service";

@UseGuards(JwtAuthGuard, RolesGuard)
@Roles("OWNER", "ADMIN")
@Controller("integration-clients")
export class IntegrationClientController {
  constructor(
    private readonly clients: IntegrationClientService,
    private readonly tenant: TenantService,
  ) {}

  @Get()
  list(@CurrentUser() user: JwtPayload) {
    return this.clients.list(this.tenant.fromUser(user));
  }

  @Post()
  create(@CurrentUser() user: JwtPayload, @Body() body: CreateIntegrationClientDto) {
    return this.clients.create(this.tenant.fromUser(user), body);
  }

  @Patch(":id")
  update(
    @CurrentUser() user: JwtPayload,
    @Param("id", ParseUUIDPipe) id: string,
    @Body() body: UpdateIntegrationClientDto,
  ) {
    return this.clients.update(this.tenant.fromUser(user), id, body);
  }

  @Post(":id/revoke")
  revoke(@CurrentUser() user: JwtPayload, @Param("id", ParseUUIDPipe) id: string) {
    return this.clients.revoke(this.tenant.fromUser(user), id);
  }

  @Post(":id/webhook-secret/rotate")
  rotateWebhookSecret(@CurrentUser() user: JwtPayload, @Param("id", ParseUUIDPipe) id: string) {
    return this.clients.rotateWebhookSecret(this.tenant.fromUser(user), id);
  }
}
