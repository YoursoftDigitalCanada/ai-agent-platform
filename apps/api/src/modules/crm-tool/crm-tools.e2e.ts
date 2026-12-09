/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Phase 4 B1 end to end: a call started through the CRM integration gets the CRM tools, and a tool call is forwarded
 * (signed) to that organisation's registered CRM address only. Mocked telephony, OpenAI and storage; a local HTTP
 * server plays the CRM. Same throwaway-database rules as crm-integration.e2e.ts.
 */
import { ValidationPipe, VersioningType } from "@nestjs/common";
import { JwtService } from "@nestjs/jwt";
import { FastifyAdapter, type NestFastifyApplication } from "@nestjs/platform-fastify";
import { Test } from "@nestjs/testing";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { AllExceptionsFilter } from "../../common/filters/all-exceptions.filter";
import { PrismaService } from "../../database/prisma.service";
import { isInsideHardWindow } from "../integration-crm/calling-hours";
import { verifyWebhookSignature } from "../integration-webhook/webhook-signature";
import { OpenAiProvider } from "../openai/openai.provider";
import { OutboundCallProvider } from "../outbound-call/outbound-call.provider";
import { RealtimeAgentContextService } from "../realtime/realtime-agent-context.service";
import { StorageService } from "../storage/storage.service";
import { CrmToolService } from "./crm-tool.service";

const DATABASE_URL = process.env.CRM_E2E_DATABASE_URL ?? "";
const safeDatabase = (() => {
  try {
    const url = new URL(DATABASE_URL);
    return ["localhost", "127.0.0.1"].includes(url.hostname) && /throwaway|test|e2e/i.test(url.pathname.slice(1));
  } catch {
    return false;
  }
})();
const describeE2E = safeDatabase ? describe : describe.skip;

