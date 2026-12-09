import { Injectable, Logger, OnModuleDestroy, Optional } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { createHash } from "node:crypto";
import { RealtimeMetricsService } from "../../common/metrics/realtime-metrics.service";
import { TelephonyProviderFactory } from "../telephony/telephony-provider.factory";
import { CrmToolService } from "../crm-tool/crm-tool.service";
import { ToolRegistryService } from "../tool/tool-registry.service";
import { RealtimeAgentContextService } from "./realtime-agent-context.service";
import { RealtimeAudioBridge } from "./realtime-audio-bridge";
import { RealtimeConnectionManager } from "./realtime-connection-manager";
import { RealtimeEventProcessor } from "./realtime-event-processor";
import { RealtimeKnowledgeService } from "./realtime-knowledge.service";
import { RealtimeSessionService, voiceTenant } from "./realtime-session.service";
import type { OpenAiRealtimeEvent, RealtimeAgentContext, RealtimeConnection } from "./realtime.types";
import { PromptOrchestrator } from "../prompt-engine/orchestrator/prompt-orchestrator.service";
import { safeSingleLine } from "../prompt-engine/orchestrator/sales-call-prompt";

@Injectable()
export class RealtimeGateway implements OnModuleDestroy {
  private readonly logger = new Logger(RealtimeGateway.name);
  private readonly active = new Map<string, RealtimeConnection>();
  private readonly starting = new Map<string, Promise<{ id: string }>>();
  private readonly terminating = new Set<string>();

  constructor(
    private readonly config: ConfigService,
    private readonly agentContext: RealtimeAgentContextService,
    private readonly connections: RealtimeConnectionManager,
    private readonly sessions: RealtimeSessionService,
    private readonly audioBridge: RealtimeAudioBridge,
    private readonly events: RealtimeEventProcessor,
    private readonly telephony: TelephonyProviderFactory,
    private readonly toolRegistry: ToolRegistryService,
    private readonly knowledge: RealtimeKnowledgeService,
    private readonly metrics: RealtimeMetricsService,
    private readonly promptOrchestrator: PromptOrchestrator,
    @Optional() private readonly crmTools?: CrmToolService,
  ) {}

  async start(input: {
    streamSid: string;
    callSid: string;
    sendToTwilio: (event: Record<string, unknown>) => boolean;
    closeTwilio: () => void;
  }) {
    const active = this.active.get(input.streamSid);
    if (active) {
      return { id: active.realtimeSessionId };
    }

    const pending = this.starting.get(input.streamSid);
    if (pending) {
      return pending;
    }

    const startPromise = this.initialize(input);
    this.starting.set(input.streamSid, startPromise);
    try {
      return await startPromise;
    } finally {
      this.starting.delete(input.streamSid);
    }
  }

