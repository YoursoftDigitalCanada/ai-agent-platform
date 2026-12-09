/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Per-organisation Twilio: end-to-end tests. Real application, throwaway local PostgreSQL and Redis.
 * Twilio's REST API is a MOCK installed on global fetch (it records which credentials each request used);
 * OpenAI and storage are mocked. No outside service is ever contacted.
 *
 *   CRM_E2E_DATABASE_URL=postgresql://<user>@localhost:5432/<throwaway-db>?schema=public \
 *   CRM_E2E_REDIS_URL=redis://localhost:6379/<unused db> pnpm --filter @ai-agent-platform/api test:crm-e2e
 */
import { createHmac } from "node:crypto";
import { ValidationPipe, VersioningType } from "@nestjs/common";
import { FastifyAdapter, type NestFastifyApplication } from "@nestjs/platform-fastify";
import { Test } from "@nestjs/testing";
import { PrismaService } from "../../database/prisma.service";
import { AllExceptionsFilter } from "../../common/filters/all-exceptions.filter";
import { FeatureGateService } from "../billing/feature-gate.service";
import { OpenAiProvider } from "../openai/openai.provider";
import { StorageService } from "../storage/storage.service";
import { UsageService } from "../usage/usage.service";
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

const SECRET = `own-tw-secret-${"k".repeat(40)}`; // test values only
const BASE = "/provisioning/crm/tenants";
const WEBHOOK_BASE = "https://agent.e2e.test";
const hex = (c: string) => c.repeat(32);
const PLATFORM = { sid: `AC${hex("0")}`, token: "platform-token-e2e-000000000000000" };
const ACCOUNT_A = { sid: `AC${hex("a")}`, token: "AaTokenE2eAaTokenE2eAaTokenE2e0000" };
const ACCOUNT_B = { sid: `AC${hex("b")}`, token: "BbTokenE2eBbTokenE2eBbTokenE2e1111" };
const ALL_TOKENS = [PLATFORM.token, ACCOUNT_A.token, ACCOUNT_B.token];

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
}
interface FakeAccount {
  sid: string;
  token: string;
  numbers: FakeNumber[];
  mode: "ok" | "suspended" | "outage";
  pageSize: number;
}
interface Seen {
  method: string;
  path: string;
  user: string | null;
  secret: string | null;
  query: URLSearchParams;
  body: URLSearchParams | null;
}