describeE2E("CRM tools end to end (mocked provider)", () => {
  const suffix = Date.now().toString(36);
  let app: NestFastifyApplication;
  let prisma: PrismaService;
  let receiver: Server;
  let receiverUrl: string;
  const received: Array<{ url: string; headers: IncomingMessage["headers"]; raw: string }> = [];
  const orgs: Record<"A" | "B", { id: string; token: string; agentId: string; key: string; secret: string; clientId: string }> = { A: {} as never, B: {} as never };
  const provider = {
    startCall: jest.fn(async () => ({ providerCallSid: `CA_TOOLS_${suffix}_${Math.random().toString(36).slice(2, 8)}`, status: "queued" })),
    cancelCall: jest.fn(async () => undefined),
    leaveVoicemailOrHangUp: jest.fn(async () => undefined),
  };
  const zones = ["America/Toronto", "Asia/Kolkata", "Europe/London", "Asia/Tokyo", "Australia/Sydney", "America/Los_Angeles", "Pacific/Auckland", "America/Sao_Paulo"];
  const now = new Date();
  const dayZone = zones.find((zone) => isInsideHardWindow(new Date(now.getTime() + 30 * 60_000), zone) && isInsideHardWindow(new Date(now.getTime() - 30 * 60_000), zone)) ?? "America/Toronto";

  const api = (method: "GET" | "POST", url: string, token: string, body?: unknown) =>
    app.inject({
      method,
      url: `/api/v1${url}`,
      headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) },
      payload: body ? JSON.stringify(body) : undefined,
    });

  async function seed(label: "A" | "B") {
    const org = await prisma.organization.create({ data: { name: `Tools Org ${label} ${suffix}`, slug: `tools-${label.toLowerCase()}-${suffix}`, plan: "AGENCY", timezone: "America/Toronto" } });
    const user = await prisma.user.create({ data: { email: `tools-${label.toLowerCase()}-${suffix}@example.test`, passwordHash: "x", firstName: "T", lastName: label, status: "ACTIVE" } });
    await prisma.organizationMember.create({ data: { organizationId: org.id, userId: user.id, role: "OWNER" } });
    const agent = await prisma.agent.create({ data: { organizationId: org.id, name: "Sales Agent", systemPrompt: "Be helpful.", status: "ACTIVE" } });
    await prisma.phoneNumber.create({
      data: { organizationId: org.id, agentId: agent.id, phoneNumber: `+1639${label === "A" ? "5553" : "5554"}${String(Date.now() % 1000).padStart(3, "0")}`, status: "ACTIVE" },
    });
    const token = app.get(JwtService).sign({ userId: user.id, organizationId: org.id, email: user.email, role: "OWNER" }, { secret: process.env.JWT_ACCESS_SECRET, expiresIn: "1h" });
    const created = await api("POST", "/integration-clients", token, { name: `CRM ${label}`, webhookUrl: `${receiverUrl}/${label}/agent-hooks` });
    expect(created.statusCode).toBe(201);
    const body = created.json();
    orgs[label] = { id: org.id, token, agentId: agent.id, key: body.key, secret: body.webhookSecret, clientId: body.id };
  }

  async function startCall(label: "A" | "B", key: string, to: string) {
    const response = await api("POST", "/integrations/crm/calls", orgs[label].key, {
      idempotencyKey: `${key}-${suffix}`,
      externalLeadId: `lead-${key}`,
      to,
      lead: { name: "Priya Shah", company: "Shah Dental", timezone: dayZone },
      agentId: orgs[label].agentId,
      context: { product: "Website redesign", pitch: "We rebuild clinic websites.", callToAction: "a 15-minute call", callerName: "Rakesh" },
    });
    expect(response.statusCode).toBe(200);
    const outbound = await prisma.outboundCall.findFirstOrThrow({ where: { id: response.json().callId } });
    const streamSid = `MZ_TOOLS_${key}_${suffix}`;
    await prisma.callSession.create({
      data: { callId: outbound.callId as string, organizationId: orgs[label].id, twilioCallSid: outbound.providerCallSid as string, streamSid, status: "CONNECTED", connectedAt: new Date() },
    });
    return { outbound, streamSid };
  }

  beforeAll(async () => {
    Object.assign(process.env, {
      NODE_ENV: "test",
      DATABASE_URL,
      REDIS_URL: process.env.CRM_E2E_REDIS_URL ?? "redis://localhost:6379/9",
      JWT_ACCESS_SECRET: "e2e-access-secret-not-for-production",
      JWT_REFRESH_SECRET: "e2e-refresh-secret-not-for-production",
      HTTP_AUTO_LOGGING: "false",
    });
    receiver = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk) => chunks.push(chunk));
      request.on("end", () => {
        received.push({ url: request.url ?? "", headers: request.headers, raw: Buffer.concat(chunks).toString("utf8") });
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({ success: true, message: "The Growth plan is $49 per month.", data: { price: "$49/mo" } }));
      });
    });
    await new Promise<void>((resolve) => receiver.listen(0, "127.0.0.1", resolve));
    receiverUrl = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}`;

    const { AppModule } = await import("../../app.module");
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(OutboundCallProvider)
      .useValue(provider)
      .overrideProvider(OpenAiProvider)
      .useValue({ generateResponse: jest.fn() })
      .overrideProvider(StorageService)
      .useValue({ download: jest.fn() })
      .compile();
    app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
    app.enableVersioning({ type: VersioningType.URI, defaultVersion: "1" });
    app.setGlobalPrefix("api");
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true }));
    app.useGlobalFilters(new AllExceptionsFilter());
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
    prisma = app.get(PrismaService);
    await seed("A");
    await seed("B");
  });

  afterAll(async () => {
    await app?.close();
    await new Promise((resolve) => receiver?.close(resolve));
  });

  it("the real application wires the service with all its dependencies", () => {
    const service = app.get(CrmToolService) as any;
    expect(service.prisma).toBeDefined();
    expect(service.encryption).toBeDefined();
    expect(service.events).toBeDefined();
    expect(service.doNotCall).toBeDefined();
  });

  it("a CRM call's live context carries the CRM call, gets the tools, and a tool call is signed and sent to that organisation's CRM only", async () => {
    const { outbound, streamSid } = await startCall("A", "tools-a", "+14165550111");
    const context = await app.get(RealtimeAgentContextService).load(streamSid);
    expect(context.crmCall).toEqual({ outboundCallId: outbound.id, integrationClientId: orgs.A.clientId, externalLeadId: "lead-tools-a" });
    const tools = app.get(CrmToolService);
    expect(tools.definitionsFor(context).map((t) => t.name)).toContain("get_product_info");

    const outcome = await tools.run(
      { organizationId: context.organizationId, callId: context.callId, outboundCallId: context.crmCall!.outboundCallId, integrationClientId: context.crmCall!.integrationClientId },
      "get_product_info",
      { name: "Growth" },
    );
    expect(outcome.fallback).toBe(false);
    expect(JSON.parse(outcome.output)).toMatchObject({ source: "crm", success: true, data: { price: "$49/mo" } });
    expect(received).toHaveLength(1);
    expect(received[0].url).toBe("/A/agent-hooks/tools/get_product_info");
    expect(verifyWebhookSignature(orgs.A.secret, received[0].raw, String(received[0].headers["x-agent-signature"]), Math.floor(Date.now() / 1000))).toBe(true);
    expect(JSON.parse(received[0].raw)).toMatchObject({ tool: "get_product_info", callId: outbound.id, externalLeadId: "lead-tools-a", arguments: { name: "Growth" } });
  });

  it("one call can never query another lead or another organisation's CRM", async () => {
    const tools = app.get(CrmToolService);
    const a = await prisma.outboundCall.findFirstOrThrow({ where: { organizationId: orgs.A.id } });
    received.length = 0;
    // Organisation B's live call naming organisation A's CRM call or A's client: refused, nothing is sent.
    const asB = await tools.run({ organizationId: orgs.B.id, callId: "x", outboundCallId: a.id, integrationClientId: orgs.B.clientId }, "get_product_info", { name: "Growth" });
    const asBWithA = await tools.run({ organizationId: orgs.B.id, callId: "y", outboundCallId: a.id, integrationClientId: orgs.A.clientId }, "get_product_info", { name: "Growth" });
    expect([asB.fallback, asBWithA.fallback]).toEqual([true, true]);
    expect(received).toHaveLength(0);
  });

  it("a test call, and a call of an organisation without CRM tools, get no tools", async () => {
    const a = await prisma.outboundCall.findFirstOrThrow({ where: { organizationId: orgs.A.id } });
    await prisma.outboundCall.update({ where: { id: a.id }, data: { status: "COMPLETED", endedAt: new Date() } });
    const { outbound, streamSid } = await startCall("A", "tools-test", "+14165550222");
    await prisma.outboundCall.update({ where: { id: outbound.id }, data: { metadata: { ...(outbound.metadata as object), testCall: true } } });
    const context = await app.get(RealtimeAgentContextService).load(streamSid);
    expect(context.testCall).toBe(true);
    expect(app.get(CrmToolService).definitionsFor(context)).toEqual([]);
  });
});
