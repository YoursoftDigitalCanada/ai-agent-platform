/* eslint-disable @typescript-eslint/no-explicit-any */
import { plainToInstance } from "class-transformer";
import { validate } from "class-validator";
import { OutboundStartLockService } from "../outbound-call/outbound-start-lock.service";
import { IntegrationCrmService } from "./integration-crm.service";
import { CrmError } from "./crm-errors";
import { StartCrmCallDto } from "./dto/start-call.dto";

const ORG_A = "11111111-1111-1111-1111-111111111111";
const ORG_B = "22222222-2222-2222-2222-222222222222";
const AGENT = "33333333-3333-4333-8333-333333333333";
const scopeA = { organizationId: ORG_A, clientId: "client-a" };
const scopeB = { organizationId: ORG_B, clientId: "client-b" };
// 2026-12-09 15:00 UTC = 10:00 Toronto, 20:30 Kolkata (IST, UTC+5:30), 07:00 Los Angeles
const NOW = new Date("2026-12-09T15:00:00Z");

function request(overrides: Record<string, unknown> = {}) {
  return {
    idempotencyKey: "enrollment-1:attempt-1",
    externalLeadId: "lead-1",
    to: "+14165550123",
    lead: { name: "Priya Shah", company: "Shah Dental", timezone: "America/Toronto" },
    agentId: AGENT,
    context: { product: "Website redesign", callToAction: "a 15-minute call" },
    ...overrides,
  } as StartCrmCallDto;
}

function setup() {
  const calls: Array<Record<string, any>> = [];
  const prisma = {
    agent: {
      findFirst: jest.fn(async ({ where }: any) => (where.organizationId === ORG_A && where.id === AGENT ? { id: AGENT } : null)),
    },
    phoneNumber: { findFirst: jest.fn(async () => ({ id: "num-1" })) },
    organization: { findFirst: jest.fn(async () => ({ timezone: "America/Toronto", name: "Org A" })) },
    outboundCall: {
      findFirst: jest.fn(async ({ where }: any) =>
        calls.find((call) => {
          if (where.organizationId !== call.organizationId) return false;
          if (where.idempotencyKey !== undefined) return call.idempotencyKey === where.idempotencyKey;
          if (where.id !== undefined && call.id !== where.id) return false;
          if (where.integrationClientId && !call.integrationClientId) return false;
          if (where.unconfirmed === true) return call.unconfirmed === true && call.customerProfileId === where.customerProfileId;
          if (where.status) return where.status.in.includes(call.status) && call.createdAt > where.createdAt.gt;
          return true;
        }) ?? null,
      ),
    },
    agentCount: 0,
  };
  const outboundCalls = {
    create: jest.fn(async (ctx: any, input: any) => {
      const row = {
        id: `call-${calls.length + 1}`,
        organizationId: ctx.organizationId,
        status: "RINGING",
        createdAt: new Date(NOW.getTime() - 1000),
        externalLeadId: input.crm.externalLeadId,
        idempotencyKey: input.crm.idempotencyKey,
        integrationClientId: input.crm.integrationClientId,
        durationSeconds: null,
        startedAt: null,
        endedAt: null,
      };
      calls.push(row);
      return row;
    }),
    cancel: jest.fn(async (_ctx: any, id: string) => {
      const row = calls.find((call) => call.id === id)!;
      row.status = "CANCELLED";
      return row;
    }),
  };
  const customers = { resolveCustomer: jest.fn(async () => ({ id: "cust-1" })) };
  const doNotCall = { isBlocked: jest.fn(async () => false) };
  const gates = { canReceiveCalls: jest.fn(async () => true) };
  const redisStore = new Map<string, string>();
  const redis = {
    isAvailable: true,
    cache: {
      set: jest.fn(async (key: string, value: string, ...options: unknown[]) => {
        void options;
        if (redisStore.has(key)) return null;
        redisStore.set(key, value);
        return "OK";
      }),
      get: jest.fn(async (key: string) => redisStore.get(key) ?? null),
      del: jest.fn(async (key: string) => redisStore.delete(key)),
    },
  };
  const bodies = {
    build: jest.fn(async (organizationId: string, id: string) => {
      const call = calls.find((item) => item.id === id && item.organizationId === organizationId);
      return call ? { callId: call.id, status: call.status, transcript: [] } : null;
    }),
  };
  const events = { latestEvent: jest.fn(async () => null) };
  const storage = { download: jest.fn() };
  const service = new IntegrationCrmService(
    prisma as never,
    outboundCalls as never,
    customers as never,
    doNotCall as never,
    gates as never,
    new OutboundStartLockService(prisma as never, redis as never),
    bodies as never,
    events as never,
    storage as never,
  );
  return { service, calls, prisma, outboundCalls, customers, doNotCall, gates, redis, redisStore, bodies, events, storage };
}

