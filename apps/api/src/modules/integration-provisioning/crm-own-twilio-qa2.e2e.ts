/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * QA round 3 (platform): attacks on the builder's fixes for the per-organisation Twilio account (commit 8da4a37).
 * Real application, throwaway local PostgreSQL and Redis. Twilio's REST API is a MOCK on global fetch that records the
 * credentials of every request; OpenAI and storage are mocked. No outside service is ever contacted.
 *
 *   CRM_E2E_DATABASE_URL=postgresql://<user>@localhost:5432/<throwaway-db>?schema=public \
 *   CRM_E2E_REDIS_URL=redis://localhost:6379/<unused db> pnpm --filter @ai-agent-platform/api test:crm-e2e
 *
 * Tests named OWNTW-R2-BUG-<n> assert the CORRECT behaviour and are expected to FAIL until the bug is fixed.
 */
import { createHmac } from "node:crypto";
import { ValidationPipe, VersioningType } from "@nestjs/common";
import { FastifyAdapter, type NestFastifyApplication } from "@nestjs/platform-fastify";
import { Test } from "@nestjs/testing";
import { PrismaService } from "../../database/prisma.service";
import { AllExceptionsFilter } from "../../common/filters/all-exceptions.filter";
import { TwilioSMSProvider } from "../communication/twilio-sms.provider";
import { OpenAiProvider } from "../openai/openai.provider";
import { MediaStreamGateway } from "../media-stream/media-stream.gateway";
import { RealtimeGateway } from "../realtime/realtime.gateway";
import WebSocket from "ws";
import { CrmProvisioningService } from "./crm-provisioning.service";
import { StorageService } from "../storage/storage.service";
import { TwilioCredentialService } from "../twilio/twilio-credential.service";
import { isInsideHardWindow } from "../integration-crm/calling-hours";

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

const SECRET = `qa-own-secret-${"k".repeat(40)}`; // test values only
const BASE = "/provisioning/crm/tenants";
const WEBHOOK_BASE = "https://agent.e2e.test";
const hex = (c: string) => c.repeat(32);
const PLATFORM = { sid: `AC${hex("0")}`, token: "platform-token-qa-000000000000000" };
const ACCOUNT_A = { sid: `AC${hex("a")}`, token: "AaTokenQaAaTokenQaAaTokenQa0000" };
const ACCOUNT_B = { sid: `AC${hex("b")}`, token: "BbTokenQaBbTokenQaBbTokenQa1111" };
const ACCOUNT_C = { sid: `AC${hex("c")}`, token: "CcTokenQaCcTokenQaCcTokenQa2222" };
const ACCOUNT_D = { sid: `AC${hex("d")}`, token: "DdTokenQaDdTokenQaDdTokenQa3333" };

interface FakeNumber {
  sid: string;
  phone_number: string;
  capabilities: { voice: boolean; sms: boolean; mms: boolean };
  voice_url: string;
  voice_method: string;
  status_callback: string;
  status_callback_method: string;
  voice_application_sid: string;
  sms_url: string;
  trunk_sid?: string;
}
interface FakeAccount {
  sid: string;
  token: string;
  numbers: FakeNumber[];
  mode: "ok" | "suspended" | "outage" | "html" | "empty" | "errorObject" | "hang" | "badNext";
  callFailure: { status: number; code: number; message: string } | null;
  delayMs: number;
  /** POST Calls: Twilio accepts the call (recorded in acceptedCalls) but the answer never arrives. */
  hangCallAfterAccept: boolean;
  acceptedCalls: string[];
  /** The account answer has its headers but the body never arrives. */
  slowBody: boolean;
  /** POST IncomingPhoneNumbers/<sid>: the change is applied on Twilio but the answer never arrives. */
  hangNumberUpdateAfterApply: boolean;
  /** Called for every number update; a returned response replaces the normal handling (nothing is applied). */
  numberUpdateGate: ((sid: string, body: URLSearchParams | null) => Response | Promise<Response> | null) | null;
  callAnswer: { status: number; body: unknown } | null;
  messageAnswer: { status: number; body: unknown } | null;
}
interface Seen {
  method: string;
  path: string;
  user: string | null;
  secret: string | null;
  body: URLSearchParams | null;
}

