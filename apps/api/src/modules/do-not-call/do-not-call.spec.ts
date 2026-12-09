import { ConflictException } from "@nestjs/common";
import { OutboundCallService } from "../outbound-call/outbound-call.service";
import { DoNotCallService } from "./do-not-call.service";

function listPrisma(initial: Array<{ organizationId: string; phone: string }> = []) {
  const rows = [...initial];
  return {
    rows,
    doNotCall: {
      findUnique: jest.fn(async ({ where }: { where: { organizationId_phone: { organizationId: string; phone: string } } }) =>
        rows.find(
          (row) =>
            row.organizationId === where.organizationId_phone.organizationId &&
            row.phone === where.organizationId_phone.phone,
        ) ?? null,
      ),
      createMany: jest.fn(async ({ data }: { data: Array<{ organizationId: string; phone: string }> }) => {
        let count = 0;
        for (const item of data) {
          if (!rows.some((row) => row.organizationId === item.organizationId && row.phone === item.phone)) {
            rows.push(item);
            count += 1;
          }
        }
        return { count };
      }),
    },
  };
}

describe("DoNotCallService", () => {
  it("blocks only inside the organisation and treats number formats alike", async () => {
    const prisma = listPrisma([{ organizationId: "org-a", phone: "+14165550123" }]);
    const service = new DoNotCallService(prisma as never);

    expect(await service.isBlocked("org-a", "+14165550123")).toBe(true);
    expect(await service.isBlocked("org-a", "+1 (416) 555-0123")).toBe(true);
    expect(await service.isBlocked("org-b", "+14165550123")).toBe(false);
    expect(await service.isBlocked("org-a", "+14165550999")).toBe(false);
    expect(await service.isBlocked("org-a", null)).toBe(false);
    await expect(service.assertCallable("org-a", "+14165550123")).rejects.toBeInstanceOf(ConflictException);
    await expect(service.assertCallable("org-b", "+14165550123")).resolves.toBeUndefined();
  });

  it("adds numbers once, normalised and de-duplicated, and reports duplicates", async () => {
    const prisma = listPrisma([{ organizationId: "org-a", phone: "+14165550123" }]);
    const service = new DoNotCallService(prisma as never);

    const result = await service.addMany("org-a", ["+14165550123", "+14165550124", "+1 416 555 0124", "garbage"], {
      reason: "asked",
      source: "INTEGRATION",
    });

    expect(result).toEqual({ added: 1, alreadyListed: 1 });
    expect(prisma.rows.map((row) => row.phone).sort()).toEqual(["+14165550123", "+14165550124"]);
  });
});

describe("every outbound path refuses a listed number", () => {
  const prisma = {
    outboundCall: { create: jest.fn(), count: jest.fn(), update: jest.fn() },
    lead: { findFirst: jest.fn() },
    agent: { findFirst: jest.fn() },
    customerProfile: { findFirst: jest.fn() },
    phoneNumber: { findFirst: jest.fn() },
    call: { upsert: jest.fn() },
    auditEvent: { create: jest.fn() },
  };
  const provider = { startCall: jest.fn() };
  const customers = { resolveCustomer: jest.fn() };
  const doNotCall = new DoNotCallService(listPrisma([{ organizationId: "org-1", phone: "+14165550100" }]) as never);
  const service = new OutboundCallService(
    prisma as never,
    provider as never,
    customers as never,
    undefined,
    undefined,
    undefined,
    doNotCall,
  );

  beforeEach(() => jest.clearAllMocks());

  it("manual and campaign calls (OutboundCallService.create)", async () => {
    prisma.customerProfile.findFirst.mockResolvedValue({ id: "c1", phone: "+14165550100", contactId: "ct1" });
    prisma.agent.findFirst.mockResolvedValue({ id: "agent-1" });

    for (const source of ["MANUAL", "CAMPAIGN"] as const) {
      await expect(
        service.create(
          { organizationId: "org-1" },
          { customerProfileId: "c1", agentId: "agent-1", reasonDescription: "x", source },
        ),
      ).rejects.toMatchObject({ response: { code: "DO_NOT_CALL" } });
    }
    expect(prisma.outboundCall.create).not.toHaveBeenCalled();
    expect(provider.startCall).not.toHaveBeenCalled();
  });

  it("automation calls (startFromAutomation)", async () => {
    await expect(
      service.startFromAutomation({
        id: "e1",
        organizationId: "org-1",
        actionType: "CALL",
        customerProfile: { phone: "+14165550100" },
      } as never),
    ).rejects.toMatchObject({ response: { code: "DO_NOT_CALL" } });
    expect(prisma.outboundCall.create).not.toHaveBeenCalled();
    expect(provider.startCall).not.toHaveBeenCalled();
  });

  it("still allows an unlisted number and the same number in another organisation", async () => {
    prisma.customerProfile.findFirst.mockResolvedValue({ id: "c2", phone: "+14165550100", contactId: "ct2" });
    prisma.agent.findFirst.mockResolvedValue({ id: "agent-1" });
    prisma.phoneNumber.findFirst.mockResolvedValue(null);

    // Reaches the next check (no phone number) instead of being refused as do-not-call.
    await expect(
      service.create({ organizationId: "org-2" }, { customerProfileId: "c2", agentId: "agent-1", reasonDescription: "x" }),
    ).rejects.toThrow("No active phone number");
  });
});