async function codeOf(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(CrmError);
    return { code: (error as CrmError).code, status: (error as CrmError).getStatus() };
  }
  throw new Error("expected a CrmError");
}

describe("IntegrationCrmService.startCall", () => {
  it("places one call and stores the CRM context, external id and idempotency key", async () => {
    const { service, outboundCalls, customers } = setup();
    const result = await service.startCall(scopeA, request(), NOW);

    expect(result).toEqual({ callId: "call-1", status: "RINGING" });
    expect(customers.resolveCustomer).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: ORG_A, phone: "+14165550123", name: "Priya Shah" }),
    );
    const [ctx, input] = outboundCalls.create.mock.calls[0] as unknown as [any, any];
    expect(ctx).toEqual({ organizationId: ORG_A });
    expect(input).toEqual(
      expect.objectContaining({ agentId: AGENT, customerProfileId: "cust-1", source: "CRM" }),
    );
    expect(input.crm).toEqual(
      expect.objectContaining({
        externalLeadId: "lead-1",
        idempotencyKey: "enrollment-1:attempt-1",
        integrationClientId: "client-a",
      }),
    );
    expect(input.crm.data.context.product).toBe("Website redesign");
    expect(input.crm.data.lead.name).toBe("Priya Shah");
  });

  it("returns the same call for the same idempotency key and never places a second one", async () => {
    const { service, outboundCalls } = setup();
    const first = await service.startCall(scopeA, request(), NOW);
    const second = await service.startCall(scopeA, request(), NOW);

    expect(second).toEqual(first);
    expect(outboundCalls.create).toHaveBeenCalledTimes(1);
  });

  it("resolves a concurrent duplicate (unique violation) to the call the other request created", async () => {
    const { service, outboundCalls, calls } = setup();
    outboundCalls.create.mockImplementationOnce(async (_ctx: any, input: any) => {
      calls.push({
        id: "call-winner",
        organizationId: ORG_A,
        status: "DIALING",
        createdAt: NOW,
        idempotencyKey: input.crm.idempotencyKey,
        integrationClientId: "client-a",
      });
      throw Object.assign(new Error("unique"), { code: "P2002" });
    });
    await expect(service.startCall(scopeA, request(), NOW)).resolves.toEqual({
      callId: "call-winner",
      status: "DIALING",
    });
  });

  it("409 IDEMPOTENCY_MISMATCH when the key is replayed for a different number, and never returns that call", async () => {
    const { service, calls, outboundCalls } = setup();
    await service.startCall(scopeA, request(), NOW);
    calls[0].customerProfile = { phone: "+14165550123" };
    expect(await codeOf(service.startCall(scopeA, request({ to: "+14165550199" }), NOW))).toEqual({
      code: "IDEMPOTENCY_MISMATCH",
      status: 409,
    });
    await expect(service.startCall(scopeA, request(), NOW)).resolves.toEqual({ callId: "call-1", status: "RINGING" });
    expect(outboundCalls.create).toHaveBeenCalledTimes(1);
  });

  it("a request that finds the start lock held answers with the call the lock holder created for the same key", async () => {
    const { service, calls, redisStore } = setup();
    redisStore.set(`crm-call:start-lock:${ORG_A}`, "other-request");
    const pending = service.startCall(scopeA, request(), NOW);
    await new Promise((resolve) => setTimeout(resolve, 150));
    calls.push({
      id: "call-holder",
      organizationId: ORG_A,
      status: "DIALING",
      createdAt: NOW,
      idempotencyKey: "enrollment-1:attempt-1",
      integrationClientId: "client-a",
    });
    redisStore.delete(`crm-call:start-lock:${ORG_A}`);
    await expect(pending).resolves.toEqual({ callId: "call-holder", status: "DIALING" });
  });

  it("does not share idempotency keys across organisations", async () => {
    const { service, prisma } = setup();
    await service.startCall(scopeA, request(), NOW);
    prisma.agent.findFirst.mockImplementation(async () => ({ id: AGENT }));
    const other = await service.startCall(scopeB, request(), NOW);
    expect(other.callId).toBe("call-2");
  });

  it("409 DO_NOT_CALL for a listed number, checked inside the organisation", async () => {
    const { service, doNotCall, outboundCalls } = setup();
    doNotCall.isBlocked.mockResolvedValue(true);
    expect(await codeOf(service.startCall(scopeA, request(), NOW))).toEqual({ code: "DO_NOT_CALL", status: 409 });
    expect(doNotCall.isBlocked).toHaveBeenCalledWith(ORG_A, "+14165550123");
    expect(outboundCalls.create).not.toHaveBeenCalled();
  });

  it("422 OUTSIDE_CALLING_HOURS outside 08:00-20:00 in the lead's timezone, in two timezones", async () => {
    const { service, outboundCalls } = setup();
    // 20:30 in Kolkata
    expect(
      await codeOf(service.startCall(scopeA, request({ lead: { name: "A", timezone: "Asia/Kolkata" } }), NOW)),
    ).toEqual({ code: "OUTSIDE_CALLING_HOURS", status: 422 });
    // 07:00 in Los Angeles
    expect(
      await codeOf(
        service.startCall(scopeA, request({ lead: { name: "A", timezone: "America/Los_Angeles" } }), NOW),
      ),
    ).toEqual({ code: "OUTSIDE_CALLING_HOURS", status: 422 });
    expect(outboundCalls.create).not.toHaveBeenCalled();
    // 10:00 in Toronto is inside
    await expect(service.startCall(scopeA, request(), NOW)).resolves.toBeDefined();
  });

  it("applies the window edges: 08:00 allowed, 20:00 refused", async () => {
    const { service } = setup();
    await expect(service.startCall(scopeA, request(), new Date("2026-12-09T13:00:00Z"))).resolves.toBeDefined(); // 08:00 Toronto
    const { service: other } = setup();
    expect(await codeOf(other.startCall(scopeA, request(), new Date("2026-12-10T01:00:00Z")))).toEqual({
      code: "OUTSIDE_CALLING_HOURS",
      status: 422,
    }); // 20:00 Toronto
  });

  it("falls back to the organisation timezone when the lead has none", async () => {
    const { service, prisma } = setup();
    prisma.organization.findFirst.mockResolvedValue({ timezone: "Asia/Kolkata", name: "x" });
    expect(await codeOf(service.startCall(scopeA, request({ lead: { name: "A" } }), NOW))).toEqual({
      code: "OUTSIDE_CALLING_HOURS",
      status: 422,
    });
  });

  it("429 BUSY when the organisation already has a live call, ignoring calls that are stale", async () => {
    const { service, calls, outboundCalls } = setup();
    calls.push({
      id: "live",
      organizationId: ORG_A,
      status: "IN_PROGRESS",
      createdAt: new Date(NOW.getTime() - 5 * 60_000),
      idempotencyKey: "other",
      integrationClientId: null,
    });
    expect(await codeOf(service.startCall(scopeA, request(), NOW))).toEqual({ code: "BUSY", status: 429 });
    expect(outboundCalls.create).not.toHaveBeenCalled();

    calls[0].createdAt = new Date(NOW.getTime() - 3 * 60 * 60_000);
    await expect(service.startCall(scopeA, request(), NOW)).resolves.toBeDefined();
  });

  it("429 BUSY when another start is in progress, and releases its lock afterwards", async () => {
    const { service, redisStore } = setup();
    redisStore.set(`crm-call:start-lock:${ORG_A}`, "someone-else");
    expect(await codeOf(service.startCall(scopeA, request(), NOW))).toEqual({ code: "BUSY", status: 429 });
    expect(redisStore.get(`crm-call:start-lock:${ORG_A}`)).toBe("someone-else");

    redisStore.clear();
    await service.startCall(scopeA, request(), NOW);
    expect(redisStore.size).toBe(0);
  });

  it("releases the lock when placing the call fails", async () => {
    const { service, outboundCalls, redisStore } = setup();
    outboundCalls.create.mockRejectedValueOnce(new Error("provider down"));
    await expect(service.startCall(scopeA, request(), NOW)).rejects.toThrow("provider down");
    expect(redisStore.size).toBe(0);
  });

  it("402 USAGE_LIMIT when the voice usage gate is closed", async () => {
    const { service, gates } = setup();
    gates.canReceiveCalls.mockResolvedValue(false);
    expect(await codeOf(service.startCall(scopeA, request(), NOW))).toEqual({ code: "USAGE_LIMIT", status: 402 });
  });

  it("404 AGENT_NOT_FOUND for an agent of another organisation", async () => {
    const { service, prisma } = setup();
    expect(await codeOf(service.startCall(scopeB, request(), NOW))).toEqual({ code: "AGENT_NOT_FOUND", status: 404 });
    expect(prisma.agent.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ organizationId: ORG_B }) }),
    );
  });

  it("422 NO_PHONE_NUMBER when the organisation has no active number", async () => {
    const { service, prisma } = setup();
    prisma.phoneNumber.findFirst.mockResolvedValue(null as never);
    expect(await codeOf(service.startCall(scopeA, request(), NOW))).toEqual({ code: "NO_PHONE_NUMBER", status: 422 });
  });
});

