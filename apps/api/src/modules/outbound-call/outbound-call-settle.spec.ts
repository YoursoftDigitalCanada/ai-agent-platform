import { OutboundCallService } from "./outbound-call.service";

const now = new Date("2026-12-10T10:00:00Z");
const row = (over: Record<string, unknown> = {}) => ({
  id: "oc-1",
  organizationId: "org-1",
  customerProfileId: "cust-1",
  agentId: "agent-1",
  phoneNumberId: "pn-1",
  reasonType: "LEAD_FOLLOW_UP",
  reasonDescription: "x",
  createdAt: new Date(now.getTime() - 4 * 60_000),
  unconfirmedAt: new Date(now.getTime() - 3 * 60_000),
  unconfirmedFrom: "+14165550000",
  unconfirmedTo: "+14165551111",
  customerProfile: { id: "cust-1", phone: "+14165551111" },
  ...over,
});

function build(opts: { rows: any[]; found?: any[] | Error; taken?: string[]; linkFails?: boolean }) {
  const emitFinished = jest.fn();
  const claims: Array<Record<string, unknown>> = [];
  const prisma: any = {
    outboundCall: {
      groupBy: jest.fn(async () => [...new Set(opts.rows.map((r) => r.organizationId))].map((organizationId) => ({ organizationId }))),
      findMany: jest.fn(async (args: any) => {
        if (args.where.providerCallSid?.in) return (opts.taken ?? []).map((providerCallSid) => ({ providerCallSid }));
        return opts.rows.filter((r) => r.organizationId === args.where.organizationId);
      }),
      findFirst: jest.fn(async () => null),
      updateMany: jest.fn(async (args: any) => {
        if (opts.linkFails && args.data.providerCallSid) throw new Error("unique");
        claims.push(args.data);
        return { count: 1 };
      }),
      update: jest.fn(async (args: any) => ({ ...opts.rows[0], ...args.data, customerProfile: { id: "cust-1" } })),
    },
    call: { upsert: jest.fn(async () => ({ id: "call-1" })) },
    campaignTarget: { updateMany: jest.fn(async () => ({ count: 1 })) },
    auditEvent: { create: jest.fn(async () => ({})) },
  };
  const provider: any = {
    findCall: jest.fn(async () => {
      if (opts.found instanceof Error) throw opts.found;
      return opts.found ?? [];
    }),
  };
  const service = new OutboundCallService(prisma, provider, {} as any, undefined, undefined, undefined, undefined, { emitFinished } as any);
  jest.spyOn(service, "handleStatusCallback").mockResolvedValue(undefined as any);
  return { service, prisma, provider, emitFinished, claims };
}

describe("settling unconfirmed call starts", () => {
  it("links the oldest call Twilio has that no other CRM call owns", async () => {
    const { service, claims, emitFinished } = build({
      rows: [row()],
      found: [
        { providerCallSid: "CA-taken", status: "completed" },
        { providerCallSid: "CA-free", status: "ringing" },
      ],
      taken: ["CA-taken"],
    });
    expect(await service.settleExpiredUnconfirmed(now)).toBe(1);
    expect(claims[0]).toMatchObject({ providerCallSid: "CA-free", unconfirmed: false });
    expect(emitFinished).not.toHaveBeenCalled();
  });

  it("fails it once when Twilio answers with nothing usable, with one final outcome and the campaign target released", async () => {
    const { service, claims, emitFinished, prisma } = build({ rows: [row()], found: [{ providerCallSid: "CA-taken", status: "completed" }], taken: ["CA-taken"] });
    expect(await service.settleExpiredUnconfirmed(now)).toBe(1);
    expect(claims[0]).toMatchObject({ status: "FAILED", unconfirmed: false });
    expect(emitFinished).toHaveBeenCalledTimes(1);
    expect(emitFinished).toHaveBeenCalledWith("org-1", "oc-1", "FAILED");
    expect(prisma.campaignTarget.updateMany).toHaveBeenCalled();
  });

  it("counts a failed link as not found instead of staying unconfirmed", async () => {
    const { service, emitFinished } = build({ rows: [row()], found: [{ providerCallSid: "CA-1", status: "ringing" }], linkFails: true });
    expect(await service.settleExpiredUnconfirmed(now)).toBe(1); // settled as failed in the same sweep
    expect(emitFinished).toHaveBeenCalledTimes(1);
  });

  it("waits while Twilio cannot be asked, and fails after the hard limit", async () => {
    const early = build({ rows: [row()], found: new Error("down") });
    expect(await early.service.settleExpiredUnconfirmed(now)).toBe(0);
    expect(early.emitFinished).not.toHaveBeenCalled();

    const late = build({ rows: [row({ unconfirmedAt: new Date(now.getTime() - 11 * 60_000) })], found: new Error("down") });
    expect(await late.service.settleExpiredUnconfirmed(now)).toBe(1);
    expect(late.emitFinished).toHaveBeenCalledTimes(1);
  });

  it("asks Twilio once per organisation when it is down, and other organisations are still handled", async () => {
    const rows = [row({ id: "a1" }), row({ id: "a2" }), row({ id: "b1", organizationId: "org-2" })];
    const { service, provider } = build({ rows, found: new Error("down") });
    await service.settleExpiredUnconfirmed(now);
    expect(provider.findCall).toHaveBeenCalledTimes(2); // org-1 once (second row skips), org-2 once
  });

  it("puts organisations whose look-up failed in the previous sweep at the back of the queue", async () => {
    const rows = Array.from({ length: 11 }, (_v, i) => row({ id: `r${i}`, organizationId: `org-${i}` }));
    const { service, prisma, provider } = build({ rows, found: new Error("down") });
    // 11 organisations, all down: only 10 are handled in the first sweep (org-10 waits)
    await service.settleExpiredUnconfirmed(now);
    expect(provider.findCall).toHaveBeenCalledTimes(10);
    // the second sweep starts with the one that was left out, not with the ten that failed
    provider.findCall.mockClear();
    prisma.outboundCall.groupBy.mockImplementation(async () => rows.map((r) => ({ organizationId: r.organizationId })));
    const asked: string[] = [];
    provider.findCall.mockImplementation(async (input: any) => {
      asked.push(input.organizationId);
      throw new Error("down");
    });
    await service.settleExpiredUnconfirmed(now);
    expect(asked).toContain("org-10");
  });
});