  private async initialize(input: {
    streamSid: string;
    callSid: string;
    sendToTwilio: (event: Record<string, unknown>) => boolean;
    closeTwilio: () => void;
  }) {
    const contextStartedAt = this.metrics.now();
    const context = await this.agentContext.load(input.streamSid);
    this.metrics.observe("startup_context_ms", contextStartedAt);
    const sessionStartedAt = this.metrics.now();
    const createdPromise = this.sessions.create(context, input.streamSid);
    const startupKnowledgePromise = this.knowledge.startupContext(context);
    const queuedEvents: OpenAiRealtimeEvent[] = [];
    const connectionHolder: { current?: RealtimeConnection } = {};
    const connectPromise = this.connections.connect(
      input.streamSid,
      (event) => {
        if (connectionHolder.current) {
          void this.processProviderEvent(connectionHolder.current, event);
        } else {
          queuedEvents.push(event);
        }
      },
      (reason) => this.handleOpenAiClose(input.streamSid, reason),
      (reason) => this.fail(input.streamSid, reason, true),
      safetyIdentifier(context.organizationId, context.callId),
    );
    const created = await createdPromise;
    this.metrics.observe("startup_session_ms", sessionStartedAt);
    const connection: RealtimeConnection = {
      realtimeSessionId: created.session.id,
      streamSid: input.streamSid,
      callSid: input.callSid,
      conversationId: created.conversationId,
      context,
      sendToTwilio: input.sendToTwilio,
      closeTwilio: input.closeTwilio,
      endCall: async () =>
        (
          await this.telephony.forOrganization(context.organizationId, {
            organizationCountry: context.organizationCountry,
          })
        ).endCall(input.callSid, { status: "completed" }),
      ready: false,
      startupAudio: [],
      startupStartedAt: contextStartedAt,
    };
    connectionHolder.current = connection;
    connection.startupKnowledgeWarm = true;
    this.active.set(input.streamSid, connection);

    try {
      const memoryStartedAt = this.metrics.now();
      const memoryPromise = this.agentContext
        .memoryBundle(created.tenant, created.conversationId, context)
        .finally(() => this.metrics.observe("startup_memory_ms", memoryStartedAt));
      const toolsStartedAt = this.metrics.now();
      const toolsPromise = this.toolRegistry
        .availableForModel(context.organizationId)
        .finally(() => this.metrics.observe("startup_tools_ms", toolsStartedAt));
      const [connectResult, memoryBundle, tools, startupKnowledge] = await Promise.all([
        connectPromise,
        memoryPromise,
        toolsPromise,
        startupKnowledgePromise,
      ]);
      connection.startupKnowledgeWarm = startupKnowledge.warm;
      connection.coldStart = Boolean(connectResult?.cold || !startupKnowledge.warm);
      for (const queued of queuedEvents.splice(0)) {
        void this.processProviderEvent(connection, queued);
      }
      // The CRM tools exist only in a call that was started through the CRM integration (never a test call).
      const crmToolDefinitions = this.crmTools?.definitionsFor(context) ?? [];
      connection.crmTools = crmToolDefinitions.length > 0;
      const realtimeTools = [
        ...tools,
        ...this.toolRegistry.registerRealtimeTools(this.knowledge.toolFor(context)),
        ...crmToolDefinitions,
        endCallTool,
      ];
      const prompt = await this.promptOrchestrator.build({
        context,
        memoryInstructions: memoryBundle.instructions,
        startupKnowledge: startupKnowledge.text,
        availableToolNames: realtimeTools.map((tool) => tool.name),
      });
      this.connections.send(input.streamSid, {
        type: "session.update",
        session: {
          type: "realtime",
          output_modalities: ["audio"],
          instructions: context.testCall ? testCallInstructions(context) : prompt.instructions,
          ...(realtimeTools.length ? { tools: realtimeTools, tool_choice: "auto" } : {}),
          audio: {
            input: {
              format: { type: "audio/pcmu" },
              transcription: {
                model:
                  this.config.get<string>("openai.realtimeTranscriptionModel") ??
                  "gpt-4o-mini-transcribe",
                language: toIsoLanguage(context.language),
              },
              turn_detection: buildTurnDetection(this.config),
            },
            output: {
              format: { type: "audio/pcmu" },
              voice: context.voice,
            },
          },
        },
      });
      connection.ready = true;
      if (memoryBundle.customerMemory?.recognized) {
        void this.agentContext
          .recordMemoryPromptInjection(
            context,
            memoryBundle.customerMemory.customer.id,
            Boolean(memoryBundle.greetingDecision?.personalized),
          )
          .catch(() => undefined);
      }
      const hasBufferedCallerAudio = connection.startupAudio.length > 0;
      for (const payload of connection.startupAudio.splice(0)) {
        this.forwardAudio(connection, payload);
      }
      if (!hasBufferedCallerAudio) {
        this.connections.send(input.streamSid, {
          type: "response.create",
          response: {
            output_modalities: ["audio"],
            instructions: buildStartupGreetingInstructions(context, memoryBundle.greetingInstructions),
          },
        });
      } else {
        this.metrics.increment("startup_greeting_skipped_for_caller_audio");
      }
      return created.session;
    } catch (error) {
      await this.fail(input.streamSid, readError(error), true);
      throw error;
    }
  }