describe("IntegrationCrmService.addDoNotCall", () => {
  it("adds the numbers inside the key's organisation with source INTEGRATION", async () => {
    const { service, doNotCall } = setup();
    (doNotCall as Record<string, unknown>).addMany = jest.fn(async () => ({ added: 2, alreadyListed: 1 }));

    const result = await service.addDoNotCall(ORG_A, { numbers: ["+14165550123", "+14165550124"], phone: "+14165550125" });

    expect((doNotCall as unknown as { addMany: jest.Mock }).addMany).toHaveBeenCalledWith(
      ORG_A,
      ["+14165550123", "+14165550124", "+14165550125"],
      expect.objectContaining({ source: "INTEGRATION" }),
    );
    expect(result).toEqual({ added: 2, alreadyListed: 1, total: 3 });
  });

  it("rejects an empty request", async () => {
    const { service } = setup();
    await expect(service.addDoNotCall(ORG_A, {})).rejects.toThrow("Provide numbers");
  });
});

describe("IntegrationCrmService tenant isolation", () => {
  it("only returns and cancels calls of the key's own organisation that were placed by an integration", async () => {
    const { service, calls, outboundCalls } = setup();
    await service.startCall(scopeA, request(), NOW);
    calls.push({
      id: "manual-call",
      organizationId: ORG_A,
      status: "RINGING",
      createdAt: NOW,
      idempotencyKey: null,
      integrationClientId: null,
    });

    expect((await service.getCall(ORG_A, "call-1")).callId).toBe("call-1");
    expect(await codeOf(service.getCall(ORG_B, "call-1"))).toEqual({ code: "CALL_NOT_FOUND", status: 404 });
    expect(await codeOf(service.cancelCall(ORG_B, "call-1"))).toEqual({ code: "CALL_NOT_FOUND", status: 404 });
    expect(await codeOf(service.getCall(ORG_A, "manual-call"))).toEqual({ code: "CALL_NOT_FOUND", status: 404 });
    expect(outboundCalls.cancel).not.toHaveBeenCalled();
  });

  it("cancels a live call, is idempotent for a cancelled one, and refuses a finished one with 409", async () => {
    const { service, calls, outboundCalls } = setup();
    await service.startCall(scopeA, request(), NOW);
    const cancelled = await service.cancelCall(ORG_A, "call-1");
    expect(cancelled.status).toBe("CANCELLED");
    expect(outboundCalls.cancel).toHaveBeenCalledWith({ organizationId: ORG_A }, "call-1");

    await service.cancelCall(ORG_A, "call-1");

    calls[0].status = "COMPLETED";
    expect(await codeOf(service.cancelCall(ORG_A, "call-1"))).toEqual({ code: "CALL_FINISHED", status: 409 });
  });
});

