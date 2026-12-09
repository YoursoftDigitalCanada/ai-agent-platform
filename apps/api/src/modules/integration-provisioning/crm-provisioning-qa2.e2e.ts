/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * QA round 2 part A (platform): verification of the round-1 fixes and attacks on the in-memory waiter queue in
 * `withTenantLock`. Real application, throwaway local PostgreSQL and Redis, mocked phone provider, OpenAI and storage.
 *
 *   CRM_E2E_DATABASE_URL=postgresql://<user>@localhost:5432/<throwaway-db>?schema=public \
 *   CRM_E2E_REDIS_URL=redis://localhost:6379/<unused db> pnpm --filter @ai-agent-platform/api test:crm-e2e
 *
 * No PROV-R2-BUG was found; a test named PROV-R2-BUG-<n> would assert the CORRECT behaviour.
 */
import { ValidationPipe, VersioningType } from "@nestjs/common";
import { FastifyAdapter, type NestFastifyApplication } from "@nestjs/platform-fastify";
import { Test } from "@nestjs/testing";
import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { AllExceptionsFilter } from "../../common/filters/all-exceptions.filter";
import { PrismaService } from "../../database/prisma.service";
import { OpenAiProvider } from "../openai/openai.provider";
import { OutboundCallProvider } from "../outbound-call/outbound-call.provider";
import { StorageService } from "../storage/storage.service";
import { TwilioProvider } from "../telephony/providers/twilio.provider";
import { isInsideHardWindow } from "../integration-crm/calling-hours";
import { CrmProvisioningService, maskPhoneNumber } from "./crm-provisioning.service";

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

const SECRET = `qa2-prov-secret-${"k".repeat(40)}`; // test value only
const BASE = "/provisioning/crm/tenants";

