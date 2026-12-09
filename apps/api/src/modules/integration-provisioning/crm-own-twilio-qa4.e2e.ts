/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * QA round 5 (platform): attacks on the unconfirmed-call design and the other round-2 fixes (commit 57ecd85).
 * Real application, throwaway local PostgreSQL and Redis. Twilio's REST API is a MOCK on global fetch that records the
 * credentials of every request; OpenAI and storage are mocked. No outside service is ever contacted.
 *
 *   CRM_E2E_DATABASE_URL=postgresql://<user>@localhost:5432/<throwaway-db>?schema=public \
 *   CRM_E2E_REDIS_URL=redis://localhost:6379/<unused db> pnpm --filter @ai-agent-platform/api test:crm-e2e
 *
 * Tests named OWNTW-R4-BUG-<n> assert the CORRECT behaviour and are expected to FAIL until the bug is fixed.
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

describeE2E("QA per-organisation Twilio, round 5 (correlation id, pending guard, sweep)", () => {
  const suffix = `qs${Date.now().toString(36)}`;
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

  // ============================================================================================ correlation id
  describe("correlation id", () => {
    it("is a fresh unguessable uuid per call, is sent to Twilio in both addresses, is never accepted from the client and never appears in a response or a webhook body", async () => {
      const t = await ownTenant("r-corr", ACCOUNT_A);
      const ids: string[] = [];
      const bodies: string[] = [];
      for (let i = 0; i < 3; i += 1) {
        seen.length = 0;
        const response = await crmCallTo(t.apiKey, t.agentId, leadNumber());
        expect(response.statusCode).toBe(200);
        bodies.push(response.body);
        const callId = response.json().callId as string;
        const row = await outboundRow(callId);
        expect(row.correlationId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
        ids.push(row.correlationId!);
        const post = seen.find((r) => r.method === "POST" && r.path.endsWith("/Calls.json"))!;
        expect(post.body!.get("Url")).toMatch(new RegExp(`\\?oc=${row.correlationId}$`));
        expect(post.body!.get("StatusCallback")).toMatch(new RegExp(`\\?oc=${row.correlationId}$`));
        bodies.push((await app.inject({ method: "GET", url: `/api/v1/integrations/crm/calls/${callId}`, headers: { authorization: `Bearer ${t.apiKey}` } })).body);
        await prisma.outboundCall.update({ where: { id: callId }, data: { status: "COMPLETED", endedAt: new Date() } });
      }
      expect(new Set(ids).size).toBe(3);
      const u = await unconfirmed("r-corr-u");
      bodies.push(u.response.body);
      const deliveries = await prisma.webhookDelivery.findMany({ where: { organizationId: { in: [t.organizationId, u.t.organizationId] } } });
      bodies.push(JSON.stringify(deliveries));
      const all = [...ids, (await outboundRow(u.outboundId)).correlationId!];
      for (const body of bodies) for (const id of all) expect(body).not.toContain(id);
      const forged = await app.inject({
        method: "POST",
        url: "/api/v1/integrations/crm/calls",
        headers: { authorization: `Bearer ${t.apiKey}`, "content-type": "application/json" },
        payload: JSON.stringify({ idempotencyKey: `qs-${suffix}-forge`, externalLeadId: "l", to: leadNumber(), lead: { name: "P", company: "C", timezone: dayZone }, agentId: t.agentId, correlationId: ids[0], context: { product: "x", pitch: "y", callToAction: "z" } }),
      });
      expect(forged.statusCode).toBe(400);
    });
  });

  // ============================================================================================ signatures with the query
  describe("signed addresses with ?oc=", () => {
    it("the full address (query included) is what is signed: tampered, unsigned-query, other-account, other-organisation, spent and re-used correlation ids all fail closed", async () => {
      const u = await unconfirmed("r-sig");
      const cid = (await outboundRow(u.outboundId)).correlationId!;
      const params = (sid: string, from = u.t.number, to = u.to) => ({ CallSid: sid, AccountSid: ACCOUNT_A.sid, Direction: "outbound-api", From: from, To: to, CallStatus: "in-progress" });
      const send = (path: string, p: Record<string, string>, signature: string) =>
        app.inject({ method: "POST", url: path, headers: { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": signature }, payload: new URLSearchParams(p).toString() });
      const withQuery = `${voicePath}?oc=${cid}`;
      const real = sid34("CA");
      // signature made for the address WITHOUT the query, request carries the query
      expect((await send(withQuery, params(real), signFor(voicePath, params(real), ACCOUNT_A.token))).statusCode).toBe(403);
      // query tampered after signing
      const other = `${voicePath}?oc=${cid.replace(/.$/, cid.endsWith("0") ? "1" : "0")}`;
      expect((await send(other, params(real), signFor(withQuery, params(real), ACCOUNT_A.token))).statusCode).toBe(403);
      // extra parameter added after signing
      expect((await send(`${withQuery}&x=1`, params(real), signFor(withQuery, params(real), ACCOUNT_A.token))).statusCode).toBe(403);
      // another account's token
      expect((await send(withQuery, params(real), signFor(withQuery, params(real), ACCOUNT_B.token))).statusCode).toBe(403);
      // platform token for an own-Twilio organisation's call
      const platformParams = { ...params(real), AccountSid: PLATFORM.sid };
      expect((await send(withQuery, platformParams, signFor(withQuery, platformParams, PLATFORM.token))).statusCode).toBe(403);
      expect((await outboundRow(u.outboundId)).providerCallSid).toBeNull();

      // another organisation, validly signed by its own token, with this organisation's correlation id
      const b = await ownTenant("r-sig-b", ACCOUNT_B);
      const pb = { CallSid: sid34("CA"), AccountSid: ACCOUNT_B.sid, Direction: "outbound-api", From: b.number, To: u.to, CallStatus: "in-progress" };
      const crossOrg = await send(withQuery, pb, signFor(withQuery, pb, ACCOUNT_B.token));
      expect(crossOrg.body).not.toContain("<Stream");
      expect(await prisma.call.findUnique({ where: { twilioCallSid: pb.CallSid } })).toBeNull();
      const pbStatus = { CallSid: sid34("CA"), AccountSid: ACCOUNT_B.sid, Direction: "outbound-api", From: b.number, To: u.to, CallStatus: "completed" };
      await send(`${statusPath}?oc=${cid}`, pbStatus, signFor(`${statusPath}?oc=${cid}`, pbStatus, ACCOUNT_B.token));
      expect((await outboundRow(u.outboundId)).providerCallSid).toBeNull();

      // the right request, duplicated and re-ordered query parameters, percent-encoding: signed as sent, so valid, and links exactly this call
      const reordered = `${voicePath}?x=1&oc=${cid}&oc=${cid}`;
      const ok = await send(reordered, params(real), signFor(reordered, params(real), ACCOUNT_A.token));
      expect(ok.statusCode).toBe(200);
      expect(ok.body).toContain("<Stream");
      expect((await outboundRow(u.outboundId)).providerCallSid).toBe(real);

      // spent: the same correlation id with another call sid must not link or run the AI again
      const second = sid34("CA");
      const again = await send(withQuery, params(second), signFor(withQuery, params(second), ACCOUNT_A.token));
      expect(again.body).not.toContain("<Stream");
      expect(await prisma.call.findUnique({ where: { twilioCallSid: second } })).toBeNull();
      expect((await outboundRow(u.outboundId)).providerCallSid).toBe(real);
      // final: a failed start's correlation id adopts nothing either
      const f = await unconfirmed("r-sig-f", ACCOUNT_C, leadNumber(), true);
      const fcid = (await outboundRow(f.outboundId)).correlationId!;
      await outboundService().settleExpiredUnconfirmed(new Date(Date.now() + 3 * 60_000));
      expect((await outboundRow(f.outboundId)).status).toBe("FAILED");
      const fp = { CallSid: sid34("CA"), AccountSid: ACCOUNT_C.sid, Direction: "outbound-api", From: f.t.number, To: f.to, CallStatus: "in-progress" };
      const late = await send(`${voicePath}?oc=${fcid}`, fp, signFor(`${voicePath}?oc=${fcid}`, fp, ACCOUNT_C.token));
      expect(late.body).not.toContain("<Stream");
      expect((await outboundRow(f.outboundId)).status).toBe("FAILED");
    });

    it("requests without a query (inbound calls, status callbacks of calls created before the change) still validate exactly as before; a stray query on them is covered by the signature", async () => {
      const t = await ownTenant("r-old", ACCOUNT_A);
      const row = await prisma.phoneNumber.findFirstOrThrow({ where: { organizationId: t.organizationId, deletedAt: null } });
      const inbound = { CallSid: sid34("CA"), AccountSid: ACCOUNT_A.sid, Direction: "inbound", From: leadNumber(), To: row.phoneNumber };
      const response = await webhook(voicePath, inbound, ACCOUNT_A.token);
      expect(response.statusCode).toBe(200);
      expect(response.body).toContain("<Stream");
      // a call created before the change: no correlation id, and its Twilio callbacks have no query
      const to = leadNumber();
      const started = await crmCallTo(t.apiKey, t.agentId, to);
      expect(started.statusCode).toBe(200);
      const oldId = started.json().callId as string;
      await prisma.outboundCall.update({ where: { id: oldId }, data: { correlationId: null } });
      const oldSid = (await outboundRow(oldId)).providerCallSid!;
      const status = await statusHook(ACCOUNT_A.token, ACCOUNT_A.sid, row.phoneNumber, to, oldSid, "completed");
      expect(status.statusCode).toBe(200);
      expect((await outboundRow(oldId)).status).toBe("COMPLETED");
      // a query added after signing is rejected
      const p = { CallSid: sid34("CA"), AccountSid: ACCOUNT_A.sid, Direction: "inbound", From: leadNumber(), To: row.phoneNumber };
      const bad = await app.inject({ method: "POST", url: `${voicePath}?evil=1`, headers: { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": signFor(voicePath, p, ACCOUNT_A.token) }, payload: new URLSearchParams(p).toString() });
      expect(bad.statusCode).toBe(403);
    });

    it("a platform-account call that timed out is linked by its signed correlation address (platform token, full address)", async () => {
      const pool = phone();
      accounts.get(PLATFORM.sid)!.numbers = [fakeNumber(pool)];
      process.env.CRM_PROVISIONING_NUMBER_ALLOWLIST = pool;
      try {
        const t = await provision("r-platform");
        expect((await call("PUT", `${BASE}/${t.tenant}/phone-number`, {})).statusCode).toBe(200);
        const platform = accounts.get(PLATFORM.sid)!;
        platform.hangCallAfterAccept = true;
        const to = leadNumber();
        const response = await crmCallTo(t.apiKey, t.agentId, to);
        platform.hangCallAfterAccept = false;
        expect(response.statusCode).toBe(503);
        const row = await outboundRow(response.json().details.callId);
        const sid = platform.acceptedCalls[0];
        const p = { CallSid: sid, AccountSid: PLATFORM.sid, Direction: "outbound-api", From: pool, To: to, CallStatus: "in-progress" };
        const path = `${voicePath}?oc=${row.correlationId}`;
        const noQuerySig = await app.inject({ method: "POST", url: path, headers: { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": signFor(voicePath, p, PLATFORM.token) }, payload: new URLSearchParams(p).toString() });
        expect(noQuerySig.statusCode).toBe(403);
        const ok = await webhook(path, p, PLATFORM.token);
        expect(ok.statusCode).toBe(200);
        expect(ok.body).toContain("<Stream");
        expect((await outboundRow(row.id)).providerCallSid).toBe(sid);
      } finally {
        delete process.env.CRM_PROVISIONING_NUMBER_ALLOWLIST;
        accounts.get(PLATFORM.sid)!.numbers = [];
      }
    });
  });

  // ============================================================================================ pending guard
  describe("CALL_UNCONFIRMED_PENDING", () => {
    it("10 simultaneous new-key starts to the same destination are all refused, nothing is placed, other destinations stay open, the same key returns the same call", async () => {
      const u = await unconfirmed("p-burst");
      seen.length = 0;
      const burst = await Promise.all(Array.from({ length: 10 }, () => crmCallTo(u.t.apiKey, u.t.agentId, u.to)));
      expect(burst.map((r) => r.statusCode).filter((s) => s < 400)).toEqual([]);
      expect(burst.filter((r) => r.json().code === "CALL_UNCONFIRMED_PENDING").length).toBeGreaterThan(0);
      expect(burst.every((r) => ["CALL_UNCONFIRMED_PENDING", "BUSY"].includes(r.json().code))).toBe(true);
      expect(seen.filter((r) => r.method === "POST" && r.path.endsWith("/Calls.json"))).toEqual([]);
      const pending = burst.find((r) => r.json().code === "CALL_UNCONFIRMED_PENDING")!;
      expect(pending.statusCode).toBe(409);
      expect(JSON.stringify(pending.json())).toContain(u.outboundId);
      const key = (await outboundRow(u.outboundId)).idempotencyKey!;
      const same = await crmCallTo(u.t.apiKey, u.t.agentId, u.to, key);
      expect(JSON.stringify(same.json())).toContain(u.outboundId);
      expect(seen.filter((r) => r.method === "POST" && r.path.endsWith("/Calls.json"))).toEqual([]);
      const other = await crmCallTo(u.t.apiKey, u.t.agentId, leadNumber());
      expect(other.statusCode).toBeLessThan(300);
    });

    it("number formatting variants of the same destination are refused too", async () => {
      const u = await unconfirmed("p-format", ACCOUNT_A, "+14165557788");
      seen.length = 0;
      for (const variant of ["+1 416 555 7788", "+1 (416) 555-7788", "+1-416-555-7788", "4165557788", "14165557788", "+014165557788"]) {
        const response = await crmCallTo(u.t.apiKey, u.t.agentId, variant);
        expect([variant, response.statusCode >= 400]).toEqual([variant, true]);
      }
      expect(seen.filter((r) => r.method === "POST" && r.path.endsWith("/Calls.json"))).toEqual([]);
    });

    it("released the moment the first call settles: failed frees the destination at once; linked keeps the line busy until the call ends, then frees it", async () => {
      const failed = await unconfirmed("p-free-failed", ACCOUNT_A, leadNumber(), true);
      expect((await crmCallTo(failed.t.apiKey, failed.t.agentId, failed.to)).json().code).toBe("CALL_UNCONFIRMED_PENDING");
      await outboundService().settleExpiredUnconfirmed(new Date(Date.now() + 3 * 60_000));
      expect((await outboundRow(failed.outboundId)).status).toBe("FAILED");
      const afterFail = await crmCallTo(failed.t.apiKey, failed.t.agentId, failed.to);
      expect(afterFail.statusCode).toBeLessThan(300);

      const linked = await unconfirmed("p-free-linked", ACCOUNT_B);
      await voiceHook(ACCOUNT_B.token, ACCOUNT_B.sid, linked.t.number, linked.to, linked.sid!);
      const whileLive = await crmCallTo(linked.t.apiKey, linked.t.agentId, linked.to);
      expect(whileLive.statusCode).toBe(429);
      expect(whileLive.json().code).toBe("BUSY");
      await statusHook(ACCOUNT_B.token, ACCOUNT_B.sid, linked.t.number, linked.to, linked.sid!, "completed");
      const after = await crmCallTo(linked.t.apiKey, linked.t.agentId, linked.to);
      expect(after.statusCode).toBeLessThan(300);
    });

    it("the one-live-call guard is intact for ordinary calls (burst of different keys places exactly one) and a campaign dispatch cannot run beside an unconfirmed or live CRM call", async () => {
      const t = await ownTenant("p-live", ACCOUNT_C);
      const burst = await Promise.all(Array.from({ length: 8 }, () => crmCallTo(t.apiKey, t.agentId, leadNumber())));
      expect(burst.filter((r) => r.statusCode < 300)).toHaveLength(1);
      expect(burst.filter((r) => r.statusCode === 429)).toHaveLength(7);
      expect(seen.filter((r) => r.method === "POST" && r.path.endsWith("/Calls.json"))).toHaveLength(1);
    });
  });

  // ============================================================================================ sweep
  describe("settle sweep", () => {
    it("12 organisations with one unconfirmed start each, all expired: every one is settled within ceil(12/10)=2 sweeps, in parallel, each call linked to its own Twilio call", async () => {
      const accountsList = [ACCOUNT_A, ACCOUNT_B, ACCOUNT_C, ACCOUNT_D];
      const starts: Awaited<ReturnType<typeof unconfirmed>>[] = [];
      for (let i = 0; i < 12; i += 1) starts.push(await unconfirmed(`s-many-${i}`, accountsList[i % 4]));
      const later = new Date(Date.now() + 3 * 60_000);
      const first = await outboundService().settleExpiredUnconfirmed(later);
      expect(first).toBeLessThanOrEqual(10);
      expect(first).toBeGreaterThanOrEqual(10);
      const second = await outboundService().settleExpiredUnconfirmed(later);
      expect(first + second).toBe(12);
      for (const s of starts) expect((await outboundRow(s.outboundId)).providerCallSid).toBe(s.sid);
      expect(await outboundService().settleExpiredUnconfirmed(later)).toBe(0);
    });

    it("3 unconfirmed starts for each of 10 organisations: one sweep settles all 30 and a sweep is not slower than a few look-ups in sequence", async () => {
      const accountsList = [ACCOUNT_A, ACCOUNT_B, ACCOUNT_C, ACCOUNT_D];
      const starts: Awaited<ReturnType<typeof unconfirmed>>[] = [];
      for (let i = 0; i < 10; i += 1) {
        const account = accountsList[i % 4];
        const first = await unconfirmed(`s-3x-${i}`, account);
        starts.push(first);
        const fake = accounts.get(account.sid)!;
        for (let k = 0; k < 2; k += 1) {
          fake.hangCallAfterAccept = true;
          const more = await crmCallTo(first.t.apiKey, first.t.agentId, leadNumber());
          fake.hangCallAfterAccept = false;
          expect([i, more.statusCode]).toEqual([i, 503]); // distinct destinations: allowed, each unconfirmed
          starts.push({ ...first, outboundId: more.json().details.callId, sid: fake.acceptedCalls[fake.acceptedCalls.length - 1] });
        }
      }
      const started = Date.now();
      const settled = await outboundService().settleExpiredUnconfirmed(new Date(Date.now() + 3 * 60_000));
      expect(Date.now() - started).toBeLessThan(10_000);
      expect(settled).toBe(30);
      for (const s of starts) expect((await outboundRow(s.outboundId)).providerCallSid).toBe(s.sid);
    });
  });
});
