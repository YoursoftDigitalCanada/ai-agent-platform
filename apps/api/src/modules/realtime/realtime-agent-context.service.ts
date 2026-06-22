import { Injectable, NotFoundException } from "@nestjs/common";
import { MemoryService } from "../memory/memory.service";
import type { TenantContext } from "../tenant/tenant.service";
import type { RealtimeAgentContext, RealtimeVoice } from "./realtime.types";
import { RealtimeSessionRepository } from "./repositories/realtime-session.repository";

@Injectable()
export class RealtimeAgentContextService {
  constructor(
    private readonly sessions: RealtimeSessionRepository,
    private readonly memory: MemoryService,
  ) {}

  async load(streamSid: string) {
    const callSession = await this.sessions.findCallSessionByStreamSid(streamSid);
    if (
      !callSession ||
      callSession.organizationId !== callSession.call.organizationId ||
      callSession.call.agent.status !== "ACTIVE" ||
      callSession.call.agent.deletedAt
    ) {
      throw new NotFoundException("Active agent context not found for media stream.");
    }

    const agent = callSession.call.agent;
    const context: RealtimeAgentContext = {
      organizationId: callSession.organizationId,
      callId: callSession.callId,
      callSessionId: callSession.id,
      callerNumber: callSession.call.callerNumber,
      agentId: agent.id,
      agentName: agent.name,
      agentUpdatedAt: agent.updatedAt?.toISOString(),
      systemPrompt: agent.systemPrompt,
      language: agent.language,
      voice: mapRealtimeVoice(agent.voice),
      knowledgeBaseIds: agent.knowledgeBases.map((knowledgeBase) => knowledgeBase.id),
      knowledgeBaseUpdatedAt: agent.knowledgeBases
        .map((knowledgeBase) => knowledgeBase.updatedAt?.toISOString())
        .filter((value): value is string => Boolean(value)),
    };

    return context;
  }

  async memoryInstructions(
    context: TenantContext,
    conversationId: string,
    realtime?: RealtimeAgentContext,
  ) {
    const [memory, priorSummaries] = await Promise.all([
      this.memory.getPromptMemory(context, conversationId),
      realtime?.callerNumber
        ? this.sessions.recentCustomerSummaries(
            context.organizationId,
            realtime.callerNumber,
            realtime.callId,
          )
        : Promise.resolve([]),
    ]);
    const facts = memory.facts.map((fact) => `${fact.factKey}: ${fact.factValue}`).join("\n");
    const priorCalls = priorSummaries
      .map(
        (summary) =>
          `${summary.generatedAt.toISOString()}: ${summary.summary} Intent: ${summary.intent}. Outcome: ${summary.outcome}.${summary.nextAction ? ` Next action: ${summary.nextAction}` : ""}`,
      )
      .join("\n");

    return [
      memory.summary ? `Conversation memory:\n${memory.summary}` : "",
      facts ? `Known facts:\n${facts}` : "",
      priorCalls
        ? `Recent customer call context:\n${priorCalls}\nUse this only for relevant personalization. Do not assume old details are still current.`
        : "",
    ]
      .filter(Boolean)
      .join("\n\n");
  }
}

export function mapRealtimeVoice(voice: string): RealtimeVoice {
  const normalized = voice.toLowerCase();
  if (
    normalized === "alloy" ||
    normalized === "echo" ||
    normalized === "shimmer" ||
    normalized === "verse" ||
    normalized === "cedar" ||
    normalized === "coral"
  ) {
    return normalized;
  }

  const legacyMap: Record<string, RealtimeVoice> = {
    fable: "verse",
    onyx: "cedar",
    nova: "coral",
  };
  return legacyMap[normalized] ?? "alloy";
}