  media(streamSid: string, payload: string) {
    const connection = this.active.get(streamSid);
    if (!connection) {
      return;
    }
    if (connection.inputAudioOriginAt === undefined) {
      connection.inputAudioOriginAt = this.metrics.now() - pcmuDurationMs(payload);
    }
    connection.lastInputAudioAt = this.metrics.now();
    this.scheduleInputGapFill(connection);
    if (!connection.ready) {
      const maxPackets = this.config.get<number>("openai.realtimeMaxBufferedAudioPackets") ?? 100;
      if (connection.startupAudio.length >= maxPackets) {
        connection.startupAudio.shift();
      }
      connection.startupAudio.push(payload);
      return;
    }
    this.forwardAudio(connection, payload);
  }

  private forwardAudio(connection: RealtimeConnection, payload: string) {
    this.audioBridge.forwardTwilioAudio({
      streamSid: connection.streamSid,
      realtimeSessionId: connection.realtimeSessionId,
      payload,
    });
  }

  private scheduleInputGapFill(connection: RealtimeConnection, delayMs?: number) {
    if (connection.inputGapTimer) {
      return;
    }
    const gapMs = this.config.get<number>("openai.realtimeInputGapFillMs") ?? 500;
    connection.inputGapTimer = setTimeout(() => this.handleInputGap(connection), delayMs ?? gapMs);
    connection.inputGapTimer.unref?.();
  }

  private handleInputGap(connection: RealtimeConnection) {
    connection.inputGapTimer = undefined;
    if (this.active.get(connection.streamSid) !== connection) {
      return;
    }
    const gapMs = this.config.get<number>("openai.realtimeInputGapFillMs") ?? 500;
    const elapsed = this.metrics.now() - (connection.lastInputAudioAt ?? this.metrics.now());
    if (elapsed < gapMs || !connection.ready) {
      this.scheduleInputGapFill(connection, connection.ready ? gapMs - elapsed : 100);
      return;
    }

    const silenceMs = this.config.get<number>("openai.realtimeInputGapSilenceMs") ?? 600;
    const silence = Buffer.alloc(Math.ceil((8_000 * silenceMs) / 1_000), 0xff).toString("base64");
    if (this.connections.sendAudio(connection.streamSid, silence)) {
      this.sessions.recordAudioSent(connection.realtimeSessionId);
      this.metrics.increment("input_gap_silence_fills");
    }
  }

  async stop(streamSid: string) {
    const connection = this.active.get(streamSid);
    if (!connection) {
      this.connections.close(streamSid);
      return;
    }

    await this.terminate(streamSid, connection, "disconnected", "Twilio media stream ended.");
  }

  has(streamSid: string) {
    return this.active.has(streamSid);
  }

  async onModuleDestroy() {
    await Promise.allSettled(
      [...this.active.entries()].map(([streamSid, connection]) =>
        this.terminate(streamSid, connection, "disconnected", "Application shutdown."),
      ),
    );
  }

  private async handleOpenAiClose(streamSid: string, reason: string) {
    const connection = this.active.get(streamSid);
    if (!connection) {
      return;
    }
    this.logger.warn(`OpenAI Realtime disconnected: ${reason}`);
    try {
      await this.terminate(streamSid, connection, "failed", reason, true);
    } catch (error) {
      // Called with `void` by the connection manager: a rejection here would end the process.
      this.logger.error(`Could not finish a call after OpenAI closed: ${readError(error)}`);
    }
  }

  private async processProviderEvent(
    connection: RealtimeConnection,
    event: OpenAiRealtimeEvent,
  ) {
    try {
      await this.events.process(connection, event);
    } catch (error) {
      const reason = readError(error);
      this.logger.error(`OpenAI Realtime event failed: ${reason}`);
      try {
        await this.fail(connection.streamSid, reason, true);
      } catch (failure) {
        this.logger.error(`Realtime failure handling failed: ${readError(failure)}`);
      }
    }
  }

  private async fail(streamSid: string, reason: string, notifyCaller: boolean) {
    const connection = this.active.get(streamSid);
    if (!connection) {
      return;
    }
    try {
      await this.terminate(streamSid, connection, "failed", reason, notifyCaller);
    } catch (error) {
      this.logger.error(`Could not record a failed call: ${readError(error)}`);
    }
  }

