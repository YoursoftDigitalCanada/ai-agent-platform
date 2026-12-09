/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * QA round 4 (platform): attacks on the unconfirmed-call design and the other round-2 fixes (commit 57ecd85).
 * Real application, throwaway local PostgreSQL and Redis. Twilio's REST API is a MOCK on global fetch that records the
 * credentials of every request; OpenAI and storage are mocked. No outside service is ever contacted.
 *
 *   CRM_E2E_DATABASE_URL=postgresql://<user>@localhost:5432/<throwaway-db>?schema=public \
 *   CRM_E2E_REDIS_URL=redis://localhost:6379/<unused db> pnpm --filter @ai-agent-platform/api test:crm-e2e
 *
 * Tests named OWNTW-R3-BUG-<n> assert the CORRECT behaviour and are expected to FAIL until the bug is fixed.
 */
import { createHmac } from "node:crypto";
import { ValidationPipe, VersioningType } from "@nestjs/common";
import { FastifyAdapter, type NestFastifyApplication } from "@nestjs/platform-fastify";
import { Test } from "@nestjs/testing";
import { PrismaService } from "../../database/prisma.service";
import { AllExceptionsFilter } from "../../common/filters/all-exceptions.filter";
import { OpenAiProvider } from "../openai/openai.provider";
import { OutboundCallService } from "../outbound-call/outbound-call.service";
import { StorageService } from "../storage/storage.service";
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
  /** POST Calls never answers and Twilio never places the call. */
  hangCallDrop: boolean;
  /** GET Calls (the look-up): "outage" answers 503. */
  listMode: "ok" | "outage";
  placed: Array<{ sid: string; from: string; to: string; direction: string; status: string; date_created: string }>;
  messageAnswer: { status: number; body: unknown } | null;
}
interface Seen {
  method: string;
  path: string;
  user: string | null;
  secret: string | null;
  body: URLSearchParams | null;
}

