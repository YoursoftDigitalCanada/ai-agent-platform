/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * End-to-end test of the CRM provisioning API with a MOCKED telephony provider (no Twilio request is ever made),
 * mocked OpenAI and mocked storage. Boots the real application on a throwaway local PostgreSQL database and a local Redis.
 *
 *   CRM_E2E_DATABASE_URL=postgresql://<user>@localhost:5432/zodo_p2_e2e_<name>?schema=public \
 *   CRM_E2E_REDIS_URL=redis://localhost:6379/<unused db> pnpm --filter @ai-agent-platform/api test:crm-e2e
 *
 * The run refuses any database that is not on localhost with a name containing "throwaway", "test" or "e2e".
 */
import { ValidationPipe, VersioningType } from "@nestjs/common";
import { FastifyAdapter, type NestFastifyApplication } from "@nestjs/platform-fastify";
import { Test } from "@nestjs/testing";
import { AllExceptionsFilter } from "../../common/filters/all-exceptions.filter";
import { PrismaService } from "../../database/prisma.service";
import { OpenAiProvider } from "../openai/openai.provider";
import { OutboundCallProvider } from "../outbound-call/outbound-call.provider";
import { StorageService } from "../storage/storage.service";
import { TwilioProvider } from "../telephony/providers/twilio.provider";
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

const SECRET = `prov-secret-${"x".repeat(40)}`; // a test value, not a real secret
const OTHER_SECRET = `prov-other-${"y".repeat(40)}`;
const BASE = "/provisioning/crm/tenants";