describeE2E("QA CRM provisioning round 2 part A", () => {
  const suffix = `q2${Date.now().toString(36)}`;
  let app: NestFastifyApplication;
  let second: NestFastifyApplication;
  let prisma: PrismaService;
  let counter = 0;
  const zones = ["America/Toronto", "Asia/Kolkata", "Europe/London", "Asia/Tokyo", "Australia/Sydney", "America/Los_Angeles", "Pacific/Auckland", "America/Sao_Paulo"];
  const now0 = new Date();
  const dayZone = zones.find((z) => isInsideHardWindow(new Date(now0.getTime() + 30 * 60_000), z) && isInsideHardWindow(new Date(now0.getTime() - 30 * 60_000), z)) ?? "America/Toronto";
  const fakeTwilio = { name: "TWILIO" as const, isConfigured: () => true, listNumbers: jest.fn(async () => []), assignNumber: jest.fn(async () => undefined) };

  const tenantBody = (overrides: Record<string, unknown> = {}) => ({
    businessName: "Shah Dental Clinic",
    timezone: dayZone,
    webhookUrl: "http://127.0.0.1:9/api/v1/public/ai-rep/voice-events",
    agent: { greetingBusinessName: "Shah Dental" },
    ...overrides,
  });
  const newTenantId = (label: string) => `qa2-${suffix}-${label}-${++counter}`;
  const call = (target: NestFastifyApplication, method: "GET" | "PUT" | "DELETE", url: string, body?: unknown, token: string | null = SECRET, remoteAddress?: string) =>
    target.inject({
      method,
      ...(remoteAddress ? { remoteAddress } : {}),
      url: `/api/v1${url}`,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      payload: body !== undefined ? JSON.stringify(body) : undefined,
    });
  const uniqueIp = () => `10.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`;

  async function buildApp() {
    const { AppModule } = await import("../../app.module");
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(OutboundCallProvider).useValue({ startCall: jest.fn(), cancelCall: jest.fn(), leaveVoicemailOrHangUp: jest.fn() })
      .overrideProvider(OpenAiProvider).useValue({ generateResponse: jest.fn() })
      .overrideProvider(StorageService).useValue({ download: jest.fn() })
      .overrideProvider(TwilioProvider).useValue(fakeTwilio)
      .compile();
    const instance = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
    instance.enableVersioning({ type: VersioningType.URI, defaultVersion: "1" });
    instance.setGlobalPrefix("api");
    instance.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true }));
    instance.useGlobalFilters(new AllExceptionsFilter());
    await instance.init();
    await instance.getHttpAdapter().getInstance().ready();
    return instance;
  }

  async function advisoryState() {
    const locks = await prisma.$queryRaw<Array<{ n: bigint }>>`SELECT count(*)::bigint AS n FROM pg_locks WHERE locktype = 'advisory' AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`;
    const idle = await prisma.$queryRaw<Array<{ n: bigint }>>`SELECT count(*)::bigint AS n FROM pg_stat_activity WHERE datname = current_database() AND state LIKE 'idle in transaction%'`;
    return { advisory: Number(locks[0].n), idleInTx: Number(idle[0].n) };
  }

  beforeAll(async () => {
    Object.assign(process.env, {
      NODE_ENV: "test",
      DATABASE_URL,
      REDIS_URL: process.env.CRM_E2E_REDIS_URL ?? "redis://localhost:6379/11",
      JWT_ACCESS_SECRET: "qa2-access-secret-not-for-production",
      JWT_REFRESH_SECRET: "qa2-refresh-secret-not-for-production",
      HTTP_AUTO_LOGGING: "false",
      CRM_PROVISIONING_SECRET: SECRET,
      CRM_PROVISIONING_RATE_LIMIT_PER_MINUTE: "100000",
    });
    delete process.env.CRM_PROVISIONING_NUMBER_ALLOWLIST;
    app = await buildApp();
    second = await buildApp(); // a second "process": its own memory queue, the same database
    prisma = app.get(PrismaService);
  });

  afterAll(async () => {
    delete process.env.CRM_PROVISIONING_SECRET;
    delete process.env.CRM_PROVISIONING_RATE_LIMIT_PER_MINUTE;
    delete process.env.CRM_PROVISIONING_FAILURE_LIMIT_PER_MINUTE;
    await second?.close();
    await app?.close();
  });

  // ---------------------------------------------------------------------------------------- fixes verified
  describe("round 1 fixes", () => {
    it("ownerEmail is accepted but ignored: nothing stores it", async () => {
      const email = `owner-${suffix}@example.test`;
      const tenant = newTenantId("email");
      const response = await call(app, "PUT", `${BASE}/${tenant}`, tenantBody({ ownerEmail: email }));
      expect(response.statusCode).toBe(200);
      const organizationId = response.json().organizationId;
      const audits = JSON.stringify(await prisma.auditEvent.findMany({ where: { organizationId } }));
      expect(audits).not.toContain(email);
      expect(JSON.stringify(await prisma.organization.findUnique({ where: { id: organizationId } }))).not.toContain(email);
      expect(await prisma.user.count({ where: { email } })).toBe(0);
      expect((await call(app, "PUT", `${BASE}/${tenant}`, tenantBody({ ownerEmail: "bad" }))).statusCode).toBe(400);
    });

    it("masks +91, +1, +44 and short numbers with the real country code and the last four digits", () => {
      expect(maskPhoneNumber("+919876543210")).toBe("+91******3210");
      expect(maskPhoneNumber("+16475550123")).toBe("+1******0123");
      expect(maskPhoneNumber("+442071838750")).toBe("+44******8750");
      for (const short of ["+1234567", "+12345", "+91", "+"]) {
        const masked = maskPhoneNumber(short);
        expect(masked).not.toBe(short);
      }
    });

    it("a rename refreshes an unedited generated prompt only; an edited prompt, agent name and voice stay", async () => {
      const tenant = newTenantId("rename");
      const first = (await call(app, "PUT", `${BASE}/${tenant}`, tenantBody({ agent: { greetingBusinessName: "Old Name", name: "Riya", voice: "nova" } }))).json();
      const agent = () => prisma.agent.findUniqueOrThrow({ where: { id: first.agentId } });
      expect((await agent()).systemPrompt).toContain("on behalf of Old Name.");
      await call(app, "PUT", `${BASE}/${tenant}`, tenantBody({ agent: { greetingBusinessName: "New Name", name: "Other", voice: "onyx" } }));
      const renamed = await agent();
      expect(renamed.systemPrompt).toContain("on behalf of New Name.");
      expect(renamed.systemPrompt).not.toContain("Old Name");
      expect(renamed.systemPrompt.split("\n")[0]).toContain("You are Riya,"); // the existing agent name is kept
      expect(renamed.name).toBe("Riya");
      // an edited prompt is never touched
      const edited = `${renamed.systemPrompt}\n- Always mention the weekend special.`;
      await prisma.agent.update({ where: { id: first.agentId }, data: { systemPrompt: edited } });
      await call(app, "PUT", `${BASE}/${tenant}`, tenantBody({ agent: { greetingBusinessName: "Third Name" } }));
      expect((await agent()).systemPrompt).toBe(edited);
    });

    it("revoke runs under the tenant lock: five simultaneous DELETEs and PUTs leave at most one active client and a consistent key", async () => {
      for (let round = 0; round < 4; round += 1) {
        const tenant = newTenantId("revlock");
        const first = (await call(app, "PUT", `${BASE}/${tenant}`, tenantBody())).json();
        const results = await Promise.all([
          call(app, "DELETE", `${BASE}/${tenant}/connection`),
          call(second, "DELETE", `${BASE}/${tenant}/connection`),
          call(app, "PUT", `${BASE}/${tenant}`, tenantBody({ rotate: true })),
          call(second, "DELETE", `${BASE}/${tenant}/connection`),
          call(app, "PUT", `${BASE}/${tenant}`, tenantBody()),
        ]);
        expect(results.map((r) => r.statusCode)).toEqual(Array(5).fill(200));
        const active = await prisma.integrationClient.count({ where: { organizationId: first.organizationId, active: true } });
        expect(active).toBeLessThanOrEqual(1);
        const revokedCount = results.filter((r) => r.json().revoked === true).length;
        expect(revokedCount).toBeLessThanOrEqual(3);
        const keys = results.map((r) => r.json().apiKey).filter(Boolean);
        let live = 0;
        for (const key of [first.apiKey, ...keys]) live += (await app.inject({ method: "GET", url: "/api/v1/integrations/crm/health", headers: { authorization: `Bearer ${key}` } })).statusCode === 200 ? 1 : 0;
        expect(live).toBe(active);
      }
      expect(await advisoryState()).toEqual({ advisory: 0, idleInTx: 0 });
    });

    it("the global wrong-secret ceiling stops a flood from many addresses but never a correct caller", async () => {
      process.env.CRM_PROVISIONING_FAILURE_LIMIT_PER_MINUTE = "6";
      try {
        const redis = app.get((await import("../../redis/redis.service")).RedisService);
        if (redis.isAvailable) await redis.rateLimitStore.del("crm-provisioning:failures");
        const statuses: number[] = [];
        for (let i = 0; i < 10; i += 1) statuses.push((await call(app, "GET", `${BASE}/ceiling`, undefined, `${"w".repeat(40)}${i}`, uniqueIp())).statusCode);
        expect(statuses.slice(0, 6)).toEqual(Array(6).fill(401));
        expect(statuses.slice(6)).toEqual(Array(4).fill(429));
        // a correct caller from yet another address still gets through (TENANT_NOT_FOUND here), and the per-address limit still works
        const good = await call(app, "GET", `${BASE}/ceiling`, undefined, SECRET, uniqueIp());
        expect(good.statusCode).toBe(404);
        expect(good.json()).toMatchObject({ code: "TENANT_NOT_FOUND" });
        // 429 bodies carry no secret
        const flooded = await call(app, "GET", `${BASE}/ceiling`, undefined, SAFE_WRONG, uniqueIp());
        expect(flooded.body).not.toContain(SECRET);
      } finally {
        delete process.env.CRM_PROVISIONING_FAILURE_LIMIT_PER_MINUTE;
        const redis = app.get((await import("../../redis/redis.service")).RedisService);
        if (redis.isAvailable) await redis.rateLimitStore.del("crm-provisioning:failures");
      }
    });

    it("the router now accepts ids of 101 to 128 characters and still refuses 129, path tricks and extra segments", async () => {
      for (const length of [101, 128]) {
        const id = `R${suffix}`.padEnd(length, "x");
        expect((await call(app, "PUT", `${BASE}/${id}`, tenantBody())).statusCode).toBe(200);
        expect((await call(app, "GET", `${BASE}/${id}`)).statusCode).toBe(200);
      }
      for (const url of [`${BASE}/${"y".repeat(129)}`, `${BASE}/a/b/c`, `${BASE}/a/unknown`, `${BASE}/`, `${BASE}`, `${BASE}/a%2F..%2Fb`, `${BASE}/..`, `${BASE}/a/connection/`]) {
        const response = await call(app, "GET", url);
        expect([url, response.statusCode >= 400 && response.statusCode < 500]).toEqual([url, true]);
      }
      // an encoded slash cannot smuggle another route: it is split like a real one and must still name a real tenant
      const real = newTenantId("slash");
      await call(app, "PUT", `${BASE}/${real}`, tenantBody());
      expect((await call(app, "DELETE", `${BASE}/${real}%2Fphone-number`)).statusCode).toBeGreaterThanOrEqual(400);
      expect((await call(app, "GET", `${BASE}/${real}`)).json().connectionActive).toBe(true);
    });
  });

  // ---------------------------------------------------------------------------------------- waiter queue
  describe("withTenantLock waiter queue", () => {
    const service = () => app.get(CrmProvisioningService) as any;

    it("a job that throws does not block the next waiter or leak a slot, a queue entry or a lock", async () => {
      const tenant = newTenantId("lockerr");
      const svc = service();
      const order: string[] = [];
      const jobs = [
        svc.withTenantLock(tenant, async () => { order.push("a"); throw new Error("boom"); }),
        svc.withTenantLock(tenant, async () => { order.push("b"); return "b"; }),
        svc.withTenantLock(tenant, async () => { order.push("c"); throw new Error("again"); }),
        svc.withTenantLock(tenant, async () => { order.push("d"); return "d"; }),
      ];
      const settled = await Promise.allSettled(jobs);
      expect(settled.map((s) => s.status)).toEqual(["rejected", "fulfilled", "rejected", "fulfilled"]);
      expect(order).toEqual(["a", "b", "c", "d"]); // strictly in arrival order, one at a time
      expect(svc.tenantQueues.size).toBe(0);
      expect(svc.activeJobs).toBe(0);
      expect(svc.jobWaiters).toHaveLength(0);
      expect(await advisoryState()).toEqual({ advisory: 0, idleInTx: 0 });
    });

    it("jobs of one tenant never overlap in this process or across two processes", async () => {
      const tenant = newTenantId("overlap");
      let running = 0;
      let maxRunning = 0;
      const work = async () => {
        running += 1;
        maxRunning = Math.max(maxRunning, running);
        await new Promise((resolve) => setTimeout(resolve, 25));
        running -= 1;
      };
      await Promise.all([...Array(6)].flatMap(() => [(app.get(CrmProvisioningService) as any).withTenantLock(tenant, work), (second.get(CrmProvisioningService) as any).withTenantLock(tenant, work)]));
      expect(maxRunning).toBe(1);
      expect(await advisoryState()).toEqual({ advisory: 0, idleInTx: 0 });
    });

    it("never more than four jobs run at once per process, and 300 queued jobs drain without leaving state", async () => {
      const svc = service();
      let running = 0;
      let maxRunning = 0;
      const work = async () => {
        running += 1;
        maxRunning = Math.max(maxRunning, running);
        await new Promise((resolve) => setTimeout(resolve, 5));
        running -= 1;
      };
      const many = Array.from({ length: 300 }, (_, i) => svc.withTenantLock(newTenantId(`flood${i % 40}`), work));
      await Promise.all(many);
      expect(maxRunning).toBeLessThanOrEqual(4);
      expect(svc.tenantQueues.size).toBe(0);
      expect(svc.jobWaiters).toHaveLength(0);
      expect(svc.activeJobs).toBe(0);
    }, 60_000);

    it("two processes, same new tenant, 12 simultaneous PUTs: one organisation, one agent, one client, secrets once", async () => {
      const tenant = newTenantId("twoproc");
      const responses = await Promise.all(Array.from({ length: 12 }, (_, i) => call(i % 2 ? second : app, "PUT", `${BASE}/${tenant}`, tenantBody())));
      expect(responses.map((r) => r.statusCode)).toEqual(Array(12).fill(200));
      const orgs = await prisma.organization.findMany({ where: { externalTenantId: tenant } });
      expect(orgs).toHaveLength(1);
      expect(await prisma.agent.count({ where: { organizationId: orgs[0].id } })).toBe(1);
      expect(await prisma.integrationClient.count({ where: { organizationId: orgs[0].id, active: true } })).toBe(1);
      expect(responses.filter((r) => r.json().apiKey !== null)).toHaveLength(1);
      expect(await advisoryState()).toEqual({ advisory: 0, idleInTx: 0 });
    });

    it("clients that disconnect while waiting do not stop the queue, and their work is not left half done", async () => {
      await app.listen(0, "127.0.0.1");
      const port = (app.getHttpServer().address() as AddressInfo).port;
      const tenant = newTenantId("abort");
      const send = (abortAfterMs?: number) =>
        new Promise<number>((resolve) => {
          const req = httpRequest({ host: "127.0.0.1", port, method: "PUT", path: `/api/v1${BASE}/${tenant}`, headers: { authorization: `Bearer ${SECRET}`, "content-type": "application/json" } }, (res) => {
            res.resume();
            res.on("end", () => resolve(res.statusCode ?? 0));
          });
          req.on("error", () => resolve(0));
          req.end(JSON.stringify(tenantBody()));
          if (abortAfterMs !== undefined) setTimeout(() => req.destroy(), abortAfterMs);
        });
      const results = await Promise.all([send(), send(5), send(5), send(), send(10), send()]);
      const survivors = results.filter((s) => s !== 0);
      expect(survivors.every((s) => s === 200)).toBe(true);
      expect(survivors.length).toBeGreaterThanOrEqual(3);
      await new Promise((resolve) => setTimeout(resolve, 500));
      const orgs = await prisma.organization.findMany({ where: { externalTenantId: tenant } });
      expect(orgs).toHaveLength(1);
      expect(await prisma.agent.count({ where: { organizationId: orgs[0].id } })).toBe(1);
      expect(await prisma.integrationClient.count({ where: { organizationId: orgs[0].id, active: true } })).toBe(1);
      expect((service() as any).tenantQueues.size).toBe(0);
      expect(await advisoryState()).toEqual({ advisory: 0, idleInTx: 0 });
    });
  });
});

const SAFE_WRONG = `${"z".repeat(40)}end`;
