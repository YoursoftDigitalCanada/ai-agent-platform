/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Platform-side end-to-end test of the CRM integration, with a MOCKED telephony provider,
 * a mocked OpenAI provider and mocked storage. No call is placed and no outside service is contacted.
 *
 * It boots the real application against a throwaway local PostgreSQL database (all migrations or a
 * schema push applied) and a local Redis, and it starts a local HTTP receiver that plays the CRM.
 *
 *   CRM_E2E_DATABASE_URL=postgresql://<user>@localhost:5432/<throwaway-db>?schema=public \
 *   CRM_E2E_REDIS_URL=redis://localhost:6379/9 pnpm --filter @ai-agent-platform/api test:crm-e2e
 *
 * The run refuses any database that is not on localhost with a name containing "throwaway", "test" or "e2e".
 */
import { ValidationPipe, VersioningType } from "@nestjs/common";
import { JwtService } from "@nestjs/jwt";
import { FastifyAdapter, type NestFastifyApplication } from "@nestjs/platform-fastify";
import { Test } from "@nestjs/testing";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { AllExceptionsFilter } from "../../common/filters/all-exceptions.filter";
import { PrismaService } from "../../database/prisma.service";
import { CallSummaryService } from "../call-summary/call-summary.service";
import { OpenAiProvider } from "../openai/openai.provider";
import { OutboundCallProvider } from "../outbound-call/outbound-call.provider";
import { OutboundCallService } from "../outbound-call/outbound-call.service";
import { StorageService } from "../storage/storage.service";
import { WebhookDeliveryService } from "../integration-webhook/webhook-delivery.service";
import { isInsideHardWindow } from "./calling-hours";
import { verifyWebhookSignature } from "../integration-webhook/webhook-signature";

const DATABASE_URL = process.env.CRM_E2E_DATABASE_URL ?? "";
const safeDatabase = (() => {
  try {
    const url = new URL(DATABASE_URL);
    const name = url.pathname.slice(1);
    return ["localhost", "127.0.0.1"].includes(url.hostname) && /throwaway|test|e2e/i.test(name);
  } catch {
    return false;
  }
})();
const describeE2E = safeDatabase ? describe : describe.skip;

interface Received {
  headers: IncomingMessage["headers"];
  rawBody: string;
  json: any;
}