  private async terminate(
    streamSid: string,
    connection: RealtimeConnection,
    outcome: "disconnected" | "failed",
    reason: string,
    notifyCaller = false,
  ) {
    if (this.terminating.has(streamSid)) {
      return;
    }
    this.terminating.add(streamSid);
    this.active.delete(streamSid);
    if (connection.inputGapTimer) {
      clearTimeout(connection.inputGapTimer);
      connection.inputGapTimer = undefined;
    }
    this.events.clear(streamSid);
    if (this.crmTools) {
      this.crmTools.forget(connection.context.callId);
      // A do-not-call record the database refused during the call is written now, as part of ending the call.
      void this.crmTools.flushDoNotCall(connection.context.callId).catch(() => undefined);
    }

    try {
      if (notifyCaller) {
        try {
          await (
            await this.telephony.forOrganization(connection.context.organizationId)
          ).endCall(connection.callSid, {
            message: "We're experiencing technical difficulties. Please try again later.",
          });
        } catch (error) {
          this.logger.error(`Unable to deliver Twilio fallback: ${readError(error)}`);
        }
      }

      this.connections.close(streamSid);
      if (outcome === "failed") {
        await this.sessions.failed(
          connection.realtimeSessionId,
          voiceTenant(connection.context.organizationId),
          connection.conversationId,
          reason,
        );
      } else {
        await this.sessions.disconnected(
          connection.realtimeSessionId,
          voiceTenant(connection.context.organizationId),
          connection.conversationId,
        );
      }
    } finally {
      connection.closeTwilio();
      this.terminating.delete(streamSid);
    }
  }
}

const endCallTool = {
  type: "function" as const,
  name: "end_call",
  description:
    "Finish the phone call only after the customer's request is complete, all confirmed actions have finished, and the customer indicates they need nothing else. The platform will deliver a brief closing sentence before disconnecting. Never use this while waiting for an answer or tool result.",
  parameters: {
    type: "object" as const,
    properties: {
      reason: {
        type: "string",
        description: "Short internal reason the conversation is complete.",
      },
    },
    required: ["reason"],
    additionalProperties: false,
  },
};

function pcmuDurationMs(base64Payload: string): number {
  return (Buffer.byteLength(base64Payload, "base64") / 8_000) * 1_000;
}