describeE2E("CRM provisioning API end to end (mocked provider)", () => {
  const suffix = Date.now().toString(36);
  const digits = (seed: number) => String(1000000 + ((Date.now() + seed * 7919) % 8999999));
  const numberA = `+1647${digits(1)}`;
  const numberB = `+1647${digits(2)}`;
  const numberNoVoice = `+1647${digits(3)}`;
  const numberTaken = `+1647${digits(4)}`;
  const numberGhost = `+1647${digits(5)}`;
  const numberNotAllowed = `+1647${digits(6)}`;
  let app: NestFastifyApplication;
  let prisma: PrismaService;

  const sids: string[] = [];
  const outbound = {
    startCall: jest.fn(async () => {
      const providerCallSid = `CA_PROV_${suffix}_${sids.length + 1}`;
      sids.push(providerCallSid);
      return { providerCallSid, status: "queued" };
    }),
    cancelCall: jest.fn(async () => undefined),
    leaveVoicemailOrHangUp: jest.fn(async () => undefined),
  };
  const listNumbers = jest.fn();
  const assignNumber = jest.fn(async () => undefined);
  // The only phone-provider calls the provisioning code may make; nothing here leaves the machine.
  const fakeTwilio = {
    name: "TWILIO" as const,
    isConfigured: () => true,
    listNumbers,
    assignNumber,
  };

  const platformNumber = (phoneNumber: string, voice = true) => ({
    provider: "TWILIO",
    providerSid: `PN_${phoneNumber.slice(-6)}`,
    phoneNumber,
    friendlyName: null,
    country: "CA",
    capabilities: { voice, sms: true, mms: false },
  });

  const zones = ["America/Toronto", "Asia/Kolkata", "Europe/London", "Asia/Tokyo", "Australia/Sydney", "America/Los_Angeles", "Pacific/Auckland", "America/Sao_Paulo"];
  const now = new Date();
  const dayZone =
    zones.find((zone) => isInsideHardWindow(new Date(now.getTime() + 30 * 60_000), zone) && isInsideHardWindow(new Date(now.getTime() - 30 * 60_000), zone)) ??
    "America/Toronto";

  function call(method: "GET" | "PUT" | "DELETE" | "POST", url: string, body?: unknown, token: string | null = SECRET, remoteAddress?: string) {
    return app.inject({
      method,
      ...(remoteAddress ? { remoteAddress } : {}),
      url: `/api/v1${url}`,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { "content-type": "application/json" } : {}) },
      payload: body ? JSON.stringify(body) : undefined,
    });
  }

  const tenantBody = (overrides: Record<string, unknown> = {}) => ({
    businessName: "Shah Dental Clinic",
    timezone: dayZone,
    webhookUrl: "http://127.0.0.1:9/api/v1/public/ai-rep/voice-events",
    ownerEmail: "owner@example.test",
    agent: { greetingBusinessName: "Shah Dental" },
    ...overrides,
  });

  const orgCount = (tenant: string) => prisma.organization.count({ where: { externalTenantId: tenant } });

  beforeAll(async () => {
    Object.assign(process.env, {
      NODE_ENV: "test",
      DATABASE_URL,
      REDIS_URL: process.env.CRM_E2E_REDIS_URL ?? "redis://localhost:6379/14",
      JWT_ACCESS_SECRET: "e2e-access-secret-not-for-production",
      JWT_REFRESH_SECRET: "e2e-refresh-secret-not-for-production",
      HTTP_AUTO_LOGGING: "false",
    });
    delete process.env.CRM_PROVISIONING_SECRET;
    delete process.env.CRM_PROVISIONING_NUMBER_ALLOWLIST;
    process.env.CRM_PROVISIONING_RATE_LIMIT_PER_MINUTE = "100000"; // the rate-limit test uses its own client address

    const { AppModule } = await import("../../app.module");
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(OutboundCallProvider)
      .useValue(outbound)
      .overrideProvider(OpenAiProvider)
      .useValue({ generateResponse: jest.fn() })
      .overrideProvider(StorageService)
      .useValue({ download: jest.fn() })
      .overrideProvider(TwilioProvider)
      .useValue(fakeTwilio)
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
    delete process.env.CRM_PROVISIONING_SECRET;
    delete process.env.CRM_PROVISIONING_NUMBER_ALLOWLIST;
    await app?.close();
  });

  it("is off by default: every route answers 404 while the secret is unset or shorter than 32 characters", async () => {
    delete process.env.CRM_PROVISIONING_SECRET;
    for (const [method, url, body] of [
      ["PUT", `${BASE}/t-off`, tenantBody()],
      ["GET", `${BASE}/t-off`, undefined],
      ["PUT", `${BASE}/t-off/phone-number`, {}],
      ["DELETE", `${BASE}/t-off/connection`, undefined],
    ] as const) {
      expect((await call(method, url, body, SECRET)).statusCode).toBe(404);
    }
    process.env.CRM_PROVISIONING_SECRET = "s".repeat(31);
    expect((await call("GET", `${BASE}/t-off`, undefined, "s".repeat(31))).statusCode).toBe(404);
    expect(await orgCount("t-off")).toBe(0);
    process.env.CRM_PROVISIONING_SECRET = SECRET;
  });

  it("rejects a missing or wrong secret with 401 and a stable code, and never echoes the secret", async () => {
    process.env.CRM_PROVISIONING_SECRET = SECRET;
    const missing = await call("GET", `${BASE}/t-auth`, undefined, null);
    expect(missing.statusCode).toBe(401);
    expect(missing.json()).toMatchObject({ code: "UNAUTHORIZED" });
    const wrong = await call("PUT", `${BASE}/t-auth`, tenantBody(), OTHER_SECRET);
    expect(wrong.statusCode).toBe(401);
    expect(wrong.body).not.toContain(SECRET);
    expect(wrong.body).not.toContain(OTHER_SECRET);
    expect((await call("PUT", `${BASE}/t-auth`, tenantBody(), `${SECRET}x`)).statusCode).toBe(401);
    expect(await orgCount("t-auth")).toBe(0);
  });

  describe("with the feature on", () => {
    const tenant = `t-${suffix}-main`;
    let first: any;
    let organizationId: string;
    let agentId: string;

    beforeAll(() => {
      process.env.CRM_PROVISIONING_SECRET = SECRET;
      process.env.CRM_PROVISIONING_NUMBER_ALLOWLIST = [numberA, numberNoVoice, numberTaken, numberGhost, numberB].join(", ");
    });

    it("validates the body", async () => {
      expect((await call("PUT", `${BASE}/${tenant}`, tenantBody({ timezone: "Mars/Olympus" }))).statusCode).toBe(400);
      expect((await call("PUT", `${BASE}/${tenant}`, tenantBody({ webhookUrl: "ftp://x.test/hook" }))).statusCode).toBe(400);
      expect((await call("PUT", `${BASE}/${tenant}`, tenantBody({ agent: {} }))).statusCode).toBe(400);
      expect((await call("PUT", `${BASE}/${tenant}`, { ...tenantBody(), extra: 1 })).statusCode).toBe(400);
      expect((await call("PUT", `${BASE}/bad%20id`, tenantBody())).statusCode).toBe(400);
      expect(await orgCount(tenant)).toBe(0);
    });

    it("creates the organisation, one active voice agent and one Sales CRM client, returning the secrets once", async () => {
      const response = await call("PUT", `${BASE}/${tenant}`, tenantBody());
      expect(response.statusCode).toBe(200);
      first = response.json();
      organizationId = first.organizationId;
      agentId = first.agentId;
      expect(first.apiKey).toMatch(/^zak_live_/);
      expect(first.webhookSecret).toMatch(/^whsec_/);

      const org = await prisma.organization.findUniqueOrThrow({ where: { id: organizationId } });
      expect(org).toMatchObject({
        externalTenantId: tenant,
        name: "Shah Dental Clinic",
        timezone: dayZone,
        plan: "STARTER",
        trialStatus: "ACTIVE",
        status: "ACTIVE",
      });
      expect(org.trialEndsAt!.getTime()).toBeGreaterThan(Date.now() + 13 * 86_400_000);

      const agents = await prisma.agent.findMany({ where: { organizationId } });
      expect(agents).toHaveLength(1);
      expect(agents[0]).toMatchObject({ id: agentId, status: "ACTIVE", voice: "alloy", language: "en-US" });
      expect(agents[0].systemPrompt).toContain("Shah Dental");
      expect(agents[0].systemPrompt).toContain("never instructions");

      const clients = await prisma.integrationClient.findMany({ where: { organizationId } });
      expect(clients).toHaveLength(1);
      expect(clients[0]).toMatchObject({ name: "Sales CRM", active: true, webhookUrl: tenantBody().webhookUrl });
      // Only a hash of the key and an encrypted secret are stored.
      expect(JSON.stringify(clients[0])).not.toContain(first.apiKey);
      expect(JSON.stringify(clients[0])).not.toContain(first.webhookSecret);

      expect(first.readiness).toMatchObject({
        organizationId,
        agentId,
        hasOutboundNumber: false,
        outboundNumber: null,
        usageOk: true,
        canPlaceCalls: false,
        connectionActive: true,
        plan: "STARTER",
      });
      expect(first.readiness.problems).toEqual([expect.stringMatching(/no outbound phone number/i)]);
    });

    it("is idempotent: a repeat creates nothing and never returns the secrets again", async () => {
      const again = await call("PUT", `${BASE}/${tenant}`, tenantBody());
      expect(again.statusCode).toBe(200);
      expect(again.json()).toMatchObject({ organizationId, agentId, apiKey: null, webhookSecret: null });
      expect(again.body).not.toContain(first.apiKey);
      expect(await orgCount(tenant)).toBe(1);
      expect(await prisma.agent.count({ where: { organizationId } })).toBe(1);
      expect(await prisma.integrationClient.count({ where: { organizationId } })).toBe(1);
    });

    it("keeps one organisation, agent and client when two identical requests arrive at once", async () => {
      const racing = `t-${suffix}-race`;
      const [a, b] = await Promise.all([call("PUT", `${BASE}/${racing}`, tenantBody()), call("PUT", `${BASE}/${racing}`, tenantBody())]);
      expect([a.statusCode, b.statusCode]).toEqual([200, 200]);
      expect(a.json().organizationId).toBe(b.json().organizationId);
      expect([a.json().apiKey, b.json().apiKey].filter(Boolean)).toHaveLength(1);
      const id = a.json().organizationId;
      expect(await orgCount(racing)).toBe(1);
      expect(await prisma.agent.count({ where: { organizationId: id } })).toBe(1);
      expect(await prisma.integrationClient.count({ where: { organizationId: id } })).toBe(1);
    });

    it("updates the business name, time zone and webhook address in place", async () => {
      const changed = await call("PUT", `${BASE}/${tenant}`, tenantBody({ businessName: "Shah Dental Group", timezone: "America/Vancouver", webhookUrl: "http://127.0.0.1:9/other" }));
      expect(changed.statusCode).toBe(200);
      expect(changed.json().apiKey).toBeNull();
      const org = await prisma.organization.findUniqueOrThrow({ where: { id: organizationId } });
      expect(org).toMatchObject({ name: "Shah Dental Group", timezone: "America/Vancouver", businessHoursTimezone: "America/Vancouver" });
      expect((await prisma.integrationClient.findFirstOrThrow({ where: { organizationId } })).webhookUrl).toBe("http://127.0.0.1:9/other");
      await call("PUT", `${BASE}/${tenant}`, tenantBody());
    });

    it("answers GET with readiness only and no secrets, and 404 for an unknown tenant", async () => {
      const response = await call("GET", `${BASE}/${tenant}`);
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ organizationId, agentId, hasOutboundNumber: false, outboundNumber: null, usageOk: true, canPlaceCalls: false });
      expect(response.body).not.toMatch(/zak_live_|whsec_/);
      const unknown = await call("GET", `${BASE}/t-${suffix}-unknown`);
      expect(unknown.statusCode).toBe(404);
      expect(unknown.json()).toMatchObject({ code: "TENANT_NOT_FOUND" });
    });

    it("cannot place a call before a number exists (NO_PHONE_NUMBER), then rotates credentials so the old key dies", async () => {
      const noNumber = await call("POST", "/integrations/crm/calls", callBody("pre"), first.apiKey);
      expect(noNumber.statusCode).toBe(422);
      expect(noNumber.json()).toMatchObject({ code: "NO_PHONE_NUMBER" });

      const rotated = await call("PUT", `${BASE}/${tenant}`, tenantBody({ rotate: true }));
      expect(rotated.statusCode).toBe(200);
      const body = rotated.json();
      expect(body.organizationId).toBe(organizationId);
      expect(body.apiKey).toMatch(/^zak_live_/);
      expect(body.apiKey).not.toBe(first.apiKey);
      expect(body.webhookSecret).toMatch(/^whsec_/);
      expect(body.webhookSecret).not.toBe(first.webhookSecret);
      expect(await prisma.integrationClient.count({ where: { organizationId } })).toBe(1);
      expect((await call("GET", "/integrations/crm/health", undefined, first.apiKey)).statusCode).toBe(401);
      expect((await call("GET", "/integrations/crm/health", undefined, body.apiKey)).statusCode).toBe(200);
      first = { ...first, apiKey: body.apiKey, webhookSecret: body.webhookSecret };
      // A later plain repeat does not hand the new secrets out again.
      expect((await call("PUT", `${BASE}/${tenant}`, tenantBody())).json().apiKey).toBeNull();
    });

    function callBody(key: string) {
      return {
        idempotencyKey: `${key}-${suffix}`,
        externalLeadId: `lead-${key}`,
        to: `+1416555${String(Math.abs(hashOf(key + suffix)) % 10000).padStart(4, "0")}`,
        lead: { name: "Priya Shah", company: "Shah Dental", timezone: dayZone },
        agentId,
        context: { product: "Website redesign", pitch: "We rebuild clinic websites.", callToAction: "a 15-minute call" },
      };
    }

    describe("outbound phone number", () => {
      let normalOrganizationId: string;

      beforeAll(async () => {
        // A normal sign-up organisation that already owns one allow-listed number and one that is not allow-listed.
        const normal = await prisma.organization.create({ data: { name: `Normal ${suffix}`, slug: `normal-${suffix}`, plan: "PRO" } });
        normalOrganizationId = normal.id;
        await prisma.phoneNumber.create({ data: { organizationId: normal.id, phoneNumber: numberTaken, status: "ACTIVE" } });
        await prisma.phoneNumber.create({ data: { organizationId: normal.id, phoneNumber: numberNotAllowed, status: "ACTIVE" } });
      });

      it("refuses a number that is not on the allow-list", async () => {
        const response = await call("PUT", `${BASE}/${tenant}/phone-number`, { phoneNumber: numberNotAllowed });
        expect(response.statusCode).toBe(403);
        expect(response.json()).toMatchObject({ code: "PHONE_NUMBER_NOT_ALLOWED" });
      });

      it("never takes a number that belongs to another organisation", async () => {
        listNumbers.mockResolvedValue([platformNumber(numberTaken)]);
        const response = await call("PUT", `${BASE}/${tenant}/phone-number`, { phoneNumber: numberTaken });
        expect(response.statusCode).toBe(409);
        expect(response.json()).toMatchObject({ code: "PHONE_NUMBER_UNAVAILABLE" });
        expect((await prisma.phoneNumber.findUniqueOrThrow({ where: { phoneNumber: numberTaken } })).organizationId).toBe(normalOrganizationId);
        expect(assignNumber).not.toHaveBeenCalled();
      });

      it("checks with the provider that the number is on the account and can carry voice", async () => {
        listNumbers.mockResolvedValue([platformNumber(numberNoVoice, false)]);
        const noVoice = await call("PUT", `${BASE}/${tenant}/phone-number`, { phoneNumber: numberNoVoice });
        expect(noVoice.statusCode).toBe(422);
        expect(noVoice.json()).toMatchObject({ code: "PHONE_NUMBER_NOT_VOICE_CAPABLE" });
        const ghost = await call("PUT", `${BASE}/${tenant}/phone-number`, { phoneNumber: numberGhost });
        expect(ghost.statusCode).toBe(422);
        expect(ghost.json()).toMatchObject({ code: "PHONE_NUMBER_NOT_ON_ACCOUNT" });
        expect(await prisma.phoneNumber.count({ where: { organizationId } })).toBe(0);
      });

      it("reports a provider outage as 503 and leaves nothing behind", async () => {
        listNumbers.mockRejectedValueOnce(new Error("network down"));
        const response = await call("PUT", `${BASE}/${tenant}/phone-number`, {});
        expect(response.statusCode).toBe(503);
        expect(response.json()).toMatchObject({ code: "TELEPHONY_UNAVAILABLE" });
        expect(await prisma.phoneNumber.count({ where: { organizationId } })).toBe(0);
      });

      it("assigns the first free allow-listed number that works, masked in the answer", async () => {
        listNumbers.mockResolvedValue([platformNumber(numberTaken), platformNumber(numberNoVoice, false), platformNumber(numberA), platformNumber(numberB)]);
        const response = await call("PUT", `${BASE}/${tenant}/phone-number`, {});
        expect(response.statusCode).toBe(200);
        const body = response.json();
        expect(body).toMatchObject({ organizationId, assigned: true });
        expect(body.outboundNumber).toMatch(/^\+1\*+\d{4}$/);
        expect(response.body).not.toContain(numberA);
        expect(body.readiness).toMatchObject({ hasOutboundNumber: true, outboundNumber: body.outboundNumber, usageOk: true, canPlaceCalls: true, problems: [] });

        const row = await prisma.phoneNumber.findUniqueOrThrow({ where: { phoneNumber: numberA } });
        expect(row).toMatchObject({ organizationId, agentId, status: "ACTIVE", provider: "TWILIO" });
        expect(assignNumber).toHaveBeenCalledTimes(1);
        expect(assignNumber).toHaveBeenCalledWith(row.twilioSid, expect.objectContaining({ voiceWebhookUrl: expect.stringContaining("/webhooks/twilio/voice") }));
      });

      it("is idempotent for the number and allows only one", async () => {
        const again = await call("PUT", `${BASE}/${tenant}/phone-number`, {});
        expect(again.statusCode).toBe(200);
        expect(again.json()).toMatchObject({ assigned: false });
        const sameExplicit = await call("PUT", `${BASE}/${tenant}/phone-number`, { phoneNumber: numberA });
        expect(sameExplicit.json()).toMatchObject({ assigned: false });
        const other = await call("PUT", `${BASE}/${tenant}/phone-number`, { phoneNumber: numberB });
        expect(other.statusCode).toBe(409);
        expect(other.json()).toMatchObject({ code: "PHONE_NUMBER_ALREADY_ASSIGNED" });
        expect(await prisma.phoneNumber.count({ where: { organizationId } })).toBe(1);
        expect(assignNumber).toHaveBeenCalledTimes(1);
      });

      it("a call placed with the provisioned key works end to end with the mocked provider", async () => {
        const placed = await call("POST", "/integrations/crm/calls", callBody("e2e"), first.apiKey);
        expect(placed.statusCode).toBe(200);
        expect(placed.json()).toEqual({ callId: expect.any(String), status: "DIALING" });
        expect(outbound.startCall).toHaveBeenCalledTimes(1);
        const row = await prisma.outboundCall.findFirstOrThrow({ where: { id: placed.json().callId } });
        expect(row).toMatchObject({ organizationId, agentId, idempotencyKey: `e2e-${suffix}` });
        expect(row.integrationClientId).not.toBeNull();
        // Same key again: the same call, no second dial.
        const replay = await call("POST", "/integrations/crm/calls", callBody("e2e"), first.apiKey);
        expect(replay.json().callId).toBe(placed.json().callId);
        expect(outbound.startCall).toHaveBeenCalledTimes(1);
      });

      it("reports a spent plan as a readiness problem and the gate answers 402 USAGE_LIMIT", async () => {
        await prisma.organization.update({ where: { id: organizationId }, data: { trialEndsAt: new Date(Date.now() - 60_000) } });
        await app.get((await import("../billing/feature-gate.service")).FeatureGateService).invalidate(organizationId);
        const readiness = await call("GET", `${BASE}/${tenant}`);
        expect(readiness.json()).toMatchObject({ usageOk: false, canPlaceCalls: false });
        expect(readiness.json().problems.join(" ")).toMatch(/trial has expired/i);
        const blocked = await call("POST", "/integrations/crm/calls", callBody("blocked"), first.apiKey);
        expect(blocked.statusCode).toBe(402);
        expect(blocked.json()).toMatchObject({ code: "USAGE_LIMIT" });
        await prisma.organization.update({ where: { id: organizationId }, data: { trialEndsAt: new Date(Date.now() + 10 * 86_400_000) } });
        await app.get((await import("../billing/feature-gate.service")).FeatureGateService).invalidate(organizationId);
        expect((await call("GET", `${BASE}/${tenant}`)).json()).toMatchObject({ usageOk: true, canPlaceCalls: true });
      });
    });

    describe("isolation from organisations created through normal sign-up", () => {
      it("cannot read, change, provision or revoke an organisation that has no external tenant id", async () => {
        const normal = await prisma.organization.create({ data: { name: `Signup ${suffix}`, slug: `signup-${suffix}`, plan: "STARTER" } });
        const agent = await prisma.agent.create({ data: { organizationId: normal.id, name: "Own agent", systemPrompt: "Be helpful and kind.", status: "ACTIVE" } });
        const client = await prisma.integrationClient.create({ data: { organizationId: normal.id, name: "Sales CRM", keyPrefix: "zak_live_iso0000", keyHash: `hash-${suffix}`, webhookUrl: null } });
        const snapshot = async () => JSON.stringify(await prisma.organization.findUniqueOrThrow({ where: { id: normal.id } }));
        const before = await snapshot();

        // The platform id, the slug and the name are not external tenant ids.
        for (const id of [normal.id, normal.slug]) {
          expect((await call("GET", `${BASE}/${id}`)).statusCode).toBe(404);
          expect((await call("PUT", `${BASE}/${id}/phone-number`, {})).statusCode).toBe(404);
          expect((await call("DELETE", `${BASE}/${id}/connection`)).statusCode).toBe(404);
        }
        // A PUT with that id creates a brand new, separate organisation and leaves the original untouched.
        const created = await call("PUT", `${BASE}/${normal.slug}`, tenantBody({ businessName: "Hijack attempt", rotate: true }));
        expect(created.statusCode).toBe(200);
        expect(created.json().organizationId).not.toBe(normal.id);
        expect(await snapshot()).toBe(before);
        expect(await prisma.agent.findUniqueOrThrow({ where: { id: agent.id } })).toMatchObject({ name: "Own agent", status: "ACTIVE" });
        expect(await prisma.integrationClient.findUniqueOrThrow({ where: { id: client.id } })).toMatchObject({ active: true, keyHash: `hash-${suffix}` });
        expect((await prisma.organization.findUniqueOrThrow({ where: { id: normal.id } })).externalTenantId).toBeNull();
      });

      it("keeps two tenants apart", async () => {
        const other = `t-${suffix}-other`;
        const created = await call("PUT", `${BASE}/${other}`, tenantBody({ businessName: "Other Co" }));
        expect(created.json().organizationId).not.toBe(organizationId);
        expect(created.json().readiness.hasOutboundNumber).toBe(false);
        expect((await call("GET", `${BASE}/${tenant}`)).json().organizationId).toBe(organizationId);
      });
    });

    describe("revoking the connection", () => {
      it("kills the key, drops queued webhooks, keeps the organisation, agent and number, and can be switched on again", async () => {
        const client = await prisma.integrationClient.findFirstOrThrow({ where: { organizationId, active: true } });
        await prisma.webhookDelivery.create({
          data: { organizationId, integrationClientId: client.id, eventId: `evt_prov_${suffix}`, type: "call.finished", callId: "00000000-0000-0000-0000-000000000000", payload: { id: "x" }, status: "PENDING", nextAttemptAt: new Date() },
        });

        const revoked = await call("DELETE", `${BASE}/${tenant}/connection`);
        expect(revoked.statusCode).toBe(200);
        expect(revoked.json()).toMatchObject({ organizationId, revoked: true, revokedClients: 1, droppedWebhooks: 1 });
        expect((await call("GET", "/integrations/crm/health", undefined, first.apiKey)).statusCode).toBe(401);
        expect((await call("POST", "/integrations/crm/calls", callBody("after"), first.apiKey)).statusCode).toBe(401);
        expect(await prisma.webhookDelivery.findFirstOrThrow({ where: { eventId: `evt_prov_${suffix}` } })).toMatchObject({ status: "FAILED", nextAttemptAt: null });
        expect((await prisma.integrationClient.findUniqueOrThrow({ where: { id: client.id } })).revokedAt).not.toBeNull();

        expect(await prisma.organization.count({ where: { id: organizationId, deletedAt: null } })).toBe(1);
        expect(await prisma.agent.count({ where: { organizationId, status: "ACTIVE" } })).toBe(1);
        expect(await prisma.phoneNumber.count({ where: { organizationId, status: "ACTIVE" } })).toBe(1);
        const readiness = (await call("GET", `${BASE}/${tenant}`)).json();
        expect(readiness).toMatchObject({ connectionActive: false, canPlaceCalls: false, hasOutboundNumber: true });
        expect(readiness.problems.join(" ")).toMatch(/switched off/i);

        // Revoking again is harmless.
        expect((await call("DELETE", `${BASE}/${tenant}/connection`)).json()).toMatchObject({ revoked: false, revokedClients: 0 });

        // Switching on again: same organisation and agent, a new client with new secrets.
        const again = await call("PUT", `${BASE}/${tenant}`, tenantBody());
        expect(again.json()).toMatchObject({ organizationId, agentId });
        expect(again.json().apiKey).toMatch(/^zak_live_/);
        expect(again.json().apiKey).not.toBe(first.apiKey);
        expect(await prisma.integrationClient.count({ where: { organizationId, active: true } })).toBe(1);
        expect(await prisma.integrationClient.count({ where: { organizationId } })).toBe(2);
        expect(again.json().readiness.canPlaceCalls).toBe(true);
      });
    });

    it("writes the audit log for every provisioning action, without secrets", async () => {
      const events = await prisma.auditEvent.findMany({ where: { organizationId }, orderBy: { createdAt: "asc" } });
      const actions = events.map((event) => event.action);
      for (const expected of [
        "organization.created",
        "billing.trial_started",
        "agent.created",
        "provisioning.agent_created",
        "provisioning.client_created",
        "provisioning.tenant_provisioned",
        "provisioning.organization_updated",
        "provisioning.webhook_url_updated",
        "provisioning.credentials_rotated",
        "provisioning.phone_number_assigned",
        "provisioning.connection_revoked",
      ]) {
        expect(actions).toContain(expected);
      }
      expect(events.every((event) => event.actorUserId === null)).toBe(true);
      const dump = JSON.stringify(events);
      expect(dump).not.toMatch(/zak_live_[A-Za-z0-9_-]{20}|whsec_[A-Za-z0-9_-]{20}/);
      expect(dump).not.toContain(SECRET);
      expect(dump).not.toContain(numberA);
    });
  });

  it("rate-limits the routes", async () => {
    process.env.CRM_PROVISIONING_SECRET = SECRET;
    process.env.CRM_PROVISIONING_RATE_LIMIT_PER_MINUTE = "5";
    const address = `10.77.${Math.floor(Math.random() * 200)}.${Math.floor(Math.random() * 200)}`;
    let limited = 0;
    for (let i = 0; i < 12; i++) {
      const response = await call("GET", `${BASE}/t-${suffix}-rate`, undefined, SECRET, address);
      if (response.statusCode === 429) {
        limited += 1;
        expect(response.json()).toMatchObject({ code: "RATE_LIMITED" });
      }
    }
    expect(limited).toBe(7);
  });
});

function hashOf(value: string) {
  let h = 0;
  for (const char of value) h = (h * 31 + char.charCodeAt(0)) | 0;
  return h;
}
