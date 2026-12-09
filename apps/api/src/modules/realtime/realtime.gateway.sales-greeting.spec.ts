import { RealtimeGateway } from "./realtime.gateway";

/** QA round 1: the spoken opening of a CRM sales call. */
describe("QA realtime gateway: CRM sales call opening", () => {
  const config = { get: jest.fn((key: string) => (key === "openai.realtimeTranscriptionModel" ? "gpt-4o-mini-transcribe" : undefined)) };
  const agentContext = {
    load: jest.fn(),
    memoryInstructions: jest.fn().mockResolvedValue(""),
    memoryBundle: jest.fn().mockResolvedValue({ instructions: "", customerMemory: null, greetingInstructions: null, greetingDecision: null }),
    recordMemoryPromptInjection: jest.fn().mockResolvedValue(undefined),
  };
  const connections = { connect: jest.fn().mockResolvedValue({ cold: false }), send: jest.fn(), sendAudio: jest.fn().mockReturnValue(true), close: jest.fn() };
  const sessions = { create: jest.fn(), failed: jest.fn(), disconnected: jest.fn(), recordAudioSent: jest.fn() };
  const provider = { endCall: jest.fn().mockResolvedValue(undefined) };
  const metrics = { now: jest.fn(() => performance.now()), observe: jest.fn(), increment: jest.fn() };
  const gateway = new RealtimeGateway(
    config as never,
    agentContext as never,
    connections as never,
    sessions as never,
    { forwardTwilioAudio: jest.fn() } as never,
    { process: jest.fn(), clear: jest.fn() } as never,
    { resolve: jest.fn(() => provider), forOrganization: jest.fn(async () => provider) } as never,
    { availableForModel: jest.fn().mockResolvedValue([]), registerRealtimeTools: jest.fn((tools: unknown[]) => tools) } as never,
    { startupContext: jest.fn().mockResolvedValue({ text: "", warm: true }), toolFor: jest.fn().mockReturnValue([]) } as never,
    metrics as never,
    { build: jest.fn().mockResolvedValue({ instructions: "Prompt Engine instructions", promptType: "OUTBOUND_SALES", version: "t", cacheKey: "t", cacheHit: false }) } as never,
  );

  let streamCounter = 0;
  async function openingFor(extra: Record<string, unknown>) {
    agentContext.load.mockResolvedValue({
      organizationId: "org-1",
      callId: "call-1",
      callSessionId: "cs-1",
      agentId: "agent-1",
      agentName: "Maya",
      systemPrompt: "Be helpful.",
      language: "en-US",
      voice: "alloy",
      knowledgeBaseIds: [],
      callDirection: "OUTBOUND",
      organizationName: "Platform Tenant Ltd",
      customerName: "Priya Shah",
      leadName: "Priya Shah",
      outboundReasonType: "LEAD_FOLLOW_UP",
      outboundReasonDescription: "AI sales call for Priya Shah: Website redesign",
      ...extra,
    });
    sessions.create.mockResolvedValue({ session: { id: "rt-1" }, conversationId: "conv-1", tenant: { organizationId: "org-1" } });
    connections.send.mockClear();
    streamCounter += 1;
    await gateway.start({ streamSid: `MZQA${streamCounter}`, callSid: `CAQA${streamCounter}`, sendToTwilio: jest.fn().mockReturnValue(true), closeTwilio: jest.fn() });
    const create = connections.send.mock.calls.find(([, event]) => event.type === "response.create")?.[1] as { response?: { instructions?: string } } | undefined;
    return create?.response?.instructions ?? "";
  }

  const crm = {
    callerName: "Rakesh from Yoursoft Digital",
    leadName: "Priya Shah",
    leadCompany: null,
    product: "Website redesign",
    productDetails: null,
    pitch: null,
    offers: [],
    faqs: [],
    objections: [],
    callToAction: "a 15-minute call",
    history: null,
    neverSay: [],
  };

  it("P3-BUG-3: the forced first words of a CRM sales call say it is an AI assistant calling on behalf of the CRM's caller name", async () => {
    const instructions = await openingFor({ crmSalesCall: crm });
    expect(instructions).toContain("Priya Shah");
    // Spec P3: say at the start that it is an AI assistant calling on behalf of the business.
    expect(instructions).toMatch(/AI assistant/i);
    expect(instructions).toContain("Rakesh from Yoursoft Digital");
    // The platform organisation name must not be presented as the caller.
    expect(instructions).not.toContain("Platform Tenant Ltd");
  });

  it("leaves the opening of a non-CRM outbound call unchanged", async () => {
    const instructions = await openingFor({});
    expect(instructions).toContain("may I speak with Priya Shah");
    expect(instructions).toContain("calling from Platform Tenant Ltd");
  });
});
