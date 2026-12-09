import { BadRequestException, Body, Controller, Delete, Get, HttpCode, NotFoundException, Param, Put, UseGuards, ValidationPipe } from "@nestjs/common";
import { CrmProvisioningGuard } from "../../common/guards/crm-provisioning.guard";
import { CrmProvisioningService } from "./crm-provisioning.service";
import { AssignPhoneNumberDto, EXTERNAL_TENANT_ID_PATTERN, ProvisionTenantDto } from "./dto/provisioning.dto";

const bodyPipe = new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true });

/**
 * The routes are `tenants/<id>`, `tenants/<id>/phone-number` and `tenants/<id>/connection`. They are registered as one
 * wildcard per method and split here, because the router refuses a named parameter longer than 100 characters while an
 * external tenant id may have up to 128.
 */
function parsePath(rest: string | undefined, allowed: Array<"" | "phone-number" | "connection">) {
  const [id, suffix = "", ...extra] = (rest ?? "").split("/");
  if (extra.length || !(allowed as string[]).includes(suffix)) throw new NotFoundException();
  if (!EXTERNAL_TENANT_ID_PATTERN.test(id)) {
    throw new BadRequestException("externalTenantId must be 1-128 characters: letters, digits, dot, dash, underscore or colon.");
  }
  return { id, suffix };
}

/** Server-to-server routes for the Sales CRM's one-click set-up. Off (404) unless CRM_PROVISIONING_SECRET is set. */
@UseGuards(CrmProvisioningGuard)
@Controller("provisioning/crm")
export class CrmProvisioningController {
  constructor(private readonly provisioning: CrmProvisioningService) {}

  @Put("tenants/*")
  @HttpCode(200)
  async put(@Param("*") rest: string, @Body() body: unknown) {
    const { id, suffix } = parsePath(rest, ["", "phone-number"]);
    if (suffix === "phone-number") {
      const dto = (await bodyPipe.transform(body ?? {}, { type: "body", metatype: AssignPhoneNumberDto })) as AssignPhoneNumberDto;
      return this.provisioning.assignPhoneNumber(id, dto);
    }
    const dto = (await bodyPipe.transform(body, { type: "body", metatype: ProvisionTenantDto })) as ProvisionTenantDto;
    return this.provisioning.provision(id, dto);
  }

  @Get("tenants/*")
  readiness(@Param("*") rest: string) {
    return this.provisioning.getReadiness(parsePath(rest, [""]).id);
  }

  @Delete("tenants/*")
  @HttpCode(200)
  revoke(@Param("*") rest: string) {
    return this.provisioning.revokeConnection(parsePath(rest, ["connection"]).id);
  }
}