describeE2E("CRM integration end to end (mocked provider)", () => {
  const suffix = Date.now().toString(36);
  let app: NestFastifyApplication;
  let prisma: PrismaService;
  let outboundCalls: OutboundCallService;
  let summaries: CallSummaryService;
  let deliveries: WebhookDeliveryService;
  let receiver: Server;
  let receiverUrl: string;
  let receiverStatus = 200;
  const received: Received[] = [];

  const sids: string[] = [];
  const provider = {
    startCall: jest.fn(async () => {
      const providerCallSid = `CA_E2E_${suffix}_${sids.length + 1}`;
      sids.push(providerCallSid);
      return { providerCallSid, status: "queued" };
    }),
    cancelCall: jest.fn(async () => undefined),
    leaveVoicemailOrHangUp: jest.fn(async () => undefined),
  };
  const ai = { generateResponse: jest.fn() };
  const storage = { download: jest.fn(async () => ({ body: Buffer.alloc(2000, 7), contentType: "audio/wav" })) };

  const orgs: Record<"A" | "B", { id: string; token: string; agentId: string; key: string; secret: string; clientId: string }> = {
    A: {} as never,
    B: {} as never,
  };

  // A timezone where it is mid-morning to mid-afternoon right now, and one where it is night.
  const zones = ["America/Toronto", "Asia/Kolkata", "Europe/London", "Asia/Tokyo", "Australia/Sydney", "America/Los_Angeles", "Pacific/Auckland", "America/Sao_Paulo"];
  const now = new Date();
  const dayZone = zones.find((zone) => isInsideHardWindow(new Date(now.getTime() + 30 * 60_000), zone) && isInsideHardWindow(new Date(now.getTime() - 30 * 60_000), zone)) ?? "America/Toronto";
  const nightZone = zones.find((zone) => !isInsideHardWindow(new Date(now.getTime() + 30 * 60_000), zone) && !isInsideHardWindow(new Date(now.getTime() - 30 * 60_000), zone)) ?? "Asia/Tokyo";

  function api(method: "GET" | "POST" | "PUT" | "PATCH", url: string, token: string, body?: unknown, headers: Record<string, string> = {}) {
    return app.inject({
      method,
      url: `/api/v1${url}`,
      headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}), ...headers },
      payload: body ? JSON.stringify(body) : undefined,
    });
  }

  function startRequest(key: string, overrides: Record<string, unknown> = {}, orgKey: "A" | "B" = "A") {
    return {
      idempotencyKey: `${key}-${suffix}`,
      externalLeadId: `lead-${key}`,
      to: `+1416555${String(Math.abs(hash(key + suffix)) % 10000).padStart(4, "0")}`,
      lead: { name: "Priya Shah", company: "Shah Dental", timezone: dayZone },
      agentId: orgs[orgKey].agentId,
      context: {
        product: "Website redesign",
        pitch: "We rebuild clinic websites.",
        faqs: [{ question: "How long?", answer: "Two weeks." }],
        callToAction: "a 15-minute call",
        callerName: "Rakesh from Yoursoft Digital",
      },
      ...overrides,
    };
  }

  async function waitFor<T>(read: () => T | undefined | false, label: string, ms = 8000): Promise<T> {
    const deadline = Date.now() + ms;
    for (;;) {
      const value = read();
      if (value) return value;
      if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  const eventFor = (callId: string, type: string) =>
    received.find((item) => item.json.callId === callId && item.json.type === type);

  async function finish(callId: string, providerStatus: string, extra: Record<string, unknown> = {}) {
    const outbound = await prisma.outboundCall.findFirstOrThrow({ where: { id: callId } });
    await outboundCalls.handleStatusCallback({
      providerCallSid: outbound.providerCallSid as string,
      callStatus: providerStatus,
      durationSeconds: 12,
      ...extra,
    });
  }

  async function seedOrganization(label: "A" | "B") {
    const org = await prisma.organization.create({
      data: { name: `E2E Org ${label} ${suffix}`, slug: `e2e-${label.toLowerCase()}-${suffix}`, plan: "AGENCY", timezone: "America/Toronto" },
    });
    const user = await prisma.user.create({
      data: { email: `e2e-${label.toLowerCase()}-${suffix}@example.test`, passwordHash: "not-a-real-hash", firstName: "E2E", lastName: label, status: "ACTIVE" },
    });
    await prisma.organizationMember.create({ data: { organizationId: org.id, userId: user.id, role: "OWNER" } });
    const agent = await prisma.agent.create({
      data: { organizationId: org.id, name: "Sales Agent", systemPrompt: "Be helpful.", status: "ACTIVE" },
    });
    await prisma.phoneNumber.create({
      data: {
        organizationId: org.id,
        agentId: agent.id,
        phoneNumber: `+1647${label === "A" ? "5551" : "5552"}${String(Math.abs(hash(suffix)) % 1000).padStart(3, "0")}`,
        status: "ACTIVE",
      },
    });
    const token = app.get(JwtService).sign(
      { userId: user.id, organizationId: org.id, email: user.email, role: "OWNER" },
      { secret: process.env.JWT_ACCESS_SECRET, expiresIn: "1h" },
    );
    const created = await api("POST", "/integration-clients", token, { name: `CRM ${label}`, webhookUrl: receiverUrl });
    expect(created.statusCode).toBe(201);
    const body = created.json();
    orgs[label] = { id: org.id, token, agentId: agent.id, key: body.key, secret: body.webhookSecret, clientId: body.id };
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
        const rawBody = Buffer.concat(chunks).toString("utf8");
        received.push({ headers: request.headers, rawBody, json: JSON.parse(rawBody) });
        response.statusCode = receiverStatus;
        response.end("ok");
      });
    });
    await new Promise<void>((resolve) => receiver.listen(0, "127.0.0.1", resolve));
    receiverUrl = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/hook`;

    // Loaded only now: the application module validates the environment as it is imported.
    const { AppModule } = await import("../../app.module");
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(OutboundCallProvider)
      .useValue(provider)
      .overrideProvider(OpenAiProvider)
      .useValue(ai)
      .overrideProvider(StorageService)
      .useValue(storage)
      .compile();
    app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
    app.enableVersioning({ type: VersioningType.URI, defaultVersion: "1" });
    app.setGlobalPrefix("api");
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true }));
    app.useGlobalFilters(new AllExceptionsFilter());
    await app.init();
    await app.getHttpAdapter().getInstance().ready();

    prisma = app.get(PrismaService);
    outboundCalls = app.get(OutboundCallService);
    summaries = app.get(CallSummaryService);
    deliveries = app.get(WebhookDeliveryService);

    await seedOrganization("A");
    await seedOrganization("B");
  });

  afterAll(async () => {
    await app?.close();
    await new Promise((resolve) => receiver?.close(resolve));
  });

  it("rejects missing, wrong and user-JWT credentials with 401", async () => {
    expect((await app.inject({ method: "GET", url: "/api/v1/integrations/crm/health" })).statusCode).toBe(401);
    expect((await api("GET", "/integrations/crm/health", "zak_live_wrong")).statusCode).toBe(401);
    expect((await api("GET", "/integrations/crm/health", orgs.A.token)).statusCode).toBe(401);
    const ok = await api("GET", "/integrations/crm/health", orgs.A.key);
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ ok: true, activeAgents: 1 });
  });

  it("starts a call: stores the CRM context, places it through the mocked provider, returns callId and status", async () => {
    const response = await api("POST", "/integrations/crm/calls", orgs.A.key, startRequest("first"));
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ callId: expect.any(String), status: "DIALING" });
    const outbound = await prisma.outboundCall.findFirstOrThrow({ where: { id: response.json().callId } });
    expect(outbound).toMatchObject({
      organizationId: orgs.A.id,
      externalLeadId: "lead-first",
      integrationClientId: orgs.A.clientId,
      idempotencyKey: `first-${suffix}`,
    });
    expect((outbound.metadata as any).crm.context.product).toBe("Website redesign");
    expect(provider.startCall).toHaveBeenCalledTimes(1);
  });

  it("answers an identical request with the same call and never places a second one", async () => {
    const before = provider.startCall.mock.calls.length;
    const again = await api("POST", "/integrations/crm/calls", orgs.A.key, startRequest("first"));
    expect(again.statusCode).toBe(200);
    const original = await prisma.outboundCall.findFirstOrThrow({ where: { idempotencyKey: `first-${suffix}` } });
    expect(again.json().callId).toBe(original.id);
    expect(provider.startCall.mock.calls.length).toBe(before);
    expect(await prisma.outboundCall.count({ where: { idempotencyKey: `first-${suffix}` } })).toBe(1);
  });

  it("returns 429 BUSY while the organisation is on a call", async () => {
    const busy = await api("POST", "/integrations/crm/calls", orgs.A.key, startRequest("second"));
    expect(busy.statusCode).toBe(429);
    expect(busy.json()).toMatchObject({ code: "BUSY" });
  });

  it("delivers a signed call.finished for NO_ANSWER, and nothing is lost on the way", async () => {
    const callId = (await prisma.outboundCall.findFirstOrThrow({ where: { idempotencyKey: `first-${suffix}` } })).id;
    await finish(callId, "no-answer");

    const event = await waitFor(() => eventFor(callId, "call.finished"), "call.finished");
    expect(event.json).toMatchObject({
      id: expect.stringMatching(/^evt_/),
      type: "call.finished",
      callId,
      externalLeadId: "lead-first",
      idempotencyKey: `first-${suffix}`,
      status: "NO_ANSWER",
      salesOutcome: null,
      callbackAt: null,
      transcript: [],
      hasRecording: false,
    });
    expect(
      verifyWebhookSignature(orgs.A.secret, event.rawBody, String(event.headers["x-agent-signature"]), Math.floor(Date.now() / 1000)),
    ).toBe(true);
    // A repeated provider callback does not send a second event.
    await finish(callId, "no-answer");
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(received.filter((item) => item.json.callId === callId && item.json.type === "call.finished")).toHaveLength(1);
  });

  it("GET /calls/:id returns the same body as the latest event", async () => {
    const callId = (await prisma.outboundCall.findFirstOrThrow({ where: { idempotencyKey: `first-${suffix}` } })).id;
    const event = eventFor(callId, "call.finished")!;
    const polled = await api("GET", `/integrations/crm/calls/${callId}`, orgs.A.key);
    expect(polled.statusCode).toBe(200);
    expect(polled.json()).toEqual(event.json);
  });

  it.each([
    ["busy", "BUSY", {}],
    ["failed", "FAILED", {}],
    ["completed", "COMPLETED", {}],
    ["in-progress", "VOICEMAIL", { answeredBy: "machine_start" }],
  ])("delivers call.finished for a %s call as %s", async (providerStatus, expected, extra) => {
    const key = `status-${expected.toLowerCase()}`;
    const started = await api("POST", "/integrations/crm/calls", orgs.A.key, startRequest(key));
    expect(started.statusCode).toBe(200);
    const callId = started.json().callId;
    await finish(callId, providerStatus, extra);
    const event = await waitFor(() => eventFor(callId, "call.finished"), `call.finished ${expected}`);
    expect(event.json.status).toBe(expected);
    expect(event.json.durationSeconds).toBe(12);
  });

  it("cancels a live call through the API and delivers CANCELLED", async () => {
    const started = await api("POST", "/integrations/crm/calls", orgs.A.key, startRequest("to-cancel"));
    const callId = started.json().callId;
    const cancelled = await api("POST", `/integrations/crm/calls/${callId}/cancel`, orgs.A.key);
    expect(cancelled.statusCode).toBe(200);
    expect(cancelled.json().status).toBe("CANCELLED");
    expect(provider.cancelCall).toHaveBeenCalled();
    const event = await waitFor(() => eventFor(callId, "call.finished"), "call.finished CANCELLED");
    expect(event.json.status).toBe("CANCELLED");
    const again = await api("POST", `/integrations/crm/calls/${callId}/cancel`, orgs.A.key);
    expect(again.statusCode).toBe(200);

    const completedId = (await prisma.outboundCall.findFirstOrThrow({ where: { idempotencyKey: `status-completed-${suffix}` } })).id;
    const refused = await api("POST", `/integrations/crm/calls/${completedId}/cancel`, orgs.A.key);
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({ code: "CALL_FINISHED" });
  });

  it("delivers call.summarized with outcome, callback time, transcript and a playable recording", async () => {
    const callId = (await prisma.outboundCall.findFirstOrThrow({ where: { idempotencyKey: `status-completed-${suffix}` } })).id;
    const outbound = await prisma.outboundCall.findFirstOrThrow({ where: { id: callId } });
    const call = await prisma.call.findFirstOrThrow({ where: { id: outbound.callId as string } });
    const session = await prisma.callSession.create({
      data: { callId: call.id, organizationId: orgs.A.id, twilioCallSid: call.twilioCallSid, streamSid: `MZ_E2E_${suffix}` },
    });
    const recording = await prisma.callRecording.create({
      data: {
        organizationId: orgs.A.id,
        callId: call.id,
        callSessionId: session.id,
        twilioCallSid: call.twilioCallSid,
        fileName: "e2e.wav",
        storagePath: `e2e/${suffix}.wav`,
        status: "AVAILABLE",
      },
    });
    const transcript = await prisma.callTranscript.create({
      data: {
        organizationId: orgs.A.id,
        callId: call.id,
        callRecordingId: recording.id,
        status: "COMPLETED",
        fullText: "[00:00:01] ASSISTANT: Hi, I'm an AI assistant.\n[00:00:05] USER: Call me tomorrow at 10.",
        completedAt: new Date(),
      },
    });
    await prisma.callTranscriptSegment.createMany({
      data: [
        { transcriptId: transcript.id, speaker: "ASSISTANT", startMs: 1000, endMs: 4000, text: "Hi, I'm an AI assistant.", sequence: 0 },
        { transcriptId: transcript.id, speaker: "USER", startMs: 5000, endMs: 8000, text: "Call me tomorrow at 10.", sequence: 1 },
      ],
    });
    const callbackLocal = new Date(call.startedAt.getTime() + 24 * 3600_000);
    ai.generateResponse.mockResolvedValue({
      content: JSON.stringify({
        summary: "Lead asked for a call tomorrow at 10.",
        intent: "Callback",
        sentiment: "NEUTRAL",
        outcome: "FOLLOW_UP_REQUIRED",
        nextAction: "Call tomorrow at 10",
        followUpRequired: true,
        confidenceScore: 0.9,
        salesOutcome: "CALLBACK_REQUESTED",
        callbackAt: callbackLocal.toISOString(),
      }),
      model: "mock-model",
      tokenUsage: { promptTokens: 10, completionTokens: 10, totalTokens: 20 },
    });

    await summaries.generateForTranscript({ organizationId: orgs.A.id, transcriptId: transcript.id });

    const event = await waitFor(() => eventFor(callId, "call.summarized"), "call.summarized");
    expect(event.json).toMatchObject({
      type: "call.summarized",
      status: "COMPLETED",
      salesOutcome: "CALLBACK_REQUESTED",
      summary: "Lead asked for a call tomorrow at 10.",
      nextAction: "Call tomorrow at 10",
      sentiment: "NEUTRAL",
      hasRecording: true,
      transcript: [
        { speaker: "agent", text: "Hi, I'm an AI assistant.", at: 1 },
        { speaker: "lead", text: "Call me tomorrow at 10.", at: 5 },
      ],
    });
    expect(event.json.callbackAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/);
    expect(new Date(event.json.callbackAt).getTime()).toBe(Math.floor(callbackLocal.getTime() / 1000) * 1000);
    expect(verifyWebhookSignature(orgs.A.secret, event.rawBody, String(event.headers["x-agent-signature"]), Math.floor(Date.now() / 1000))).toBe(true);

    const polled = await api("GET", `/integrations/crm/calls/${callId}`, orgs.A.key);
    expect(polled.json()).toEqual(event.json);

    const audio = await api("GET", `/integrations/crm/calls/${callId}/recording`, orgs.A.key);
    expect(audio.statusCode).toBe(200);
    expect(audio.headers["content-type"]).toBe("audio/wav");
    expect(audio.rawPayload.length).toBe(2000);
    const part = await api("GET", `/integrations/crm/calls/${callId}/recording`, orgs.A.key, undefined, { range: "bytes=0-99" });
    expect(part.statusCode).toBe(206);
    expect(part.headers["content-range"]).toBe("bytes 0-99/2000");
    expect(part.rawPayload.length).toBe(100);
  });

  it("adds a number to the do-not-call list and then refuses it with 409 DO_NOT_CALL", async () => {
    const request = startRequest("dnc");
    const added = await api("PUT", "/integrations/crm/do-not-call", orgs.A.key, { numbers: [request.to], reason: "asked" });
    expect(added.statusCode).toBe(200);
    expect(added.json()).toEqual({ added: 1, alreadyListed: 0, total: 1 });
    const refused = await api("POST", "/integrations/crm/calls", orgs.A.key, request);
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({ code: "DO_NOT_CALL" });
    expect(await prisma.outboundCall.count({ where: { idempotencyKey: request.idempotencyKey } })).toBe(0);
    // The same number is not blocked for another organisation.
    const other = await api("POST", "/integrations/crm/calls", orgs.B.key, { ...request, idempotencyKey: `dnc-b-${suffix}`, agentId: orgs.B.agentId });
    expect(other.statusCode).toBe(200);
    await finish(other.json().callId, "no-answer");
  });

  it("refuses a listed number on the manual path too, and sends no webhook for a non-CRM call", async () => {
    const listed = startRequest("dnc").to;
    const customer = await prisma.customerProfile.create({
      data: { organizationId: orgs.A.id, contactId: (await prisma.contact.create({ data: { organizationId: orgs.A.id, name: "Listed", phone: listed } })).id, name: "Listed", phone: listed },
    });
    await expect(
      outboundCalls.create({ organizationId: orgs.A.id }, { customerProfileId: customer.id, agentId: orgs.A.agentId, reasonDescription: "manual", source: "MANUAL" }),
    ).rejects.toMatchObject({ response: { code: "DO_NOT_CALL" } });

    const unlisted = await prisma.contact.create({ data: { organizationId: orgs.A.id, name: "Plain", phone: "+14165550999" } });
    const plain = await prisma.customerProfile.create({ data: { organizationId: orgs.A.id, contactId: unlisted.id, name: "Plain", phone: "+14165550999" } });
    const before = received.length;
    const manual = await outboundCalls.create(
      { organizationId: orgs.A.id },
      { customerProfileId: plain.id, agentId: orgs.A.agentId, reasonDescription: "manual", source: "MANUAL" },
    );
    await outboundCalls.handleStatusCallback({ providerCallSid: manual.providerCallSid as string, callStatus: "no-answer" });
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(received.length).toBe(before);
    expect(await prisma.webhookDelivery.count({ where: { callId: manual.id } })).toBe(0);
  });

  it("adds the number to the do-not-call list when the lead says stop calling", async () => {
    const started = await api("POST", "/integrations/crm/calls", orgs.A.key, startRequest("stop"));
    const callId = started.json().callId;
    await finish(callId, "completed");
    const outbound = await prisma.outboundCall.findFirstOrThrow({ where: { id: callId } });
    const call = await prisma.call.findFirstOrThrow({ where: { id: outbound.callId as string } });
    const session = await prisma.callSession.create({ data: { callId: call.id, organizationId: orgs.A.id, twilioCallSid: call.twilioCallSid } });
    const recording = await prisma.callRecording.create({
      data: { organizationId: orgs.A.id, callId: call.id, callSessionId: session.id, twilioCallSid: call.twilioCallSid, fileName: "s.wav", status: "AVAILABLE", storagePath: "e2e/s.wav" },
    });
    const transcript = await prisma.callTranscript.create({
      data: { organizationId: orgs.A.id, callId: call.id, callRecordingId: recording.id, status: "COMPLETED", fullText: "[00:00:03] USER: Stop calling me.", completedAt: new Date() },
    });
    ai.generateResponse.mockResolvedValue({
      content: JSON.stringify({ summary: "Asked to stop.", intent: "Opt out", sentiment: "NEGATIVE", outcome: "OTHER", nextAction: null, followUpRequired: false, confidenceScore: 0.9, salesOutcome: "NOT_INTERESTED", callbackAt: null }),
      model: "mock-model",
      tokenUsage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
    });
    await summaries.generateForTranscript({ organizationId: orgs.A.id, transcriptId: transcript.id });

    const event = await waitFor(() => eventFor(callId, "call.summarized"), "call.summarized stop");
    expect(event.json.salesOutcome).toBe("DO_NOT_CALL");
    const listed = await prisma.doNotCall.findFirst({ where: { organizationId: orgs.A.id, phone: outbound.idempotencyKey ? startRequest("stop").to : "" } });
    expect(listed).toMatchObject({ source: "AI_CALL" });
    const refused = await api("POST", "/integrations/crm/calls", orgs.A.key, { ...startRequest("stop"), idempotencyKey: `stop-2-${suffix}` });
    expect(refused.statusCode).toBe(409);
  });

  it("returns 422 OUTSIDE_CALLING_HOURS in a timezone where it is night", async () => {
    const response = await api("POST", "/integrations/crm/calls", orgs.A.key, startRequest("night", { lead: { name: "Night Owl", timezone: nightZone } }));
    expect(response.statusCode).toBe(422);
    expect(response.json()).toMatchObject({ code: "OUTSIDE_CALLING_HOURS" });
  });

  it("validates the request: E.164 number and size limits give 400", async () => {
    expect((await api("POST", "/integrations/crm/calls", orgs.A.key, startRequest("bad", { to: "4165550123" }))).statusCode).toBe(400);
    expect((await api("POST", "/integrations/crm/calls", orgs.A.key, startRequest("big", { context: { pitch: "x".repeat(2001) } }))).statusCode).toBe(400);
  });

  it("keeps organisations apart: one key cannot see, poll, cancel or stream another organisation's calls", async () => {
    const callId = (await prisma.outboundCall.findFirstOrThrow({ where: { idempotencyKey: `status-completed-${suffix}` } })).id;
    for (const [method, path] of [["GET", `/integrations/crm/calls/${callId}`], ["POST", `/integrations/crm/calls/${callId}/cancel`], ["GET", `/integrations/crm/calls/${callId}/recording`]] as const) {
      const response = await api(method, path, orgs.B.key);
      expect(response.statusCode).toBe(404);
      expect(response.json()).toMatchObject({ code: "CALL_NOT_FOUND" });
    }
    // Same idempotency key in two organisations makes two different calls.
    const sameKeyB = await api("POST", "/integrations/crm/calls", orgs.B.key, { ...startRequest("first", {}, "B") });
    expect(sameKeyB.statusCode).toBe(200);
    expect(sameKeyB.json().callId).not.toBe((await prisma.outboundCall.findFirstOrThrow({ where: { idempotencyKey: `first-${suffix}`, organizationId: orgs.A.id } })).id);
    await finish(sameKeyB.json().callId, "no-answer");
    // Organisation A's agent is not usable by organisation B.
    const crossAgent = await api("POST", "/integrations/crm/calls", orgs.B.key, { ...startRequest("cross", {}, "A") });
    expect(crossAgent.statusCode).toBe(404);
    expect(crossAgent.json()).toMatchObject({ code: "AGENT_NOT_FOUND" });
    // Events for B's calls went to B's signature, never A's.
    const eventForB = await waitFor(() => eventFor(sameKeyB.json().callId, "call.finished"), "call.finished for organisation B");
    expect(verifyWebhookSignature(orgs.B.secret, eventForB.rawBody, String(eventForB.headers["x-agent-signature"]), Math.floor(Date.now() / 1000))).toBe(true);
    expect(verifyWebhookSignature(orgs.A.secret, eventForB.rawBody, String(eventForB.headers["x-agent-signature"]), Math.floor(Date.now() / 1000))).toBe(false);
  });

  it("retries a failing receiver on the 1 minute schedule and delivers once it recovers", async () => {
    receiverStatus = 500;
    const started = await api("POST", "/integrations/crm/calls", orgs.A.key, startRequest("retry"));
    const callId = started.json().callId;
    await finish(callId, "no-answer");
    const row = await (async () => {
      const deadline = Date.now() + 8000;
      for (;;) {
        const found = await prisma.webhookDelivery.findFirst({ where: { callId, type: "call.finished" } });
        if (found && found.attempts >= 1) return found;
        if (Date.now() > deadline) throw new Error("no failed attempt recorded");
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    })();
    expect(row.status).toBe("PENDING");
    expect(row.lastStatusCode).toBe(500);
    const gap = (row.nextAttemptAt as Date).getTime() - Date.now();
    expect(gap).toBeGreaterThan(30_000);
    expect(gap).toBeLessThanOrEqual(60_000);

    receiverStatus = 200;
    await deliveries.deliver(row.id);
    const after = await prisma.webhookDelivery.findUniqueOrThrow({ where: { id: row.id } });
    expect(after).toMatchObject({ status: "DELIVERED", attempts: 2 });
  });

  it("stops a revoked key at once", async () => {
    const revoked = await api("POST", `/integration-clients/${orgs.B.clientId}/revoke`, orgs.B.token);
    expect(revoked.statusCode).toBe(201);
    expect((await api("GET", "/integrations/crm/health", orgs.B.key)).statusCode).toBe(401);
    expect((await api("GET", "/integrations/crm/health", orgs.A.key)).statusCode).toBe(200);
  });
});

function hash(value: string) {
  let h = 0;
  for (const char of value) h = (h * 31 + char.charCodeAt(0)) | 0;
  return h;
}
