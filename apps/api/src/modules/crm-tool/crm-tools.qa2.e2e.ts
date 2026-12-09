/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * QA round 2 (platform) of Phase 4 B1/B3 fixes (039d99b): attacks over the real application. P4B-R2-BUG-n tests assert the CORRECT behaviour.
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
import { OpenAiProvider } from "../openai/openai.provider";
import { OutboundCallProvider } from "../outbound-call/outbound-call.provider";
import { RealtimeAgentContextService } from "../realtime/realtime-agent-context.service";
import { StorageService } from "../storage/storage.service";
import { DoNotCallService } from "../do-not-call/do-not-call.service";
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

describeE2E("CRM tools QA round 2 end to end", () => {
  const suffix = Date.now().toString(36);
  let app: NestFastifyApplication;
  let prisma: PrismaService;
  let receiver: Server;
  let receiverUrl: string;
  let answer: (url: string) => Record<string, unknown> = () => ({ success: true, message: "The Growth plan is $49 per month.", data: { price: "$49/mo" } });
  const received: Array<{ url: string; headers: IncomingMessage["headers"]; raw: string }> = [];
  const orgs: Record<"A" | "B", { id: string; token: string; agentId: string; key: string; secret: string; clientId: string }> = { A: {} as never, B: {} as never };
  const provider = {
    startCall: jest.fn(async () => ({ providerCallSid: `CA_QA2TOOLS_${suffix}_${Math.random().toString(36).slice(2, 8)}`, status: "queued" })),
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
    const org = await prisma.organization.create({ data: { name: `QA2Tools Org ${label} ${suffix}`, slug: `qa2tools-${label.toLowerCase()}-${suffix}`, plan: "AGENCY", timezone: "America/Toronto" } });
    const user = await prisma.user.create({ data: { email: `qa2tools-${label.toLowerCase()}-${suffix}@example.test`, passwordHash: "x", firstName: "T", lastName: label, status: "ACTIVE" } });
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
    const streamSid = `MZ_QA2TOOLS_${key}_${suffix}`;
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
        response.end(JSON.stringify(answer(request.url ?? "")));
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

  beforeEach(async () => {
    await prisma.outboundCall.updateMany({ where: { organizationId: { in: [orgs.A.id, orgs.B.id] }, status: { notIn: ["COMPLETED", "FAILED", "CANCELLED"] } }, data: { status: "COMPLETED", endedAt: new Date() } });
    answer = () => ({ success: true, message: "The Growth plan is $49 per month.", data: { price: "$49/mo" } });
  });

  afterAll(async () => {
    await app?.close();
    await new Promise((resolve) => receiver?.close(resolve));
  });

  const ctxOf = async (streamSid: string) => {
    const context = await app.get(RealtimeAgentContextService).load(streamSid);
    return { context, run: (name: any, args: unknown) => app.get(CrmToolService).run({ organizationId: context.organizationId, callId: context.callId, outboundCallId: context.crmCall!.outboundCallId, integrationClientId: context.crmCall!.integrationClientId, leadPhone: context.callerNumber }, name, args) };
  };
  const waitFor = async <T,>(read: () => Promise<T | undefined | null | false> | T | undefined | null | false, ms = 10_000) => {
    const end = Date.now() + ms;
    for (;;) {
      const value = await read();
      if (value) return value;
      if (Date.now() > end) throw new Error("timed out");
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
  };

  it("history: one row per tool call with the right organisation, call, conversation and agent; answer text never stored; foreign ids never used", async () => {
    const { outbound, streamSid } = await startCall("A", "hist", "+14165550401");
    const { context } = await ctxOf(streamSid);
    const conversation = await prisma.conversation.create({ data: { organizationId: orgs.A.id, channel: "VOICE", status: "ACTIVE" } as never }).catch(() => null);
    const tools = app.get(CrmToolService);
    answer = () => ({ success: true, message: "SECRET-ANSWER-TEXT", data: { v: "SECRET-DATA" } });
    await tools.run({ organizationId: orgs.A.id, callId: context.callId, outboundCallId: outbound.id, integrationClientId: orgs.A.clientId, agentId: context.agentId, conversationId: conversation?.id, leadPhone: context.callerNumber }, "get_product_info", { name: "Growth <b>plan</b>" });
    const row = await waitFor(() => prisma.toolExecution.findFirst({ where: { organizationId: orgs.A.id, callId: context.callId } }));
    expect(row).toMatchObject({ toolName: "get_product_info", status: "SUCCESS", agentId: context.agentId, organizationId: orgs.A.id });
    expect(JSON.stringify(row)).not.toContain("SECRET-");
    expect((row.input as any).name).not.toMatch(/[<>]/);
    expect(await prisma.toolExecution.count({ where: { organizationId: orgs.B.id, callId: context.callId } })).toBe(0);
  });

  it("a finished CRM call gets no forwarding and no follow-up event, but the do-not-call record is still written", async () => {
    const { outbound, streamSid } = await startCall("A", "fin", "+14165550402");
    const { run } = await ctxOf(streamSid);
    await prisma.outboundCall.update({ where: { id: outbound.id }, data: { status: "COMPLETED", endedAt: new Date() } });
    received.length = 0;
    const lookup = await run("get_product_info", { name: "x" });
    expect(lookup.fallback).toBe(true);
    const stop = await run("mark_do_not_call", {});
    expect(stop.endCall).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(received.filter((r) => r.url.includes("/tools/"))).toHaveLength(0);
    expect(await prisma.webhookDelivery.count({ where: { callId: outbound.id, type: "call.follow_up_needed" } })).toBe(0);
    expect(await prisma.doNotCall.count({ where: { organizationId: orgs.A.id, phone: "+14165550402", source: "CRM_TOOL" } })).toBe(1);
    const rows = await waitFor(async () => {
      const found = await prisma.toolExecution.findMany({ where: { organizationId: orgs.A.id, callId: outbound.callId as string } });
      return found.length >= 2 && found;
    });
    expect(rows.map((r) => r.error).sort()).toEqual(["ENDED", "ENDED"]);
  });

  it("the call ends while the request is already at the CRM: the platform times out, tells the CRM to follow up, nothing else is sent", async () => {
    const { outbound, streamSid } = await startCall("A", "mid", "+14165550403");
    const { run } = await ctxOf(streamSid);
    const service = app.get(CrmToolService) as any;
    const original = service.timeoutMs.bind(service);
    service.timeoutMs = () => 600;
    let arrived = false;
    const slow = createServer((_req, res) => { arrived = true; void res; });
    await new Promise<void>((resolve) => slow.listen(0, "127.0.0.1", resolve));
    await prisma.integrationClient.update({ where: { id: orgs.A.clientId }, data: { webhookUrl: `http://127.0.0.1:${(slow.address() as AddressInfo).port}/hooks` } });
    try {
      const pending = run("request_callback", { time: "tomorrow" });
      await waitFor(() => arrived);
      await prisma.outboundCall.update({ where: { id: outbound.id }, data: { status: "COMPLETED", endedAt: new Date() } });
      const outcome = await pending;
      expect(outcome.fallback).toBe(true);
    } finally {
      service.timeoutMs = original;
      slow.closeAllConnections?.();
      await new Promise((resolve) => slow.close(resolve));
      await prisma.integrationClient.update({ where: { id: orgs.A.clientId }, data: { webhookUrl: `${receiverUrl}/A/agent-hooks` } });
    }
    const row = await waitFor(() => prisma.webhookDelivery.findFirst({ where: { callId: outbound.id, type: "call.follow_up_needed" } }));
    expect((row.payload as any).followUp).toEqual({ tool: "request_callback", reason: "TIMEOUT" });
  });

  it("do-not-call with a failing write that recovers: the record lands and a later start is refused", async () => {
    const { streamSid } = await startCall("A", "dncr", "+14165550404");
    const { run } = await ctxOf(streamSid);
    const dnc = app.get(DoNotCallService);
    const real = dnc.addMany.bind(dnc);
    let failures = 0;
    jest.spyOn(dnc, "addMany").mockImplementation(async (...args: Parameters<typeof real>) => {
      if (failures < 2) { failures += 1; throw new Error("db blip"); }
      return real(...args);
    });
    try {
      const outcome = await run("mark_do_not_call", { anything: "ignored" });
      expect(outcome.endCall).toBe(true);
    } finally {
      jest.restoreAllMocks();
    }
    expect(await prisma.doNotCall.count({ where: { organizationId: orgs.A.id, phone: "+14165550404" } })).toBe(1);
    const refused = await api("POST", "/integrations/crm/calls", orgs.A.key, {
      idempotencyKey: `dncr-again-${suffix}`, externalLeadId: "lead-dncr-2", to: "+14165550404", lead: { name: "P", timezone: dayZone }, agentId: orgs.A.agentId, context: { product: "x" },
    });
    expect(refused.statusCode).toBe(409);
  });
});
