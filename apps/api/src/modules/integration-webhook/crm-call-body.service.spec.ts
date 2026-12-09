import { CrmCallBodyService } from "./crm-call-body.service";

function setup(overrides: { summary?: unknown; segments?: unknown[]; recording?: unknown; call?: unknown } = {}) {
  const outbound = {
    id: "out-1",
    callId: "call-1",
    externalLeadId: "lead-1",
    idempotencyKey: "enr-1:attempt-1",
    status: "COMPLETED",
    durationSeconds: 143,
    metadata: { crm: { lead: { timezone: "America/Toronto" } } },
    organization: { timezone: "Asia/Kolkata" },
  };
  const prisma = {
    outboundCall: { findFirst: jest.fn(async () => (overrides.call === undefined ? outbound : overrides.call)) },
    callSummary: { findFirst: jest.fn(async () => overrides.summary ?? null) },
    callTranscriptSegment: { findMany: jest.fn(async () => overrides.segments ?? []) },
    callRecording: { findFirst: jest.fn(async () => overrides.recording ?? null) },
  };
  return { service: new CrmCallBodyService(prisma as never), prisma };
}

describe("CrmCallBodyService", () => {
  it("builds the full body for a summarised call", async () => {
    const { service } = setup({
      summary: {
        summary: "Wants a call Friday.",
        nextAction: "Call Friday 3pm",
        sentiment: "POSITIVE",
        salesOutcome: "CALLBACK_REQUESTED",
        callbackAt: new Date("2026-12-18T20:00:00Z"),
      },
      segments: [
        { speaker: "ASSISTANT", text: "Hi, I'm an AI assistant.", startMs: 1200 },
        { speaker: "USER", text: "Call me Friday at 3.", startMs: 12_400 },
        { speaker: "SYSTEM", text: "internal", startMs: 13_000 },
        { speaker: "USER", text: "   ", startMs: 14_000 },
      ],
      recording: { id: "rec-1" },
    });

    expect(await service.build("org-1", "out-1")).toEqual({
      callId: "out-1",
      externalLeadId: "lead-1",
      idempotencyKey: "enr-1:attempt-1",
      status: "COMPLETED",
      durationSeconds: 143,
      salesOutcome: "CALLBACK_REQUESTED",
      callbackAt: "2026-12-18T15:00:00-05:00",
      summary: "Wants a call Friday.",
      nextAction: "Call Friday 3pm",
      sentiment: "POSITIVE",
      transcript: [
        { speaker: "agent", text: "Hi, I'm an AI assistant.", at: 1.2 },
        { speaker: "lead", text: "Call me Friday at 3.", at: 12.4 },
      ],
      hasRecording: true,
    });
  });

  it("returns status and duration only, with nulls and an empty transcript, before a summary exists", async () => {
    const { service } = setup({ call: { id: "out-1", callId: null, externalLeadId: "l", idempotencyKey: "k", status: "NO_ANSWER", durationSeconds: 0, metadata: {}, organization: { timezone: "America/Toronto" } } });
    expect(await service.build("org-1", "out-1")).toEqual({
      callId: "out-1",
      externalLeadId: "l",
      idempotencyKey: "k",
      status: "NO_ANSWER",
      durationSeconds: 0,
      salesOutcome: null,
      callbackAt: null,
      summary: null,
      nextAction: null,
      sentiment: null,
      transcript: [],
      hasRecording: false,
    });
  });

  it("scopes every query to the organisation and returns null for an unknown call", async () => {
    const { service, prisma } = setup();
    await service.build("org-1", "out-1");
    expect(prisma.outboundCall.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "out-1", organizationId: "org-1" } }),
    );
    expect(prisma.callSummary.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ organizationId: "org-1" }) }),
    );
    expect(prisma.callRecording.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ organizationId: "org-1" }) }),
    );
    const { service: missing } = setup({ call: null });
    expect(await missing.build("org-2", "out-1")).toBeNull();
  });
});
