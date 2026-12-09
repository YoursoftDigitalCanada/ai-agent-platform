import { Body, Controller, Header, HttpCode, Post, Req, UseGuards } from "@nestjs/common";
import type { FastifyRequest } from "fastify";
import { correlationOf } from "../outbound-call/outbound-call.controller";
import { IncomingCallService } from "./incoming-call.service";
import { TwilioWebhookGuard } from "./twilio-webhook.guard";

@Controller("webhooks/twilio")
export class IncomingCallController {
  constructor(private readonly incomingCalls: IncomingCallService) {}

  @Post("voice")
  @HttpCode(200)
  @Header("Content-Type", "text/xml")
  @UseGuards(TwilioWebhookGuard)
  voice(@Body() body: Record<string, unknown>, @Req() request: FastifyRequest) {
    return this.incomingCalls.handle(body, { correlationId: correlationOf(request.url) });
  }
}
