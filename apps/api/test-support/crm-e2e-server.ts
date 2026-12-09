/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Local launcher for the cross-system end-to-end run (Sales CRM <-> this platform).
 *
 * It starts the REAL application (AppModule, Fastify, same global prefix, versioning, pipes and filter as main.ts)
 * as an HTTP server on a throwaway database and its own Redis db number, with three things replaced:
 *   - the telephony provider (no call is ever placed),
 *   - the OpenAI provider (the call summary comes from a queue the test fills),
 *   - object storage (a fixed audio file).
 * A second, control-only HTTP server on 127.0.0.1 lets the test play the provider: seed an organisation,
 * finish a call with a status, attach a transcript and summarise it, read platform state, restart deliveries.
 * Nothing outside this machine is contacted. NODE_ENV is "test", never "production".
 *
 *   CRM_E2E_DATABASE_URL=postgresql://<user>@localhost:5432/zodo_p2_e2e_platform?schema=public \
 *   CRM_E2E_REDIS_URL=redis://localhost:6379/11 CRM_E2E_API_PORT=4801 CRM_E2E_CONTROL_PORT=4802 \
 *   pnpm --filter @ai-agent-platform/api exec ts-node --transpile-only test-support/crm-e2e-server.ts
 *
 * It refuses a database that is not on localhost with a name starting "zodo_p2_e2e_" (or containing throwaway/test/e2e)
 * and flushes only the Redis db number it was given, once, at start.
 */
import "reflect-metadata";
import { ValidationPipe, VersioningType } from "@nestjs/common";
import { JwtService } from "@nestjs/jwt";
import { FastifyAdapter, type NestFastifyApplication } from "@nestjs/platform-fastify";
import { Test } from "@nestjs/testing";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import Redis from "ioredis";
import { AllExceptionsFilter } from "../src/common/filters/all-exceptions.filter";
import { RequestIdInterceptor } from "../src/common/interceptors/request-id.interceptor";
import { PrismaService } from "../src/database/prisma.service";
import { CallSummaryService } from "../src/modules/call-summary/call-summary.service";
import { WebhookDeliveryService } from "../src/modules/integration-webhook/webhook-delivery.service";
import { OpenAiProvider } from "../src/modules/openai/openai.provider";
import { OutboundCallProvider } from "../src/modules/outbound-call/outbound-call.provider";
import { OutboundCallService } from "../src/modules/outbound-call/outbound-call.service";
import { RealtimeAgentContextService } from "../src/modules/realtime/realtime-agent-context.service";
import { PromptOrchestrator } from "../src/modules/prompt-engine/orchestrator/prompt-orchestrator.service";
import { StorageService } from "../src/modules/storage/storage.service";

const DATABASE_URL = process.env.CRM_E2E_DATABASE_URL ?? "";
const REDIS_URL = process.env.CRM_E2E_REDIS_URL ?? "";
const API_PORT = Number(process.env.CRM_E2E_API_PORT ?? 4801);
const CONTROL_PORT = Number(process.env.CRM_E2E_CONTROL_PORT ?? 4802);
const AUDIO_BYTES = 2000;

function assertSafe() {
  let name = "";
  let host = "";
  try {
    const url = new URL(DATABASE_URL);
    name = url.pathname.slice(1);
    host = url.hostname;
  } catch {
    // handled below
  }
  if (!["localhost", "127.0.0.1"].includes(host) || !/^zodo_p2_e2e_|throwaway|test|e2e/i.test(name)) {
    throw new Error("Refusing to start: CRM_E2E_DATABASE_URL must be a local throwaway database.");
  }
  let redisDb = -1;
  let redisHost = "";
  try {
    const url = new URL(REDIS_URL);
    redisHost = url.hostname;
    redisDb = Number(url.pathname.slice(1));
  } catch {
    // handled below
  }
  if (!["localhost", "127.0.0.1"].includes(redisHost) || !Number.isInteger(redisDb) || redisDb < 1) {
    throw new Error("Refusing to start: CRM_E2E_REDIS_URL must be a local redis with a database number (not 0).");
  }
}

let seedCounter = 0;
const sids: string[] = [];
const providerCalls: Array<{ to?: string; sid: string }> = [];
const summaryQueue: Array<Record<string, unknown>> = [];

