import { PromptTemplateService } from "./prompt-template.service";

describe("PromptTemplateService", () => {
  const prisma = {
    promptTemplate: {
      findMany: jest.fn(),
    },
    promptBlock: {
      findMany: jest.fn(),
    },
  };
  const service = new PromptTemplateService(prisma as never);

  beforeEach(() => {
    jest.clearAllMocks();
    prisma.promptBlock.findMany.mockResolvedValue([]);
  });

  it("interpolates extended lead, customer, and campaign variables in prompt templates", async () => {
    prisma.promptTemplate.findMany.mockResolvedValue([
      {
        id: "template-1",
        organizationId: null,
        industry: null,
        trigger: "LEAD_FOLLOW_UP",
        version: 1,
        name: "Outbound lead qualification",
        systemPrompt:
          "Call {{lead_name}} from {{lead_company}} at {{lead_phone}}. Email: {{lead_email}}. Source: {{lead_source}}. Notes: {{lead_notes}}. Offer: {{campaign_offer}}. Objective: {{campaign_objective}}. CTA: {{campaign_call_to_action}}. Customer notes: {{customer_notes}}.",
        blocks: [],
      },
    ]);

    const result = await service.resolve({
      organizationId: "org-1",
      promptType: "OUTBOUND_LEAD_QUALIFICATION",
      variables: {
        companyName: "Zodo AI",
        agentName: "Alex",
        agentSystemPrompt: "Represent Zodo CRM for roofers.",
        language: "en",
        industry: "Roofing",
        callReasonType: "LEAD_FOLLOW_UP",
        leadName: "Raj",
        leadCompany: "Apex Roofing",
        leadPhone: "+919876543210",
        leadEmail: "raj@apex.example",
        leadSource: "CSV_IMPORT",
        leadNotes: "Asked for faster roof estimates.",
        campaignOffer: "Generate roof estimates in minutes.",
        campaignObjective: "Book a demo.",
        campaignCallToAction: "Would you be open to a quick demo?",
        customerNotes: "Prefers concise calls.",
      },
    });

    expect(result.rendered).toContain("Raj");
    expect(result.rendered).toContain("Apex Roofing");
    expect(result.rendered).toContain("+919876543210");
    expect(result.rendered).toContain("raj@apex.example");
    expect(result.rendered).toContain("CSV_IMPORT");
    expect(result.rendered).toContain("Asked for faster roof estimates.");
    expect(result.rendered).toContain("Generate roof estimates in minutes.");
    expect(result.rendered).toContain("Book a demo.");
    expect(result.rendered).toContain("Would you be open to a quick demo?");
    expect(result.rendered).toContain("Prefers concise calls.");
  });
});
