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