describe("IntegrationCrmService GET call and recording", () => {
  it("returns the event-shaped body with the id and type of the newest event", async () => {
    const { service, events } = setup();
    await service.startCall(scopeA, request(), NOW);
    events.latestEvent.mockResolvedValueOnce({ eventId: "evt_1", type: "call.finished" } as never);

    expect(await service.getCall(ORG_A, "call-1")).toEqual({
      id: "evt_1",
      type: "call.finished",
      callId: "call-1",
      status: "RINGING",
      transcript: [],
    });
    expect(await service.getCall(ORG_A, "call-1")).toEqual(expect.objectContaining({ id: null, type: null }));
  });

  function withRecording(size = 1000) {
    const ctx = setup();
    ctx.prisma.outboundCall.findFirst.mockResolvedValue({ callId: "tw-call" } as never);
    (ctx.prisma as any).callRecording = {
      findFirst: jest.fn(async () => ({ storagePath: "org/rec.wav", mimeType: "audio/wav" })),
    };
    ctx.storage.download.mockResolvedValue({ body: Buffer.alloc(size, 1) });
    return ctx;
  }

  it("streams the whole recording, or a byte range, or refuses an impossible range", async () => {
    const { service } = withRecording(1000);
    const whole = await service.readRecording(ORG_A, "call-1");
    expect(whole).toMatchObject({ status: 200, contentType: "audio/wav", size: 1000 });
    expect(whole.body).toHaveLength(1000);

    const part = await service.readRecording(ORG_A, "call-1", "bytes=100-199");
    expect(part).toMatchObject({ status: 206, start: 100, end: 199 });
    expect(part.body).toHaveLength(100);

    expect(await service.readRecording(ORG_A, "call-1", "bytes=900-")).toMatchObject({ status: 206, start: 900, end: 999 });
    expect(await service.readRecording(ORG_A, "call-1", "bytes=-100")).toMatchObject({ status: 206, start: 900, end: 999 });
    expect(await service.readRecording(ORG_A, "call-1", "bytes=5000-6000")).toMatchObject({ status: 416 });
  });

  it("404 RECORDING_NOT_AVAILABLE without a recording, and 404 CALL_NOT_FOUND across organisations", async () => {
    const ctx = withRecording();
    (ctx.prisma as any).callRecording.findFirst.mockResolvedValue(null);
    expect(await codeOf(ctx.service.readRecording(ORG_A, "call-1"))).toEqual({ code: "RECORDING_NOT_AVAILABLE", status: 404 });

    const other = setup();
    expect(await codeOf(other.service.readRecording(ORG_B, "call-1"))).toEqual({ code: "CALL_NOT_FOUND", status: 404 });
    expect(other.prisma.outboundCall.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ organizationId: ORG_B, integrationClientId: { not: null } }),
      }),
    );
  });
});

