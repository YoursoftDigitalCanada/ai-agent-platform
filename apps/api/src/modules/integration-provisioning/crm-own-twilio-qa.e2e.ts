/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * QA round 2 part B (platform): adversarial end-to-end tests for the per-organisation Twilio account.
 * Real application, throwaway local PostgreSQL and Redis. Twilio's REST API is a MOCK on global fetch that records the
 * credentials of every request; OpenAI and storage are mocked. No outside service is ever contacted.
 *
 *   CRM_E2E_DATABASE_URL=postgresql://<user>@localhost:5432/<throwaway-db>?schema=public \
 *   CRM_E2E_REDIS_URL=redis://localhost:6379/<unused db> pnpm --filter @ai-agent-platform/api test:crm-e2e
 *
 * Tests named OWNTW-BUG-<n> assert the CORRECT behaviour and are expected to FAIL until the bug is fixed.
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
import { OutboundCallProvider } from "../outbound-call/outbound-call.provider";
import { StorageService } from "../storage/storage.service";
import { TelephonyProviderFactory } from "../telephony/telephony-provider.factory";
import { TwilioCredentialService } from "../twilio/twilio-credential.service";
import { TwilioWebhookAuthService } from "../twilio/twilio-webhook-auth.service";
import { PhoneNumberService } from "../voice/phone-number.service";
import { PhoneNumberMarketplaceService } from "../voice/phone-number-marketplace.service";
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
const ALL_TOKENS = [PLATFORM.token, ACCOUNT_A.token, ACCOUNT_B.token, ACCOUNT_C.token, ACCOUNT_D.token];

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
}
interface Seen {
  method: string;
  path: string;
  user: string | null;
  secret: string | null;
  body: URLSearchParams | null;
}

