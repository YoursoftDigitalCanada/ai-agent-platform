import { NotFoundException } from "@nestjs/common";
import { mapRealtimeVoice, RealtimeAgentContextService } from "./realtime-agent-context.service";

describe("RealtimeAgentContextService", () => {
  const sessions = {
    findCallSessionByStreamSid: jest.fn(),
    recentCustomerSummaries: jest.fn(),
  };
  const memory = {
    getPromptMemory: jest.fn(),
  };
  const service = new RealtimeAgentContextService(sessions as never, memory as never);

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("loads tenant-scoped active agent context from the call session", async () => {
    sessions.findCallSessionByStreamSid.mockResolvedValue({
      id: "call-session-1",
      callId: "call-1",
      organizationId: "org-1",
      call: {
        organizationId: "org-1",
        callerNumber: "+14165550100",
        calledNumber: "+14165550111",
        direction: "OUTBOUND",
        metadata: {},
        appointments: [],
        organization: {
          name: "Zodo CRM",
          industry: "Roofing",
          country: "IN",
          timezone: "Asia/Kolkata",
          businessDescription: "Business operating system for roofers.",
          brandVoice: "Warm and concise.",
          valueProposition: "Generate roof estimates in minutes.",
          promptInstructions: "Book qualified demos.",
        },
        agent: {
          id: "agent-1",
          name: "Reception",
          systemPrompt: "Be helpful.",
          language: "en-US",
          voice: "nova",
          status: "ACTIVE",
          deletedAt: null,
          knowledgeBases: [{ id: "kb-1" }],
        },
        outboundCall: {
          reasonType: "SYSTEM_TRIGGER",
          reasonDescription: "Campaign follow-up.",
          customerProfile: { name: "Raj", company: "Apex Roofing", notes: "Prefers mornings." },
          lead: {
            id: "lead-1",
            source: "CSV_IMPORT",
            status: "NEW",
            notes: "Asked for faster estimates.",
            contact: { name: "Raj", phone: "+919876543210", email: "raj@example.com", company: "Apex Roofing" },
          },
          campaignTarget: {
            campaign: {
              name: "Roof Estimate Demo",
              description: "Demo campaign for roofers.",
              promptInstructions: "Ask if now is a good time.",
              offer: "Instant estimates.",
              callObjective: "Book a demo.",
              targetAudience: "Roofing owners.",
              qualificationQuestions: ["How many estimates weekly?"],
              objectionHandling: { "too busy": "Offer a short demo." },
              callToAction: "Would you like a demo?",
              campaignType: "SALES_OUTREACH",
            },
          },
        },
      },
    });

    await expect(service.load("MZ123")).resolves.toEqual(
      expect.objectContaining({
        organizationId: "org-1",
        callId: "call-1",
        callerNumber: "+14165550100",
        agentId: "agent-1",
        voice: "coral",
        knowledgeBaseIds: ["kb-1"],
        organizationBusinessDescription: "Business operating system for roofers.",
        organizationBrandVoice: "Warm and concise.",
        organizationValueProposition: "Generate roof estimates in minutes.",
        organizationPromptInstructions: "Book qualified demos.",
        campaignPromptInstructions: "Ask if now is a good time.",
        campaignOffer: "Instant estimates.",
        campaignObjective: "Book a demo.",
        campaignTargetAudience: "Roofing owners.",
        campaignQualificationQuestions: ["How many estimates weekly?"],
        campaignObjectionHandling: { "too busy": "Offer a short demo." },
        campaignCallToAction: "Would you like a demo?",
      }),
    );
  });

  it("reads the CRM sales context from the outbound call metadata, and adds nothing for other calls", async () => {
    const base = {
      id: "call-session-1",
      callId: "call-1",
      organizationId: "org-1",
      call: {
        organizationId: "org-1",
        callerNumber: "+14165550100",
        calledNumber: "+14165550111",
        direction: "OUTBOUND",
        metadata: {},
        appointments: [],
        organization: { name: "Zodo CRM" },
        agent: {
          id: "agent-1",
          name: "Reception",
          systemPrompt: "Be helpful.",
          language: "en-US",
          voice: "alloy",
          status: "ACTIVE",
          deletedAt: null,
          knowledgeBases: [],
        },
        outboundCall: { reasonType: "LEAD_FOLLOW_UP", reasonDescription: "AI sales call", metadata: {} },
      },
    };
    sessions.findCallSessionByStreamSid.mockResolvedValueOnce(base);
    const plain = await service.load("MZ1");
    expect(plain).not.toHaveProperty("crmSalesCall");

    sessions.findCallSessionByStreamSid.mockResolvedValueOnce({
      ...base,
      call: {
        ...base.call,
        outboundCall: {
          ...base.call.outboundCall,
          metadata: {
            source: "CRM",
            crm: {
              lead: { name: "Priya Shah", company: "Shah Dental" },
              context: {
                product: "Website redesign",
                pitch: "We rebuild clinic sites.",
                offers: ["Free review"],
                faqs: [{ question: "How long?", answer: "Two weeks." }, { question: "bad" }],
                objections: [{ objection: "Too dear", answer: "Start small." }],
                callToAction: "a 15-minute call",
                history: "Emailed 3 Dec.",
                neverSay: ["discounts"],
                callerName: "Rakesh from Yoursoft",
              },
            },
          },
        },
      },
    });
    const crm = await service.load("MZ2");
    expect(crm.crmSalesCall).toEqual({
      callerName: "Rakesh from Yoursoft",
      leadName: "Priya Shah",
      leadCompany: "Shah Dental",
      product: "Website redesign",
      productDetails: null,
      pitch: "We rebuild clinic sites.",
      offers: ["Free review"],
      faqs: [{ question: "How long?", answer: "Two weeks." }],
      objections: [{ objection: "Too dear", answer: "Start small." }],
      callToAction: "a 15-minute call",
      history: "Emailed 3 Dec.",
      neverSay: ["discounts"],
    });
  });

  it("injects bounded prior call summaries for a returning caller", async () => {
    memory.getPromptMemory.mockResolvedValue({ summary: "", facts: [] });
    sessions.recentCustomerSummaries.mockResolvedValue([
      {
        summary: "Customer requested a roof inspection.",
        intent: "Roof inspection",
        outcome: "BOOKED_APPOINTMENT",
        nextAction: "Visit scheduled Tuesday.",
        generatedAt: new Date("2026-06-20T10:00:00Z"),
      },
    ]);

    const instructions = await service.memoryInstructions(
      { organizationId: "org-1" } as never,
      "conversation-2",
      {
        organizationId: "org-1",
        callId: "call-2",
        callSessionId: "session-2",
        callerNumber: "+14165550100",
        agentId: "agent-1",
        agentName: "Reception",
        systemPrompt: "Be helpful.",
        language: "English",
        voice: "coral",
        knowledgeBaseIds: [],
      },
    );

    expect(instructions).toContain("Recent customer call context");
    expect(instructions).toContain("roof inspection");
    expect(sessions.recentCustomerSummaries).toHaveBeenCalledWith(
      "org-1",
      "+14165550100",
      "call-2",
    );
  });

  it("rejects inactive agents and orphaned streams", async () => {
    sessions.findCallSessionByStreamSid.mockResolvedValue({
      organizationId: "org-1",
      call: {
        organizationId: "org-1",
        agent: { status: "INACTIVE", deletedAt: null },
      },
    });

    await expect(service.load("MZ123")).rejects.toBeInstanceOf(NotFoundException);
  });

  it("maps legacy agent voices to supported realtime voices", () => {
    expect(mapRealtimeVoice("fable")).toBe("verse");
    expect(mapRealtimeVoice("onyx")).toBe("cedar");
    expect(mapRealtimeVoice("nova")).toBe("coral");
    expect(mapRealtimeVoice("unsupported")).toBe("alloy");
  });
});
