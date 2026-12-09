import { BadRequestException, Body, Controller, Delete, Get, HttpCode, NotFoundException, Param, Post, Put, UseGuards, ValidationPipe } from "@nestjs/common";
import { CrmProvisioningGuard } from "../../common/guards/crm-provisioning.guard";
import { CrmProvisioningService } from "./crm-provisioning.service";
import { CrmTwilioService } from "./crm-twilio.service";
import { AssignPhoneNumberDto, ConnectTwilioDto, EXTERNAL_TENANT_ID_PATTERN, ProvisionTenantDto, TestCallDto } from "./dto/provisioning.dto";

const bodyPipe = new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true });

/**
 * The routes are `tenants/<id>`, `tenants/<id>/phone-number`, `tenants/<id>/connection`, `tenants/<id>/twilio` and
 * `tenants/<id>/test-call`. They are registered as one
 * wildcard per method and split here, because the router refuses a named parameter longer than 100 characters while an
 * external tenant id may have up to 128.
 */
function parsePath(rest: string | undefined, allowed: Array<"" | "phone-number" | "connection" | "twilio" | "test-call">) {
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
  constructor(
    private readonly provisioning: CrmProvisioningService,
    private readonly twilio: CrmTwilioService,
  ) {}

  @Put("tenants/*")
  @HttpCode(200)
  async put(@Param("*") rest: string, @Body() body: unknown) {
    const { id, suffix } = parsePath(rest, ["", "phone-number", "twilio"]);
    if (suffix === "twilio") {
      const dto = (await bodyPipe.transform(body ?? {}, { type: "body", metatype: ConnectTwilioDto })) as ConnectTwilioDto;
      return this.twilio.connect(id, dto);
    }
    if (suffix === "phone-number") {
      const dto = (await bodyPipe.transform(body ?? {}, { type: "body", metatype: AssignPhoneNumberDto })) as AssignPhoneNumberDto;
      return this.provisioning.assignPhoneNumber(id, dto);
    }
    const dto = (await bodyPipe.transform(body, { type: "body", metatype: ProvisionTenantDto })) as ProvisionTenantDto;
    return this.provisioning.provision(id, dto);
  }

  @Post("tenants/*")
  @HttpCode(200)
  async post(@Param("*") rest: string, @Body() body: unknown) {
    const { id } = parsePath(rest, ["test-call"]);
    const dto = (await bodyPipe.transform(body ?? {}, { type: "body", metatype: TestCallDto })) as TestCallDto;
    return this.twilio.testCall(id, dto);
  }

  @Get("tenants/*")
  readiness(@Param("*") rest: string) {
    return this.provisioning.getReadiness(parsePath(rest, [""]).id);
  }

  @Delete("tenants/*")
  @HttpCode(200)
  revoke(@Param("*") rest: string) {
    const { id, suffix } = parsePath(rest, ["connection", "twilio"]);
    return suffix === "twilio" ? this.twilio.disconnect(id) : this.provisioning.revokeConnection(id);
  }
}