describeE2E("QA per-organisation Twilio (adversarial)", () => {
  const suffix = `qo${Date.now().toString(36)}`;
  let app: NestFastifyApplication;
  let prisma: PrismaService;
  let counter = 0;
  const seen: Seen[] = [];
  const accounts = new Map<string, FakeAccount>();
  const realFetch = global.fetch;
  const logged: string[] = [];
  const hangers: Array<() => void> = [];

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
  const setAccount = (account: { sid: string; token: string }, numbers: FakeNumber[] = []) => {
    const entry: FakeAccount = { ...account, numbers, mode: "ok", callFailure: null };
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
    if (account.mode === "outage") return json(503, { message: "service unavailable" });
    if (account.mode === "suspended") return json(403, { code: 20005, message: "Account is not active" });
    const rest = match?.[2] ?? ".json";
    if (rest === ".json") {
      if (account.mode === "html") return { ok: true, status: 200, json: async () => { throw new SyntaxError("Unexpected token <"); }, text: async () => "<html>maintenance</html>" } as unknown as Response;
      if (account.mode === "empty") return json(200, {});
      if (account.mode === "errorObject") return json(200, { code: 20003, message: "Authenticate", status: 401 });
      if (account.mode === "hang") return new Promise<Response>((resolve) => hangers.push(() => resolve(json(200, { sid: account.sid, status: "active" }))));
      return json(200, { sid: account.sid, status: "active" });
    }
    if (rest === "/Calls.json" && record.method === "POST") {
      if (account.callFailure) return json(account.callFailure.status, { code: account.callFailure.code, message: account.callFailure.message });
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
      if (!number) return json(404, { code: 20404, message: "not found" });
      const map: Record<string, keyof FakeNumber> = {
        VoiceUrl: "voice_url", VoiceMethod: "voice_method", StatusCallback: "status_callback",
        StatusCallbackMethod: "status_callback_method", VoiceApplicationSid: "voice_application_sid",
      };
      for (const [key, value] of body?.entries() ?? []) if (map[key]) (number as any)[map[key]] = value;
      return json(200, number);
    }
    if (/^\/Calls\/CA[^/.]+\.json$/.test(rest)) return json(200, { sid: "CAx", status: "completed" });
    if (rest === "/Messages.json" && record.method === "POST") return json(201, { sid: `SM${hex("5")}`, status: "queued" });
    return json(404, { code: 20404, message: "unknown" });
  });

  const platformTouches = () => seen.filter((r) => r.user === PLATFORM.sid || r.path.includes(PLATFORM.sid));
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
    await app.getHttpAdapter().getInstance().ready();
    prisma = app.get(PrismaService);
  });

  afterAll(async () => {
    hangers.forEach((release) => release());
    global.fetch = realFetch;
    delete process.env.CRM_PROVISIONING_SECRET;
    await app?.close();
  });

  beforeEach(() => {
    seen.length = 0;
    twilioMock.mockClear();
    for (const account of accounts.values()) {
      account.mode = "ok";
      account.callFailure = null;
    }
  });

  // ============================================================================================ webhooks
  describe("webhook isolation between accounts", () => {
    let A: Awaited<ReturnType<typeof ownTenant>>;
    let B: Awaited<ReturnType<typeof ownTenant>>;
    let P: Awaited<ReturnType<typeof provision>> & { number: string };
    const sids: Record<string, string> = {};
    const STATUS = "/api/v1/webhooks/twilio/outbound-status";

    beforeAll(async () => {
      A = await ownTenant("wh-a", ACCOUNT_A);
      B = await ownTenant("wh-b", ACCOUNT_B);
      const p = await provision("wh-p");
      const pn = phone();
      await prisma.phoneNumber.create({ data: { organizationId: p.organizationId, agentId: p.agentId, phoneNumber: pn, status: "ACTIVE", provider: "TWILIO" } });
      P = { ...p, number: pn };
      for (const [label, t] of [["A", A], ["B", B], ["P", P]] as const) {
        const placed = await crmCall(t.apiKey, t.agentId);
        expect([label, placed.statusCode]).toEqual([label, 200]);
        const row = await prisma.outboundCall.findFirstOrThrow({ where: { id: placed.json().callId } });
        sids[label] = row.providerCallSid as string;
      }
      seen.length = 0;
    });

    const owners: Record<string, { token: string; sid: string | null; from: () => string }> = {
      A: { token: ACCOUNT_A.token, sid: ACCOUNT_A.sid, from: () => A.number },
      B: { token: ACCOUNT_B.token, sid: ACCOUNT_B.sid, from: () => B.number },
      P: { token: PLATFORM.token, sid: null, from: () => P.number },
    };
    const statusOf = (label: string) => prisma.outboundCall.findFirstOrThrow({ where: { providerCallSid: sids[label] } }).then((r) => r.status);

    it("outbound status callback: only the owner's token with the owner's account (or no account for the platform) is accepted, for every signer and target", async () => {
      const claims: Array<string | null> = [ACCOUNT_A.sid, ACCOUNT_B.sid, PLATFORM.sid, `AC${hex("e")}`, null];
      const problems: string[] = [];
      for (const target of ["A", "B", "P"]) {
        for (const signer of ["A", "B", "P"]) {
          for (const claim of claims) {
            for (const withFrom of [true, false]) {

              const params: Record<string, string> = { CallSid: sids[target], CallStatus: "completed", Direction: "outbound-api", To: "+14165550000", ...(claim ? { AccountSid: claim } : {}), ...(withFrom ? { From: owners[target].from() } : {}) };
              // the owner's own token with the owner's account is the one allowed combination (the platform also accepts any claim that
              // is not an organisation's account, exactly as before); it is tested separately, so it is not sent here
              const ownerOk = signer === target && (target === "P" ? claim === null || !claims.slice(0, 2).includes(claim) : claim === owners[target].sid);
              if (ownerOk) continue;
              const response = await webhook(STATUS, params, owners[signer].token);
              if (response.statusCode !== 403) problems.push(`target ${target} signer ${signer} claim ${claim} from ${withFrom}: ${response.statusCode}`);
            }
          }
        }
      }
      expect(problems).toEqual([]);
      expect(await Promise.all(["A", "B", "P"].map(statusOf))).toEqual(["DIALING", "DIALING", "DIALING"]);
    });

    it("outbound status callback: the owner's correctly signed request works, a replay is harmless, a tampered one is refused", async () => {
      const params = { CallSid: sids.A, CallStatus: "ringing", Direction: "outbound-api", From: A.number, To: "+14165550000", AccountSid: ACCOUNT_A.sid };
      const first = await webhook(STATUS, params, ACCOUNT_A.token);
      expect(first.statusCode).toBe(200);
      expect(await statusOf("A")).toBe("RINGING");
      expect((await webhook(STATUS, params, ACCOUNT_A.token)).statusCode).toBe(200); // replay
      expect(await statusOf("A")).toBe("RINGING");
      const tampered = await app.inject({
        method: "POST", url: STATUS,
        headers: { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": signFor(STATUS, params, ACCOUNT_A.token) },
        payload: new URLSearchParams({ ...params, CallStatus: "completed" }).toString(),
      });
      expect(tampered.statusCode).toBe(403);
      expect(await statusOf("A")).toBe("RINGING");
      // missing signature and garbage signature
      for (const headers of [{}, { "x-twilio-signature": "" }, { "x-twilio-signature": "AAAA" }, { "x-twilio-signature": "x".repeat(5000) }]) {
        const response = await app.inject({ method: "POST", url: STATUS, headers: { "content-type": "application/x-www-form-urlencoded", ...headers }, payload: new URLSearchParams(params).toString() });
        expect(response.statusCode).toBe(403);
      }
      // the platform org's call works with the platform token as before
      expect((await webhook(STATUS, { CallSid: sids.P, CallStatus: "ringing", Direction: "outbound-api", From: P.number, To: "+14165550000" }, PLATFORM.token)).statusCode).toBe(200);
      // a CallSid unknown to the platform: nobody's token is accepted for an organisation's account claim
      const unknown = { CallSid: `CA${hex("9")}`, CallStatus: "completed", AccountSid: ACCOUNT_A.sid };
      expect((await webhook(STATUS, unknown, ACCOUNT_A.token)).statusCode).toBe(403);
      expect((await webhook(STATUS, unknown, PLATFORM.token)).statusCode).toBe(403);
      // an unknown call signed by the platform without an account keeps its old answer (not found), never 200 for another account
      expect((await webhook(STATUS, { CallSid: `CA${hex("9")}`, CallStatus: "completed" }, PLATFORM.token)).statusCode).toBe(404);
    });

    it("duplicate AccountSid parameters cannot switch the account that is checked", async () => {
      const body = `CallSid=${sids.B}&CallStatus=completed&AccountSid=${PLATFORM.sid}&AccountSid=${ACCOUNT_B.sid}&From=${encodeURIComponent(B.number)}`;
      for (const token of [PLATFORM.token, ACCOUNT_B.token, ACCOUNT_A.token]) {
        const params = { CallSid: sids.B, CallStatus: "completed", AccountSid: PLATFORM.sid, From: B.number };
        const response = await app.inject({ method: "POST", url: STATUS, headers: { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": signFor(STATUS, params, token) }, payload: body });
        expect([token === ACCOUNT_B.token ? "b" : "other", response.statusCode === 200 && token !== ACCOUNT_B.token]).toEqual([token === ACCOUNT_B.token ? "b" : "other", false]);
      }
      expect(await statusOf("B")).toBe("DIALING");
    });

    it("voice webhook: an incoming call to organisation B's number is accepted only with B's token and B's account, and streams to B's credential address", async () => {
      const VOICE = "/api/v1/webhooks/twilio/voice";
      const base = { CallSid: `CA${hex("7")}`, From: "+14165550111", To: B.number, Direction: "inbound", CallStatus: "ringing" };
      const bad: Array<[string, string, string | null]> = [
        ["A token, A account", ACCOUNT_A.token, ACCOUNT_A.sid],
        ["A token, B account", ACCOUNT_A.token, ACCOUNT_B.sid],
        ["A token, no account", ACCOUNT_A.token, null],
        ["platform token, no account", PLATFORM.token, null],
        ["platform token, platform account", PLATFORM.token, PLATFORM.sid],
        ["platform token, B account", PLATFORM.token, ACCOUNT_B.sid],
        ["B token, no account", ACCOUNT_B.token, null],
        ["B token, platform account", ACCOUNT_B.token, PLATFORM.sid],
      ];
      for (const [label, token, sid] of bad) {
        const response = await webhook(VOICE, { ...base, ...(sid ? { AccountSid: sid } : {}) }, token);
        expect([label, response.statusCode]).toEqual([label, 403]);
      }
      const good = await webhook(VOICE, { ...base, AccountSid: ACCOUNT_B.sid }, ACCOUNT_B.token);
      expect(good.statusCode).toBe(200);
      const credential = await credentialRow(B.organizationId);
      expect(good.body).toContain(`/ws/twilio-media/${credential!.id}`);
      // the platform organisation keeps the plain stream address and the platform token
      const platformOk = await webhook(VOICE, { ...base, CallSid: `CA${hex("6")}`, To: P.number }, PLATFORM.token);
      expect(platformOk.statusCode).toBe(200);
      expect(platformOk.body).not.toContain("/ws/twilio-media/");
      expect((await webhook(VOICE, { ...base, CallSid: `CA${hex("6")}`, To: P.number, AccountSid: ACCOUNT_A.sid }, ACCOUNT_A.token)).statusCode).toBe(403);
      // a number nobody owns
      expect((await webhook(VOICE, { ...base, To: "+14165559999", AccountSid: ACCOUNT_A.sid }, ACCOUNT_A.token)).statusCode).toBe(403);
      // a known CallSid of B wins over A's number in To
      const mixed = { CallSid: sids.B, From: "+14165550111", To: A.number, Direction: "inbound", AccountSid: ACCOUNT_A.sid };
      expect((await webhook(VOICE, mixed, ACCOUNT_A.token)).statusCode).toBe(403);
    });

    it("SMS webhooks: A's token never validates a message or number of B, and the platform token never validates an account's claim", async () => {
      const INBOUND = "/api/v1/webhooks/twilio/sms/inbound";
      const STATUS_SMS = "/api/v1/webhooks/twilio/sms/status";
      const params = { MessageSid: `SM${hex("4")}`, From: "+14165550111", To: B.number, Body: "hi", AccountSid: ACCOUNT_A.sid };
      expect((await webhook(INBOUND, params, ACCOUNT_A.token)).statusCode).toBe(403);
      expect((await webhook(INBOUND, { ...params, AccountSid: ACCOUNT_B.sid }, PLATFORM.token)).statusCode).toBe(403);
      expect((await webhook(INBOUND, { ...params, AccountSid: ACCOUNT_B.sid }, ACCOUNT_A.token)).statusCode).toBe(403);
      expect((await webhook(STATUS_SMS, { MessageSid: params.MessageSid, MessageStatus: "delivered", AccountSid: ACCOUNT_A.sid, To: B.number }, ACCOUNT_A.token)).statusCode).toBe(403);
      expect((await webhook(STATUS_SMS, { MessageSid: params.MessageSid, MessageStatus: "delivered", AccountSid: ACCOUNT_B.sid, To: B.number }, PLATFORM.token)).statusCode).toBe(403);
      // B's own valid signature gets past the signature check (the request may still fail later for other reasons)
      const own = await webhook(INBOUND, { ...params, AccountSid: ACCOUNT_B.sid }, ACCOUNT_B.token);
      expect(own.statusCode).not.toBe(403);
    });

    it("a disconnected organisation's old token stops working, and a number that moved to another account is not reachable through the old one", async () => {
      const C = await ownTenant("wh-c", ACCOUNT_C);
      const placed = await crmCall(C.apiKey, C.agentId);
      const sid = (await prisma.outboundCall.findFirstOrThrow({ where: { id: placed.json().callId } })).providerCallSid as string;
      const params = { CallSid: sid, CallStatus: "ringing", Direction: "outbound-api", From: C.number, To: "+14165550000", AccountSid: ACCOUNT_C.sid };
      expect((await webhook(STATUS, params, ACCOUNT_C.token)).statusCode).toBe(200);
      expect((await call("DELETE", `${BASE}/${C.tenant}/twilio`)).statusCode).toBe(200);
      expect((await webhook(STATUS, params, ACCOUNT_C.token)).statusCode).toBe(403);
      expect((await webhook(STATUS, { ...params, AccountSid: ACCOUNT_A.sid }, ACCOUNT_A.token)).statusCode).toBe(403);
      // the same number is later claimed through another account by the same organisation: the old account no longer counts
      accounts.get(ACCOUNT_D.sid)!.numbers.push(fakeNumber(C.number));
      expect((await connect(C.tenant, ACCOUNT_D, C.number)).statusCode).toBe(200);
      expect((await webhook(STATUS, params, ACCOUNT_C.token)).statusCode).toBe(403);
      expect((await webhook(STATUS, { ...params, AccountSid: ACCOUNT_D.sid }, ACCOUNT_D.token)).statusCode).toBe(200);
      await call("DELETE", `${BASE}/${C.tenant}/twilio`);
    });
  });

  // ============================================================================================ media stream
  describe("media stream handshake and start", () => {
    let A: Awaited<ReturnType<typeof ownTenant>>;
    let B: Awaited<ReturnType<typeof ownTenant>>;
    let credA: string;
    let credB: string;
    const gateway = () => app.get(MediaStreamGateway) as any;
    const streamUrl = () => gateway().mediaStreamUrl("TWILIO") as string;
    const sig = (url: string, token: string) => createHmac("sha1", token).update(url).digest("base64");
    const upgrade = (path: string, signature: string | undefined) => gateway().validateMediaUpgrade("TWILIO", { url: path, headers: signature === undefined ? {} : { "x-twilio-signature": signature } });

    beforeAll(async () => {
      A = await ownTenant("ms-a", ACCOUNT_A);
      B = await ownTenant("ms-b", ACCOUNT_B);
      credA = (await credentialRow(A.organizationId))!.id;
      credB = (await credentialRow(B.organizationId))!.id;
    });

    it("the signed address decides the account: no token validates another account's address, random ids, traversal or variants", async () => {
      const base = streamUrl();
      expect(await upgrade(new URL(base).pathname, sig(base, PLATFORM.token))).toEqual({ auth: { credentialId: null } });
      expect(await upgrade(new URL(base).pathname, sig(base, ACCOUNT_A.token))).toBeNull();
      const pathA = `${new URL(base).pathname}/${credA}`;
      expect(await upgrade(pathA, sig(`${base}/${credA}`, ACCOUNT_A.token))).toEqual({ auth: { credentialId: credA } });
      for (const [label, token] of [["B", ACCOUNT_B.token], ["platform", PLATFORM.token], ["C", ACCOUNT_C.token]] as const) {
        expect([label, await upgrade(pathA, sig(`${base}/${credA}`, token))]).toEqual([label, null]);
      }
      // A's signature on B's address; B's signature on A's address presented as B's path
      expect(await upgrade(`${new URL(base).pathname}/${credB}`, sig(`${base}/${credB}`, ACCOUNT_A.token))).toBeNull();
      expect(await upgrade(`${new URL(base).pathname}/${credB}`, sig(`${base}/${credA}`, ACCOUNT_B.token))).toBeNull();
      const random = "123e4567-e89b-42d3-a456-426614174000";
      expect(await upgrade(`${new URL(base).pathname}/${random}`, sig(`${base}/${random}`, ACCOUNT_A.token))).toBeNull();
      for (const tail of ["..", "%2e%2e", `${credA}/x`, `${credA}/`, credA.toUpperCase(), `${credA}%00`, `../${credA}`, "x".repeat(2000), ""]) {
        const path = `${new URL(base).pathname}/${tail}`;
        for (const token of [ACCOUNT_A.token, PLATFORM.token, ACCOUNT_B.token]) {
          const result = await upgrade(path, sig(`${base}/${tail}`, token));
          expect([tail.slice(0, 30), token === ACCOUNT_A.token ? "a" : "other", result === null]).toEqual([tail.slice(0, 30), token === ACCOUNT_A.token ? "a" : "other", true]);
        }
      }
      // missing or empty signature
      expect(await upgrade(pathA, undefined)).toBeNull();
      expect(await upgrade(pathA, "")).toBeNull();
    });

    it("the start event must belong to the account that signed the stream", async () => {
      const auth = app.get(TwilioWebhookAuthService);
      const mkCall = async (t: typeof A) => {
        const number = await prisma.phoneNumber.findFirstOrThrow({ where: { organizationId: t.organizationId, deletedAt: null } });
        return prisma.call.create({
          data: { organizationId: t.organizationId, agentId: t.agentId, phoneNumberId: number.id, twilioCallSid: `CA${hex("3")}`.slice(0, 20) + `${++counter}${suffix}`.padEnd(14, "0").slice(0, 14), callerNumber: "+14165550111", calledNumber: number.phoneNumber, direction: "INBOUND" },
        });
      };
      const callA = await mkCall(A);
      const callB = await mkCall(B);
      // the same call rows decide whose token validates a webhook about them
      const path = "/api/v1/webhooks/twilio/voice";
      const authenticate = (callSid: string, claim: string | null, token: string) => {
        const params: Record<string, string> = { CallSid: callSid, ...(claim ? { AccountSid: claim } : {}) };
        return auth.authenticate({ url: `${WEBHOOK_BASE}${path}`, params, signature: signFor(path, params, token) });
      };
      expect(await authenticate(callB.twilioCallSid, ACCOUNT_A.sid, ACCOUNT_A.token)).toBeNull();
      expect(await authenticate(callB.twilioCallSid, ACCOUNT_B.sid, ACCOUNT_A.token)).toBeNull();
      expect(await authenticate(callB.twilioCallSid, null, PLATFORM.token)).toBeNull();
      expect(await authenticate(callB.twilioCallSid, PLATFORM.sid, PLATFORM.token)).toBeNull();
      expect(await authenticate(callB.twilioCallSid, ACCOUNT_B.sid, ACCOUNT_B.token)).toMatchObject({ source: "ORGANIZATION", organizationId: B.organizationId });
      expect(await authenticate(callA.twilioCallSid, ACCOUNT_B.sid, ACCOUNT_B.token)).toBeNull();
      await expect(auth.assertStreamOwner({ credentialId: credA }, callA.twilioCallSid, ACCOUNT_A.sid)).resolves.toBeUndefined();
      await expect(auth.assertStreamOwner({ credentialId: credA }, callB.twilioCallSid)).rejects.toThrow();
      await expect(auth.assertStreamOwner({ credentialId: null }, callA.twilioCallSid)).rejects.toThrow();
      await expect(auth.assertStreamOwner({ credentialId: credB }, callA.twilioCallSid, ACCOUNT_B.sid)).rejects.toThrow();
      await expect(auth.assertStreamOwner(undefined, callA.twilioCallSid)).rejects.toThrow();
    });

    it("OWNTW-BUG-2: a corrupted stored token (or a database error) during the handshake is answered 403 and never becomes an unhandled rejection that kills the process", async () => {
      const row = (await credentialRow(A.organizationId))!;
      await prisma.organizationTwilioCredential.update({ where: { id: row.id }, data: { authTokenEncrypted: "v1.broken.broken.broken" } });
      const base = streamUrl();
      const socket = { write: jest.fn(), destroy: jest.fn(), on: jest.fn() };
      const request = { url: `${new URL(base).pathname}/${credA}`, headers: { "x-twilio-signature": sig(`${base}/${credA}`, ACCOUNT_A.token), "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==" } };
      try {
        const outcome = await gateway().handleUpgrade(request, socket, Buffer.alloc(0)).then(() => "resolved", (error: Error) => `rejected: ${error.message}`);
        expect(outcome).toBe("resolved");
        expect(socket.destroy).toHaveBeenCalled();
        expect(socket.write.mock.calls.join("")).toContain("403");
      } finally {
        await prisma.organizationTwilioCredential.update({ where: { id: row.id }, data: { authTokenEncrypted: row.authTokenEncrypted } });
      }
    });
  });

  // ============================================================================================ no fallback
  describe("no silent fall-back to the platform account", () => {
    const actions = (t: { organizationId: string; apiKey: string; agentId: string; number: string }) => ({
      crmStart: () => crmCall(t.apiKey, t.agentId),
      cancelProvider: async () => {
        const live = await prisma.outboundCall.findFirst({ where: { organizationId: t.organizationId, providerCallSid: { not: null } }, orderBy: { createdAt: "desc" } });
        if (live?.providerCallSid) await app.get(OutboundCallProvider).cancelCall(live.providerCallSid);
      },
      hangUpProvider: async () => {
        const live = await prisma.outboundCall.findFirst({ where: { organizationId: t.organizationId, providerCallSid: { not: null } }, orderBy: { createdAt: "desc" } });
        if (live?.providerCallSid) await app.get(OutboundCallProvider).leaveVoicemailOrHangUp({ providerCallSid: live.providerCallSid, mode: "HANG_UP", message: "bye" });
      },
      directStart: () => app.get(OutboundCallProvider).startCall({ organizationId: t.organizationId, to: "+14165550000", from: t.number }),
      sms: () => app.get(TwilioSMSProvider).send({ organizationId: t.organizationId, to: "+14165550000", from: t.number, body: "hi", statusCallbackUrl: `${WEBHOOK_BASE}/api/v1/webhooks/twilio/sms/status` }),
      factoryEndCall: async () => (await app.get(TelephonyProviderFactory).forOrganization(t.organizationId, { organizationCountry: "CA" })).endCall(`CA${hex("8")}`, { status: "completed" }),
      factoryEndCallWithMessage: async () => (await app.get(TelephonyProviderFactory).forOrganization(t.organizationId)).endCall(`CA${hex("8")}`, { message: "technical difficulties" }),
      sync: () => app.get(PhoneNumberService).sync({ userId: "", organizationId: t.organizationId, email: "x@y.test", role: "OWNER" } as never),
      marketplaceSearch: () => app.get(PhoneNumberMarketplaceService).search({ userId: "", organizationId: t.organizationId, email: "x@y.test", role: "OWNER" } as never, { country: "CA", type: "LOCAL" } as never),
      poolAssignRoute: () => call("PUT", `${BASE}/${(t as any).tenant}/phone-number`, {}),
    });
    const runAll = async (t: any) => {
      for (const action of Object.values(actions(t))) await Promise.resolve(action()).catch(() => undefined);
    };

    it("an organisation with credentials never touches the platform account on any path: healthy, PROBLEM, broken ciphertext, credential service failing", async () => {
      const t = await ownTenant("fb", ACCOUNT_A);
      const row = (await credentialRow(t.organizationId))!;
      const credentials = app.get(TwilioCredentialService);
      const states: Array<[string, () => Promise<() => Promise<void>>]> = [
        ["healthy", async () => async () => undefined],
        ["PROBLEM", async () => {
          await prisma.organizationTwilioCredential.update({ where: { id: row.id }, data: { status: "PROBLEM", lastError: "x" } });
          return async () => void (await prisma.organizationTwilioCredential.update({ where: { id: row.id }, data: { status: "ACTIVE", lastError: null } }));
        }],
        ["broken ciphertext", async () => {
          await prisma.organizationTwilioCredential.update({ where: { id: row.id }, data: { authTokenEncrypted: "v1.a.b.c" } });
          return async () => void (await prisma.organizationTwilioCredential.update({ where: { id: row.id }, data: { authTokenEncrypted: row.authTokenEncrypted } }));
        }],
        ["credential lookups failing", async () => {
          const spies = [jest.spyOn(credentials, "forOrganization").mockRejectedValue(new Error("db down")), jest.spyOn(credentials, "accountScope").mockRejectedValue(new Error("db down"))];
          return async () => spies.forEach((s) => s.mockRestore());
        }],
      ];
      for (const [label, enter] of states) {
        const leave = await enter();
        seen.length = 0;
        try {
          await runAll(t);
        } finally {
          await leave();
        }
        expect([label, platformTouches().map((r) => `${r.method} ${r.path}`)]).toEqual([label, []]);
        if (label === "healthy") expect(touchesOf(ACCOUNT_A.sid).length).toBeGreaterThan(0);
        await finishLiveCalls(t.organizationId);
      }
    });

    it("an organisation without credentials is unchanged: it still dials, sends and ends calls on the platform account", async () => {
      const p = await provision("fb-platform");
      const pn = phone();
      await prisma.phoneNumber.create({ data: { organizationId: p.organizationId, agentId: p.agentId, phoneNumber: pn, status: "ACTIVE", provider: "TWILIO" } });
      seen.length = 0;
      const placed = await crmCall(p.apiKey, p.agentId);
      expect(placed.statusCode).toBe(200);
      await app.get(TwilioSMSProvider).send({ organizationId: p.organizationId, to: "+14165550000", from: pn, body: "hi", statusCallbackUrl: `${WEBHOOK_BASE}/x` }).catch(() => undefined);
      const platformPaths = platformTouches().map((r) => r.path.replace(/CA[0-9a-z]+/, "CA"));
      expect(platformPaths).toEqual(expect.arrayContaining([`/2010-04-01/Accounts/${PLATFORM.sid}/Calls.json`, `/2010-04-01/Accounts/${PLATFORM.sid}/Messages.json`]));
      expect(seen.filter((r) => [ACCOUNT_A.sid, ACCOUNT_B.sid].some((sid) => r.path.includes(sid)))).toEqual([]);
      expect((await credentialRow(p.organizationId))).toBeNull();
    });

    it("a call dialled for another organisation's number is refused, never routed through the caller's or the platform account", async () => {
      const A = await ownTenant("fb-x", ACCOUNT_A);
      const B = await ownTenant("fb-y", ACCOUNT_B);
      seen.length = 0;
      await expect(app.get(OutboundCallProvider).startCall({ organizationId: A.organizationId, to: "+14165550000", from: B.number })).rejects.toThrow();
      expect(seen.filter((r) => r.method === "POST" && r.path.endsWith("/Calls.json"))).toEqual([]);
    });

    it("replace and disconnect only ever use the old credentials for the old number and never the platform", async () => {
      const t = await ownTenant("fb-replace", ACCOUNT_B);
      const old = accounts.get(ACCOUNT_B.sid)!;
      const untouched = fakeNumber(phone(), { voice_url: "https://keep.example.test/voice" });
      old.numbers.push(untouched);
      const snapshot = JSON.stringify(untouched);
      const next = phone();
      accounts.get(ACCOUNT_C.sid)!.numbers.push(fakeNumber(next));
      seen.length = 0;
      expect((await connect(t.tenant, ACCOUNT_C, next)).statusCode).toBe(200);
      expect(platformTouches()).toEqual([]);
      expect(JSON.stringify(untouched)).toBe(snapshot);
      const restored = old.numbers.find((n) => n.phone_number === t.number)!;
      expect(restored.voice_url).toBe("https://old.example.test/voice");
      const oldRequests = seen.filter((r) => r.path.includes(ACCOUNT_B.sid) && r.method === "POST");
      expect(oldRequests.every((r) => r.user === ACCOUNT_B.sid && r.secret === ACCOUNT_B.token)).toBe(true);
      seen.length = 0;
      expect((await call("DELETE", `${BASE}/${t.tenant}/twilio`)).statusCode).toBe(200);
      expect(platformTouches()).toEqual([]);
      expect(seen.every((r) => r.path.includes(ACCOUNT_C.sid) && r.secret === ACCOUNT_C.token)).toBe(true);
    });
  });

  // ============================================================================================ PUT /twilio
  describe("PUT /twilio", () => {
    it("OWNTW-BUG-3: an unexpected 200 response (HTML, empty object, error object) is refused with a controlled 4xx/503 code, not a 500, and saves nothing", async () => {
      const problems: string[] = [];
      for (const mode of ["html", "empty", "errorObject"] as const) {
        const n = phone();
        accounts.get(ACCOUNT_D.sid)!.numbers.push(fakeNumber(n));
        accounts.get(ACCOUNT_D.sid)!.mode = mode;
        const t = await provision(`shape-${mode}`);
        const response = await connect(t.tenant, ACCOUNT_D, n);
        accounts.get(ACCOUNT_D.sid)!.mode = "ok";
        const saved = (await credentialRow(t.organizationId)) !== null || (await prisma.phoneNumber.count({ where: { organizationId: t.organizationId, phoneNumber: n } })) > 0;
        if (response.statusCode === 500 || !response.json().code) problems.push(`${mode}: status ${response.statusCode} ${response.body.slice(0, 100)}`);
        if (saved) problems.push(`${mode}: something was saved`);
      }
      expect(problems).toEqual([]);
    });

    it("OWNTW-BUG-4: a Twilio request that never answers does not hold the tenant lock and the request forever (a timeout answers 503)", async () => {
      const n = phone();
      accounts.get(ACCOUNT_D.sid)!.numbers.push(fakeNumber(n));
      accounts.get(ACCOUNT_D.sid)!.mode = "hang";
      const t = await provision("hang");
      const outcome = await Promise.race([
        connect(t.tenant, ACCOUNT_D, n).then((r) => `status ${r.statusCode}`),
        new Promise<string>((resolve) => setTimeout(() => resolve("no answer after 12 seconds"), 12_000)),
      ]);
      accounts.get(ACCOUNT_D.sid)!.mode = "ok";
      hangers.splice(0).forEach((release) => release());
      expect(outcome).toBe("status 503");
    }, 40_000);

    it("a foreign next-page address, a number that is a substring of another, a SIP trunk number and a non-voice number fail closed with their own codes", async () => {
      const t = await provision("refusals");
      const target = phone();
      const longer = `${target}9`;
      const account = accounts.get(ACCOUNT_D.sid)!;
      account.numbers = [fakeNumber(longer), fakeNumber(`+9${target.slice(1)}`)];
      const sub = await connect(t.tenant, ACCOUNT_D, target);
      expect(sub.json()).toMatchObject({ code: "PHONE_NUMBER_NOT_ON_ACCOUNT" });
      account.numbers = [fakeNumber(target, { trunk_sid: "TK00000000000000000000000000000000" })];
      expect((await connect(t.tenant, ACCOUNT_D, target)).json()).toMatchObject({ code: "PHONE_NUMBER_NOT_VOICE_CAPABLE" });
      account.numbers = [fakeNumber(target, { capabilities: { voice: false, sms: true, mms: false } })];
      expect((await connect(t.tenant, ACCOUNT_D, target)).json()).toMatchObject({ code: "PHONE_NUMBER_NOT_VOICE_CAPABLE" });
      account.mode = "badNext";
      const badNext = await connect(t.tenant, ACCOUNT_D, target);
      account.mode = "ok";
      expect(badNext.statusCode).toBe(503);
      expect(seen.filter((r) => r.path.includes(PLATFORM.sid) || r.user === PLATFORM.sid)).toEqual([]);
      expect(await credentialRow(t.organizationId)).toBeNull();
      expect(await prisma.phoneNumber.count({ where: { organizationId: t.organizationId } })).toBe(0);
      account.numbers = [];
    });

    it("a number used by another organisation is refused, including a soft-deleted detached row, and the other organisation is unchanged", async () => {
      const owner = await ownTenant("owned", ACCOUNT_A);
      const rowBefore = JSON.stringify(await prisma.phoneNumber.findUnique({ where: { phoneNumber: owner.number } }));
      const thief = await provision("thief");
      accounts.get(ACCOUNT_B.sid)!.numbers.push(fakeNumber(owner.number));
      seen.length = 0;
      expect((await connect(thief.tenant, ACCOUNT_B, owner.number)).json()).toMatchObject({ code: "PHONE_NUMBER_UNAVAILABLE" });
      expect(JSON.stringify(await prisma.phoneNumber.findUnique({ where: { phoneNumber: owner.number } }))).toBe(rowBefore);
      expect(seen.filter((r) => r.method === "POST")).toEqual([]); // nothing was changed on any Twilio account
      // soft-deleted and detached
      await call("DELETE", `${BASE}/${owner.tenant}/twilio`);
      expect((await connect(thief.tenant, ACCOUNT_B, owner.number)).statusCode).toBeGreaterThanOrEqual(400);
      expect((await prisma.phoneNumber.findUnique({ where: { phoneNumber: owner.number } }))!.organizationId).toBe(owner.organizationId);
      expect(await credentialRow(thief.organizationId)).toBeNull();
    });

    it("two tenants racing for the same number through the same account: exactly one wins and the loser changes nothing on Twilio", async () => {
      const n = phone();
      accounts.get(ACCOUNT_C.sid)!.numbers.push(fakeNumber(n));
      const [one, two] = await Promise.all([provision("race1"), provision("race2")]);
      seen.length = 0;
      const [r1, r2] = await Promise.all([connect(one.tenant, ACCOUNT_C, n), connect(two.tenant, ACCOUNT_C, n)]);
      expect([r1.statusCode, r2.statusCode].sort()).toEqual([200, 409]);
      expect(await prisma.phoneNumber.count({ where: { phoneNumber: n } })).toBe(1);
      expect(seen.filter((r) => r.method === "POST" && r.path.includes("/IncomingPhoneNumbers/")).length).toBe(1);
      expect(await prisma.organizationTwilioCredential.count({ where: { organizationId: { in: [one.organizationId, two.organizationId] } } })).toBe(1);
    });

    it("concurrent PUTs for one tenant with two different numbers leave exactly one active number and a consistent credential", async () => {
      const [n1, n2] = [phone(), phone()];
      accounts.get(ACCOUNT_C.sid)!.numbers.push(fakeNumber(n1), fakeNumber(n2));
      const t = await provision("concurrent");
      const results = await Promise.all([connect(t.tenant, ACCOUNT_C, n1), connect(t.tenant, ACCOUNT_C, n2)]);
      expect(results.map((r) => r.statusCode)).toEqual([200, 200]);
      const active = await prisma.phoneNumber.findMany({ where: { organizationId: t.organizationId, deletedAt: null } });
      expect(active).toHaveLength(1);
      expect(active[0].twilioAccountSid).toBe(ACCOUNT_C.sid);
      const readiness = (await call("GET", `${BASE}/${t.tenant}`)).json();
      expect(readiness.canPlaceCalls).toBe(true);
      // the number that is no longer used has its old webhooks back
      const retired = [n1, n2].find((n) => n !== active[0].phoneNumber)!;
      expect(accounts.get(ACCOUNT_C.sid)!.numbers.find((x) => x.phone_number === retired)!.voice_url).toBe("https://old.example.test/voice");
    });

    it("the previous webhook configuration, including a Voice Application SID, is restored exactly on disconnect", async () => {
      const n = phone();
      const original = fakeNumber(n, { voice_url: "", voice_method: "POST", voice_application_sid: `AP${hex("1")}`, status_callback: "https://old.example.test/status", status_callback_method: "GET" });
      accounts.get(ACCOUNT_D.sid)!.numbers = [original];
      const snapshot = { ...original };
      const t = await provision("restore");
      expect((await connect(t.tenant, ACCOUNT_D, n)).statusCode).toBe(200);
      expect(original.voice_url).toContain("/webhooks/twilio/voice");
      // reconnecting the same account and number keeps the ORIGINAL configuration as the one to restore
      expect((await connect(t.tenant, ACCOUNT_D, n)).statusCode).toBe(200);
      const disconnect = await call("DELETE", `${BASE}/${t.tenant}/twilio`);
      expect(disconnect.json()).toMatchObject({ disconnected: true, webhooksRestored: true });
      expect({ voice_url: original.voice_url, voice_method: original.voice_method, voice_application_sid: original.voice_application_sid, status_callback: original.status_callback, status_callback_method: original.status_callback_method })
        .toEqual({ voice_url: snapshot.voice_url, voice_method: snapshot.voice_method, voice_application_sid: snapshot.voice_application_sid, status_callback: snapshot.status_callback, status_callback_method: snapshot.status_callback_method });
      accounts.get(ACCOUNT_D.sid)!.numbers = [];
    });

    it("the token is never returned, logged, audited or stored in clear; SIDs are masked everywhere they are shown", async () => {
      const t = await ownTenant("secrets", ACCOUNT_A);
      const bad = await connect(t.tenant, { sid: ACCOUNT_A.sid, token: "wrongTokenwrongTokenwrong99" }, t.number);
      expect(bad.statusCode).toBeGreaterThanOrEqual(400);
      const readiness = await call("GET", `${BASE}/${t.tenant}`);
      const every = [
        bad.body,
        readiness.body,
        JSON.stringify(await prisma.auditEvent.findMany({ where: { organizationId: t.organizationId } })),
        JSON.stringify(await credentialRow(t.organizationId)),
        logged.join(""),
      ].join("\n");
      for (const token of [...ALL_TOKENS, "wrongTokenwrongTokenwrong99"]) expect(every).not.toContain(token);
      const shown = [readiness.body, JSON.stringify(await prisma.auditEvent.findMany({ where: { organizationId: t.organizationId, action: "provisioning.twilio_connected" } }))].join("\n");
      expect(shown).not.toContain(ACCOUNT_A.sid);
      expect(shown).toContain(`AC...${ACCOUNT_A.sid.slice(-4)}`);
    });
  });

  // ============================================================================================ DELETE /twilio
  describe("DELETE /twilio", () => {
    it("every state: outage changes nothing, revoked credentials and a released number still disconnect, a repeat and a never-connected tenant are harmless", async () => {
      const outage = await ownTenant("del-outage", ACCOUNT_B);
      accounts.get(ACCOUNT_B.sid)!.mode = "outage";
      const failed = await call("DELETE", `${BASE}/${outage.tenant}/twilio`);
      expect(failed.statusCode).toBe(503);
      expect(failed.json()).toMatchObject({ code: "TELEPHONY_UNAVAILABLE" });
      expect(await credentialRow(outage.organizationId)).not.toBeNull();
      expect(await prisma.phoneNumber.count({ where: { organizationId: outage.organizationId, deletedAt: null } })).toBe(1);
      accounts.get(ACCOUNT_B.sid)!.mode = "ok";
      expect((await call("DELETE", `${BASE}/${outage.tenant}/twilio`)).json()).toMatchObject({ disconnected: true, webhooksRestored: true });
      expect((await call("DELETE", `${BASE}/${outage.tenant}/twilio`)).json()).toMatchObject({ disconnected: false });

      const revoked = await ownTenant("del-revoked", ACCOUNT_C);
      accounts.get(ACCOUNT_C.sid)!.token = "RevokedTokenRevokedToken0000";
      const afterRevoke = await call("DELETE", `${BASE}/${revoked.tenant}/twilio`);
      accounts.get(ACCOUNT_C.sid)!.token = ACCOUNT_C.token;
      expect(afterRevoke.json()).toMatchObject({ disconnected: true, webhooksRestored: false });
      expect(await credentialRow(revoked.organizationId)).toBeNull();

      const released = await ownTenant("del-released", ACCOUNT_D);
      accounts.get(ACCOUNT_D.sid)!.numbers = [];
      expect((await call("DELETE", `${BASE}/${released.tenant}/twilio`)).json()).toMatchObject({ disconnected: true, webhooksRestored: false });
      expect(await prisma.phoneNumber.count({ where: { organizationId: released.organizationId, deletedAt: null } })).toBe(0);

      const never = await provision("del-never");
      expect((await call("DELETE", `${BASE}/${never.tenant}/twilio`)).json()).toMatchObject({ disconnected: false });
      expect((await call("DELETE", `${BASE}/no-such-tenant-${suffix}/twilio`)).statusCode).toBe(404);
    });

    it("OWNTW-BUG-5: after a business disconnects, the pool number it had before is free again for another tenant", async () => {
      const pool = phone();
      accounts.get(PLATFORM.sid)!.numbers = [fakeNumber(pool)];
      process.env.CRM_PROVISIONING_NUMBER_ALLOWLIST = pool;
      try {
        const first = await provision("pool-1");
        expect((await call("PUT", `${BASE}/${first.tenant}/phone-number`, {})).statusCode).toBe(200);
        const own = phone();
        accounts.get(ACCOUNT_A.sid)!.numbers.push(fakeNumber(own));
        expect((await connect(first.tenant, ACCOUNT_A, own)).statusCode).toBe(200); // the pool number is detached from this business
        const second = await provision("pool-2");
        const response = await call("PUT", `${BASE}/${second.tenant}/phone-number`, {});
        expect([response.statusCode, response.json().code ?? null]).toEqual([200, null]);
      } finally {
        delete process.env.CRM_PROVISIONING_NUMBER_ALLOWLIST;
        accounts.get(PLATFORM.sid)!.numbers = [];
      }
    });
  });

  // ============================================================================================ account problem
  describe("TWILIO_ACCOUNT_PROBLEM", () => {
    const failingCall = async (failure: { status: number; code: number; message: string }) => {
      const t = await ownTenant("prob", ACCOUNT_A);
      accounts.get(ACCOUNT_A.sid)!.callFailure = failure;
      seen.length = 0;
      const response = await crmCall(t.apiKey, t.agentId);
      accounts.get(ACCOUNT_A.sid)!.callFailure = null;
      const row = (await credentialRow(t.organizationId))!;
      return { t, response, row, requests: touchesOf(ACCOUNT_A.sid).filter((r) => r.path.endsWith("/Calls.json")).length };
    };

    it("account-level failures mark the account PROBLEM once; transient errors and a bad lead number do not", async () => {
      const accountLevel: Array<[number, number, string]> = [
        [401, 20003, "Authenticate"],
        [402, 20009, "Insufficient funds"],
        [403, 20005, "Account is not active"],
        [400, 21210, "The 'From' phone number provided is not yet verified"],
        [400, 21606, "The From phone number is not a valid, SMS-capable Twilio phone number"],
      ];
      const notAccountLevel: Array<[number, number, string]> = [
        [400, 21211, "The 'To' number is not a valid phone number"],
        [400, 21214, "'To' phone number cannot be reached"],
        [400, 21610, "Attempt to send to unsubscribed recipient"],
        [400, 21614, "'To' number is not a valid mobile number"],
        [429, 20429, "Too many requests"],
        [500, 20500, "Internal error"],
        [503, 20503, "Service unavailable"],
      ];
      for (const [status, code, message] of accountLevel) {
        const { row, response, requests } = await failingCall({ status, code, message });
        expect([`${status}/${code}`, row.status, response.statusCode, requests]).toEqual([`${status}/${code}`, "PROBLEM", 422, 1]);
        expect(response.json()).toMatchObject({ code: "TWILIO_ACCOUNT_PROBLEM" });
      }
      for (const [status, code, message] of notAccountLevel) {
        const { row, requests } = await failingCall({ status, code, message });
        expect([`${status}/${code}`, row.status, requests]).toEqual([`${status}/${code}`, "ACTIVE", 1]);
      }
    });

    it("OWNTW-BUG-6: an error that concerns only one destination (unverified trial 'To', geographic permission, blocked 'To') does not switch off calling for the whole account", async () => {
      const destinationOnly: Array<[number, number, string]> = [
        [400, 21219, "The phone number is unverified. Trial accounts may only make calls to verified numbers."],
        [400, 21608, "The number is unverified. Trial accounts may only send messages to verified numbers."],
        [400, 21215, "Account not authorized to call +5511999999999. Perhaps you need to enable some international permissions"],
        [400, 21216, "Call blocked by Twilio blacklist"],
        [403, 21408, "Permission to send an SMS has not been enabled for the region indicated by the 'To' number"],
      ];
      const wronglyBroken: string[] = [];
      for (const [status, code, message] of destinationOnly) {
        const { row } = await failingCall({ status, code, message });
        if (row.status === "PROBLEM") wronglyBroken.push(`${status}/${code}`);
      }
      expect(wronglyBroken).toEqual([]);
    });

    it("once PROBLEM, calls fail fast without contacting Twilio, readiness says so, and a PUT reconnect recovers", async () => {
      const { t, row } = await failingCall({ status: 401, code: 20003, message: "Authenticate" });
      expect(row.status).toBe("PROBLEM");
      seen.length = 0;
      const refused = await crmCall(t.apiKey, t.agentId);
      expect([refused.statusCode, refused.json().code]).toEqual([422, "TWILIO_ACCOUNT_PROBLEM"]);
      expect(seen).toEqual([]);
      const readiness = (await call("GET", `${BASE}/${t.tenant}`)).json();
      expect(readiness).toMatchObject({ usesOwnTwilio: true, twilioStatus: "PROBLEM", canPlaceCalls: false });
      expect(readiness.problems.join(" | ")).toMatch(/Twilio account has a problem/);
      expect(readiness.twilioLastError).not.toBeNull();
      expect(JSON.stringify(readiness)).not.toContain(ACCOUNT_A.sid);
      expect((await connect(t.tenant, ACCOUNT_A, t.number)).statusCode).toBe(200);
      const recovered = (await call("GET", `${BASE}/${t.tenant}`)).json();
      expect(recovered).toMatchObject({ twilioStatus: "ACTIVE", canPlaceCalls: true, twilioLastError: null });
      expect((await crmCall(t.apiKey, t.agentId)).statusCode).toBe(200);
    });

    it("readiness agrees with the call endpoint in each own-Twilio state", async () => {
      const disagreements: string[] = [];
      const states: Array<[string, (t: any) => Promise<void>]> = [
        ["ready", async () => undefined],
        ["problem", async (t) => void (await prisma.organizationTwilioCredential.update({ where: { organizationId: t.organizationId }, data: { status: "PROBLEM", lastError: "Twilio rejected the account credentials." } }))],
        ["number detached", async (t) => void (await prisma.phoneNumber.updateMany({ where: { organizationId: t.organizationId }, data: { deletedAt: new Date(), status: "INACTIVE" } }))],
        ["number on another account", async (t) => void (await prisma.phoneNumber.updateMany({ where: { organizationId: t.organizationId }, data: { twilioAccountSid: ACCOUNT_B.sid } }))],
        ["number inactive", async (t) => void (await prisma.phoneNumber.updateMany({ where: { organizationId: t.organizationId }, data: { status: "INACTIVE" } }))],
        ["crm key revoked", async (t) => void (await call("DELETE", `${BASE}/${t.tenant}/connection`))],
        ["number moved to the platform pool", async (t) => void (await prisma.phoneNumber.updateMany({ where: { organizationId: t.organizationId }, data: { twilioAccountSid: null } }))],
      ];
      for (const [label, mutate] of states) {
        const t = await ownTenant("parity", ACCOUNT_A);
        await mutate(t);
        const readiness = (await call("GET", `${BASE}/${t.tenant}`)).json();
        const placed = await crmCall(t.apiKey, t.agentId);
        const works = placed.statusCode >= 200 && placed.statusCode < 300;
        if (readiness.canPlaceCalls !== works) disagreements.push(`${label}: canPlaceCalls=${readiness.canPlaceCalls}, call answered ${placed.statusCode} ${placed.body.slice(0, 70)}`);
        if (!readiness.canPlaceCalls && readiness.problems.length === 0) disagreements.push(`${label}: not ready but no problem sentence`);
        if (readiness.canPlaceCalls && readiness.problems.length) disagreements.push(`${label}: ready but problems [${readiness.problems.join(" | ")}]`);
        await finishLiveCalls(t.organizationId);
      }
      expect(disagreements).toEqual([]);
    });
  });

  // ============================================================================================ test call
  describe("POST /test-call", () => {
    it("20 simultaneous requests place at most one live call and never exceed five an hour; the rest are refused cleanly (never 500)", async () => {
      const t = await ownTenant("tc-race", ACCOUNT_A);
      const responses = await Promise.all(Array.from({ length: 20 }, () => call("POST", `${BASE}/${t.tenant}/test-call`, { to: "+14165550123" })));
      const codes = responses.map((r) => r.statusCode);
      expect(codes.filter((c) => c === 200).length).toBeLessThanOrEqual(1);
      expect(codes.filter((c) => c >= 500)).toEqual([]);
      const rows = await prisma.outboundCall.findMany({ where: { organizationId: t.organizationId } });
      expect(rows.length).toBeLessThanOrEqual(1);
      expect(touchesOf(ACCOUNT_A.sid).filter((r) => r.path.endsWith("/Calls.json")).length).toBeLessThanOrEqual(1);
      await finishLiveCalls(t.organizationId);
      // sequentially, finished calls: five are allowed, the sixth is TEST_CALL_LIMIT, even when requested in a burst
      let ok = 0;
      for (let i = 0; i < 4; i += 1) {
        const r = await call("POST", `${BASE}/${t.tenant}/test-call`, { to: "+14165550123" });
        if (r.statusCode === 200) ok += 1;
        await finishLiveCalls(t.organizationId);
      }
      expect(ok).toBe(4);
      await Promise.all(Array.from({ length: 6 }, () => call("POST", `${BASE}/${t.tenant}/test-call`, { to: "+14165550123" }).then(() => finishLiveCalls(t.organizationId))));
      const tests = await prisma.outboundCall.count({ where: { organizationId: t.organizationId, metadata: { path: ["source"], equals: "TEST" } } });
      expect(tests).toBeLessThanOrEqual(5);
    }, 60_000);

    it("a test call is marked, uses only the business's own account, creates no CRM webhook and no sales outcome, and ignores the CRM key flow", async () => {
      const t = await ownTenant("tc-mark", ACCOUNT_B);
      seen.length = 0;
      const placed = await call("POST", `${BASE}/${t.tenant}/test-call`, { to: "+14165550123" });
      expect(placed.statusCode).toBe(200);
      expect(platformTouches()).toEqual([]);
      const row = await prisma.outboundCall.findFirstOrThrow({ where: { id: placed.json().callId } });
      expect(row.metadata).toMatchObject({ source: "TEST", testCall: true });
      expect(JSON.stringify(row.metadata)).not.toMatch(/crm/i);
      await app.inject({
        method: "POST", url: "/api/v1/webhooks/twilio/outbound-status",
        headers: { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": signFor("/api/v1/webhooks/twilio/outbound-status", { CallSid: row.providerCallSid as string, CallStatus: "completed", CallDuration: "6", AccountSid: ACCOUNT_B.sid, From: t.number, Direction: "outbound-api" }, ACCOUNT_B.token) },
        payload: new URLSearchParams({ CallSid: row.providerCallSid as string, CallStatus: "completed", CallDuration: "6", AccountSid: ACCOUNT_B.sid, From: t.number, Direction: "outbound-api" }).toString(),
      });
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(await prisma.webhookDelivery.count({ where: { organizationId: t.organizationId } })).toBe(0);
      expect(await prisma.callSummary.count({ where: { organizationId: t.organizationId } })).toBe(0);
    });

    it("refuses without own Twilio, with a PROBLEM account (no Twilio request), a bad number and an unknown tenant; usage gate is not bypassed", async () => {
      const plain = await provision("tc-plain");
      expect((await call("POST", `${BASE}/${plain.tenant}/test-call`, { to: "+14165550123" })).json()).toMatchObject({ code: "TWILIO_NOT_CONNECTED" });
      const t = await ownTenant("tc-refuse", ACCOUNT_C);
      for (const to of ["abc", "+0123", "4165550123", "+1416555012312345678"]) expect([to, (await call("POST", `${BASE}/${t.tenant}/test-call`, { to })).statusCode]).toEqual([to, 400]);
      expect((await call("POST", `${BASE}/${t.tenant}/test-call`, { to: "+14165550123", extra: 1 })).statusCode).toBe(400);
      await prisma.organization.update({ where: { id: t.organizationId }, data: { trialStatus: "EXPIRED", trialEndsAt: new Date(Date.now() - 86_400_000) } });
      await (await import("../billing/feature-gate.service")).FeatureGateService.prototype.invalidate.call(app.get((await import("../billing/feature-gate.service")).FeatureGateService), t.organizationId);
      seen.length = 0;
      const blocked = await call("POST", `${BASE}/${t.tenant}/test-call`, { to: "+14165550123" });
      expect([blocked.statusCode, blocked.json().code]).toEqual([402, "USAGE_LIMIT"]);
      expect(seen).toEqual([]);
      await prisma.organizationTwilioCredential.update({ where: { organizationId: t.organizationId }, data: { status: "PROBLEM", lastError: "x" } });
      expect((await call("POST", `${BASE}/${t.tenant}/test-call`, { to: "+14165550123" })).json()).toMatchObject({ code: "TWILIO_ACCOUNT_PROBLEM" });
      expect(seen).toEqual([]);
      expect((await call("POST", `${BASE}/no-such-${suffix}/test-call`, { to: "+14165550123" })).statusCode).toBe(404);
    });
  });
});
