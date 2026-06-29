import { PromptAuditService } from "../audit/prompt-audit.service";
import { PromptCacheService } from "../cache/prompt-cache.service";
import { PromptMemoryInjector } from "../memory/prompt-memory-injector.service";
import { PromptTemplateService } from "../templates/prompt-template.service";
import { PromptVariableService } from "../variables/prompt-variable.service";
import { PromptVersionService } from "../versioning/prompt-version.service";
import { PromptOrchestrator } from "./prompt-orchestrator.service";
import { PromptResolver } from "./prompt-resolver.service";
import type { RealtimeAgentContext } from "../../realtime/realtime.types";

describe("PromptOrchestrator", () => {
  const cache = {
    key: jest.fn(() => "prompt-key"),
    get: jest.fn(),
    set: jest.fn(),
  } as unknown as jest.Mocked<PromptCacheService>;
  const audit = {
    record: jest.fn().mockResolvedValue({}),
  } as unknown as jest.Mocked<PromptAuditService>;
  const templates = {
    resolve: jest.fn(),
  } as unknown as jest.Mocked<PromptTemplateService>;
  const orchestrator = new PromptOrchestrator(
    new PromptResolver(),
    templates,
    new PromptVariableService(),
    new PromptMemoryInjector(),
    cache,
    audit,
    new PromptVersionService(),
  );

  beforeEach(() => {
    jest.clearAllMocks();
    cache.get.mockResolvedValue(null);
    templates.resolve.mockResolvedValue({
      id: "default-outbound-sales-en",
      version: 1,
      name: "Default Outbound Lead Qualification",
      rendered:
        "You are Sarah. This is an outbound call. You initiated this call. Never thank the customer for calling. Agent-specific instructions are the source of truth: {{agent_system_prompt}}. Speak with John.",
      blocks: [],
      fallback: false,
    });
  });

  it("builds an outbound lead prompt without inbound greeting rules", async () => {
    const result = await orchestrator.build({
      context: context({
        callDirection: "OUTBOUND",
        leadId: "lead-1",
        leadName: "John",
        organizationName: "Zodo AI",
        outboundReasonDescription: "Follow up with a new lead.",
      }),
      memoryInstructions: "Recent summary: asked for pricing.",
      startupKnowledge: "Zodo AI books appointments.",
    });

    expect(result.promptType).toBe("OUTBOUND_LEAD_QUALIFICATION");
    expect(templates.resolve).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: "org-1", promptType: "OUTBOUND_LEAD_QUALIFICATION" }),
    );
    expect(result.instructions).toContain("You initiated this call");
    expect(result.instructions).toContain("Never thank the customer for calling");
    expect(result.instructions).toContain("John");
    expect(result.instructions).toContain("Recent summary");
    expect(result.instructions).not.toContain("Greet the caller briefly and ask how you can help");
  });

  it("returns explicit prompt layers in realtime assembly order", async () => {
    const result = await orchestrator.build({
      context: context({
        callDirection: "OUTBOUND",
        leadId: "lead-1",
        leadName: "John",
        leadCompany: "ABC Roofing",
        campaignName: "Roof Estimate Demo",
        campaignOffer: "Generate roof estimates in minutes.",
        outboundReasonDescription: "Customer follow-up call.",
      }),
      memoryInstructions: "Recent summary: asked for pricing.",
      startupKnowledge: "Zodo AI books appointments.",
    });

    expect(result.layers?.map((layer) => layer.key)).toEqual([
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
    expect(result.layers?.find((layer) => layer.key === "workflow")?.content).toContain("You initiated this call");
    expect(result.layers?.find((layer) => layer.key === "campaign")?.content).toContain(
      "Generate roof estimates in minutes.",
    );
    expect(result.layers?.find((layer) => layer.key === "lead_customer_context")?.content).toContain("ABC Roofing");
  });

  it("includes organization prompt fields in the Organization Prompt layer", async () => {
    const result = await orchestrator.build({
      context: context({
        organizationName: "Zodo CRM",
        organizationIndustry: "Roofing",
        organizationCountry: "IN",
        organizationTimezone: "Asia/Kolkata",
        organizationBusinessDescription: "Business operating system for roofing companies.",
        organizationBrandVoice: "Confident, warm, and concise.",
        organizationValueProposition: "Generate roof estimates in minutes.",
        organizationPromptInstructions: "Focus on booking qualified demos.",
      }),
    });

    const organizationLayer = result.layers?.find((layer) => layer.key === "organization");
    expect(organizationLayer?.content).toContain("Zodo CRM");
    expect(organizationLayer?.content).toContain("Business operating system for roofing companies.");
    expect(organizationLayer?.content).toContain("Confident, warm, and concise.");
    expect(organizationLayer?.content).toContain("Generate roof estimates in minutes.");
    expect(organizationLayer?.content).toContain("Focus on booking qualified demos.");
  });

  it("includes campaign prompt fields in the Campaign Prompt layer", async () => {
    const result = await orchestrator.build({
      context: context({
        callDirection: "OUTBOUND",
        campaignName: "Roof Estimate Demo",
        campaignDescription: "Demo campaign for roofers.",
        campaignPromptInstructions: "Ask if now is a good time before pitching.",
        campaignOffer: "Instant roof estimates.",
        campaignObjective: "Book a product demo.",
        campaignTargetAudience: "Roofing owners.",
        campaignQualificationQuestions: ["How many estimates do you send weekly?"],
        campaignObjectionHandling: { "too busy": "Offer a 15-minute demo." },
        campaignCallToAction: "Would you be open to a demo?",
      }),
    });

    const campaignLayer = result.layers?.find((layer) => layer.key === "campaign");
    expect(campaignLayer?.content).toContain("Roof Estimate Demo");
    expect(campaignLayer?.content).toContain("Demo campaign for roofers.");
    expect(campaignLayer?.content).toContain("Ask if now is a good time before pitching.");
    expect(campaignLayer?.content).toContain("Instant roof estimates.");
    expect(campaignLayer?.content).toContain("Book a product demo.");
    expect(campaignLayer?.content).toContain("Roofing owners.");
    expect(campaignLayer?.content).toContain("How many estimates do you send weekly?");
    expect(campaignLayer?.content).toContain("too busy: Offer a 15-minute demo.");
    expect(campaignLayer?.content).toContain("Would you be open to a demo?");
  });

  it("omits empty organization and campaign fields from prompt layers", async () => {
    const result = await orchestrator.build({
      context: context({
        organizationBusinessDescription: "",
        organizationBrandVoice: null,
        organizationValueProposition: "",
        organizationPromptInstructions: null,
        campaignName: null,
        campaignDescription: "",
        campaignPromptInstructions: null,
        campaignOffer: "",
        campaignObjective: null,
        campaignTargetAudience: "",
        campaignQualificationQuestions: [],
        campaignObjectionHandling: {},
        campaignCallToAction: null,
      }),
    });

    const organizationLayer = result.layers?.find((layer) => layer.key === "organization");
    const campaignLayer = result.layers?.find((layer) => layer.key === "campaign");
    expect(organizationLayer?.content).not.toContain("Business description:");
    expect(organizationLayer?.content).not.toContain("Brand voice:");
    expect(organizationLayer?.content).not.toContain("Value proposition:");
    expect(organizationLayer?.content).not.toContain("Organization prompt instructions:");
    expect(campaignLayer?.enabled).toBe(false);
    expect(campaignLayer?.content).toBe("");
  });

  it("places business-specific campaign text after workflow prompt and before lead/customer context", async () => {
    const result = await orchestrator.build({
      context: context({
        callDirection: "OUTBOUND",
        leadCompany: "Apex Roofing",
        campaignOffer: "Generate roof estimates in minutes.",
      }),
    });

    expect(result.instructions.indexOf("You initiated this call")).toBeLessThan(
      result.instructions.indexOf("Generate roof estimates in minutes."),
    );
    expect(result.instructions.indexOf("Generate roof estimates in minutes.")).toBeLessThan(
      result.instructions.indexOf("Apex Roofing"),
    );
  });

  it("adds booking tool instructions for demo booking campaigns", async () => {
    const result = await orchestrator.build({
      context: context({
        callDirection: "OUTBOUND",
        campaignObjective: "Book a product demo.",
      }),
      availableToolNames: ["book_appointment"],
    });

    const toolLayer = result.layers?.find((layer) => layer.key === "tool_instructions");
    expect(toolLayer?.enabled).toBe(true);
    expect(toolLayer?.content).toContain("Appointment booking");
    expect(toolLayer?.content).toContain("Never claim the appointment is booked unless the booking tool confirms success");
  });

  it("omits irrelevant tool instructions when no tools or tool-relevant objective are present", async () => {
    const result = await orchestrator.build({
      context: context({
        callDirection: "INBOUND",
        campaignObjective: null,
        campaignPromptInstructions: null,
        campaignCallToAction: null,
      }),
      availableToolNames: [],
    });

    const toolLayer = result.layers?.find((layer) => layer.key === "tool_instructions");
    expect(toolLayer?.enabled).toBe(false);
    expect(toolLayer?.content).toBe("");
  });

  it("keeps tenant campaign prompt data isolated by variable fingerprint", async () => {
    await orchestrator.build({
      context: context({
        organizationId: "org-1",
        campaignOffer: "Org one offer.",
      }),
    });
    await orchestrator.build({
      context: context({
        organizationId: "org-2",
        campaignOffer: "Org two offer.",
      }),
    });

    expect(cache.key).toHaveBeenNthCalledWith(1, expect.arrayContaining(["org-1", expect.stringContaining("Org one offer.")]));
    expect(cache.key).toHaveBeenNthCalledWith(2, expect.arrayContaining(["org-2", expect.stringContaining("Org two offer.")]));
  });

  it("keeps selected workflow prompt and memory knowledge in final instructions", async () => {
    const result = await orchestrator.build({
      context: context({
        callDirection: "OUTBOUND",
        leadId: "lead-1",
        leadName: "John",
      }),
      memoryInstructions: "Recent summary: asked for pricing.",
      startupKnowledge: "Startup knowledge: demo bookings are available this week.",
    });

    expect(result.instructions).toContain("You initiated this call");
    expect(result.instructions).toContain("Startup knowledge: demo bookings are available this week.");
    expect(result.instructions).toContain("Recent summary: asked for pricing.");
    expect(result.layers?.find((layer) => layer.key === "memory_knowledge")?.content).toContain(
      "Supplemental startup knowledge",
    );
    expect(result.instructions).toContain(
      "Current task: continue this live conversation naturally and accomplish the selected prompt objective.",
    );
    expect(result.instructions).toContain(
      "Output rules: speak only what the customer should hear. Never narrate internal actions.",
    );
  });

  it("adds agent role as a separate layer only when the workflow template did not already include it", async () => {
    templates.resolve.mockResolvedValueOnce({
      id: "minimal-workflow",
      version: 1,
      name: "Minimal workflow",
      rendered: "This is an outbound call. Confirm the right person and ask one question at a time.",
      blocks: [],
      fallback: false,
    });

    const result = await orchestrator.build({
      context: context({
        callDirection: "OUTBOUND",
        leadId: "lead-1",
        systemPrompt: "Represent Zodo CRM for roofers and book a demo when the lead is interested.",
      }),
    });

    const agentLayer = result.layers?.find((layer) => layer.key === "agent_role");
    expect(agentLayer?.enabled).toBe(true);
    expect(agentLayer?.content).toContain("Represent Zodo CRM");
    expect(result.instructions.indexOf("Represent Zodo CRM")).toBeLessThan(
      result.instructions.indexOf("This is an outbound call"),
    );
  });

  it("prioritizes the agent business offer over generic startup knowledge", async () => {
    templates.resolve.mockResolvedValueOnce({
      id: "default-outbound-sales-en",
      version: 1,
      name: "Default Outbound Lead Qualification",
      rendered:
        "You are Sarah. This is an outbound call. Agent-specific instructions are the source of truth: You represent Zodo CRM, a business operating system for roofing companies that can generate roof estimates in minutes.",
      blocks: [],
      fallback: false,
    });

    const result = await orchestrator.build({
      context: context({
        callDirection: "OUTBOUND",
        leadId: "lead-1",
        leadName: "John",
        organizationName: "Zodo AI",
        systemPrompt:
          "You represent Zodo CRM, a business operating system for roofing companies that can generate roof estimates in minutes.",
      }),
      startupKnowledge: "Zodo AI is an AI Employee Platform for businesses.",
    });

    expect(templates.resolve).toHaveBeenCalled();
    expect(result.instructions.indexOf("Zodo CRM")).toBeGreaterThanOrEqual(0);
    expect(result.instructions.indexOf("Zodo CRM")).toBeLessThan(
      result.instructions.indexOf("Zodo AI is an AI Employee Platform"),
    );
    expect(result.instructions).toContain("Agent-specific instructions are the source of truth");
    expect(result.instructions).toContain("roof estimates in minutes");
  });

  it("uses cached base prompt while still injecting per-call memory", async () => {
    cache.get.mockResolvedValue("Cached base prompt");
    templates.resolve.mockResolvedValue({
      id: "default-inbound-receptionist-en",
      version: 1,
      name: "Default Inbound Receptionist",
      rendered: "Fresh base prompt",
      blocks: [],
      fallback: false,
    });

    const result = await orchestrator.build({
      context: context({ callDirection: "INBOUND", customerRecognized: true }),
      memoryInstructions: "Customer memory: returning caller.",
    });

    expect(result.cacheHit).toBe(true);
    expect(result.instructions).toContain("Cached base prompt");
    expect(result.instructions).toContain("returning caller");
    expect(cache.set).not.toHaveBeenCalled();
  });
});

function context(overrides: Partial<RealtimeAgentContext>): RealtimeAgentContext {
  return {
    organizationId: "org-1",
    organizationName: "Acme Services",
    organizationIndustry: "Home Services",
    organizationCountry: "CA",
    organizationTimezone: "America/Toronto",
    callId: "call-1",
    callSessionId: "session-1",
    callerNumber: "+14165550100",
    calledNumber: "+14165550111",
    callDirection: "INBOUND",
    agentId: "agent-1",
    agentName: "Sarah",
    agentUpdatedAt: "2026-06-29T00:00:00.000Z",
    systemPrompt: "Be warm and concise.",
    language: "en",
    voice: "alloy",
    knowledgeBaseIds: [],
    ...overrides,
  };
}