/** A business name for inside a quoted spoken script: no quotes, backticks, braces or line breaks that could end the quote. */
export function spokenName(name: string | null | undefined) {
  const cleaned = safeSingleLine(name)
    // An apostrophe inside a word (Joe's) is kept as the modifier letter U+02BC, which can not end a quote.
    .replace(/(\p{L})['\u2019](?=\p{L})/gu, "$1\u02BC")
    .replace(/["'`\u2018\u2019\u201A\u201B\u201C\u201D\u201E\u201F\u00AB\u00BB\u2039\u203A\u300C-\u300F\uFF02\uFF07{}<>\\]/g, " ")
    // eslint-disable-next-line no-control-regex -- stripping control characters is the point
    .replace(/[\u0000-\u001F\u007F-\u009F\u2028\u2029\u202A-\u202E\u2066-\u2069\u200B-\u200F]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 60)
    .trim();
  return cleaned || "the business";
}

/** The whole prompt of the owner's connection test call: say who is calling, then hang up. */
function testCallInstructions(context: RealtimeAgentContext) {
  const business = spokenName(context.organizationName);
  return [
    `TEST CALL. This is a short test call from the AI calling set-up of ${business}, placed to check that calling works.`,
    `Say exactly this and nothing else: "Hello, this is a test call from ${business}'s AI assistant. Nothing is needed from you. Goodbye."`,
    "Then use the end_call tool straight away.",
    "Do not sell, ask questions or continue the conversation. If the person speaks, say in one short sentence that this is only a test call, then end the call.",
  ].join("\n");
}

function buildStartupGreetingInstructions(
  context: RealtimeAgentContext,
  greetingInstructions?: string | null,
) {
  if (context.testCall) {
    const business = spokenName(context.organizationName);
    return `Say: "Hello, this is a test call from ${business}'s AI assistant. Nothing is needed from you. Goodbye." Then end the call with the end_call tool.`;
  }
  if (context.callDirection === "OUTBOUND") {
    return [
      languageInstruction(context.language),
      outboundStartupGreeting(context),
      "This is an outbound call that you initiated.",
      "Never thank the customer for calling. Never ask \"How may I help you?\" Never say \"Welcome to\".",
      "Do not mention internal setup, tools, or system details.",
      "Complete the sentence before stopping. Keep the greeting to one or two short sentences.",
    ].join(" ");
  }

  return [
    languageInstruction(context.language),
    greetingInstructions?.trim()
      ? greetingInstructions.trim()
      : "Greet the caller briefly and ask how you can help.",
    "Do not mention internal setup, tools, or system details.",
    "Complete the sentence before stopping. Keep the greeting to one or two short sentences.",
  ].join(" ");
}

function outboundStartupGreeting(context: RealtimeAgentContext) {
  const company = context.organizationName ?? "the business";
  const agent = context.agentName || "the AI assistant";
  const person = context.leadName ?? context.customerName ?? "the right person";
  const reason = context.outboundReasonDescription?.trim();
  const reasonType = context.outboundReasonType?.toUpperCase() ?? "";

  if (context.crmSalesCall) {
    const caller = safeSingleLine(context.crmSalesCall.callerName) || "the business";
    const lead = safeSingleLine(context.crmSalesCall.leadName) || "the right person";
    return [
      `Start by saying: "Hello, may I speak with ${lead}? This is an AI assistant calling on behalf of ${caller}."`,
      "After that, stop speaking and wait for the caller's response.",
      "Then briefly explain why you are calling, using only the sales call details in your instructions.",
    ].join(" ");
  }
  if (reasonType.includes("APPOINTMENT_REMINDER") && context.upcomingAppointmentAt) {
    return `Start by saying: "Hello ${person}, this is ${agent} from ${company}. I'm calling to remind you about your appointment."`;
  }
  if (reasonType.includes("REVIEW_REQUEST")) {
    return `Start by saying: "Hello ${person}, this is ${agent} from ${company}. I hope your recent service went well."`;
  }
  if (reasonType.includes("QUOTE")) {
    return `Start by saying: "Hello ${person}, this is ${agent} from ${company}. I'm following up on the quote we sent."`;
  }
  return [
    `Start by confirming the correct person only: "Hello, may I speak with ${person}?"`,
    "After asking that question, stop speaking and wait for the caller's response.",
    `Do not introduce yourself, explain the reason, or continue the pitch until the caller confirms they are ${person} or asks who is calling.`,
    `Only after confirmation, introduce yourself: "Hi ${person}, this is ${agent} calling from ${company}."`,
    reason ? `Then briefly explain this reason for calling: ${reason}` : "Then briefly explain why you are calling.",
  ].join(" ");
}

function languageInstruction(language: string) {
  const label = languageLabel(language);
  return `Respond naturally and concisely in ${label} only for the entire response. Do not switch languages unless the caller explicitly asks. You are speaking on a phone call.`;
}

function languageLabel(language: string) {
  const normalized = language.trim().toLowerCase();
  const map: Record<string, string> = {
    en: "English",
    "en-us": "English",
    "en-ca": "English",
    english: "English",
    hi: "Hindi",
    "hi-in": "Hindi",
    hindi: "Hindi",
  };
  return map[normalized] ?? (language.trim() || "English");
}

function buildTurnDetection(config: ConfigService) {
  const common = {
    create_response: true,
    interrupt_response: true,
  };
  if (config.get<string>("openai.realtimeVadMode") !== "server_vad") {
    return {
      type: "semantic_vad",
      eagerness: config.get<string>("openai.realtimeVadEagerness") ?? "high",
      ...common,
    };
  }
  return {
    type: "server_vad",
    threshold: config.get<number>("openai.realtimeVadThreshold") ?? 0.5,
    prefix_padding_ms: config.get<number>("openai.realtimeVadPrefixPaddingMs") ?? 300,
    silence_duration_ms: config.get<number>("openai.realtimeVadSilenceDurationMs") ?? 400,
    ...common,
  };
}

function toIsoLanguage(language: string): string {
  return language.split("-")[0]?.toLowerCase() || "en";
}

function readError(error: unknown): string {
  return error instanceof Error ? error.message : "Realtime session failed.";
}

function safetyIdentifier(organizationId: string, callId: string): string {
  return createHash("sha256").update(`${organizationId}:${callId}`).digest("hex");
}