describe("StartCrmCallDto validation", () => {
  async function errorsFor(body: unknown) {
    return validate(plainToInstance(StartCrmCallDto, body), { whitelist: true, forbidNonWhitelisted: true });
  }

  it("accepts a valid request", async () => {
    expect(await errorsFor(request())).toHaveLength(0);
  });

  it("rejects numbers that are not E.164", async () => {
    for (const to of ["4165550123", "+0123456789", "+1 416 555 0123", "+1", "abc"]) {
      expect((await errorsFor(request({ to }))).length).toBeGreaterThan(0);
    }
  });

  it("enforces size limits: 2,000 characters, 20 FAQs, 10 objections", async () => {
    const long = "x".repeat(2001);
    expect(await errorsFor(request({ context: { pitch: "x".repeat(2000) } }))).toHaveLength(0);
    expect((await errorsFor(request({ context: { pitch: long } }))).length).toBeGreaterThan(0);
    const faq = { question: "q", answer: "a" };
    expect(await errorsFor(request({ context: { faqs: Array(20).fill(faq) } }))).toHaveLength(0);
    expect((await errorsFor(request({ context: { faqs: Array(21).fill(faq) } }))).length).toBeGreaterThan(0);
    expect((await errorsFor(request({ context: { faqs: [{ question: long, answer: "a" }] } }))).length).toBeGreaterThan(0);
    const objection = { objection: "o", answer: "a" };
    expect(await errorsFor(request({ context: { objections: Array(10).fill(objection) } }))).toHaveLength(0);
    expect((await errorsFor(request({ context: { objections: Array(11).fill(objection) } }))).length).toBeGreaterThan(0);
  });

  it("rejects unknown fields, bad timezones and missing required fields", async () => {
    expect((await errorsFor(request({ organizationId: ORG_B }))).length).toBeGreaterThan(0);
    expect((await errorsFor(request({ lead: { name: "A", timezone: "Mars/Olympus" } }))).length).toBeGreaterThan(0);
    expect((await errorsFor(request({ idempotencyKey: undefined }))).length).toBeGreaterThan(0);
    expect((await errorsFor(request({ agentId: "not-a-uuid" }))).length).toBeGreaterThan(0);
  });

  it("rejects a blank lead name, array or missing lead and context", async () => {
    expect((await errorsFor(request({ lead: { name: "   " } }))).length).toBeGreaterThan(0);
    expect((await errorsFor(request({ lead: [] }))).length).toBeGreaterThan(0);
    expect((await errorsFor(request({ context: [] }))).length).toBeGreaterThan(0);
    expect((await errorsFor(request({ lead: undefined }))).length).toBeGreaterThan(0);
    expect((await errorsFor(request({ context: undefined }))).length).toBeGreaterThan(0);
  });
});
