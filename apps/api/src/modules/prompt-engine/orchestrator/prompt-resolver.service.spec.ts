import { PromptResolver } from "./prompt-resolver.service";
import type { RealtimeAgentContext } from "../../realtime/realtime.types";

describe("PromptResolver", () => {
  const resolver = new PromptResolver();

  it("selects outbound lead qualification from lead context", () => {
    expect(resolver.resolve(context({ callDirection: "OUTBOUND", leadId: "lead-1" }))).toBe(
      "OUTBOUND_LEAD_QUALIFICATION",
    );
  });

  it("selects appointment reminder from reason type", () => {
    expect(
      resolver.resolve(
        context({ callDirection: "OUTBOUND", outboundReasonType: "APPOINTMENT_REMINDER" }),
      ),
    ).toBe("APPOINTMENT_REMINDER");
  });

  it("selects review request from reason type", () => {
    expect(
      resolver.resolve(context({ callDirection: "OUTBOUND", outboundReasonType: "REVIEW_REQUEST" })),
    ).toBe("REVIEW_REQUEST");
  });

  it("selects inbound support for recognized customers", () => {
    expect(resolver.resolve(context({ callDirection: "INBOUND", customerRecognized: true }))).toBe(
      "INBOUND_SUPPORT",
    );
  });
});

function context(overrides: Partial<RealtimeAgentContext>): RealtimeAgentContext {
  return {
    organizationId: "org-1",
    callId: "call-1",
    callSessionId: "session-1",
    callerNumber: "+14165550100",
    calledNumber: "+14165550111",
    callDirection: "INBOUND",
    agentId: "agent-1",
    agentName: "Sarah",
    systemPrompt: "Be helpful.",
    language: "en",
    voice: "alloy",
    knowledgeBaseIds: [],
    ...overrides,
  };
}

