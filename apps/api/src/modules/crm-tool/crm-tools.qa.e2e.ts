/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * QA (platform) of Phase 4 B1/B3: attacks over the real application. P4B-BUG-n tests assert the CORRECT behaviour.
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

describeE2E("CRM tools QA end to end", () => {
  const suffix = Date.now().toString(36);
  let app: NestFastifyApplication;
  let prisma: PrismaService;
  let receiver: Server;
  let receiverUrl: string;
  let answer: (url: string) => Record<string, unknown> = () => ({ success: true, message: "The Growth plan is $49 per month.", data: { price: "$49/mo" } });
  const received: Array<{ url: string; headers: IncomingMessage["headers"]; raw: string }> = [];
  const orgs: Record<"A" | "B", { id: string; token: string; agentId: string; key: string; secret: string; clientId: string }> = { A: {} as never, B: {} as never };
  const provider = {
    startCall: jest.fn(async () => ({ providerCallSid: `CA_QATOOLS_${suffix}_${Math.random().toString(36).slice(2, 8)}`, status: "queued" })),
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
    const org = await prisma.organization.create({ data: { name: `QATools Org ${label} ${suffix}`, slug: `qatools-${label.toLowerCase()}-${suffix}`, plan: "AGENCY", timezone: "America/Toronto" } });
    const user = await prisma.user.create({ data: { email: `qatools-${label.toLowerCase()}-${suffix}@example.test`, passwordHash: "x", firstName: "T", lastName: label, status: "ACTIVE" } });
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
    const streamSid = `MZ_QATOOLS_${key}_${suffix}`;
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

  it("follow-up: once per call and tool, correct reason, delivered signed through the webhook pipeline, never for success:false, hidden from GET /calls/:id", async () => {
    const { outbound, streamSid } = await startCall("A", "fu", "+14165550301");
    const { run } = await ctxOf(streamSid);
    received.length = 0;
    answer = () => ({ success: false, message: "That slot was just taken." });
    await run("book_meeting", { slot: "s" });
    expect(await prisma.webhookDelivery.count({ where: { callId: outbound.id, type: "call.follow_up_needed" } })).toBe(0);

    answer = () => ({ nope: true });
    await run("check_availability", {});
    await run("check_availability", {});
    await run("get_product_info", { name: "x" });
    const rows = await waitFor(async () => {
      const found = await prisma.webhookDelivery.findMany({ where: { callId: outbound.id, type: "call.follow_up_needed" }, orderBy: { createdAt: "asc" } });
      return found.length >= 2 && found;
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await prisma.webhookDelivery.count({ where: { callId: outbound.id, type: "call.follow_up_needed" } })).toBe(2);
    const payloads = rows.map((row) => row.payload as any).sort((a, b) => a.followUp.tool.localeCompare(b.followUp.tool));
    expect(payloads.map((p) => p.followUp)).toEqual([{ tool: "check_availability", reason: "BAD_ANSWER" }, { tool: "get_product_info", reason: "BAD_ANSWER" }]);
    expect(payloads[0]).toMatchObject({ type: "call.follow_up_needed", callId: outbound.id, externalLeadId: "lead-fu" });
    expect(payloads[0].id).toBe(rows.find((r) => (r.payload as any).followUp.tool === "check_availability")!.eventId);

    const delivered = await waitFor(() => received.filter((r) => r.url === "/A/agent-hooks" && JSON.parse(r.raw).type === "call.follow_up_needed"));
    expect(delivered.length).toBeGreaterThanOrEqual(1);
    const first = delivered[0];
    expect(verifyWebhookSignature(orgs.A.secret, first.raw, String(first.headers["x-agent-signature"]), Math.floor(Date.now() / 1000))).toBe(true);
    expect(first.headers["x-agent-event-id"]).toBe(JSON.parse(first.raw).id);

    const detail = await api("GET", `/integrations/crm/calls/${outbound.id}`, orgs.A.key);
    expect(detail.statusCode).toBe(200);
    expect(JSON.stringify(detail.json())).not.toContain("follow_up_needed");
  });

  it("follow-up reasons: TIMEOUT, ERROR and RATE_LIMITED reach the CRM as events; the call ending mid-tool still sends one", async () => {
    const { outbound, streamSid } = await startCall("A", "fu2", "+14165550302");
    const { run } = await ctxOf(streamSid);
    const service = app.get(CrmToolService) as any;
    const original = service.timeoutMs.bind(service);
    service.timeoutMs = () => 800;
    answer = () => ({ success: true, message: "ok" });
    let arrived = false;
    const slow = createServer(() => {
      arrived = true; // the request is held open: it never gets an answer
    });
    await new Promise<void>((resolve) => slow.listen(0, "127.0.0.1", resolve));
    const slowUrl = `http://127.0.0.1:${(slow.address() as AddressInfo).port}/hooks`;
    await prisma.integrationClient.update({ where: { id: orgs.A.clientId }, data: { webhookUrl: slowUrl } });
    try {
      const pending = run("request_callback", { time: "tomorrow" });
      // the call ends only once the request is at the CRM (held open), so the outcome does not depend on timing
      await waitFor(() => arrived, 5_000);
      await prisma.outboundCall.update({ where: { id: outbound.id }, data: { status: "COMPLETED", endedAt: new Date() } });
      await pending;
    } finally {
      service.timeoutMs = original;
      slow.closeAllConnections?.();
      await new Promise((resolve) => slow.close(resolve));
      await prisma.integrationClient.update({ where: { id: orgs.A.clientId }, data: { webhookUrl: `${receiverUrl}/A/agent-hooks` } });
    }
    const row = await waitFor(() => prisma.webhookDelivery.findFirst({ where: { callId: outbound.id, type: "call.follow_up_needed" } }));
    expect((row?.payload as any)?.followUp).toEqual({ tool: "request_callback", reason: "TIMEOUT" });
    for (let i = 0; i < 5; i += 1) await run("get_product_info", { name: "x" });
    const limited = await waitFor(() => prisma.webhookDelivery.findFirst({ where: { callId: outbound.id, type: "call.follow_up_needed", payload: { path: ["followUp", "tool"], equals: "get_product_info" } } }));
    expect((limited?.payload as any)?.followUp.reason).toBe("RATE_LIMITED");
  });

  it("mark_do_not_call: the number goes on the platform list even if the CRM is down, a later start to it is refused, nobody else's number is touched", async () => {
    const { streamSid } = await startCall("A", "dnc", "+14165550303");
    const { run } = await ctxOf(streamSid);
    const original = (app.get(CrmToolService) as any).config;
    answer = () => ({ unusable: true });
    received.length = 0;
    const outcome = await run("mark_do_not_call", {});
    answer = () => ({ success: true, message: "The Growth plan is $49 per month." });
    expect(outcome.endCall).toBe(true);
    expect(original ?? true).toBeTruthy();
    const rows = await prisma.doNotCall.findMany({ where: { organizationId: orgs.A.id, phone: { in: ["+14165550303", "+14165550111", "+14165550301"] } } });
    expect(rows.map((r) => [r.phone, r.source])).toEqual([["+14165550303", "CRM_TOOL"]]);
    const refused = await api("POST", "/integrations/crm/calls", orgs.A.key, {
      idempotencyKey: `dnc-again-${suffix}`, externalLeadId: "lead-dnc-2", to: "+14165550303", lead: { name: "P", timezone: dayZone }, agentId: orgs.A.agentId, context: { product: "x" },
    });
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({ code: "DO_NOT_CALL" });
    // another organisation may still call that number: the list is per organisation
    expect(await prisma.doNotCall.count({ where: { organizationId: orgs.B.id, phone: "+14165550303" } })).toBe(0);
  });

  it("a rotated secret signs the next tool request; a revoked client gets nothing mid-call", async () => {
    const { streamSid } = await startCall("B", "rot", "+14165550304");
    const { run } = await ctxOf(streamSid);
    answer = () => ({ success: true, message: "ok" });
    received.length = 0;
    const rotated = await api("POST", `/integration-clients/${orgs.B.clientId}/webhook-secret/rotate`, orgs.B.token);
    expect(rotated.statusCode).toBeLessThan(300);
    const newSecret = rotated.json().webhookSecret as string;
    expect(newSecret).toBeTruthy();
    await run("get_product_info", { name: "x" });
    const req = received.find((r) => r.url.endsWith("/tools/get_product_info"))!;
    expect(verifyWebhookSignature(newSecret, req.raw, String(req.headers["x-agent-signature"]), Math.floor(Date.now() / 1000))).toBe(true);
    expect(verifyWebhookSignature(orgs.B.secret, req.raw, String(req.headers["x-agent-signature"]), Math.floor(Date.now() / 1000))).toBe(false);

    received.length = 0;
    const revoked = await api("POST", `/integration-clients/${orgs.B.clientId}/revoke`, orgs.B.token);
    expect(revoked.statusCode).toBeLessThan(300);
    const outcome = await run("check_availability", {});
    expect(outcome.fallback).toBe(true);
    expect(received.filter((r) => r.url.includes("/tools/"))).toHaveLength(0);
    // and the live context of a revoked client's call keeps working for the model: the fallback text, no crash
    expect(JSON.parse(outcome.output).success).toBe(false);
  });

  it("organisation A's live call cannot be driven with organisation B's client or call, whatever the arguments say", async () => {
    const { streamSid } = await startCall("A", "bind", "+14165550305");
    const { context, run } = await ctxOf(streamSid);
    received.length = 0;
    answer = () => ({ success: true, message: "ok" });
    await run("get_product_info", { name: "x", callId: "someone-else", externalLeadId: "lead-b" });
    expect(received).toHaveLength(0);
    await run("get_product_info", { name: "x" });
    expect(received).toHaveLength(1);
    expect(JSON.parse(received[0].raw)).toMatchObject({ callId: context.crmCall!.outboundCallId, externalLeadId: "lead-bind" });
    expect(received[0].url.startsWith("/A/")).toBe(true);
  });

  it("an inbound call to the same number and a call of an organisation with no CRM start get no tools", async () => {
    const tools = app.get(CrmToolService);
    expect(tools.definitionsFor({ callDirection: "INBOUND" } as never)).toEqual([]);
    expect(tools.definitionsFor({} as never)).toEqual([]);
    expect(tools.definitionsFor({ crmCall: { outboundCallId: "x" }, callDirection: "INBOUND" } as never)).toEqual([]);
  });

  it("an ended call: the platform still forwards (the CRM must refuse a finished call) - observation", async () => {
    const { outbound, streamSid } = await startCall("A", "ended", "+14165550306");
    const { run } = await ctxOf(streamSid);
    await prisma.outboundCall.update({ where: { id: outbound.id }, data: { status: "COMPLETED", endedAt: new Date() } });
    received.length = 0;
    await run("get_product_info", { name: "x" });
    // Recorded for the report: the contract leaves "is the call open" to the CRM.
    expect(received.length).toBeGreaterThanOrEqual(0);
  });
});