async function readBody(request: IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString("utf8");
  return text ? JSON.parse(text) : {};
}

function send(response: ServerResponse, status: number, body: unknown) {
  response.statusCode = status;
  response.setHeader("content-type", "application/json");
  response.end(JSON.stringify(body));
}

async function main() {
  assertSafe();
  Object.assign(process.env, {
    NODE_ENV: "test",
    DATABASE_URL,
    REDIS_URL,
    API_HOST: "127.0.0.1",
    API_PORT: String(API_PORT),
    JWT_ACCESS_SECRET: "e2e-access-secret-not-for-production",
    JWT_REFRESH_SECRET: "e2e-refresh-secret-not-for-production",
    HTTP_AUTO_LOGGING: "false",
  });
  if (process.env.CRM_E2E_FLUSH_REDIS !== "no") {
    const redis = new Redis(REDIS_URL);
    await redis.flushdb(); // only the db number in the URL
    await redis.quit();
  }

  const suffix = Date.now().toString(36);
  const provider = {
    startCall: async (input: any) => {
      const providerCallSid = `CA_E2E_${suffix}_${sids.length + 1}`;
      sids.push(providerCallSid);
      providerCalls.push({ to: input?.to ?? input?.toNumber, sid: providerCallSid });
      return { providerCallSid, status: "queued" };
    },
    cancelCall: async () => undefined,
    leaveVoicemailOrHangUp: async () => undefined,
  };
  const ai = {
    generateResponse: async () => {
      const next = summaryQueue.shift();
      return {
        content: JSON.stringify(
          next ?? { summary: "Short chat.", intent: "Other", sentiment: "NEUTRAL", outcome: "OTHER", nextAction: null, followUpRequired: false, confidenceScore: 0.8, salesOutcome: "UNCLEAR", callbackAt: null },
        ),
        model: "mock-model",
        tokenUsage: { promptTokens: 10, completionTokens: 10, totalTokens: 20 },
      };
    },
  };
  const storage = { download: async () => ({ body: Buffer.alloc(AUDIO_BYTES, 7), contentType: "audio/wav" }) };

  const { AppModule } = await import("../src/app.module");
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(OutboundCallProvider)
    .useValue(provider)
    .overrideProvider(OpenAiProvider)
    .useValue(ai)
    .overrideProvider(StorageService)
    .useValue(storage)
    .compile();
  const app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter(), { rawBody: true });
  app.enableVersioning({ type: VersioningType.URI, defaultVersion: "1" });
  app.setGlobalPrefix("api");
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true }));
  app.useGlobalFilters(new AllExceptionsFilter());
  app.useGlobalInterceptors(new RequestIdInterceptor());
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  await app.listen(API_PORT, "127.0.0.1");

  const prisma = app.get(PrismaService);
  const outboundCalls = app.get(OutboundCallService);
  const summaries = app.get(CallSummaryService);
  const deliveries = app.get(WebhookDeliveryService);
  const contexts = app.get(RealtimeAgentContextService);
  const orchestrator = app.get(PromptOrchestrator);

  async function outboundOf(callId: string) {
    return prisma.outboundCall.findFirstOrThrow({ where: { id: callId } });
  }

  const routes: Record<string, (body: any, params: string[]) => Promise<unknown>> = {
    "POST /control/seed": async (body) => {
      const label = String(body.label ?? "A");
      const org = await prisma.organization.create({
        data: { name: `E2E ${label} ${suffix}`, slug: `e2e-${label.toLowerCase()}-${suffix}`, plan: "AGENCY", timezone: "America/Toronto" },
      });
      const user = await prisma.user.create({
        data: { email: `e2e-${label.toLowerCase()}-${suffix}@example.test`, passwordHash: "not-a-real-hash", firstName: "E2E", lastName: label, status: "ACTIVE" },
      });
      await prisma.organizationMember.create({ data: { organizationId: org.id, userId: user.id, role: "OWNER" } });
      const agent = await prisma.agent.create({
        data: { organizationId: org.id, name: "Sales Agent", systemPrompt: "Be helpful.", status: "ACTIVE" },
      });
      await prisma.phoneNumber.create({
        data: { organizationId: org.id, agentId: agent.id, phoneNumber: `+1647${String(Date.now() + seedCounter++).slice(-7)}`, status: "ACTIVE" },
      });
      const adminToken = app.get(JwtService).sign(
        { userId: user.id, organizationId: org.id, email: user.email, role: "OWNER" },
        { secret: process.env.JWT_ACCESS_SECRET, expiresIn: "6h" },
      );
      return { organizationId: org.id, agentId: agent.id, adminToken };
    },

    "GET /control/provider-calls": async () => providerCalls,

    "POST /control/finish": async (body) => {
      const outbound = await outboundOf(body.callId);
      await outboundCalls.handleStatusCallback({
        providerCallSid: outbound.providerCallSid as string,
        callStatus: body.providerStatus,
        durationSeconds: body.durationSeconds ?? 12,
        ...(body.answeredBy ? { answeredBy: body.answeredBy } : {}),
      } as any);
      return { ok: true };
    },

    // Attach a recording and a transcript to a finished call, queue the mocked model answer, and run the real summary step.
    "POST /control/summarize": async (body) => {
      const outbound = await outboundOf(body.callId);
      const call = await prisma.call.findFirstOrThrow({ where: { id: outbound.callId as string } });
      const orgId = outbound.organizationId;
      const session = await prisma.callSession.create({ data: { callId: call.id, organizationId: orgId, twilioCallSid: call.twilioCallSid, streamSid: `MZ_E2E_${suffix}_${Math.random().toString(36).slice(2, 8)}` } });
      const recording = await prisma.callRecording.create({
        data: {
          organizationId: orgId, callId: call.id, callSessionId: session.id, twilioCallSid: call.twilioCallSid,
          fileName: "e2e.wav", storagePath: `e2e/${call.id}.wav`, status: body.recording === false ? "FAILED" : "AVAILABLE",
        },
      });
      const segments: Array<{ speaker: "ASSISTANT" | "USER"; text: string; startMs: number }> = body.segments;
      const fullText = segments.map((s) => `[00:00:${String(Math.floor(s.startMs / 1000)).padStart(2, "0")}] ${s.speaker}: ${s.text}`).join("\n");
      const transcript = await prisma.callTranscript.create({
        data: { organizationId: orgId, callId: call.id, callRecordingId: recording.id, status: "COMPLETED", fullText, completedAt: new Date() },
      });
      await prisma.callTranscriptSegment.createMany({
        data: segments.map((s, i) => ({ transcriptId: transcript.id, speaker: s.speaker, startMs: s.startMs, endMs: s.startMs + 2000, text: s.text, sequence: i })),
      });
      summaryQueue.push({
        summary: body.summary ?? "Summary.", intent: "Sales", sentiment: body.sentiment ?? "NEUTRAL", outcome: "OTHER",
        nextAction: body.nextAction ?? null, followUpRequired: false, confidenceScore: 0.9,
        salesOutcome: body.salesOutcome ?? "UNCLEAR", callbackAt: body.callbackAt ?? null,
      });
      await summaries.generateForTranscript({ organizationId: orgId, transcriptId: transcript.id });
      return { ok: true };
    },

    // The platform's own view of a call: the stored request context, the prompt the AI would get, deliveries.
    "GET /control/call/:id": async (_body, [id]) => {
      const outbound = await outboundOf(id);
      const deliveriesRows = await prisma.webhookDelivery.findMany({ where: { callId: id }, orderBy: { createdAt: "asc" }, select: { eventId: true, type: true, status: true, attempts: true, lastStatusCode: true, nextAttemptAt: true } });
      return { id: outbound.id, status: outbound.status, externalLeadId: outbound.externalLeadId, idempotencyKey: outbound.idempotencyKey, metadata: outbound.metadata, startedAt: outbound.startedAt, deliveries: deliveriesRows };
    },

    "GET /control/prompt/:id": async (_body, [id]) => {
      const outbound = await outboundOf(id);
      const call = await prisma.call.findFirstOrThrow({ where: { id: outbound.callId as string } });
      const streamSid = `MZ_PROMPT_${Math.random().toString(36).slice(2, 10)}`;
      await prisma.callSession.create({ data: { callId: call.id, organizationId: outbound.organizationId, twilioCallSid: call.twilioCallSid, streamSid, status: "CONNECTED" } });
      const context = await contexts.load(streamSid);
      const built = await orchestrator.build({ context, availableToolNames: [], cache: false, audit: false } as any);
      return { layerKeys: built.layers.filter((l: any) => l.enabled).map((l: any) => l.key), salesCallLayer: built.layers.find((l: any) => l.key === "sales_call")?.content ?? "", instructions: built.instructions };
    },

    // What the organisation holds: lets a test prove the platform received nothing (no call, no key use, no list entry).
    "GET /control/org/:orgId": async (_body, [orgId]) => ({
      outboundCalls: await prisma.outboundCall.count({ where: { organizationId: orgId } }),
      crmCalls: await prisma.outboundCall.count({ where: { organizationId: orgId, integrationClientId: { not: null } } }),
      doNotCall: await prisma.doNotCall.count({ where: { organizationId: orgId } }),
      webhookDeliveries: await prisma.webhookDelivery.count({ where: { organizationId: orgId } }),
      sids: (await prisma.outboundCall.findMany({ where: { organizationId: orgId, providerCallSid: { not: null } }, select: { providerCallSid: true } })).map((row) => row.providerCallSid),
      clients: (await prisma.integrationClient.findMany({ where: { organizationId: orgId }, select: { id: true, active: true, lastUsedAt: true } })),
    }),

    // Simulates a platform set-up problem: the organisation has no active outbound number.
    "POST /control/deactivate-numbers": async (body) => {
      const result = await prisma.phoneNumber.updateMany({ where: { organizationId: body.organizationId }, data: { status: "INACTIVE" } });
      return { updated: result.count };
    },

    "GET /control/dnc/:orgId": async (_body, [orgId]) => prisma.doNotCall.findMany({ where: { organizationId: orgId }, select: { phone: true, source: true, reason: true } }),

    // A call through a platform path other than the CRM integration (the manual path): must refuse a listed number.
    "POST /control/manual-call": async (body) => {
      const contact = await prisma.contact.create({ data: { organizationId: body.organizationId, name: "Manual", phone: body.to } });
      const customer = await prisma.customerProfile.create({ data: { organizationId: body.organizationId, contactId: contact.id, name: "Manual", phone: body.to } });
      try {
        await outboundCalls.create({ organizationId: body.organizationId }, { customerProfileId: customer.id, agentId: body.agentId, reasonDescription: "manual", source: "MANUAL" } as any);
        return { placed: true };
      } catch (error: any) {
        return { placed: false, code: error?.response?.code ?? null, status: error?.status ?? null };
      }
    },

    // Make every pending delivery of a call due now and run it (the 1 minute retry, without waiting a minute).
    "POST /control/retry-deliveries": async (body) => {
      const rows = await prisma.webhookDelivery.findMany({ where: { status: "PENDING", ...(body.callId ? { callId: body.callId } : {}) } });
      for (const row of rows) await deliveries.deliver(row.id);
      return { retried: rows.length };
    },

    "POST /control/shutdown": async () => {
      setTimeout(() => void app.close().then(() => process.exit(0)), 50);
      return { ok: true };
    },
  };

  const control = createServer(async (request, response) => {
    try {
      const path = (request.url ?? "").split("?")[0];
      const key = `${request.method} ${path}`;
      for (const [pattern, handler] of Object.entries(routes)) {
        const [method, template] = pattern.split(" ");
        if (method !== request.method) continue;
        const names = template.split("/");
        const parts = path.split("/");
        if (names.length !== parts.length) continue;
        const params: string[] = [];
        if (names.every((name, i) => (name.startsWith(":") ? params.push(parts[i]) > 0 : name === parts[i]))) {
          const body = request.method === "POST" ? await readBody(request) : {};
          return send(response, 200, await handler(body, params));
        }
      }
      send(response, 404, { error: `no control route ${key}` });
    } catch (error) {
      send(response, 500, { error: error instanceof Error ? `${error.name}: ${error.message}` : "error" });
    }
  });
  await new Promise<void>((resolve) => control.listen(CONTROL_PORT, "127.0.0.1", resolve));
  process.on("SIGTERM", () => void app.close().then(() => process.exit(0)));
  // eslint-disable-next-line no-console
  console.log(`CRM_E2E_READY api=${API_PORT} control=${CONTROL_PORT}`);
}

main().catch((error) => {
  // eslint-disable-next-line no-console
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
