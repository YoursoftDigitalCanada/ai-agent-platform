import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Req,
  Res,
  UseGuards,
} from "@nestjs/common";
import type { FastifyReply } from "fastify";
import { IntegrationKeyGuard, type IntegrationRequest } from "../../common/guards/integration-key.guard";
import { AddDoNotCallDto, StartCrmCallDto } from "./dto/start-call.dto";
import { IntegrationCrmService } from "./integration-crm.service";

/** Server-to-server routes for the Sales CRM. Every route is behind an integration key. */
@UseGuards(IntegrationKeyGuard)
@Controller("integrations/crm")
export class IntegrationCrmController {
  constructor(private readonly crm: IntegrationCrmService) {}

  @Get("health")
  health(@Req() request: IntegrationRequest) {
    return this.crm.health(scopeOf(request).organizationId);
  }

  @Post("calls")
  @HttpCode(200)
  startCall(@Req() request: IntegrationRequest, @Body() body: StartCrmCallDto) {
    return this.crm.startCall(scopeOf(request), body);
  }

  @Put("do-not-call")
  @HttpCode(200)
  addDoNotCall(@Req() request: IntegrationRequest, @Body() body: AddDoNotCallDto) {
    return this.crm.addDoNotCall(scopeOf(request).organizationId, body);
  }

  @Get("calls/:id")
  getCall(@Req() request: IntegrationRequest, @Param("id", ParseUUIDPipe) id: string) {
    return this.crm.getCall(scopeOf(request).organizationId, id);
  }

  @Get("calls/:id/recording")
  async recording(
    @Req() request: IntegrationRequest,
    @Param("id", ParseUUIDPipe) id: string,
    @Res() reply: FastifyReply,
  ) {
    const rangeHeader = request.headers.range;
    const result = await this.crm.readRecording(
      scopeOf(request).organizationId,
      id,
      Array.isArray(rangeHeader) ? rangeHeader[0] : rangeHeader,
    );
    reply.header("content-type", result.contentType).header("accept-ranges", "bytes").header("cache-control", "private, no-store");
    if (result.status === 416) {
      return reply.status(416).header("content-range", `bytes */${result.size}`).send();
    }
    if (result.status === 206) {
      return reply
        .status(206)
        .header("content-range", `bytes ${result.start}-${result.end}/${result.size}`)
        .header("content-length", result.body.length)
        .send(result.body);
    }
    return reply.status(200).header("content-length", result.body.length).send(result.body);
  }

  @Post("calls/:id/cancel")
  @HttpCode(200)
  cancelCall(@Req() request: IntegrationRequest, @Param("id", ParseUUIDPipe) id: string) {
    return this.crm.cancelCall(scopeOf(request).organizationId, id);
  }
}

function scopeOf(request: IntegrationRequest) {
  const integration = request.integration;
  if (!integration) throw new Error("Integration context missing.");
  return { organizationId: integration.organizationId, clientId: integration.clientId };
}
