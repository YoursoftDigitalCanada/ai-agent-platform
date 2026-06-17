import { Controller, Delete, Get, Param, ParseUUIDPipe, Query, UseGuards } from "@nestjs/common";
import { CurrentUser } from "../../common/decorators/current-user.decorator";
import { JwtAuthGuard } from "../../common/guards/jwt-auth.guard";
import type { JwtPayload } from "../auth/auth.types";
import { TenantService } from "../tenant/tenant.service";
import { ListLeadsQueryDto } from "./dto/lead.dto";
import { LeadService } from "./lead.service";

@UseGuards(JwtAuthGuard)
@Controller()
export class LeadController {
  constructor(
    private readonly leads: LeadService,
    private readonly tenant: TenantService,
  ) {}

  @Get("leads")
  listLeads(@CurrentUser() user: JwtPayload, @Query() query: ListLeadsQueryDto) {
    return this.leads.list(this.tenant.fromUser(user), query);
  }

  @Get("leads/:id")
  getLead(@CurrentUser() user: JwtPayload, @Param("id", ParseUUIDPipe) leadId: string) {
    return this.leads.getById(this.tenant.fromUser(user), leadId);
  }

  @Delete("leads/:id")
  deleteLead(@CurrentUser() user: JwtPayload, @Param("id", ParseUUIDPipe) leadId: string) {
    return this.leads.delete(this.tenant.fromUser(user), leadId);
  }

  @Get("contacts")
  listContacts(@CurrentUser() user: JwtPayload, @Query() query: ListLeadsQueryDto) {
    return this.leads.listContacts(this.tenant.fromUser(user), query);
  }

  @Get("contacts/:id")
  getContact(@CurrentUser() user: JwtPayload, @Param("id", ParseUUIDPipe) contactId: string) {
    return this.leads.getContactById(this.tenant.fromUser(user), contactId);
  }
}
