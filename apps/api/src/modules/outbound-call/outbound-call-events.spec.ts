import { OutboundCallService } from "./outbound-call.service";

const NOW = new Date("2026-12-09T15:00:00.000Z");

function call(overrides: Record<string, unknown> = {}) {
  return {
    id: "out-1",
    organizationId: "org-1",
    customerProfileId: "cust-1",
    leadId: null,
    callId: "call-1",
    agentId: "agent-1",
    reasonType: "LEAD_FOLLOW_UP",
    reasonDescription: "AI sales call",
    status: "RINGING",
    startedAt: null,
    endedAt: null,
    durationSeconds: null,
    appointmentBooked: false,
    qualified: false,
    providerCallSid: "CA1",
    metadata: { crm: {} },
    integrationClientId: "client-1",
    createdAt: NOW,
    updatedAt: NOW,
    lead: null,
    ...overrides,
  };
}

describe("OutboundCallService notifies the CRM integration", () => {
  const prisma = {
    outboundCall: { findFirst: jest.fn(), update: jest.fn() },
    call: { updateMany: jest.fn() },
    lead: { updateMany: jest.fn() },
    appointment: { findFirst: jest.fn() },
    callSummary: { findUnique: jest.fn() },
    auditEvent: { create: jest.fn() },
  };
  const provider = { cancelCall: jest.fn(), leaveVoicemailOrHangUp: jest.fn() };
  const events = { emitFinished: jest.fn(async () => null) };
  const service = new OutboundCallService(
    prisma as never,
    provider as never,
    {} as never,
    undefined,
    undefined,
    undefined,
    undefined,
    events as never,
  );

  beforeEach(() => {
    jest.clearAllMocks();
    prisma.appointment.findFirst.mockResolvedValue(null);
    prisma.callSummary.findUnique.mockResolvedValue(null);
  });

  it.each([
    ["no-answer", "NO_ANSWER"],
    ["busy", "BUSY"],
    ["failed", "FAILED"],
    ["completed", "COMPLETED"],
  ])("emits call.finished when the provider reports %s", async (providerStatus, expected) => {
    prisma.outboundCall.findFirst.mockResolvedValue(call());
    prisma.outboundCall.update.mockResolvedValue(call({ status: expected, durationSeconds: 5, endedAt: NOW }));

    await service.handleStatusCallback({ providerCallSid: "CA1", callStatus: providerStatus, durationSeconds: 5 });

    expect(events.emitFinished).toHaveBeenCalledWith("org-1", "out-1", expected);
  });

  it("does not emit for a non-terminal status", async () => {
    prisma.outboundCall.findFirst.mockResolvedValue(call({ status: "DIALING" }));
    prisma.outboundCall.update.mockResolvedValue(call({ status: "RINGING" }));
    await service.handleStatusCallback({ providerCallSid: "CA1", callStatus: "ringing" });
    expect(events.emitFinished).not.toHaveBeenCalled();
  });

  it("emits call.finished with VOICEMAIL when a machine answers", async () => {
    prisma.outboundCall.findFirst.mockResolvedValue(call());
    prisma.outboundCall.update.mockResolvedValue(call({ status: "VOICEMAIL", endedAt: NOW }));
    await service.handleStatusCallback({ providerCallSid: "CA1", callStatus: "in-progress", answeredBy: "machine_start" });
    expect(events.emitFinished).toHaveBeenCalledWith("org-1", "out-1", "VOICEMAIL");
  });

  it("emits call.finished with CANCELLED when the call is cancelled", async () => {
    prisma.outboundCall.findFirst.mockResolvedValue(call());
    prisma.outboundCall.update.mockResolvedValue(call({ status: "CANCELLED", endedAt: NOW }));
    await service.cancel({ organizationId: "org-1" }, "out-1");
    expect(provider.cancelCall).toHaveBeenCalledWith("CA1");
    expect(events.emitFinished).toHaveBeenCalledWith("org-1", "out-1", "CANCELLED");
  });

  it("a terminal status is final: a different later terminal callback changes nothing and emits nothing", async () => {
    for (const [stored, later] of [["VOICEMAIL", "completed"], ["CANCELLED", "completed"], ["COMPLETED", "failed"]] as const) {
      prisma.outboundCall.findFirst.mockResolvedValue(call({ status: stored, endedAt: NOW }));
      await service.handleStatusCallback({ providerCallSid: "CA1", callStatus: later, durationSeconds: 9 });
    }
    expect(prisma.outboundCall.update).not.toHaveBeenCalled();
    expect(events.emitFinished).not.toHaveBeenCalled();
  });

  it("keeps working when no integration event service is present", async () => {
    const plain = new OutboundCallService(prisma as never, provider as never, {} as never);
    prisma.outboundCall.findFirst.mockResolvedValue(call({ integrationClientId: null, metadata: {} }));
    prisma.outboundCall.update.mockResolvedValue(call({ status: "NO_ANSWER", integrationClientId: null, metadata: {} }));
    await expect(
      plain.handleStatusCallback({ providerCallSid: "CA1", callStatus: "no-answer" }),
    ).resolves.toBeDefined();
  });
});
