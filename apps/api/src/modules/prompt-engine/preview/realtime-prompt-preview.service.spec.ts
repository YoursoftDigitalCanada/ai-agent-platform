import { RealtimePromptPreviewService } from "./realtime-prompt-preview.service";

describe("RealtimePromptPreviewService", () => {
  const prisma = {
    organization: { findFirst: jest.fn() },
    agent: { findFirst: jest.fn() },
    campaign: { findFirst: jest.fn() },
    lead: { findFirst: jest.fn() },
    customerProfile: { findFirst: jest.fn() },
  };
  const orchestrator = {
    build: jest.fn(),
  };
  const toolRegistry = {
    all: jest.fn(),
  };
  const service = new RealtimePromptPreviewService(
    prisma as never,
    orchestrator as never,
    { build: (context: never) => context } as never,
    toolRegistry as never,
  );

  beforeEach(() => {
    jest.clearAllMocks();
    prisma.organization.findFirst.mockResolvedValue({
      id: "org-1",
      name: "Zodo CRM",
      industry: "Roofing",
      country: "IN",
      timezone: "Asia/Kolkata",
      businessDescription: "Operating system for roofers.",
      brandVoice: "Warm and concise.",
      valueProposition: "Generate roof estimates in minutes.",
      promptInstructions: "Book qualified demos.",
    });
    prisma.agent.findFirst.mockResolvedValue({
      id: "agent-1",
      name: "Alex",
      systemPrompt: "Represent the business well.",
      language: "en",
      voice: "alloy",
      updatedAt: new Date("2026-06-29T00:00:00.000Z"),
      knowledgeBases: [],
    });
    prisma.campaign.findFirst.mockResolvedValue({
      id: "campaign-1",
      name: "Roof Demo",
      description: "Demo campaign.",
      campaignType: "SALES_OUTREACH",
      promptInstructions: "Ask if now is a good time.",
      offer: "Instant roof estimates.",
      callObjective: "Book a demo.",
      targetAudience: "Roofing owners.",
      qualificationQuestions: ["How many estimates weekly?"],
      objectionHandling: { "too busy": "Offer a short demo." },
      callToAction: "Would you like a demo?",
    });
    prisma.lead.findFirst.mockResolvedValue({
      id: "lead-1",
      status: "NEW",
      source: "CSV_IMPORT",
      notes: "Interested.",
      contact: { name: "Raj", phone: "+919876543210", email: "raj@example.com", company: "Apex Roofing" },
    });
    prisma.customerProfile.findFirst.mockResolvedValue(null);
    toolRegistry.all.mockReturnValue([{ name: "book_appointment" }, { name: "send_sms" }]);
    orchestrator.build.mockResolvedValue({
      promptType: "OUTBOUND_LEAD_QUALIFICATION",
      version: "v1",
      layers: [
        { key: "base_platform", title: "Base Platform Prompt", content: "", source: "platform", enabled: false },
        { key: "organization", title: "Organization Prompt", content: "Operating system for roofers.", source: "organization", enabled: true },
        { key: "agent_role", title: "Agent Role Prompt", content: "", source: "agent.systemPrompt", enabled: false },
        { key: "workflow", title: "Workflow Prompt", content: "Outbound workflow", source: "prompt_template", enabled: true },
        { key: "campaign", title: "Campaign Prompt", content: "Instant roof estimates.", source: "campaign", enabled: true },
        { key: "lead_customer_context", title: "Lead / Customer Context", content: "Apex Roofing", source: "crm", enabled: true },
        { key: "tool_instructions", title: "Tool Instructions", content: "Appointment booking", source: "tool_registry", enabled: true },
        { key: "memory_knowledge", title: "Memory / Knowledge", content: "Preview lead", source: "memory_injector", enabled: true },
        { key: "final_output_rules", title: "Final Realtime Output Rules", content: "Output rules", source: "platform", enabled: true },
      ],
      instructions: "Outbound workflow\n\nInstant roof estimates.",
      cacheKey: "preview",
      cacheHit: false,
    });
  });

  it("returns ordered layers, final prompt, variables, and read-only orchestrator flags", async () => {
    const result = await service.preview({ organizationId: "org-1" } as never, {
      agentId: "agent-1",
      campaignId: "campaign-1",
      leadId: "lead-1",
      callDirection: "OUTBOUND",
      outboundReasonType: "SYSTEM_TRIGGER",
    });

    expect(prisma.campaign.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "campaign-1", organizationId: "org-1" },
    }));
    expect(orchestrator.build).toHaveBeenCalledWith(expect.objectContaining({
      availableToolNames: ["book_appointment", "send_sms"],
      audit: false,
      cache: false,
    }));
    expect(result.layers.map((layer) => layer.key)).toEqual([
      "base_platform",
      "organization",
      "agent_role",
      "workflow",
      "campaign",
      "lead_customer_context",
      "tool_instructions",
      "memory_knowledge",
      "final_output_rules",
    ]);
    expect(result.layers.find((layer) => layer.key === "organization")?.content).toContain("Operating system");
    expect(result.layers.find((layer) => layer.key === "campaign")?.content).toContain("Instant roof estimates");
    expect(result.finalInstructions).toContain("Instant roof estimates");
    expect(result.variables).toMatchObject({ campaignOffer: "Instant roof estimates.", leadName: "Raj" });
  });

  it("returns warnings for missing optional preview context", async () => {
    prisma.campaign.findFirst.mockResolvedValueOnce(null);
    const result = await service.preview({ organizationId: "org-1" } as never, {
      agentId: "agent-1",
      callDirection: "OUTBOUND",
      campaignType: "SALES_OUTREACH",
    });

    expect(result.warnings).toEqual(expect.arrayContaining([
      "Outbound previews are more accurate with a leadId or customerProfileId.",
      "No campaignId was provided, so campaign-specific prompt fields are omitted.",
    ]));
  });
});