describeE2E("QA per-organisation Twilio, round 3 (attacking the fixes)", () => {
  const suffix = `qp${Date.now().toString(36)}`;
  let app: NestFastifyApplication;
  let prisma: PrismaService;
  let counter = 0;
  const seen: Seen[] = [];
  const accounts = new Map<string, FakeAccount>();
  const realFetch = global.fetch;
  const logged: string[] = [];
  const hangers: Array<() => void> = [];
  const unhandled: unknown[] = [];
  const onUnhandled = (error: unknown) => { unhandled.push(error); };

  const zones = ["America/Toronto", "Asia/Kolkata", "Europe/London", "Asia/Tokyo", "Australia/Sydney", "America/Los_Angeles", "Pacific/Auckland", "America/Sao_Paulo"];
  const now0 = new Date();
  const dayZone = zones.find((z) => isInsideHardWindow(new Date(now0.getTime() + 30 * 60_000), z) && isInsideHardWindow(new Date(now0.getTime() - 30 * 60_000), z)) ?? "America/Toronto";

  const phone = () => `+1647${String(1000000 + ((Date.now() * 7 + ++counter * 7919) % 8999999))}`;
  const fakeNumber = (e164: string, extra: Partial<FakeNumber> = {}): FakeNumber => ({
    sid: `PN${suffix}${++counter}`.padEnd(34, "0").slice(0, 34),
    phone_number: e164,
    capabilities: { voice: true, sms: true, mms: false },
    voice_url: "https://old.example.test/voice",
    voice_method: "GET",
    status_callback: "",
    status_callback_method: "POST",
    voice_application_sid: "",
    sms_url: "https://old.example.test/sms",
    ...extra,
  });
  const FRESH = { mode: "ok" as const, callFailure: null, delayMs: 0, hangCallAfterAccept: false, acceptedCalls: [] as string[], slowBody: false, hangNumberUpdateAfterApply: false, numberUpdateGate: null, callAnswer: null, messageAnswer: null };
  const setAccount = (account: { sid: string; token: string }, numbers: FakeNumber[] = []) => {
    const entry: FakeAccount = { ...account, numbers, ...FRESH };
    accounts.set(account.sid, entry);
    return entry;
  };
  const json = (status: number, body: unknown) => ({ ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body) }) as Response;

  const twilioMock = jest.fn(async (input: any, init?: any): Promise<Response> => {
    const url = new URL(typeof input === "string" ? input : input.url);
    if (url.host !== "api.twilio.com") throw new Error(`unexpected outside request to ${url.host}`);
    const auth = String(init?.headers?.Authorization ?? "");
    const [user, secret] = Buffer.from(auth.replace(/^Basic /, ""), "base64").toString().split(":");
    const body = init?.body instanceof URLSearchParams ? init.body : null;
    const record: Seen = { method: init?.method ?? "GET", path: url.pathname, user: user ?? null, secret: secret ?? null, body };
    seen.push(record);
    const match = /\/Accounts\/(AC[0-9a-f]{32})(\.json|\/.*)$/.exec(url.pathname);
    const account = match ? accounts.get(match[1]) : undefined;
    if (!account || user !== account.sid || secret !== account.token) return json(401, { code: 20003, message: "Authenticate" });
    if (account.delayMs) await new Promise((resolve) => setTimeout(resolve, account.delayMs));
    if (account.mode === "outage") return json(503, { message: "service unavailable" });
    if (account.mode === "suspended") return json(403, { code: 20005, message: "Account is not active" });
    const rest = match?.[2] ?? ".json";
    if (rest === ".json") {
      if (account.mode === "html") return { ok: true, status: 200, json: async () => { throw new SyntaxError("Unexpected token <"); }, text: async () => "<html>maintenance</html>" } as unknown as Response;
      if (account.mode === "empty") return json(200, {});
      if (account.mode === "errorObject") return json(200, { code: 20003, message: "Authenticate", status: 401 });
      if (account.slowBody) return { ok: true, status: 200, json: () => new Promise(() => undefined), text: () => new Promise(() => undefined) } as unknown as Response;
      if (account.mode === "hang") return new Promise<Response>((resolve) => hangers.push(() => resolve(json(200, { sid: account.sid, status: "active" }))));
      return json(200, { sid: account.sid, status: "active" });
    }
    if (rest === "/Calls.json" && record.method === "POST") {
      if (account.callFailure) return json(account.callFailure.status, { code: account.callFailure.code, message: account.callFailure.message });
      if (account.callAnswer?.body === "__HTML__") return { ok: true, status: 200, json: async () => { throw new SyntaxError("Unexpected token <"); }, text: async () => "<html>" } as unknown as Response;
      if (account.callAnswer) return json(account.callAnswer.status, account.callAnswer.body);
      if (account.hangCallAfterAccept) {
        account.acceptedCalls.push(`CA${suffix}${++counter}`.padEnd(34, "0").slice(0, 34));
        return new Promise<Response>(() => undefined);
      }
      return json(201, { sid: `CA${suffix}${++counter}`.padEnd(34, "0").slice(0, 34), status: "queued" });
    }
    if (rest === "/IncomingPhoneNumbers.json") {
      const wanted = url.searchParams.get("PhoneNumber");
      if (account.mode === "badNext") {
        return json(200, { incoming_phone_numbers: [], next_page_uri: `/2010-04-01/Accounts/${PLATFORM.sid}/IncomingPhoneNumbers.json?Page=1` });
      }
      const matching = account.numbers.filter((n) => !wanted || n.phone_number === wanted);
      return json(200, { incoming_phone_numbers: matching, next_page_uri: null });
    }
    const numberRoute = /^\/IncomingPhoneNumbers\/(PN[^/.]+)\.json$/.exec(rest);
    if (numberRoute && record.method === "POST") {
      const number = account.numbers.find((n) => n.sid === numberRoute[1]);
      const gated = account.numberUpdateGate?.(numberRoute[1], body);
      if (gated) return gated;
      if (!number) return json(404, { code: 20404, message: "not found" });
      const map: Record<string, keyof FakeNumber> = {
        VoiceUrl: "voice_url", VoiceMethod: "voice_method", StatusCallback: "status_callback",
        StatusCallbackMethod: "status_callback_method", VoiceApplicationSid: "voice_application_sid",
      };
      for (const [key, value] of body?.entries() ?? []) if (map[key]) (number as any)[map[key]] = value;
      if (account.hangNumberUpdateAfterApply) return new Promise<Response>(() => undefined);
      return json(200, number);
    }
    if (/^\/Calls\/CA[^/.]+\.json$/.test(rest)) return json(200, { sid: "CAx", status: "completed" });
    if (rest === "/Messages.json" && record.method === "POST" && account.messageAnswer) return json(account.messageAnswer.status, account.messageAnswer.body);
    if (rest === "/Messages.json" && record.method === "POST") return json(201, { sid: `SM${hex("5")}`, status: "queued" });
    return json(404, { code: 20404, message: "unknown" });
  });

  const touchesOf = (sid: string) => seen.filter((r) => r.path.includes(sid));

  function call(method: "GET" | "PUT" | "DELETE" | "POST", url: string, body?: unknown) {
    return app.inject({
      method,
      url: `/api/v1${url}`,
      headers: { authorization: `Bearer ${SECRET}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      payload: body !== undefined ? JSON.stringify(body) : undefined,
    });
  }
  const newTenantId = (label: string) => `qo-${suffix}-${label}-${++counter}`;
  async function provision(label: string) {
    const tenant = newTenantId(label);
    const response = await call("PUT", `${BASE}/${tenant}`, {
      businessName: "Shah Dental Clinic",
      timezone: dayZone,
      webhookUrl: "http://127.0.0.1:9/api/v1/public/ai-rep/voice-events",
      agent: { greetingBusinessName: "Shah Dental" },
    });
    expect(response.statusCode).toBe(200);
    return { ...response.json(), tenant } as { tenant: string; organizationId: string; agentId: string; apiKey: string; readiness: any };
  }
  const connect = (tenant: string, account: { sid: string; token: string }, phoneNumber: string) =>
    call("PUT", `${BASE}/${tenant}/twilio`, { accountSid: account.sid, authToken: account.token, phoneNumber });
  async function ownTenant(label: string, account: { sid: string; token: string }) {
    const n = phone();
    accounts.get(account.sid)!.numbers.push(fakeNumber(n));
    const t = await provision(label);
    const res = await connect(t.tenant, account, n);
    expect(res.statusCode).toBe(200);
    return { ...t, number: n };
  }
  async function crmCall(apiKey: string, agentId: string) {
    return app.inject({
      method: "POST",
      url: "/api/v1/integrations/crm/calls",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      payload: JSON.stringify({
        idempotencyKey: `qo-${suffix}-${++counter}`,
        externalLeadId: "lead-1",
        to: `+1416555${String(1000 + (counter % 8999))}`,
        lead: { name: "Priya Shah", company: "Shah Dental", timezone: dayZone },
        agentId,
        context: { product: "Website redesign", pitch: "We rebuild clinic websites.", callToAction: "a 15-minute call" },
      }),
    });
  }
  const finishLiveCalls = (organizationId: string) =>
    prisma.outboundCall.updateMany({ where: { organizationId, status: { in: ["PENDING", "DIALING", "RINGING", "IN_PROGRESS", "SCHEDULED"] } }, data: { status: "COMPLETED" } });
  const credentialRow = (organizationId: string) => prisma.organizationTwilioCredential.findUnique({ where: { organizationId } });

  const signFor = (path: string, params: Record<string, string>, token: string) => {
    const payload = Object.keys(params).sort().reduce((acc, key) => `${acc}${key}${params[key]}`, `${WEBHOOK_BASE}${path}`);
    return createHmac("sha1", token).update(payload).digest("base64");
  };
  const webhook = (path: string, params: Record<string, string>, token: string) =>
    app.inject({
      method: "POST",
      url: path,
      headers: { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": signFor(path, params, token) },
      payload: new URLSearchParams(params).toString(),
    });

  beforeAll(async () => {
    Object.assign(process.env, {
      NODE_ENV: "test",
      DATABASE_URL,
      REDIS_URL: process.env.CRM_E2E_REDIS_URL ?? "redis://localhost:6379/11",
      JWT_ACCESS_SECRET: "qa-own-access-secret-not-for-production",
      JWT_REFRESH_SECRET: "qa-own-refresh-secret-not-for-production",
      HTTP_AUTO_LOGGING: "false",
      TWILIO_ACCOUNT_SID: PLATFORM.sid,
      TWILIO_AUTH_TOKEN: PLATFORM.token,
      VOICE_WEBHOOK_BASE_URL: WEBHOOK_BASE,
      CRM_PROVISIONING_SECRET: SECRET,
      CRM_PROVISIONING_RATE_LIMIT_PER_MINUTE: "100000",
      TWILIO_REQUEST_TIMEOUT_MS: "1000",
    });
    delete process.env.CRM_PROVISIONING_NUMBER_ALLOWLIST;
    setAccount(PLATFORM);
    for (const account of [ACCOUNT_A, ACCOUNT_B, ACCOUNT_C, ACCOUNT_D]) setAccount(account);
    global.fetch = ((input: any, init?: any) => (String(typeof input === "string" ? input : input.url).includes("api.twilio.com") ? twilioMock(input, init) : realFetch(input, init))) as typeof fetch;
    for (const stream of [process.stdout, process.stderr]) {
      const original = stream.write.bind(stream);
      (stream as any).write = (chunk: any, ...rest: any[]) => {
        logged.push(String(chunk));
        return original(chunk, ...rest);
      };
    }
    process.on("unhandledRejection", onUnhandled);
    const { AppModule } = await import("../../app.module");
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(OpenAiProvider).useValue({ generateResponse: jest.fn() })
      .overrideProvider(StorageService).useValue({ download: jest.fn() })
      .compile();
    app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
    app.enableVersioning({ type: VersioningType.URI, defaultVersion: "1" });
    app.setGlobalPrefix("api");
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true }));
    app.useGlobalFilters(new AllExceptionsFilter());
    await app.init();
    await app.listen(0, "127.0.0.1");
    prisma = app.get(PrismaService);
  });

  afterAll(async () => {
    hangers.forEach((release) => release());
    process.off("unhandledRejection", onUnhandled);
    global.fetch = realFetch;
    delete process.env.CRM_PROVISIONING_SECRET;
    await app?.close();
  });

  beforeEach(() => {
    seen.length = 0;
    twilioMock.mockClear();
    for (const account of accounts.values()) {
      Object.assign(account, FRESH, { acceptedCalls: [] });
    }
  });

  // ============================================================================================ webhooks

  // ---------------------------------------------------------------------------------------------- shared helpers
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const until = async (condition: () => boolean | Promise<boolean>, ms = 4000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (await condition()) return true;
      await pause(25);
    }
    return false;
  };
  const sid34 = (prefix: string) => `${prefix}${suffix}${++counter}`.padEnd(34, "0").slice(0, 34);
  const mask4 = (value: unknown) => String(value).slice(-4);

  // ============================================================================================ media stream
  describe("media stream over a real WebSocket: who may act on which stream", () => {
    let A: Awaited<ReturnType<typeof ownTenant>>;
    let B: Awaited<ReturnType<typeof ownTenant>>;
    let credA: string;
    let credB: string;
    let startSpy: jest.SpyInstance;
    let mediaSpy: jest.SpyInstance;
    let stopSpy: jest.SpyInstance;
    const sockets: WebSocket[] = [];
    const port = () => (app.getHttpServer().address() as any).port as number;
    const gateway = () => app.get(MediaStreamGateway) as any;
    const sign = (url: string, token: string) => createHmac("sha1", token).update(url).digest("base64");

    async function openStream(credentialId: string | null, token: string) {
      const base = gateway().mediaStreamUrl("TWILIO") as string;
      const signed = credentialId ? `${base}/${credentialId}` : base;
      const ws = new WebSocket(`ws://127.0.0.1:${port()}${new URL(signed).pathname}`, { headers: { "x-twilio-signature": sign(signed, token) } });
      sockets.push(ws);
      const closed = new Promise<void>((resolve) => ws.once("close", () => resolve()));
      const outcome = await new Promise<string>((resolve) => {
        ws.once("open", () => resolve("open"));
        ws.once("unexpected-response", (_request, response) => resolve(`http-${response.statusCode}`));
        ws.once("error", () => resolve("error"));
      });
      return {
        ws,
        outcome,
        closed,
        send: (event: unknown) => {
          try {
            ws.send(JSON.stringify(event));
          } catch {
            // the server already closed this connection
          }
        },
      };
    }
    const startEvent = (streamSid: string, callSid: string, accountSid: string) => ({
      event: "start",
      sequenceNumber: "1",
      streamSid,
      start: { streamSid, callSid, accountSid, tracks: ["inbound"], mediaFormat: { encoding: "audio/x-mulaw", sampleRate: 8000, channels: 1 } },
    });
    const mediaEvent = (streamSid: string, payload: string) => ({ event: "media", streamSid, sequenceNumber: "2", media: { track: "inbound", chunk: "1", timestamp: "5", payload } });
    const stopEvent = (streamSid: string, callSid: string, accountSid: string) => ({ event: "stop", sequenceNumber: "9", streamSid, stop: { accountSid, callSid } });
    const callRowOf = async (t: { organizationId: string; agentId: string }) => {
      const number = await prisma.phoneNumber.findFirstOrThrow({ where: { organizationId: t.organizationId, deletedAt: null } });
      return prisma.call.create({
        data: { organizationId: t.organizationId, agentId: t.agentId, phoneNumberId: number.id, twilioCallSid: sid34("CA"), callerNumber: "+14165550111", calledNumber: number.phoneNumber, direction: "INBOUND" },
      });
    };
    const startedStreams = () => startSpy.mock.calls.map((c) => c[0].streamSid as string);
    const stoppedStreams = () => stopSpy.mock.calls.map((c) => c[0] as string);

    beforeAll(async () => {
      A = await ownTenant("st-a", ACCOUNT_A);
      B = await ownTenant("st-b", ACCOUNT_B);
      credA = (await credentialRow(A.organizationId))!.id;
      credB = (await credentialRow(B.organizationId))!.id;
      const realtime = app.get(RealtimeGateway) as any;
      startSpy = jest.spyOn(realtime, "start");
      mediaSpy = jest.spyOn(realtime, "media");
      stopSpy = jest.spyOn(realtime, "stop");
    });
    beforeEach(() => {
      startSpy.mockReset().mockImplementation(async () => ({ id: "rt" }));
      mediaSpy.mockReset().mockImplementation(() => undefined);
      stopSpy.mockReset().mockResolvedValue(undefined);
      unhandled.length = 0;
    });
    afterEach(async () => {
      for (const ws of sockets.splice(0)) ws.terminate();
      await pause(100);
    });
    afterAll(() => {
      startSpy.mockRestore();
      mediaSpy.mockRestore();
      stopSpy.mockRestore();
    });

    it("events before start and for other streams are ignored, the connection's own stream works (every event type)", async () => {
      const callA = await callRowOf(A);
      const own = sid34("MZ");
      const other = sid34("MZ");
      const c = await openStream(credA, ACCOUNT_A.token);
      expect(c.outcome).toBe("open");
      c.send({ event: "connected", protocol: "Call", version: "1.0.0" });
      c.send(mediaEvent(own, "BEF1")); // before start
      c.send({ event: "dtmf", streamSid: own, dtmf: { digit: "1" } });
      c.send(stopEvent(own, callA.twilioCallSid, ACCOUNT_A.sid)); // stop before start
      c.send(startEvent(own, callA.twilioCallSid, ACCOUNT_A.sid));
      expect(await until(() => startedStreams().includes(own))).toBe(true);
      c.send(mediaEvent(other, "OTH1"));
      c.send(stopEvent(other, callA.twilioCallSid, ACCOUNT_A.sid));
      c.send({ event: "mark", streamSid: other, mark: { name: "x" } });
      c.send({ event: "media", media: { payload: "NOSD" } }); // no streamSid at all
      c.send({ event: "media", streamSid: 42, media: { payload: "NUMS" } });
      c.send(mediaEvent(own, "OWN1"));
      expect(await until(() => mediaSpy.mock.calls.some((x) => x[1] === "OWN1"))).toBe(true);
      expect(mediaSpy.mock.calls.map((x) => x[1])).toEqual(["OWN1"]);
      expect(stoppedStreams()).not.toContain(other);
      expect(stoppedStreams()).not.toContain(own);
      expect(c.ws.readyState).toBe(WebSocket.OPEN);
      c.send(stopEvent(own, callA.twilioCallSid, ACCOUNT_A.sid));
      expect(await until(() => stoppedStreams().includes(own))).toBe(true);
      expect(unhandled).toEqual([]);
    });

    it("a connection that is not the owner's cannot start a stream for the call: platform connection for an own call, own connection for a platform call or with another account's claim", async () => {
      const callA = await callRowOf(A);
      // a platform-pool tenant with a call
      const pool = await provision("st-pool");
      const poolNumber = phone();
      const row = await prisma.phoneNumber.create({ data: { organizationId: pool.organizationId, agentId: pool.agentId, phoneNumber: poolNumber, provider: "TWILIO", status: "ACTIVE", twilioSid: sid34("PN") } });
      const poolCall = await prisma.call.create({
        data: { organizationId: pool.organizationId, agentId: pool.agentId, phoneNumberId: row.id, twilioCallSid: sid34("CA"), callerNumber: "+14165550111", calledNumber: poolNumber, direction: "INBOUND" },
      });
      const attempts: Array<[string, Awaited<ReturnType<typeof openStream>>, string, string]> = [
        ["platform connection, own call", await openStream(null, PLATFORM.token), callA.twilioCallSid, ACCOUNT_A.sid],
        ["own connection, platform call", await openStream(credA, ACCOUNT_A.token), poolCall.twilioCallSid, ACCOUNT_A.sid],
        ["own connection, own call, platform account claim", await openStream(credA, ACCOUNT_A.token), callA.twilioCallSid, PLATFORM.sid],
        ["own connection, own call, other account claim", await openStream(credA, ACCOUNT_A.token), callA.twilioCallSid, ACCOUNT_B.sid],
        ["B connection, A call", await openStream(credB, ACCOUNT_B.token), callA.twilioCallSid, ACCOUNT_B.sid],
      ];
      const sids: string[] = [];
      for (const [, connection, callSid, accountSid] of attempts) {
        const streamSid = sid34("MZ");
        sids.push(streamSid);
        connection.send(startEvent(streamSid, callSid, accountSid));
        await pause(250);
      }
      await pause(400);
      expect(startedStreams()).toEqual([]);
      for (const streamSid of sids) expect(await prisma.callSession.findUnique({ where: { streamSid } })).toBeNull();
      expect(unhandled).toEqual([]);
    });

    it("OWNTW-R2-BUG-1: a start event cannot take over a stream id that already belongs to another call (media and stop would then act on the other business's call)", async () => {
      const victimCall = await callRowOf(B);
      const victim = sid34("MZ");
      const b = await openStream(credB, ACCOUNT_B.token);
      b.send(startEvent(victim, victimCall.twilioCallSid, ACCOUNT_B.sid));
      expect(await until(async () => (await prisma.callSession.findUnique({ where: { streamSid: victim } })) !== null)).toBe(true);
      const before = (await prisma.callSession.findUnique({ where: { streamSid: victim } }))!;
      startSpy.mockClear();
      mediaSpy.mockClear();
      stopSpy.mockClear();

      const callA = await callRowOf(A);
      const a = await openStream(credA, ACCOUNT_A.token);
      a.send(startEvent(victim, callA.twilioCallSid, ACCOUNT_A.sid)); // A's own call, but B's stream id
      await pause(700);
      a.send(mediaEvent(victim, "INJC"));
      a.send(stopEvent(victim, callA.twilioCallSid, ACCOUNT_A.sid));
      await pause(700);
      const after = (await prisma.callSession.findUnique({ where: { streamSid: victim } }))!;
      expect({
        callId: after.callId,
        connectedAtUnchanged: after.connectedAt?.toISOString() === before.connectedAt?.toISOString(),
        status: after.status,
        mediaInjected: mediaSpy.mock.calls.some((x) => x[0] === victim && x[1] === "INJC"),
        victimStopped: stoppedStreams().includes(victim),
      }).toEqual({ callId: victimCall.id, connectedAtUnchanged: true, status: "CONNECTED", mediaInjected: false, victimStopped: false });
    });

    it("OWNTW-R2-BUG-2: a second start with another stream id on one connection is refused (or both streams are cleaned up on disconnect); no realtime session is left running", async () => {
      const callA = await callRowOf(A);
      const first = sid34("MZ");
      const second = sid34("MZ");
      const c = await openStream(credA, ACCOUNT_A.token);
      c.send(startEvent(first, callA.twilioCallSid, ACCOUNT_A.sid));
      expect(await until(() => startedStreams().includes(first))).toBe(true);
      c.send(startEvent(second, callA.twilioCallSid, ACCOUNT_A.sid));
      await pause(600);
      c.ws.close();
      await c.closed;
      await pause(600);
      const secondRefused = !startedStreams().includes(second);
      const firstStopped = stoppedStreams().includes(first);
      expect({ secondRefused, firstStopped, started: startedStreams(), stopped: stoppedStreams() }).toEqual(
        expect.objectContaining({ started: expect.anything() }),
      );
      expect(secondRefused || (firstStopped && stoppedStreams().includes(second))).toBe(true);
    });

    it("OWNTW-R2-BUG-3: a repeated 'connected' event after start does not make the connection forget its stream: the stream is still stopped on disconnect", async () => {
      const callA = await callRowOf(A);
      const own = sid34("MZ");
      const c = await openStream(credA, ACCOUNT_A.token);
      c.send(startEvent(own, callA.twilioCallSid, ACCOUNT_A.sid));
      expect(await until(() => startedStreams().includes(own))).toBe(true);
      c.send({ event: "connected", protocol: "Call", version: "1.0.0" });
      await pause(300);
      c.send(mediaEvent(own, "AFTR"));
      await pause(300);
      c.ws.close();
      await c.closed;
      await pause(600);
      expect(stoppedStreams()).toContain(own);
    });

    it("a throwing frame closes only that connection; another business's stream keeps working; nothing is unhandled", async () => {
      const callA = await callRowOf(A);
      const callB = await callRowOf(B);
      const sidA = sid34("MZ");
      const sidB = sid34("MZ");
      const a = await openStream(credA, ACCOUNT_A.token);
      const b = await openStream(credB, ACCOUNT_B.token);
      a.send(startEvent(sidA, callA.twilioCallSid, ACCOUNT_A.sid));
      b.send(startEvent(sidB, callB.twilioCallSid, ACCOUNT_B.sid));
      expect(await until(() => startedStreams().includes(sidA) && startedStreams().includes(sidB))).toBe(true);
      mediaSpy.mockImplementation((streamSid: string) => {
        if (streamSid === sidA) throw new Error("boom");
      });
      a.send(mediaEvent(sidA, "BOOM"));
      await Promise.race([a.closed, pause(3000)]);
      expect(a.ws.readyState).toBe(WebSocket.CLOSED);
      b.send(mediaEvent(sidB, "STIL"));
      expect(await until(() => mediaSpy.mock.calls.some((x) => x[1] === "STIL"))).toBe(true);
      expect(b.ws.readyState).toBe(WebSocket.OPEN);
      expect(unhandled).toEqual([]);
    });

    it("a failing cleanup when a connection closes is contained: no unhandled rejection, other streams unaffected", async () => {
      const callA = await callRowOf(A);
      const callB = await callRowOf(B);
      const sidA = sid34("MZ");
      const sidB = sid34("MZ");
      const a = await openStream(credA, ACCOUNT_A.token);
      const b = await openStream(credB, ACCOUNT_B.token);
      a.send(startEvent(sidA, callA.twilioCallSid, ACCOUNT_A.sid));
      b.send(startEvent(sidB, callB.twilioCallSid, ACCOUNT_B.sid));
      expect(await until(() => startedStreams().includes(sidA) && startedStreams().includes(sidB))).toBe(true);
      stopSpy.mockRejectedValue(new Error("cleanup failed"));
      a.ws.close();
      await a.closed;
      await pause(800);
      expect(unhandled).toEqual([]);
      b.send(mediaEvent(sidB, "STIL"));
      expect(await until(() => mediaSpy.mock.calls.some((x) => x[1] === "STIL"))).toBe(true);
    });

    it("a database error or a decryption failure while checking the handshake answers 403 and the next handshake works", async () => {
      const credentials = app.get(TwilioCredentialService) as any;
      const spy = jest.spyOn(credentials, "findRowById").mockRejectedValue(new Error("db down"));
      try {
        const down = await openStream(credA, ACCOUNT_A.token);
        expect(down.outcome).toBe("http-403");
      } finally {
        spy.mockRestore();
      }
      await pause(100);
      expect(unhandled).toEqual([]);
      const ok = await openStream(credA, ACCOUNT_A.token);
      expect(ok.outcome).toBe("open");
    });
  });

  // ============================================================================================ timeouts
  describe("Twilio deadline (TWILIO_REQUEST_TIMEOUT_MS=1000 in this run)", () => {
    it("a silent Twilio gives 503 inside the deadline, saves nothing, never marks PROBLEM; the tenant lock and the job slots are free afterwards", async () => {
      const t = await provision("to-silent");
      const n = phone();
      accounts.get(ACCOUNT_A.sid)!.numbers.push(fakeNumber(n));
      accounts.get(ACCOUNT_A.sid)!.mode = "hang";
      const started = Date.now();
      const response = await connect(t.tenant, ACCOUNT_A, n);
      const elapsed = Date.now() - started;
      expect(response.statusCode).toBe(503);
      expect(elapsed).toBeGreaterThanOrEqual(900);
      expect(elapsed).toBeLessThan(3500);
      expect(await credentialRow(t.organizationId)).toBeNull();
      expect(await prisma.phoneNumber.count({ where: { organizationId: t.organizationId, twilioAccountSid: { not: null } } })).toBe(0);

      // six tenants at once, all hanging: with only 4 job slots they would block each other if a slot were held
      const tenants = await Promise.all([1, 2, 3, 4, 5, 6].map((i) => provision(`to-par-${i}`)));
      const wave = Date.now();
      const results = await Promise.all(tenants.map((tenant) => connect(tenant.tenant, ACCOUNT_A, n)));
      expect(results.map((r) => r.statusCode)).toEqual([503, 503, 503, 503, 503, 503]);
      expect(Date.now() - wave).toBeLessThan(4500);

      accounts.get(ACCOUNT_A.sid)!.mode = "ok";
      const free = Date.now();
      expect((await connect(t.tenant, ACCOUNT_A, n)).statusCode).toBe(200);
      expect(Date.now() - free).toBeLessThan(1500);
    });

    it("a body that never arrives (headers came in time) is cut off at the same deadline", async () => {
      const t = await provision("to-body");
      const n = phone();
      accounts.get(ACCOUNT_A.sid)!.numbers.push(fakeNumber(n));
      accounts.get(ACCOUNT_A.sid)!.slowBody = true;
      const started = Date.now();
      const response = await connect(t.tenant, ACCOUNT_A, n);
      expect(response.statusCode).toBe(503);
      expect(Date.now() - started).toBeLessThan(3500);
      expect(await credentialRow(t.organizationId)).toBeNull();
    });

    it("a timed-out call start never marks the account PROBLEM and the next call is not blocked", async () => {
      const t = await ownTenant("to-call", ACCOUNT_A);
      accounts.get(ACCOUNT_A.sid)!.hangCallAfterAccept = true;
      const started = Date.now();
      const response = await crmCall(t.apiKey, t.agentId);
      expect(response.statusCode).toBe(503);
      expect(Date.now() - started).toBeLessThan(3500);
      expect((await credentialRow(t.organizationId))!.status).toBe("ACTIVE");
      accounts.get(ACCOUNT_A.sid)!.hangCallAfterAccept = false;
      const next = await crmCall(t.apiKey, t.agentId);
      expect(next.statusCode).toBeLessThan(300); // a different destination is not blocked
    });

    it("OWNTW-R2-BUG-4: a call start that timed out but that Twilio accepted is not left as an orphan: when Twilio then rings the lead, the platform does not run a second, unlinked AI call for a call the CRM was told failed", async () => {
      const t = await ownTenant("to-orphan", ACCOUNT_A);
      const account = accounts.get(ACCOUNT_A.sid)!;
      account.hangCallAfterAccept = true;
      const response = await crmCall(t.apiKey, t.agentId);
      expect(response.statusCode).toBe(503);
      expect(response.json().code).toBe("CALL_UNCONFIRMED");
      expect(account.acceptedCalls).toHaveLength(1);
      const acceptedSid = account.acceptedCalls[0];
      const outbound = await prisma.outboundCall.findFirstOrThrow({ where: { organizationId: t.organizationId }, orderBy: { createdAt: "desc" } });
      expect(outbound.status).toBe("DIALING"); // unconfirmed by design: not failed, the CRM is told nothing final yet
      expect(response.json().details).toEqual({ callId: outbound.id, status: "DIALING" });

      // Twilio really did place it: it asks the platform what to do when the lead answers
      const path = "/api/v1/webhooks/twilio/voice";
      const params = { CallSid: acceptedSid, AccountSid: ACCOUNT_A.sid, Direction: "outbound-api", From: t.number, To: "+14165551234", CallStatus: "in-progress" };
      const answer = await webhook(path, params, ACCOUNT_A.token);
      const afterRow = await prisma.outboundCall.findUniqueOrThrow({ where: { id: outbound.id } });
      const linked = afterRow.providerCallSid === acceptedSid && afterRow.status !== "FAILED";
      const refused = answer.statusCode >= 400 || !answer.body.includes("<Stream");
      expect({ answerStatus: answer.statusCode, refusedOrLinked: refused || linked }).toEqual({ answerStatus: answer.statusCode, refusedOrLinked: true });
    });

    it("OWNTW-R2-BUG-5: when connecting times out after Twilio applied the new webhooks, the number is put back (the business's own phone line is not left pointing at the platform)", async () => {
      const t = await provision("to-apply");
      const n = phone();
      const fake = fakeNumber(n);
      accounts.get(ACCOUNT_A.sid)!.numbers.push(fake);
      const original = { url: fake.voice_url, method: fake.voice_method };
      let first = true;
      accounts.get(ACCOUNT_A.sid)!.numberUpdateGate = (_sid, body) => {
        if (!first) return null;
        first = false;
        for (const [key, value] of body?.entries() ?? []) {
          if (key === "VoiceUrl") fake.voice_url = value;
          if (key === "VoiceMethod") fake.voice_method = value;
          if (key === "StatusCallback") fake.status_callback = value;
        }
        return new Promise<Response>(() => undefined); // applied on Twilio, answer never arrives
      };
      const response = await connect(t.tenant, ACCOUNT_A, n);
      expect(response.statusCode).toBe(503);
      expect(await credentialRow(t.organizationId)).toBeNull();
      const restored = await until(() => fake.voice_url === original.url, 4000);
      expect({ restored, voice_url: fake.voice_url }).toEqual({ restored: true, voice_url: original.url });
    });
  });

  // ============================================================================================ response shapes
  describe("Twilio answers with the wrong shape (every call of a business account)", () => {
    it("call start: {} / a number as sid / an array / HTML with 200 all give 503, never a placed call, never PROBLEM; an error object with a destination code gives 400", async () => {
      const t = await ownTenant("shape-call", ACCOUNT_A);
      const account = accounts.get(ACCOUNT_A.sid)!;
      for (const body of [{}, { sid: 12345 }, [], { sid: "" }, "__HTML__"] as unknown[]) {
        account.callAnswer = { status: 200, body };
        const response = await crmCall(t.apiKey, t.agentId);
        expect([JSON.stringify(body), response.statusCode]).toEqual([JSON.stringify(body), 503]);
      }
      account.callAnswer = { status: 200, body: { code: 21219, message: "The number +1 is unverified", status: 400 } };
      const destination = await crmCall(t.apiKey, t.agentId);
      expect(destination.statusCode).toBe(400);
      expect((await credentialRow(t.organizationId))!.status).toBe("ACTIVE");
      expect(await prisma.call.count({ where: { organizationId: t.organizationId, direction: "OUTBOUND" } })).toBe(0);
    });

    it("number list: {} or a non-array while connecting gives 503 and saves nothing", async () => {
      const t = await provision("shape-list");
      const n = phone();
      accounts.get(ACCOUNT_A.sid)!.numbers.push(fakeNumber(n));
      const original = twilioMock.getMockImplementation()!;
      twilioMock.mockImplementation(async (input: any, init?: any) => {
        const url = new URL(typeof input === "string" ? input : input.url);
        if (url.pathname.endsWith("/IncomingPhoneNumbers.json")) return json(200, { incoming_phone_numbers: "nope" });
        return original(input, init);
      });
      try {
        const response = await connect(t.tenant, ACCOUNT_A, n);
        expect(response.statusCode).toBe(503);
        expect(await credentialRow(t.organizationId)).toBeNull();
      } finally {
        twilioMock.mockImplementation(original);
      }
    });

    it("OWNTW-R2-BUG-6: an SMS whose answer has no message id is not reported as sent", async () => {
      const t = await ownTenant("shape-sms", ACCOUNT_A);
      accounts.get(ACCOUNT_A.sid)!.messageAnswer = { status: 200, body: {} };
      const outcome = await app
        .get(TwilioSMSProvider)
        .send({ organizationId: t.organizationId, to: "+14165550000", from: t.number, body: "hi", statusCallbackUrl: `${WEBHOOK_BASE}/x` })
        .then((result) => ({ result }), (error: any) => ({ error: error?.getStatus?.() ?? "other" }));
      expect(outcome).toEqual({ error: 503 });
    });
  });

  // ============================================================================================ classification
  describe("destination errors versus account problems", () => {
    const failing = async (failure: { status: number; code: number; message: string }) => {
      const t = await ownTenant("cls", ACCOUNT_A);
      const account = accounts.get(ACCOUNT_A.sid)!;
      account.callFailure = failure;
      seen.length = 0;
      const response = await crmCall(t.apiKey, t.agentId);
      account.callFailure = null;
      const row = (await credentialRow(t.organizationId))!;
      const requests = touchesOf(ACCOUNT_A.sid).filter((r) => r.path.endsWith("/Calls.json")).length;
      return { t, response, row, requests };
    };

    it("destination class (21215, 21216, 21219, 21408, 21608, an unknown 403): that call fails with 400 and a one-line message, the account stays ACTIVE and the next call goes out", async () => {
      const cases: Array<[number, number, string]> = [
        [400, 21219, "The number +14165551234 is unverified. Trial accounts may only call verified numbers"],
        [400, 21608, "The number is unverified. Trial accounts may only call verified numbers"],
        [400, 21215, "Account not authorized to call +4420. Perhaps you need to enable some international permissions"],
        [400, 21216, "Call blocked by Twilio blacklist"],
        [403, 21408, "Permission to send is not enabled for the region"],
        [403, 99999, "Forbidden"],
      ];
      for (const [status, code, message] of cases) {
        const { t, response, row, requests } = await failing({ status, code, message });
        expect([code, response.statusCode, row.status, requests]).toEqual([code, 400, "ACTIVE", 1]);
        expect(String(response.json().message ?? "")).not.toMatch(/\n/);
        expect(response.body).not.toContain(ACCOUNT_A.token);
        const next = await crmCall(t.apiKey, t.agentId);
        expect([code, next.statusCode < 300]).toEqual([code, true]);
        await finishLiveCalls(t.organizationId);
      }
    });

    it("real account problems still mark PROBLEM exactly once and later calls fail fast without contacting Twilio", async () => {
      const cases: Array<[number, number, string]> = [
        [401, 20003, "Authenticate"],
        [402, 20009, "Insufficient funds"],
        [403, 20005, "Account is not active"],
        [403, 99998, "Your account is suspended"],
        [400, 21210, "The 'From' phone number provided is not yet verified"],
        [400, 21212, "invalid From"],
        [400, 21606, "The From phone number is not a valid Twilio number"],
        [403, 20008, "Test credentials cannot be used with this resource"],
      ];
      for (const [status, code, message] of cases) {
        const { t, response, row, requests } = await failing({ status, code, message });
        expect([code, response.statusCode, response.json().code, row.status, requests]).toEqual([code, 422, "TWILIO_ACCOUNT_PROBLEM", "PROBLEM", 1]);
        seen.length = 0;
        const again = await crmCall(t.apiKey, t.agentId);
        expect([code, again.statusCode, touchesOf(ACCOUNT_A.sid).length]).toEqual([code, 422, 0]);
      }
    });

    it("a success status carrying an error object is read as the failure it describes (account problem or destination), a bare error object does not pass as success", async () => {
      const t = await ownTenant("cls-obj", ACCOUNT_A);
      const account = accounts.get(ACCOUNT_A.sid)!;
      account.callAnswer = { status: 200, body: { code: 21608, message: "unverified", status: 400 } };
      expect((await crmCall(t.apiKey, t.agentId)).statusCode).toBe(400);
      expect((await credentialRow(t.organizationId))!.status).toBe("ACTIVE");
      account.callAnswer = { status: 200, body: { code: 20003, message: "Authenticate", status: 401 } };
      expect((await crmCall(t.apiKey, t.agentId)).statusCode).toBe(422);
      expect((await credentialRow(t.organizationId))!.status).toBe("PROBLEM");
      const other = await ownTenant("cls-obj2", ACCOUNT_B);
      accounts.get(ACCOUNT_B.sid)!.callAnswer = { status: 200, body: { code: 20003, message: "Authenticate" } }; // no numeric status, no sid
      const bare = await crmCall(other.apiKey, other.agentId);
      expect([bare.statusCode, (await credentialRow(other.organizationId))!.status === "PROBLEM" || bare.statusCode >= 400]).toEqual([bare.statusCode, true]);
      expect(bare.statusCode).toBeGreaterThanOrEqual(400);
    });
  });

  // ============================================================================================ pool release
  describe("pool number released when a business connects its own account", () => {
    const voicePath = "/api/v1/webhooks/twilio/voice";
    afterEach(() => {
      delete process.env.CRM_PROVISIONING_NUMBER_ALLOWLIST;
      accounts.get(PLATFORM.sid)!.numbers = [];
    });

    it("the tombstone cannot be looked up or assigned; the released number goes to another tenant, its inbound calls route there, and the old organisation keeps its call history", async () => {
      const pool = phone();
      accounts.get(PLATFORM.sid)!.numbers = [fakeNumber(pool)];
      process.env.CRM_PROVISIONING_NUMBER_ALLOWLIST = pool;
      const X = await provision("pl-x");
      expect((await call("PUT", `${BASE}/${X.tenant}/phone-number`, {})).statusCode).toBe(200);
      const rowX = await prisma.phoneNumber.findUniqueOrThrow({ where: { phoneNumber: pool } });
      const history = await prisma.call.create({
        data: { organizationId: X.organizationId, agentId: X.agentId, phoneNumberId: rowX.id, twilioCallSid: sid34("CA"), callerNumber: "+14165550111", calledNumber: pool, direction: "OUTBOUND" },
      });
      const own = phone();
      accounts.get(ACCOUNT_A.sid)!.numbers.push(fakeNumber(own));
      expect((await connect(X.tenant, ACCOUNT_A, own)).statusCode).toBe(200);

      const released = await prisma.phoneNumber.findUniqueOrThrow({ where: { id: rowX.id } });
      expect(released.organizationId).toBe(X.organizationId);
      expect(released.deletedAt).not.toBeNull();
      expect(released.status).toBe("INACTIVE");
      expect(released.phoneNumber).not.toBe(pool);
      expect(released.phoneNumber).toContain(rowX.id);
      expect(released.twilioSid).toBeNull();

      const Y = await provision("pl-y");
      // the tombstone is not a number anyone can assign or connect
      for (const bad of [released.phoneNumber, encodeURIComponent(released.phoneNumber)]) {
        expect((await call("PUT", `${BASE}/${Y.tenant}/phone-number`, { phoneNumber: bad })).statusCode).toBeGreaterThanOrEqual(400);
        expect((await connect(Y.tenant, ACCOUNT_B, bad)).statusCode).toBeGreaterThanOrEqual(400);
      }
      expect((await call("PUT", `${BASE}/${Y.tenant}/phone-number`, {})).statusCode).toBe(200);
      const rowY = await prisma.phoneNumber.findUniqueOrThrow({ where: { phoneNumber: pool } });
      expect(rowY.organizationId).toBe(Y.organizationId);
      expect(rowY.id).not.toBe(rowX.id);

      // the call history stays with the old organisation
      const kept = await prisma.call.findUniqueOrThrow({ where: { id: history.id } });
      expect([kept.organizationId, kept.phoneNumberId, kept.calledNumber]).toEqual([X.organizationId, rowX.id, pool]);

      // an inbound call to the released number reaches the new owner; a call "to" the tombstone reaches nobody
      const inbound = { CallSid: sid34("CA"), From: "+14165550222", To: pool, Direction: "inbound", AccountSid: PLATFORM.sid };
      expect((await webhook(voicePath, inbound, PLATFORM.token)).statusCode).toBe(200);
      expect((await prisma.call.findUnique({ where: { twilioCallSid: inbound.CallSid } }))?.organizationId).toBe(Y.organizationId);
      for (const to of [released.phoneNumber, `${pool}~released~${rowX.id}`.toUpperCase()]) {
        const stray = { CallSid: sid34("CA"), From: "+14165550222", To: to, Direction: "inbound", AccountSid: PLATFORM.sid };
        const response = await webhook(voicePath, stray, PLATFORM.token);
        expect(response.body).not.toContain("<Stream");
        expect(await prisma.call.findUnique({ where: { twilioCallSid: stray.CallSid } })).toBeNull();
      }
    });

    it("a number of the business's own account is never released: it stays reserved to the business, with its Twilio sid, after a replace and after a disconnect", async () => {
      const first = phone();
      const second = phone();
      accounts.get(ACCOUNT_A.sid)!.numbers.push(fakeNumber(first), fakeNumber(second));
      const t = await provision("pl-own");
      expect((await connect(t.tenant, ACCOUNT_A, first)).statusCode).toBe(200);
      const firstRow = await prisma.phoneNumber.findUniqueOrThrow({ where: { phoneNumber: first } });
      expect((await connect(t.tenant, ACCOUNT_A, second)).statusCode).toBe(200); // replace
      const afterReplace = await prisma.phoneNumber.findUniqueOrThrow({ where: { id: firstRow.id } });
      expect([afterReplace.phoneNumber, afterReplace.twilioSid, afterReplace.twilioAccountSid, afterReplace.deletedAt !== null]).toEqual([first, firstRow.twilioSid, ACCOUNT_A.sid, true]);
      expect((await call("DELETE", `${BASE}/${t.tenant}/twilio`)).statusCode).toBe(200);
      const secondRow = await prisma.phoneNumber.findUniqueOrThrow({ where: { phoneNumber: second } });
      expect([secondRow.twilioSid !== null, secondRow.twilioAccountSid, secondRow.deletedAt !== null]).toEqual([true, ACCOUNT_A.sid, true]);
      // another tenant cannot take either number
      const other = await provision("pl-own-2");
      accounts.get(ACCOUNT_B.sid)!.numbers.push(fakeNumber(first));
      const taken = await connect(other.tenant, ACCOUNT_B, first);
      expect([taken.statusCode, taken.json().code]).toEqual([409, "PHONE_NUMBER_UNAVAILABLE"]);
    });
  });

  // ============================================================================================ disconnect
  describe("DELETE /twilio: reachability first, half-way rollback, truthful lists", () => {
    const ours = () => `${WEBHOOK_BASE}/api/v1/webhooks/twilio/voice`;
    /** An own-account tenant with two numbers on the account (the second created directly in the database). */
    async function twoNumbers(label: string, account = ACCOUNT_A) {
      const t = await ownTenant(label, account);
      const fakes = accounts.get(account.sid)!.numbers;
      const fake1 = fakes.find((n) => n.phone_number === t.number)!;
      const second = phone();
      const fake2 = fakeNumber(second, { voice_url: fake1.voice_url, status_callback: fake1.status_callback, voice_method: "POST", status_callback_method: "POST" });
      fakes.push(fake2);
      await prisma.phoneNumber.create({
        data: {
          organizationId: t.organizationId, agentId: t.agentId, phoneNumber: second, provider: "TWILIO", status: "ACTIVE", twilioSid: fake2.sid, twilioAccountSid: account.sid,
          twilioPreviousConfig: { voiceUrl: "https://old2.example.test/voice", voiceMethod: "GET", statusCallback: "", statusCallbackMethod: "POST", voiceApplicationSid: null },
          voiceWebhookUrl: fake1.voice_url,
        },
      });
      return { ...t, fake1, fake2, second, original1: { voice_url: "https://old.example.test/voice" } };
    }
    const numberPosts = () => seen.filter((r) => r.method === "POST" && /IncomingPhoneNumbers\//.test(r.path));
    const rowsOf = (organizationId: string) => prisma.phoneNumber.findMany({ where: { organizationId, twilioAccountSid: { not: null } }, orderBy: { createdAt: "asc" } });

    it("an unreachable Twilio (503) or one that never answers changes nothing and touches no number; a suspended account still lets the disconnect finish", async () => {
      for (const mode of ["outage", "hang"] as const) {
        const t = await twoNumbers(`dc-${mode}`);
        accounts.get(ACCOUNT_A.sid)!.mode = mode;
        seen.length = 0;
        const started = Date.now();
        const response = await call("DELETE", `${BASE}/${t.tenant}/twilio`);
        expect([mode, response.statusCode, response.json().code]).toEqual([mode, 503, "TELEPHONY_UNAVAILABLE"]);
        expect(Date.now() - started).toBeLessThan(3500);
        expect(numberPosts()).toEqual([]);
        expect(await credentialRow(t.organizationId)).not.toBeNull();
        expect((await rowsOf(t.organizationId)).filter((r) => r.deletedAt === null)).toHaveLength(2);
        accounts.get(ACCOUNT_A.sid)!.mode = "ok";
        await call("DELETE", `${BASE}/${t.tenant}/twilio`);
      }
      const t = await twoNumbers("dc-suspended");
      accounts.get(ACCOUNT_A.sid)!.mode = "suspended";
      seen.length = 0;
      const response = await call("DELETE", `${BASE}/${t.tenant}/twilio`);
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ disconnected: true, webhooksRestored: false, restoredNumbers: [] });
      expect(response.json().failedNumbers).toHaveLength(2);
      expect(numberPosts()).toEqual([]);
      expect(await credentialRow(t.organizationId)).toBeNull();
    });

    it("an outage half way: the numbers already restored are pointed at the platform again, nothing is changed in the platform, and the 503 lists the truth", async () => {
      const t = await twoNumbers("dc-half");
      const account = accounts.get(ACCOUNT_A.sid)!;
      let posts = 0;
      account.numberUpdateGate = () => {
        posts += 1;
        return posts === 2 ? json(503, { message: "service unavailable" }) : null; // the second restore fails, the roll-back works
      };
      const response = await call("DELETE", `${BASE}/${t.tenant}/twilio`);
      expect(response.statusCode).toBe(503);
      expect(response.json().code).toBe("TELEPHONY_UNAVAILABLE");
      expect(t.fake1.voice_url).toBe(ours());
      expect(t.fake2.voice_url).toBe(ours());
      expect(await credentialRow(t.organizationId)).not.toBeNull();
      const rows = await rowsOf(t.organizationId);
      expect(rows.filter((r) => r.deletedAt === null && r.status === "ACTIVE")).toHaveLength(2);
      // and the disconnect can simply be repeated
      account.numberUpdateGate = null;
      const again = await call("DELETE", `${BASE}/${t.tenant}/twilio`);
      expect(again.statusCode).toBe(200);
      expect(again.json()).toMatchObject({ disconnected: true, webhooksRestored: true, failedNumbers: [] });
      expect(again.json().restoredNumbers).toHaveLength(2);
      expect(t.fake1.voice_url).toBe("https://old.example.test/voice");
      expect(t.fake2.voice_url).toBe("https://old2.example.test/voice");
    });

    it("OWNTW-R2-BUG-7: the 503 of a half-way outage carries restoredNumbers / notRestoredNumbers as the documentation promises, and they are true (also when the roll-back fails too)", async () => {
      const t = await twoNumbers("dc-half-2");
      const account = accounts.get(ACCOUNT_A.sid)!;
      let posts = 0;
      account.numberUpdateGate = () => {
        posts += 1;
        return posts >= 2 ? json(503, { message: "service unavailable" }) : null;
      };
      const response = await call("DELETE", `${BASE}/${t.tenant}/twilio`);
      expect(response.statusCode).toBe(503);
      const body = response.json();
      expect(Array.isArray(body.restoredNumbers) && Array.isArray(body.notRestoredNumbers)).toBe(true);
      const restoredOnTwilio = [t.fake1, t.fake2].filter((n) => n.voice_url !== ours()).map((n) => mask4(n.phone_number));
      const stillPlatform = [t.fake1, t.fake2].filter((n) => n.voice_url === ours()).map((n) => mask4(n.phone_number));
      expect((body.restoredNumbers as string[]).map(mask4).sort()).toEqual(restoredOnTwilio.sort());
      expect((body.notRestoredNumbers as string[]).map(mask4).sort()).toEqual(stillPlatform.sort());
      expect(await credentialRow(t.organizationId)).not.toBeNull();
      account.numberUpdateGate = null;
      await call("DELETE", `${BASE}/${t.tenant}/twilio`);
    });

    it("one number that Twilio no longer knows (404) and one without a Twilio sid: those are failedNumbers, the other is restored, the disconnect completes and says so", async () => {
      const t = await twoNumbers("dc-partial");
      const account = accounts.get(ACCOUNT_A.sid)!;
      account.numberUpdateGate = (sid) => (sid === t.fake2.sid ? json(404, { code: 20404, message: "not found" }) : null);
      const response = await call("DELETE", `${BASE}/${t.tenant}/twilio`);
      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body).toMatchObject({ disconnected: true, webhooksRestored: false });
      expect((body.restoredNumbers as string[]).map(mask4)).toEqual([mask4(t.number)]);
      expect((body.failedNumbers as string[]).map(mask4)).toEqual([mask4(t.second)]);
      expect(t.fake1.voice_url).toBe("https://old.example.test/voice");
      expect(await credentialRow(t.organizationId)).toBeNull();
      expect((await rowsOf(t.organizationId)).every((r) => r.deletedAt !== null)).toBe(true);

      const u = await twoNumbers("dc-nosid", ACCOUNT_B);
      await prisma.phoneNumber.updateMany({ where: { organizationId: u.organizationId, phoneNumber: u.second }, data: { twilioSid: null } });
      const second = await call("DELETE", `${BASE}/${u.tenant}/twilio`);
      expect(second.statusCode).toBe(200);
      expect((second.json().restoredNumbers as string[]).map(mask4)).toEqual([mask4(u.number)]);
      expect((second.json().failedNumbers as string[]).map(mask4)).toEqual([mask4(u.second)]);
      expect(second.json().webhooksRestored).toBe(false);
    });

    it("a corrupted stored token: the disconnect completes, nothing is sent to Twilio (not even with the platform account), every number is a failedNumber", async () => {
      const t = await twoNumbers("dc-corrupt", ACCOUNT_C);
      const row = (await credentialRow(t.organizationId))!;
      await prisma.organizationTwilioCredential.update({ where: { id: row.id }, data: { authTokenEncrypted: "v1.broken.broken.broken" } });
      seen.length = 0;
      const response = await call("DELETE", `${BASE}/${t.tenant}/twilio`);
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ disconnected: true, webhooksRestored: false, restoredNumbers: [] });
      expect(response.json().failedNumbers).toHaveLength(2);
      expect(seen).toEqual([]);
      expect(await credentialRow(t.organizationId)).toBeNull();
      expect(JSON.stringify(response.json())).not.toContain(ACCOUNT_C.token);
    });
  });

  // ============================================================================================ queue cap
  describe("per-tenant waiting cap (32)", () => {
    it("the 33rd waiting request for one tenant answers 429 RATE_LIMITED, other tenants are served meanwhile, and everything is free afterwards", async () => {
      const t = await provision("q-flood");
      const n = phone();
      accounts.get(ACCOUNT_A.sid)!.numbers.push(fakeNumber(n));
      const bystander = await provision("q-bystander");
      accounts.get(ACCOUNT_A.sid)!.delayMs = 120;
      const flood = Array.from({ length: 40 }, () => connect(t.tenant, ACCOUNT_A, n));
      await pause(300);
      const started = Date.now();
      const other = await call("PUT", `${BASE}/${bystander.tenant}`, { businessName: "Bystander Clinic", timezone: dayZone, webhookUrl: "http://127.0.0.1:9/api/v1/public/ai-rep/voice-events", agent: { greetingBusinessName: "Bystander" } });
      expect(other.statusCode).toBe(200);
      expect(Date.now() - started).toBeLessThan(2500);
      const results = await Promise.all(flood);
      const tooMany = results.filter((r) => r.statusCode === 429);
      const done = results.filter((r) => r.statusCode === 200);
      expect(tooMany.length).toBeGreaterThanOrEqual(5);
      expect(tooMany.every((r) => r.json().code === "RATE_LIMITED")).toBe(true);
      expect(done.length + tooMany.length).toBe(40);
      expect(done.length).toBeLessThanOrEqual(34);
      accounts.get(ACCOUNT_A.sid)!.delayMs = 0;
      expect((app.get(CrmProvisioningService) as any).tenantDepth.size).toBe(0);
      expect((await connect(t.tenant, ACCOUNT_A, n)).statusCode).toBe(200);
    });

    it("failing jobs give their place back: after 40 failures in a row the tenant is not stuck at the cap", async () => {
      const t = await provision("q-fail");
      const results: number[] = [];
      for (let i = 0; i < 40; i += 1) {
        results.push((await connect(t.tenant, ACCOUNT_A, "+14165550000")).statusCode);
      }
      expect(results.filter((s) => s === 429)).toEqual([]);
      expect((app.get(CrmProvisioningService) as any).tenantDepth.size).toBe(0);
    });
  });
});