describeE2E("QA per-organisation Twilio, round 4 (unconfirmed calls)", () => {
  const suffix = `qr${Date.now().toString(36)}`;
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
  const FRESH = { mode: "ok" as const, callFailure: null, delayMs: 0, hangCallAfterAccept: false, acceptedCalls: [] as string[], slowBody: false, hangNumberUpdateAfterApply: false, numberUpdateGate: null, callAnswer: null, messageAnswer: null, hangCallDrop: false, listMode: "ok" as const };
  const setAccount = (account: { sid: string; token: string }, numbers: FakeNumber[] = []) => {
    const entry: FakeAccount = { ...account, numbers, ...FRESH, placed: [] };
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
      if (account.hangCallDrop) return new Promise<Response>(() => undefined);
      const placedSid = `CA${suffix}${++counter}`.padEnd(34, "0").slice(0, 34);
      account.placed.push({ sid: placedSid, from: body?.get("From") ?? "", to: body?.get("To") ?? "", direction: "outbound-api", status: "queued", date_created: new Date().toISOString() });
      if (account.hangCallAfterAccept) {
        account.acceptedCalls.push(placedSid);
        return new Promise<Response>(() => undefined);
      }
      return json(201, { sid: placedSid, status: "queued" });
    }
    if (rest === "/Calls.json" && record.method === "GET") {
      if (account.listMode === "outage") return json(503, { message: "down" });
      const from = url.searchParams.get("From");
      const to = url.searchParams.get("To");
      return json(200, { calls: account.placed.filter((c) => (!from || c.from === from) && (!to || c.to === to)) });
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
      Object.assign(account, FRESH, { acceptedCalls: [], placed: [] });
    }
  });

  // ============================================================================================ webhooks

  // ---------------------------------------------------------------------------------------------- helpers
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
  const leadNumber = () => `+1416555${String(1000 + ((++counter * 37) % 8999))}`;
  const voicePath = "/api/v1/webhooks/twilio/voice";
  const statusPath = "/api/v1/webhooks/twilio/outbound-status";

  const outboundService = () => app.get(OutboundCallService);
  const crmCallTo = (apiKey: string, agentId: string, to: string, key = `qr-${suffix}-${++counter}`) =>
    app.inject({
      method: "POST",
      url: "/api/v1/integrations/crm/calls",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      payload: JSON.stringify({
        idempotencyKey: key,
        externalLeadId: "lead-1",
        to,
        lead: { name: "Priya Shah", company: "Shah Dental", timezone: dayZone },
        agentId,
        context: { product: "Website redesign", pitch: "We rebuild clinic websites.", callToAction: "a 15-minute call" },
      }),
    });
  const finals = async (organizationId: string, outboundId?: string) =>
    (await prisma.webhookDelivery.findMany({ where: { organizationId, type: "call.finished" } })).filter((d) => !outboundId || JSON.stringify(d.payload).includes(outboundId) || d.callId === outboundId);
  const voiceHook = (token: string, accountSid: string, from: string, to: string, callSid: string, direction = "outbound-api") =>
    webhook(voicePath, { CallSid: callSid, AccountSid: accountSid, Direction: direction, From: from, To: to, CallStatus: "in-progress" }, token);
  const statusHook = (token: string, accountSid: string, from: string, to: string, callSid: string, callStatus: string, extra: Record<string, string> = {}, direction = "outbound-api") =>
    webhook(statusPath, { CallSid: callSid, AccountSid: accountSid, Direction: direction, From: from, To: to, CallStatus: callStatus, ...extra }, token);
  /** Settles every unconfirmed start left by earlier tests, so each test sees only its own. */
  const drain = async () => {
    for (let i = 0; i < 12; i += 1) {
      if ((await outboundService().settleExpiredUnconfirmed(new Date(Date.now() + 30 * 60_000))) === 0) break;
    }
  };
  beforeEach(async () => {
    await drain();
  });
  const outboundRow = (id: string) => prisma.outboundCall.findUniqueOrThrow({ where: { id } });

  /** A business with its own account whose call start to `to` timed out although Twilio accepted (or never saw) it. */
  async function unconfirmed(label: string, account = ACCOUNT_A, to = leadNumber(), drop = false) {
    const t = await ownTenant(label, account);
    const fake = accounts.get(account.sid)!;
    fake.hangCallAfterAccept = !drop;
    fake.hangCallDrop = drop;
    const response = await crmCallTo(t.apiKey, t.agentId, to);
    fake.hangCallAfterAccept = false;
    fake.hangCallDrop = false;
    expect(response.statusCode).toBe(503);
    const outboundId = response.json().details.callId as string;
    return { t, to, outboundId, sid: drop ? null : fake.acceptedCalls[fake.acceptedCalls.length - 1], account: fake, response };
  }

  // ============================================================================================ contract
  describe("unconfirmed call start: contract and every way it settles", () => {
    it("answers 503 CALL_UNCONFIRMED with details, keeps the call DIALING, sends no final webhook, and the same key returns the same call without a second placement", async () => {
      const u = await unconfirmed("c-contract");
      expect(u.response.json()).toMatchObject({ code: "CALL_UNCONFIRMED", details: { callId: u.outboundId, status: "DIALING" } });
      const row = await outboundRow(u.outboundId);
      expect([row.status, row.providerCallSid]).toEqual(["DIALING", null]);
      expect(await finals(u.t.organizationId)).toHaveLength(0);
      const placements = () => seen.filter((r) => r.method === "POST" && r.path.endsWith("/Calls.json")).length;
      const before = placements();
      const repeat = await crmCallTo(u.t.apiKey, u.t.agentId, u.to, row.idempotencyKey ?? undefined);
      expect(placements()).toBe(before);
      expect(JSON.stringify(repeat.json())).toContain(u.outboundId);
    });

    it("the voice webhook of the real call links it (one CRM call, one Call row, AI runs); the final webhook goes out exactly once", async () => {
      const u = await unconfirmed("c-voice");
      const answer = await voiceHook(ACCOUNT_A.token, ACCOUNT_A.sid, u.t.number, u.to, u.sid!);
      expect(answer.statusCode).toBe(200);
      expect(answer.body).toContain("<Stream");
      const row = await outboundRow(u.outboundId);
      expect(row.providerCallSid).toBe(u.sid);
      const calls = await prisma.call.findMany({ where: { twilioCallSid: u.sid! } });
      expect(calls).toHaveLength(1);
      expect((calls[0].metadata as any).outboundCallId).toBe(u.outboundId);
      for (const status of ["ringing", "in-progress", "completed", "completed"]) {
        expect((await statusHook(ACCOUNT_A.token, ACCOUNT_A.sid, u.t.number, u.to, u.sid!, status)).statusCode).toBe(200);
      }
      await until(async () => (await finals(u.t.organizationId)).length >= 1);
      await pause(400);
      expect(await finals(u.t.organizationId)).toHaveLength(1);
    });

    it("a status callback can link it first, also when the first callback is already 'completed'; one final webhook", async () => {
      const u = await unconfirmed("c-status");
      expect((await statusHook(ACCOUNT_A.token, ACCOUNT_A.sid, u.t.number, u.to, u.sid!, "completed", { CallDuration: "12" })).statusCode).toBe(200);
      const row = await outboundRow(u.outboundId);
      expect([row.providerCallSid, row.status]).toEqual([u.sid, "COMPLETED"]);
      expect((await statusHook(ACCOUNT_A.token, ACCOUNT_A.sid, u.t.number, u.to, u.sid!, "completed")).statusCode).toBe(200);
      await until(async () => (await finals(u.t.organizationId)).length >= 1);
      await pause(400);
      expect(await finals(u.t.organizationId)).toHaveLength(1);
    });

    it("the look-up after the window finds the call (own credentials only), links it once, and the later callbacks give one final webhook", async () => {
      const u = await unconfirmed("c-lookup");
      seen.length = 0;
      expect(await outboundService().settleExpiredUnconfirmed(new Date(Date.now() + 60_000))).toBe(0); // inside the 2 minute window: nothing
      expect(seen.filter((r) => r.path.endsWith("/Calls.json") && r.method === "GET")).toEqual([]);
      seen.length = 0;
      expect(await outboundService().settleExpiredUnconfirmed(new Date(Date.now() + 3 * 60_000))).toBe(1);
      const lookups = seen.filter((r) => r.path.endsWith("/Calls.json") && r.method === "GET");
      expect(lookups).toHaveLength(1);
      expect(lookups.every((r) => r.user === ACCOUNT_A.sid && r.secret === ACCOUNT_A.token)).toBe(true);
      expect(seen.filter((r) => r.user === PLATFORM.sid)).toEqual([]);
      const row = await outboundRow(u.outboundId);
      expect(row.providerCallSid).toBe(u.sid);
      expect(await outboundService().settleExpiredUnconfirmed(new Date(Date.now() + 4 * 60_000))).toBe(0);
      await statusHook(ACCOUNT_A.token, ACCOUNT_A.sid, u.t.number, u.to, u.sid!, "completed");
      await statusHook(ACCOUNT_A.token, ACCOUNT_A.sid, u.t.number, u.to, u.sid!, "completed");
      await until(async () => (await finals(u.t.organizationId)).length >= 1);
      await pause(400);
      expect(await finals(u.t.organizationId)).toHaveLength(1);
    });

    it("the look-up finds nothing: the call fails once with one final webhook; a late webhook for it hangs up and creates no session; repeats change nothing", async () => {
      const u = await unconfirmed("c-nothing", ACCOUNT_A, leadNumber(), true);
      expect(await outboundService().settleExpiredUnconfirmed(new Date(Date.now() + 3 * 60_000))).toBe(1);
      expect((await outboundRow(u.outboundId)).status).toBe("FAILED");
      expect(await outboundService().settleExpiredUnconfirmed(new Date(Date.now() + 4 * 60_000))).toBe(0);
      await until(async () => (await finals(u.t.organizationId)).length >= 1);
      expect(await finals(u.t.organizationId)).toHaveLength(1);
      const late = sid34("CA");
      const answer = await voiceHook(ACCOUNT_A.token, ACCOUNT_A.sid, u.t.number, u.to, late);
      expect(answer.body).toContain("<Hangup");
      expect(answer.body).not.toContain("<Stream");
      expect(await prisma.call.findUnique({ where: { twilioCallSid: late } })).toBeNull();
      await statusHook(ACCOUNT_A.token, ACCOUNT_A.sid, u.t.number, u.to, late, "completed");
      await pause(300);
      expect((await outboundRow(u.outboundId)).status).toBe("FAILED");
      expect(await finals(u.t.organizationId)).toHaveLength(1);
    });

    it("Twilio cannot be asked: the call waits, and fails once with one final webhook only after 10 minutes", async () => {
      const u = await unconfirmed("c-down");
      u.account.listMode = "outage";
      expect(await outboundService().settleExpiredUnconfirmed(new Date(Date.now() + 3 * 60_000))).toBe(0);
      expect((await outboundRow(u.outboundId)).status).toBe("DIALING");
      expect(await finals(u.t.organizationId)).toHaveLength(0);
      expect(await outboundService().settleExpiredUnconfirmed(new Date(Date.now() + 11 * 60_000))).toBe(1);
      expect((await outboundRow(u.outboundId)).status).toBe("FAILED");
      expect(await outboundService().settleExpiredUnconfirmed(new Date(Date.now() + 12 * 60_000))).toBe(0);
      await until(async () => (await finals(u.t.organizationId)).length >= 1);
      await pause(300);
      expect(await finals(u.t.organizationId)).toHaveLength(1);
    });

    it("concurrency: two sweeps and the real webhook at the same moment link the call once, one Call row, one final webhook", async () => {
      const u = await unconfirmed("c-race");
      const later = new Date(Date.now() + 3 * 60_000);
      await Promise.all([
        outboundService().settleExpiredUnconfirmed(later),
        outboundService().settleExpiredUnconfirmed(later),
        voiceHook(ACCOUNT_A.token, ACCOUNT_A.sid, u.t.number, u.to, u.sid!),
        statusHook(ACCOUNT_A.token, ACCOUNT_A.sid, u.t.number, u.to, u.sid!, "completed"),
      ]);
      await statusHook(ACCOUNT_A.token, ACCOUNT_A.sid, u.t.number, u.to, u.sid!, "completed");
      expect(await prisma.outboundCall.count({ where: { providerCallSid: u.sid! } })).toBe(1);
      expect(await prisma.call.count({ where: { twilioCallSid: u.sid! } })).toBe(1);
      await until(async () => (await finals(u.t.organizationId)).length >= 1);
      await pause(500);
      expect(await finals(u.t.organizationId)).toHaveLength(1);
    });

    it("an outbound-api call that matches nothing (no unconfirmed start, or another destination) gets hang-up TwiML and creates no session; an inbound call from the lead is normal and does not settle the unconfirmed start", async () => {
      const u = await unconfirmed("c-unknown");
      const other = leadNumber();
      const stray = sid34("CA");
      const answer = await voiceHook(ACCOUNT_A.token, ACCOUNT_A.sid, u.t.number, other, stray);
      expect(answer.body).toContain("<Hangup");
      expect(answer.body).not.toContain("<Stream");
      expect(await prisma.call.findUnique({ where: { twilioCallSid: stray } })).toBeNull();
      expect((await outboundRow(u.outboundId)).status).toBe("DIALING");

      const inbound = sid34("CA");
      const normal = await voiceHook(ACCOUNT_A.token, ACCOUNT_A.sid, u.to, u.t.number, inbound, "inbound");
      expect(normal.statusCode).toBe(200);
      expect((await prisma.call.findUnique({ where: { twilioCallSid: inbound } }))?.direction).toBe("INBOUND");
      expect((await statusHook(ACCOUNT_A.token, ACCOUNT_A.sid, u.to, u.t.number, inbound, "completed", {}, "inbound")).statusCode).toBeLessThan(500);
      const row = await outboundRow(u.outboundId);
      expect([row.status, row.providerCallSid]).toEqual(["DIALING", null]); // still waiting for its own call
    });

    it("another organisation's webhook cannot settle it", async () => {
      const u = await unconfirmed("c-iso");
      const b = await ownTenant("c-iso-b", ACCOUNT_B);
      const answer = await voiceHook(ACCOUNT_B.token, ACCOUNT_B.sid, u.t.number, u.to, sid34("CA"));
      expect(answer.statusCode).toBeGreaterThanOrEqual(200);
      void b;
      expect((await outboundRow(u.outboundId)).providerCallSid).toBeNull();
    });
  });

  // ============================================================================================ weaknesses
  describe("unconfirmed start: the same lead twice, wrong rows, fairness", () => {
    it("OWNTW-R3-BUG-5: an ordinary live call still makes the next start answer 429 BUSY (the unconfirmed exemption in hasLiveCall must not switch the guard off for every normal call)", async () => {
      const t = await ownTenant("w-busy", ACCOUNT_A);
      const first = await crmCallTo(t.apiKey, t.agentId, leadNumber());
      expect(first.statusCode).toBeLessThan(300);
      const second = await crmCallTo(t.apiKey, t.agentId, leadNumber());
      expect([second.statusCode, second.json().code]).toEqual([429, "BUSY"]);
      const burst = await Promise.all(Array.from({ length: 5 }, () => crmCallTo(t.apiKey, t.agentId, leadNumber())));
      expect(burst.filter((r) => r.statusCode < 300)).toHaveLength(0);
    });

    it("OWNTW-R3-BUG-1: while a start to a destination is unconfirmed, a start with a new key to the same destination is refused (other destinations stay open)", async () => {
      const u = await unconfirmed("w-dup");
      seen.length = 0;
      const again = await crmCallTo(u.t.apiKey, u.t.agentId, u.to); // new idempotency key, same lead
      const placed = seen.filter((r) => r.method === "POST" && r.path.endsWith("/Calls.json")).length;
      expect({ status: again.statusCode, secondPlacement: placed }).toEqual({ status: expect.any(Number), secondPlacement: 0 });
      expect(again.statusCode).toBeGreaterThanOrEqual(400);
      expect(again.statusCode).toBeLessThan(500);
      const other = await crmCallTo(u.t.apiKey, u.t.agentId, leadNumber());
      expect(other.statusCode).toBeLessThan(300);
    });

    it("OWNTW-R3-BUG-2: an unconfirmed start whose look-up finds a call that already belongs to another CRM call is settled, not retried forever (providerCallSid is unique, so linking throws and the row stays unconfirmed)", async () => {
      const u = await unconfirmed("w-wrong");
      const normal = await crmCallTo(u.t.apiKey, u.t.agentId, u.to); // possible while the same-destination guard is missing
      if (normal.statusCode >= 300) return; // refused: the situation cannot arise
      const normalOutbound = await prisma.outboundCall.findFirstOrThrow({ where: { organizationId: u.t.organizationId, providerCallSid: { not: null } } });
      await outboundService().settleExpiredUnconfirmed(new Date(Date.now() + 3 * 60_000));
      await outboundService().settleExpiredUnconfirmed(new Date(Date.now() + 11 * 60_000)); // past the 10 minute hard limit
      const rows = await prisma.outboundCall.findMany({ where: { organizationId: u.t.organizationId } });
      const sids = rows.map((r) => r.providerCallSid).filter(Boolean);
      expect(new Set(sids).size).toBe(sids.length); // no two CRM calls share one Twilio call
      const normalCall = await prisma.call.findUnique({ where: { twilioCallSid: normalOutbound.providerCallSid! } });
      expect((normalCall?.metadata as any)?.outboundCallId).toBe(normalOutbound.id); // the normal call keeps its own CRM call id
      const unconfirmedRow = rows.find((r) => r.id === u.outboundId)!;
      const stillWaiting = unconfirmedRow.status === "DIALING" && unconfirmedRow.providerCallSid === null;
      expect({ stillWaitingAfterTenMinutes: stillWaiting }).toEqual({ stillWaitingAfterTenMinutes: false });
    });

    it("OWNTW-R3-BUG-3: one unconfirmed start must not stay unconfirmed or be double-linked when a second start to the same pair was never placed", async () => {
      const t = await ownTenant("w-two", ACCOUNT_A);
      const to = leadNumber();
      const account = accounts.get(ACCOUNT_A.sid)!;
      account.hangCallAfterAccept = true;
      const first = await crmCallTo(t.apiKey, t.agentId, to);
      account.hangCallAfterAccept = false;
      expect(first.statusCode).toBe(503);
      const sid = account.acceptedCalls[0];
      account.hangCallDrop = true; // the second one never reaches Twilio
      const second = await crmCallTo(t.apiKey, t.agentId, to);
      account.hangCallDrop = false;
      if (second.statusCode !== 503) return; // refused (or anything else): not the situation under test
      expect((await voiceHook(ACCOUNT_A.token, ACCOUNT_A.sid, t.number, to, sid)).statusCode).toBe(200);
      await outboundService().settleExpiredUnconfirmed(new Date(Date.now() + 3 * 60_000));
      const rows = await prisma.outboundCall.findMany({ where: { organizationId: t.organizationId }, orderBy: { createdAt: "asc" } });
      expect(rows).toHaveLength(2);
      const linked = rows.filter((r) => r.providerCallSid === sid);
      expect(linked).toHaveLength(1); // exactly one CRM call owns the real call
      const other = rows.find((r) => r.providerCallSid !== sid)!;
      expect(["FAILED", "DIALING"]).toContain(other.status);
      expect(other.providerCallSid).toBeNull();
      // the call that was linked to the real call is the one that was really started: the older one
      expect(linked[0].id).toBe(rows[0].id);
    });

    it("OWNTW-R3-BUG-4: the settle sweep is fair across organisations: one business whose Twilio is down (many unconfirmed starts) cannot keep another business's unconfirmed start waiting", async () => {
      const x = await ownTenant("w-fair-x", ACCOUNT_C);
      const xAccount = accounts.get(ACCOUNT_C.sid)!;
      xAccount.hangCallDrop = true;
      for (let i = 0; i < 22; i += 1) {
        const response = await crmCallTo(x.apiKey, x.agentId, leadNumber());
        expect(response.statusCode).toBe(503);
      }
      xAccount.hangCallDrop = false;
      const y = await unconfirmed("w-fair-y", ACCOUNT_D);
      xAccount.listMode = "outage"; // X's Twilio is down: its rows can only wait
      await outboundService().settleExpiredUnconfirmed(new Date(Date.now() + 3 * 60_000));
      const row = await outboundRow(y.outboundId);
      expect(row.providerCallSid).toBe(y.sid); // one sweep settled the other business's call
    });
  });
});