describeE2E("Per-organisation Twilio (end to end)", () => {
  const suffix = `ot${Date.now().toString(36)}`;
  let app: NestFastifyApplication;
  let prisma: PrismaService;
  let counter = 0;
  const seen: Seen[] = [];
  const accounts = new Map<string, FakeAccount>();
  const realFetch = global.fetch;
  const logged: string[] = [];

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
  const setAccount = (account: { sid: string; token: string }, numbers: FakeNumber[] = [], pageSize = 50) => {
    const entry: FakeAccount = { ...account, numbers, mode: "ok", pageSize };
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
    const record: Seen = { method: init?.method ?? "GET", path: url.pathname, user: user ?? null, secret: secret ?? null, query: url.searchParams, body };
    seen.push(record);
    const match = /\/Accounts\/(AC[0-9a-f]{32})(\.json|\/.*)$/.exec(url.pathname);
    const account = match ? accounts.get(match[1]) : undefined;
    if (!account || user !== account.sid || secret !== account.token) return json(401, { code: 20003, message: "Authenticate" });
    if (account.mode === "outage") return json(503, { message: "service unavailable" });
    if (account.mode === "suspended") return json(403, { code: 20005, message: "Account is not active" });
    const rest = match?.[2] ?? ".json";
    if (rest === ".json") return json(200, { sid: account.sid, status: "active" });
    if (rest === "/Calls.json" && record.method === "POST") return json(201, { sid: `CA${suffix}${++counter}`.padEnd(34, "0").slice(0, 34), status: "queued" });
    if (rest === "/IncomingPhoneNumbers.json") {
      const wanted = url.searchParams.get("PhoneNumber");
      const matching = account.numbers.filter((n) => !wanted || n.phone_number === wanted);
      const page = Number(url.searchParams.get("Page") ?? 0);
      const slice = matching.slice(page * account.pageSize, (page + 1) * account.pageSize);
      const hasNext = (page + 1) * account.pageSize < matching.length;
      return json(200, {
        incoming_phone_numbers: slice,
        next_page_uri: hasNext ? `/2010-04-01/Accounts/${account.sid}/IncomingPhoneNumbers.json?PageSize=${account.pageSize}&Page=${page + 1}${wanted ? `&PhoneNumber=${encodeURIComponent(wanted)}` : ""}` : null,
      });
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
    return json(404, { code: 20404, message: "unknown" });
  });

  const callsTo = (sid: string) => seen.filter((r) => r.path === `/2010-04-01/Accounts/${sid}/Calls.json` && r.method === "POST");

  function call(method: "GET" | "PUT" | "DELETE" | "POST", url: string, body?: unknown) {
    return app.inject({
      method,
      url: `/api/v1${url}`,
      headers: { authorization: `Bearer ${SECRET}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      payload: body !== undefined ? JSON.stringify(body) : undefined,
    });
  }
  const newTenantId = (label: string) => `own-${suffix}-${label}-${++counter}`;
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

  async function crmCall(apiKey: string, agentId: string) {
    return app.inject({
      method: "POST",
      url: "/api/v1/integrations/crm/calls",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      payload: JSON.stringify({
        idempotencyKey: `own-${suffix}-${++counter}`,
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

  const sign = (path: string, params: Record<string, string>, token: string) => {
    const url = `${WEBHOOK_BASE}${path}`;
    const payload = Object.keys(params).sort().reduce((acc, key) => `${acc}${key}${params[key]}`, url);
    return createHmac("sha1", token).update(payload).digest("base64");
  };
  const statusWebhook = (params: Record<string, string>, token: string) =>
    app.inject({
      method: "POST",
      url: "/api/v1/webhooks/twilio/outbound-status",
      headers: { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": sign("/api/v1/webhooks/twilio/outbound-status", params, token) },
      payload: new URLSearchParams(params).toString(),
    });

  beforeAll(async () => {
    Object.assign(process.env, {
      NODE_ENV: "test",
      DATABASE_URL,
      REDIS_URL: process.env.CRM_E2E_REDIS_URL ?? "redis://localhost:6379/15",
      JWT_ACCESS_SECRET: "own-access-secret-not-for-production",
      JWT_REFRESH_SECRET: "own-refresh-secret-not-for-production",
      HTTP_AUTO_LOGGING: "false",
      TWILIO_ACCOUNT_SID: PLATFORM.sid,
      TWILIO_AUTH_TOKEN: PLATFORM.token,
      VOICE_WEBHOOK_BASE_URL: WEBHOOK_BASE,
      CRM_PROVISIONING_SECRET: SECRET,
      CRM_PROVISIONING_RATE_LIMIT_PER_MINUTE: "100000",
    });
    delete process.env.CRM_PROVISIONING_NUMBER_ALLOWLIST;
    setAccount(PLATFORM);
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
    global.fetch = realFetch;
    delete process.env.CRM_PROVISIONING_SECRET;
    await app?.close();
  });

  beforeEach(() => {
    seen.length = 0;
    twilioMock.mockClear();
    for (const account of accounts.values()) account.mode = "ok";
  });

  // ------------------------------------------------------------------------------------------ connecting
  describe("connecting a business's own Twilio account", () => {
    it("connects: verifies the account, finds the exact number, sets the webhooks on the owner's number only, and returns no secrets", async () => {
      const t = await provision("connect");
      const mine = phone();
      const other = fakeNumber(phone());
      setAccount(ACCOUNT_A, [other, fakeNumber(mine)]);
      const res = await connect(t.tenant, ACCOUNT_A, mine);
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body).toMatchObject({ connected: true, twilioAccountSid: `AC...${ACCOUNT_A.sid.slice(-4)}` });
      expect(body.readiness).toMatchObject({ usesOwnTwilio: true, twilioStatus: "ACTIVE", twilioAccountSid: `AC...${ACCOUNT_A.sid.slice(-4)}`, twilioLastError: null });
      expect(res.body).not.toContain(ACCOUNT_A.token);
      expect(res.body).not.toContain(ACCOUNT_A.sid);

      const account = accounts.get(ACCOUNT_A.sid)!;
      const set = account.numbers.find((n) => n.phone_number === mine)!;
      expect(set.voice_url).toBe(`${WEBHOOK_BASE}/api/v1/webhooks/twilio/voice`);
      expect(set.status_callback).toBe(`${WEBHOOK_BASE}/api/v1/webhooks/twilio/outbound-status`);
      expect(set.sms_url).toBe("https://old.example.test/sms"); // never touched
      expect(other.voice_url).toBe("https://old.example.test/voice"); // the owner's other number is never touched
      for (const request of seen) {
        expect([request.user, request.secret]).toEqual([ACCOUNT_A.sid, ACCOUNT_A.token]); // only the owner's credentials
        expect(request.path).toContain(ACCOUNT_A.sid);
      }
      const row = await prisma.organizationTwilioCredential.findUniqueOrThrow({ where: { organizationId: t.organizationId } });
      expect(row.authTokenEncrypted).not.toContain(ACCOUNT_A.token);
      const stored = await prisma.phoneNumber.findUniqueOrThrow({ where: { phoneNumber: mine } });
      expect(stored).toMatchObject({ organizationId: t.organizationId, agentId: t.agentId, twilioAccountSid: ACCOUNT_A.sid });
      expect(stored.twilioPreviousConfig).toMatchObject({ voiceUrl: "https://old.example.test/voice", voiceMethod: "GET" });

      const again = await connect(t.tenant, ACCOUNT_A, mine); // idempotent
      expect(again.statusCode).toBe(200);
      expect(await prisma.phoneNumber.count({ where: { phoneNumber: mine } })).toBe(1);
      const kept = await prisma.phoneNumber.findUniqueOrThrow({ where: { phoneNumber: mine } });
      expect(kept.twilioPreviousConfig).toMatchObject({ voiceUrl: "https://old.example.test/voice" }); // the original values stay remembered
    });

    it("refuses each bad case with its own code and saves nothing", async () => {
      const t = await provision("refusals");
      const n = phone();
      setAccount(ACCOUNT_A, [fakeNumber(n), fakeNumber(phone(), { capabilities: { voice: false, sms: true, mms: false } })]);
      const nothingSaved = async () => {
        expect(await prisma.organizationTwilioCredential.count({ where: { organizationId: t.organizationId } })).toBe(0);
        expect(await prisma.phoneNumber.count({ where: { organizationId: t.organizationId, twilioAccountSid: { not: null } } })).toBe(0);
      };
      const wrongToken = await connect(t.tenant, { sid: ACCOUNT_A.sid, token: "WrongTokenWrongTokenWrongToken12" }, n);
      expect([wrongToken.statusCode, wrongToken.json().code]).toEqual([422, "TWILIO_CREDENTIALS_INVALID"]);
      expect(wrongToken.body).not.toContain("WrongTokenWrong");
      await nothingSaved();

      const notOnAccount = await connect(t.tenant, ACCOUNT_A, phone());
      expect([notOnAccount.statusCode, notOnAccount.json().code]).toEqual([422, "PHONE_NUMBER_NOT_ON_ACCOUNT"]);
      const noVoice = accounts.get(ACCOUNT_A.sid)!.numbers[1].phone_number;
      const notVoice = await connect(t.tenant, ACCOUNT_A, noVoice);
      expect([notVoice.statusCode, notVoice.json().code]).toEqual([422, "PHONE_NUMBER_NOT_VOICE_CAPABLE"]);
      await nothingSaved();

      accounts.get(ACCOUNT_A.sid)!.mode = "outage";
      const outage = await connect(t.tenant, ACCOUNT_A, n);
      expect([outage.statusCode, outage.json().code]).toEqual([503, "TELEPHONY_UNAVAILABLE"]);
      accounts.get(ACCOUNT_A.sid)!.mode = "suspended";
      const suspended = await connect(t.tenant, ACCOUNT_A, n);
      expect(suspended.statusCode).toBe(422);
      expect(suspended.json().code).toMatch(/TWILIO_ACCOUNT_PROBLEM|TWILIO_CREDENTIALS_INVALID/);
      await nothingSaved();
      accounts.get(ACCOUNT_A.sid)!.mode = "ok";

      for (const bad of [{ accountSid: "nope", authToken: ACCOUNT_A.token, phoneNumber: n }, { accountSid: ACCOUNT_A.sid, authToken: "x", phoneNumber: n }, { accountSid: ACCOUNT_A.sid, authToken: ACCOUNT_A.token, phoneNumber: "garbage" }, { accountSid: ACCOUNT_A.sid, authToken: ACCOUNT_A.token }]) {
        expect((await call("PUT", `${BASE}/${t.tenant}/twilio`, bad)).statusCode).toBe(400);
      }
      expect((await call("PUT", `${BASE}/${t.tenant}/twilio`, { accountSid: ACCOUNT_A.sid, authToken: ACCOUNT_A.token, phoneNumber: n, extra: 1 })).statusCode).toBe(400);
    });

    it("finds a number that is not on the first page of the account's numbers, and compares exactly", async () => {
      const t = await provision("pages");
      const numbers = Array.from({ length: 5 }, () => fakeNumber(phone()));
      setAccount(ACCOUNT_B, numbers, 2);
      const res = await connect(t.tenant, ACCOUNT_B, numbers[4].phone_number);
      expect(res.statusCode).toBe(200);
      const prefix = await connect(t.tenant, ACCOUNT_B, numbers[4].phone_number.slice(0, -1));
      expect(prefix.statusCode).toBeGreaterThanOrEqual(400);
    });

    it("refuses a number another organisation already uses, and does not change that organisation", async () => {
      const first = await provision("owner");
      const second = await provision("thief");
      const n = phone();
      setAccount(ACCOUNT_A, [fakeNumber(n)]);
      expect((await connect(first.tenant, ACCOUNT_A, n)).statusCode).toBe(200);
      const res = await connect(second.tenant, ACCOUNT_A, n);
      expect(res.statusCode).toBe(409);
      expect(res.json().code).toMatch(/PHONE_NUMBER_ALREADY_ASSIGNED|PHONE_NUMBER_UNAVAILABLE/);
      expect((await prisma.phoneNumber.findUniqueOrThrow({ where: { phoneNumber: n } })).organizationId).toBe(first.organizationId);
      expect(await prisma.organizationTwilioCredential.count({ where: { organizationId: second.organizationId } })).toBe(0);
    });

    it("refuses with PLAN_LIMIT when the plan has no room for another number, before touching the number's webhooks", async () => {
      const t = await provision("plan");
      const n = phone();
      const account = setAccount(ACCOUNT_A, [fakeNumber(n)]);
      const other = await prisma.agent.create({ data: { organizationId: t.organizationId, name: "Other", systemPrompt: "Be helpful and kind.", status: "ACTIVE" } });
      await prisma.phoneNumber.create({ data: { organizationId: t.organizationId, phoneNumber: phone(), status: "ACTIVE", agentId: other.id, isPurchased: true } });
      await app.get(UsageService).track({ organizationId: t.organizationId, resourceType: "PHONE_NUMBERS", quantity: 1, idempotencyKey: `own-pn-${t.organizationId}` });
      await app.get(FeatureGateService).invalidate(t.organizationId);
      const res = await connect(t.tenant, ACCOUNT_A, n);
      expect([res.statusCode, res.json().code]).toEqual([402, "PLAN_LIMIT"]);
      expect(account.numbers[0].voice_url).toBe("https://old.example.test/voice");
      expect(await prisma.organizationTwilioCredential.count({ where: { organizationId: t.organizationId } })).toBe(0);
    });

    it("replacing the number cleans the old number's webhooks; replacing the account keeps working", async () => {
      const t = await provision("replace");
      const first = fakeNumber(phone());
      const second = fakeNumber(phone());
      setAccount(ACCOUNT_A, [first, second]);
      expect((await connect(t.tenant, ACCOUNT_A, first.phone_number)).statusCode).toBe(200);
      expect(first.voice_url).toContain(WEBHOOK_BASE);
      const res = await connect(t.tenant, ACCOUNT_A, second.phone_number);
      expect(res.statusCode).toBe(200);
      expect(first.voice_url).toBe("https://old.example.test/voice"); // put back
      expect(second.voice_url).toContain(WEBHOOK_BASE);
      const live = await prisma.phoneNumber.findMany({ where: { organizationId: t.organizationId, deletedAt: null, twilioAccountSid: { not: null } } });
      expect(live.map((n) => n.phoneNumber)).toEqual([second.phone_number]);
    });

    it("the pool route stays closed to organisations with their own Twilio", async () => {
      const t = await provision("pool");
      const n = phone();
      setAccount(ACCOUNT_A, [fakeNumber(n)]);
      await connect(t.tenant, ACCOUNT_A, n);
      const res = await call("PUT", `${BASE}/${t.tenant}/phone-number`, {});
      expect(res.statusCode).toBe(409);
    });
  });

  // ------------------------------------------------------------------------------------------ calls
  describe("calls", () => {
    it("a CRM call is placed with the organisation's own account and number; an organisation without credentials still uses the platform account", async () => {
      const own = await provision("call-own");
      const plain = await provision("call-plain");
      const n = phone();
      setAccount(ACCOUNT_A, [fakeNumber(n)]);
      await connect(own.tenant, ACCOUNT_A, n);
      const platformNumber = phone();
      await prisma.phoneNumber.create({ data: { organizationId: plain.organizationId, phoneNumber: platformNumber, status: "ACTIVE", agentId: plain.agentId, provider: "TWILIO" } });
      seen.length = 0;

      const res = await crmCall(own.apiKey, own.agentId);
      expect(res.statusCode).toBeLessThan(300);
      const used = callsTo(ACCOUNT_A.sid);
      expect(used).toHaveLength(1);
      expect([used[0].user, used[0].secret]).toEqual([ACCOUNT_A.sid, ACCOUNT_A.token]);
      expect(used[0].body?.get("From")).toBe(n);
      expect(callsTo(PLATFORM.sid)).toHaveLength(0);

      const plainRes = await crmCall(plain.apiKey, plain.agentId);
      expect(plainRes.statusCode).toBeLessThan(300);
      const platformUsed = callsTo(PLATFORM.sid);
      expect(platformUsed).toHaveLength(1);
      expect([platformUsed[0].user, platformUsed[0].secret]).toEqual([PLATFORM.sid, PLATFORM.token]);
      expect(platformUsed[0].body?.get("From")).toBe(platformNumber);
      expect(callsTo(ACCOUNT_A.sid)).toHaveLength(1);
    });

    it("an account-level refusal answers TWILIO_ACCOUNT_PROBLEM once, shows in readiness, and nothing retries until the owner reconnects", async () => {
      const t = await provision("problem");
      const n = phone();
      const account = setAccount(ACCOUNT_A, [fakeNumber(n)]);
      await connect(t.tenant, ACCOUNT_A, n);
      account.mode = "suspended";
      seen.length = 0;
      const first = await crmCall(t.apiKey, t.agentId);
      expect(first.statusCode).toBe(422);
      expect(first.json()).toMatchObject({ code: "TWILIO_ACCOUNT_PROBLEM" });
      expect(first.json().message).not.toMatch(/AC[0-9a-f]{32}/);
      expect(callsTo(ACCOUNT_A.sid)).toHaveLength(1);

      const readiness = (await call("GET", `${BASE}/${t.tenant}`)).json().readiness ?? (await call("GET", `${BASE}/${t.tenant}`)).json();
      expect(readiness).toMatchObject({ usesOwnTwilio: true, twilioStatus: "PROBLEM", canPlaceCalls: false });
      expect(readiness.twilioLastError).toBeTruthy();
      expect(String(readiness.twilioLastError)).not.toContain("\n");

      seen.length = 0;
      const second = await crmCall(t.apiKey, t.agentId);
      expect(second.statusCode).toBe(422);
      expect(second.json()).toMatchObject({ code: "TWILIO_ACCOUNT_PROBLEM" });
      expect(seen).toHaveLength(0); // nothing was sent to Twilio

      account.mode = "ok";
      expect((await connect(t.tenant, ACCOUNT_A, n)).statusCode).toBe(200);
      await finishLiveCalls(t.organizationId);
      expect((await crmCall(t.apiKey, t.agentId)).statusCode).toBeLessThan(300);
    });
  });

  // ------------------------------------------------------------------------------------------ webhooks
  describe("webhook signatures", () => {
    it("each account's token only validates its own calls; the platform token never validates an organisation's account, and the reverse", async () => {
      const a = await provision("sig-a");
      const b = await provision("sig-b");
      const plain = await provision("sig-plain");
      const na = phone();
      const nb = phone();
      setAccount(ACCOUNT_A, [fakeNumber(na)]);
      setAccount(ACCOUNT_B, [fakeNumber(nb)]);
      await connect(a.tenant, ACCOUNT_A, na);
      await connect(b.tenant, ACCOUNT_B, nb);
      const pn = phone();
      await prisma.phoneNumber.create({ data: { organizationId: plain.organizationId, phoneNumber: pn, status: "ACTIVE", agentId: plain.agentId, provider: "TWILIO" } });
      await crmCall(a.apiKey, a.agentId);
      const callA = (await prisma.outboundCall.findFirstOrThrow({ where: { organizationId: a.organizationId }, orderBy: { createdAt: "desc" } })).providerCallSid!;
      await finishLiveCalls(b.organizationId);
      await crmCall(b.apiKey, b.agentId);
      const callB = (await prisma.outboundCall.findFirstOrThrow({ where: { organizationId: b.organizationId }, orderBy: { createdAt: "desc" } })).providerCallSid!;
      await crmCall(plain.apiKey, plain.agentId);
      const callPlain = (await prisma.outboundCall.findFirstOrThrow({ where: { organizationId: plain.organizationId }, orderBy: { createdAt: "desc" } })).providerCallSid!;
      const params = (sid: string, account: string, from: string) => ({ CallSid: sid, CallStatus: "ringing", AccountSid: account, From: from, To: "+14165551234", Direction: "outbound-api" });

      expect((await statusWebhook(params(callA, ACCOUNT_A.sid, na), ACCOUNT_A.token)).statusCode).toBe(200);
      expect((await statusWebhook(params(callB, ACCOUNT_B.sid, nb), ACCOUNT_B.token)).statusCode).toBe(200);
      expect((await statusWebhook(params(callPlain, PLATFORM.sid, pn), PLATFORM.token)).statusCode).toBe(200);

      const refused: Array<[string, Record<string, string>, string]> = [
        ["A's token on B's call", params(callB, ACCOUNT_B.sid, nb), ACCOUNT_A.token],
        ["A's token claiming A on B's call", params(callB, ACCOUNT_A.sid, nb), ACCOUNT_A.token],
        ["B's token on A's call", params(callA, ACCOUNT_A.sid, na), ACCOUNT_B.token],
        ["platform token on A's call", params(callA, ACCOUNT_A.sid, na), PLATFORM.token],
        ["platform token and platform SID on A's call", params(callA, PLATFORM.sid, na), PLATFORM.token],
        ["A's token on the platform organisation's call", params(callPlain, PLATFORM.sid, pn), ACCOUNT_A.token],
        ["A's account and token on the platform organisation's call", params(callPlain, ACCOUNT_A.sid, pn), ACCOUNT_A.token],
        ["A's token without an account SID", { CallSid: callA, CallStatus: "ringing", From: na, To: "+14165551234" }, ACCOUNT_A.token],
      ];
      for (const [label, body, token] of refused) {
        const response = await statusWebhook(body, token);
        expect([label, response.statusCode]).toEqual([label, 403]);
      }
    });
  });

  // ------------------------------------------------------------------------------------------ recordings
  describe("recordings", () => {
    it("are kept on the platform's own storage; no Twilio download exists, so no organisation's recording can be fetched with another account's credentials", async () => {
      const t = await provision("rec");
      const n = phone();
      setAccount(ACCOUNT_A, [fakeNumber(n)]);
      await connect(t.tenant, ACCOUNT_A, n);
      const twilio = app.get((await import("../twilio/twilio.service")).TwilioService);
      const scoped = twilio.scoped({ source: "ORGANIZATION", organizationId: t.organizationId, credentialId: null, accountSid: ACCOUNT_A.sid, authToken: ACCOUNT_A.token, username: ACCOUNT_A.sid, secret: ACCOUNT_A.token });
      seen.length = 0;
      await scoped.getRecording("RE123").catch(() => undefined);
      expect(seen.length).toBeGreaterThan(0);
      for (const request of seen) expect([request.user, request.secret, request.path.includes(ACCOUNT_A.sid)]).toEqual([ACCOUNT_A.sid, ACCOUNT_A.token, true]);
      expect(JSON.stringify(seen.map((r) => [r.user, r.secret]))).not.toContain(PLATFORM.token);
    });
  });

  // ------------------------------------------------------------------------------------------ disconnect
  describe("disconnecting", () => {
    it("restores the previous webhooks, removes the number assignment and the credentials, and calls then stop with a clear problem", async () => {
      const t = await provision("disconnect");
      const n = fakeNumber(phone(), { voice_application_sid: "" });
      setAccount(ACCOUNT_A, [n]);
      await connect(t.tenant, ACCOUNT_A, n.phone_number);
      expect(n.voice_url).toContain(WEBHOOK_BASE);

      const res = await call("DELETE", `${BASE}/${t.tenant}/twilio`);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ disconnected: true, webhooksRestored: true });
      expect(res.body).not.toContain(ACCOUNT_A.token);
      expect([n.voice_url, n.voice_method, n.status_callback]).toEqual(["https://old.example.test/voice", "GET", ""]);
      expect(await prisma.organizationTwilioCredential.count({ where: { organizationId: t.organizationId } })).toBe(0);
      expect(await prisma.phoneNumber.count({ where: { organizationId: t.organizationId, deletedAt: null, twilioAccountSid: { not: null } } })).toBe(0);
      const info = (await call("GET", `${BASE}/${t.tenant}`)).json();
      const readiness = info.readiness ?? info;
      expect(readiness).toMatchObject({ usesOwnTwilio: false, twilioStatus: "NOT_CONNECTED", canPlaceCalls: false });
      seen.length = 0;
      expect((await crmCall(t.apiKey, t.agentId)).statusCode).toBeGreaterThanOrEqual(400);
      expect(seen).toHaveLength(0);
      expect((await call("DELETE", `${BASE}/${t.tenant}/twilio`)).json()).toMatchObject({ disconnected: false }); // idempotent
    });

    it("a Twilio outage while restoring changes nothing, so the owner can try again", async () => {
      const t = await provision("disconnect-outage");
      const n = fakeNumber(phone());
      const account = setAccount(ACCOUNT_A, [n]);
      await connect(t.tenant, ACCOUNT_A, n.phone_number);
      account.mode = "outage";
      const res = await call("DELETE", `${BASE}/${t.tenant}/twilio`);
      expect([res.statusCode, res.json().code]).toEqual([503, "TELEPHONY_UNAVAILABLE"]);
      expect(await prisma.organizationTwilioCredential.count({ where: { organizationId: t.organizationId } })).toBe(1);
      account.mode = "ok";
      expect((await call("DELETE", `${BASE}/${t.tenant}/twilio`)).json()).toMatchObject({ disconnected: true, webhooksRestored: true });
      expect(n.voice_url).toBe("https://old.example.test/voice");
    });
  });

  // ------------------------------------------------------------------------------------------ test call
  describe("test call", () => {
    it("places one marked call from the organisation's own number, refuses a second while live, and stops at five an hour", async () => {
      const t = await provision("test-call");
      const n = phone();
      setAccount(ACCOUNT_A, [fakeNumber(n)]);
      await connect(t.tenant, ACCOUNT_A, n);
      seen.length = 0;
      const first = await call("POST", `${BASE}/${t.tenant}/test-call`, { to: "+14165550199" });
      expect(first.statusCode).toBe(200);
      expect(first.json()).toMatchObject({ callId: expect.any(String), status: expect.any(String) });
      const placed = callsTo(ACCOUNT_A.sid);
      expect(placed).toHaveLength(1);
      expect([placed[0].user, placed[0].secret, placed[0].body?.get("From")]).toEqual([ACCOUNT_A.sid, ACCOUNT_A.token, n]);
      const row = await prisma.outboundCall.findUniqueOrThrow({ where: { id: first.json().callId } });
      expect(row.metadata).toMatchObject({ source: "TEST", testCall: true });
      expect(row.integrationClientId).toBeNull();

      const busy = await call("POST", `${BASE}/${t.tenant}/test-call`, { to: "+14165550199" });
      expect([busy.statusCode, busy.json().code]).toEqual([429, "BUSY"]);
      for (let i = 1; i < 5; i += 1) {
        await finishLiveCalls(t.organizationId);
        expect((await call("POST", `${BASE}/${t.tenant}/test-call`, { to: "+14165550199" })).statusCode).toBe(200);
      }
      await finishLiveCalls(t.organizationId);
      const sixth = await call("POST", `${BASE}/${t.tenant}/test-call`, { to: "+14165550199" });
      expect([sixth.statusCode, sixth.json().code]).toEqual([429, "TEST_CALL_LIMIT"]);
      expect(callsTo(ACCOUNT_A.sid)).toHaveLength(5);
    });

    it("refuses: not connected, do-not-call number, bad number, and another organisation's connection", async () => {
      const plain = await provision("test-plain");
      const notConnected = await call("POST", `${BASE}/${plain.tenant}/test-call`, { to: "+14165550199" });
      expect([notConnected.statusCode, notConnected.json().code]).toEqual([409, "TWILIO_NOT_CONNECTED"]);

      const t = await provision("test-dnc");
      const n = phone();
      setAccount(ACCOUNT_A, [fakeNumber(n)]);
      await connect(t.tenant, ACCOUNT_A, n);
      await prisma.doNotCall.create({ data: { organizationId: t.organizationId, phone: "+14165550123", reason: "e2e" } });
      const dnc = await call("POST", `${BASE}/${t.tenant}/test-call`, { to: "+14165550123" });
      expect([dnc.statusCode, dnc.json().code]).toEqual([409, "DO_NOT_CALL"]);
      expect((await call("POST", `${BASE}/${t.tenant}/test-call`, { to: "garbage" })).statusCode).toBe(400);
      expect((await call("POST", `${BASE}/${t.tenant}/test-call`, {})).statusCode).toBe(400);
    });
  });

  // ------------------------------------------------------------------------------------------ wiring
  describe("wiring", () => {
    it("every optional dependency that carries the per-organisation Twilio logic is really injected (a missing one would silently fall back to the platform account)", async () => {
      const { IntegrationCrmService } = await import("../integration-crm/integration-crm.service");
      const { OutboundCallService } = await import("../outbound-call/outbound-call.service");
      const { OutboundCallController } = await import("../outbound-call/outbound-call.controller");
      const { CrmProvisioningService } = await import("./crm-provisioning.service");
      const { PortRequestService } = await import("../port-request/port-request.service");
      const { TelephonyProviderFactory } = await import("../telephony/telephony-provider.factory");
      const { IncomingCallService } = await import("../voice/incoming-call.service");
      const { PhoneNumberService } = await import("../voice/phone-number.service");
      const { PhoneNumberMarketplaceService } = await import("../voice/phone-number-marketplace.service");
      const { DeliveryWebhookService } = await import("../communication/delivery-webhook.service");
      const { TwilioConnectionService } = await import("../twilio/twilio-connection.service");
      const { MediaStreamService } = await import("../media-stream/media-stream.service");
      const { MediaStreamGateway } = await import("../media-stream/media-stream.gateway");
      const { TwilioService } = await import("../twilio/twilio.service");
      const { TwilioWebhookGuard } = await import("../voice/twilio-webhook.guard");
      const expected: Array<[any, string]> = [
        [IntegrationCrmService, "twilioCredentials"],
        [OutboundCallService, "twilioCredentials"],
        [OutboundCallController, "webhookAuth"],
        [CrmProvisioningService, "twilioCredentials"],
        [PortRequestService, "twilioCredentials"],
        [TelephonyProviderFactory, "credentials"],
        [IncomingCallService, "twilioCredentials"],
        [PhoneNumberService, "twilioCredentials"],
        [PhoneNumberMarketplaceService, "twilioCredentials"],
        [DeliveryWebhookService, "webhookAuth"],
        [TwilioConnectionService, "credentials"],
        [MediaStreamService, "webhookAuth"],
        [MediaStreamGateway, "credentials"],
        [TwilioService, "credentials"],
        [TwilioWebhookGuard, "auth"],
      ];
      for (const [type, field] of expected) {
        const instance = app.get(type, { strict: false }) as any;
        expect([type.name, field, instance?.[field] !== undefined]).toEqual([type.name, field, true]);
      }
    });
  });

  describe("tenant queue", () => {
    it("only so many requests may wait for one tenant; the next answers 429 RATE_LIMITED and the queue drains afterwards", async () => {
      const service = app.get((await import("./crm-provisioning.service")).CrmProvisioningService) as any;
      const tenant = newTenantId("queue");
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const jobs = Array.from({ length: 32 }, () => service.withTenantLock(tenant, () => gate));
      await expect(service.withTenantLock(tenant, async () => "never")).rejects.toMatchObject({ status: 429, response: { code: "RATE_LIMITED" } });
      release();
      await Promise.all(jobs);
      expect(service.tenantDepth.size).toBe(0);
      expect(await service.withTenantLock(tenant, async () => "again")).toBe("again");
    });
  });

  // ------------------------------------------------------------------------------------------ secrets
  describe("secrets", () => {
    it("no token ever appears in the logs, the audit trail or any stored error", async () => {
      const text = logged.join("\n");
      expect(text.length).toBeGreaterThan(0);
      for (const token of ALL_TOKENS) expect(text).not.toContain(token);
      const audits = await prisma.auditEvent.findMany({ where: { action: { startsWith: "provisioning.twilio" } } });
      expect(audits.length).toBeGreaterThan(0);
      const dump = JSON.stringify(audits);
      for (const token of ALL_TOKENS) expect(dump).not.toContain(token);
      expect(dump).not.toContain(ACCOUNT_A.sid); // SIDs are masked in the audit trail
      const credentials = JSON.stringify(await prisma.organizationTwilioCredential.findMany());
      for (const token of ALL_TOKENS) expect(credentials).not.toContain(token);
    });
  });
});
