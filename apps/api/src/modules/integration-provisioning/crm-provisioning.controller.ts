import { BadRequestException, Body, Controller, Delete, Get, HttpCode, Param, PipeTransform, Put, UseGuards } from "@nestjs/common";
import { CrmProvisioningGuard } from "../../common/guards/crm-provisioning.guard";
import { CrmProvisioningService } from "./crm-provisioning.service";
import { AssignPhoneNumberDto, EXTERNAL_TENANT_ID_PATTERN, ProvisionTenantDto } from "./dto/provisioning.dto";

class ExternalTenantIdPipe implements PipeTransform<string, string> {
  transform(value: string) {
    if (!EXTERNAL_TENANT_ID_PATTERN.test(value)) {
      throw new BadRequestException("externalTenantId must be 1-128 characters: letters, digits, dot, dash, underscore or colon.");
    }
    return value;
  }
}

/** Server-to-server routes for the Sales CRM's one-click set-up. Off (404) unless CRM_PROVISIONING_SECRET is set. */
@UseGuards(CrmProvisioningGuard)
@Controller("provisioning/crm")
export class CrmProvisioningController {
  constructor(private readonly provisioning: CrmProvisioningService) {}

  @Put("tenants/:externalTenantId")
  @HttpCode(200)
  provision(@Param("externalTenantId", new ExternalTenantIdPipe()) externalTenantId: string, @Body() body: ProvisionTenantDto) {
    return this.provisioning.provision(externalTenantId, body);
  }

  @Get("tenants/:externalTenantId")
  readiness(@Param("externalTenantId", new ExternalTenantIdPipe()) externalTenantId: string) {
    return this.provisioning.getReadiness(externalTenantId);
  }

  @Put("tenants/:externalTenantId/phone-number")
  @HttpCode(200)
  assignPhoneNumber(
    @Param("externalTenantId", new ExternalTenantIdPipe()) externalTenantId: string,
    @Body() body: AssignPhoneNumberDto,
  ) {
    return this.provisioning.assignPhoneNumber(externalTenantId, body);
  }

  @Delete("tenants/:externalTenantId/connection")
  @HttpCode(200)
  revoke(@Param("externalTenantId", new ExternalTenantIdPipe()) externalTenantId: string) {
    return this.provisioning.revokeConnection(externalTenantId);
  }
}
