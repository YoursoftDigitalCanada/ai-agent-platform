import { RealtimeGateway } from "./realtime.gateway";

describe("RealtimeGateway reliability", () => {
  const config = {
    get: jest.fn((key: string) =>
      key === "openai.realtimeTranscriptionModel" ? "gpt-4o-mini-transcribe" : undefined,
    ),
  };
  const agentContext = {
    load: jest.fn(),
    memoryInstructions: jest.fn().mockResolvedValue(""),
  };
  const connections = {
    connect: jest.fn().mockResolvedValue({ cold: false }),
    send: jest.fn(),
    close: jest.fn(),
  };
  const sessions = {
    create: jest.fn(),
    failed: jest.fn(),
    disconnected: jest.fn(),
  };
  const audioBridge = {
    forwardTwilioAudio: jest.fn(),
  };
  const events = {
    process: jest.fn(),
    clear: jest.fn(),
  };
  const twilio = {
    endCallWithMessage: jest.fn().mockResolvedValue(undefined),
  };
  const toolRegistry = {
    availableForModel: jest.fn().mockResolvedValue([]),
    registerRealtimeTools: jest.fn((tools: unknown[]) => tools),
  };
  const knowledge = {
    startupContext: jest.fn().mockResolvedValue({ text: "", warm: true }),
    toolFor: jest.fn().mockReturnValue([]),
  };
  const metrics = {
    now: jest.fn(() => performance.now()),
    observe: jest.fn(),
  };
  const gateway = new RealtimeGateway(
    config as never,
    agentContext as never,
    connections as never,
    sessions as never,
    audioBridge as never,
    events as never,
    twilio as never,
    toolRegistry as never,
    knowledge as never,
    metrics as never,
  );

  beforeEach(() => {
    jest.clearAllMocks();
    connections.connect.mockResolvedValue({ cold: false });
    agentContext.memoryInstructions.mockResolvedValue("");
    toolRegistry.availableForModel.mockResolvedValue([]);
    toolRegistry.registerRealtimeTools.mockImplementation((tools: unknown[]) => tools);
    knowledge.startupContext.mockResolvedValue({ text: "", warm: true });
    knowledge.toolFor.mockReturnValue([]);
  });

  it("keeps 50 concurrent calls isolated by stream", async () => {
    agentContext.load.mockImplementation(async (streamSid: string) => contextFor(streamSid));
    sessions.create.mockImplementation(async (context: ReturnType<typeof contextFor>) => ({
      session: { id: `realtime-${context.callSessionId}` },
      conversationId: `conversation-${context.callSessionId}`,
      tenant: { organizationId: context.organizationId },
    }));

    const starts = Array.from({ length: 50 }, (_, index) => {
      const streamSid = `MZ${index}`;
      return gateway.start({
        streamSid,
        callSid: `CA${index}`,
        sendToTwilio: jest.fn().mockReturnValue(true),
        closeTwilio: jest.fn(),
      });
    });
    await Promise.all(starts);

    expect(connections.connect).toHaveBeenCalledTimes(50);
    for (let index = 0; index < 50; index += 1) {
      expect(gateway.has(`MZ${index}`)).toBe(true);
      gateway.media(`MZ${index}`, `audio-${index}`);
      expect(audioBridge.forwardTwilioAudio).toHaveBeenCalledWith({
        streamSid: `MZ${index}`,
        realtimeSessionId: `realtime-call-session-MZ${index}`,
        payload: `audio-${index}`,
      });
    }

    await Promise.all(Array.from({ length: 50 }, (_, index) => gateway.stop(`MZ${index}`)));
  });

  it("delivers a graceful fallback and cleans up once after OpenAI failure", async () => {
    agentContext.load.mockResolvedValue(contextFor("MZFAIL"));
    sessions.create.mockResolvedValue({
      session: { id: "realtime-fail" },
      conversationId: "conversation-fail",
      tenant: { organizationId: "org-MZFAIL" },
    });
    let failConnection: ((reason: string) => Promise<void>) | undefined;
    connections.connect.mockImplementation(
      async (
        _streamSid: string,
        _onEvent: unknown,
        _onClose: unknown,
        onFailure: (reason: string) => Promise<void>,
      ) => {
        failConnection = onFailure;
      },
    );
    const closeTwilio = jest.fn();

    await gateway.start({
      streamSid: "MZFAIL",
      callSid: "CAFAIL",
      sendToTwilio: jest.fn().mockReturnValue(true),
      closeTwilio,
    });
    await failConnection?.("OpenAI disconnected");
    await failConnection?.("duplicate failure");

    expect(twilio.endCallWithMessage).toHaveBeenCalledWith(
      "CAFAIL",
      "We're experiencing technical difficulties. Please try again later.",
    );
    expect(sessions.failed).toHaveBeenCalledTimes(1);
    expect(sessions.failed).toHaveBeenCalledWith(
      "realtime-fail",
      expect.objectContaining({ organizationId: "org-MZFAIL" }),
      "conversation-fail",
      "OpenAI disconnected",
    );
    expect(closeTwilio).toHaveBeenCalledTimes(1);
    expect(gateway.has("MZFAIL")).toBe(false);
  });

  it("configures OpenAI Realtime with PCMU for Twilio media streams", async () => {
    agentContext.load.mockResolvedValue(contextFor("MZFORMAT"));
    sessions.create.mockResolvedValue({
      session: { id: "realtime-format" },
      conversationId: "conversation-format",
      tenant: { organizationId: "org-MZFORMAT" },
    });

    await gateway.start({
      streamSid: "MZFORMAT",
      callSid: "CAFORMAT",
      sendToTwilio: jest.fn().mockReturnValue(true),
      closeTwilio: jest.fn(),
    });

    expect(connections.send).toHaveBeenCalledWith(
      "MZFORMAT",
      expect.objectContaining({
        type: "session.update",
        session: expect.objectContaining({
          audio: expect.objectContaining({
            input: expect.objectContaining({
              format: { type: "audio/pcmu" },
              turn_detection: expect.objectContaining({
                type: "semantic_vad",
                eagerness: "high",
                create_response: true,
              }),
            }),
            output: expect.objectContaining({
              format: { type: "audio/pcmu" },
            }),
          }),
        }),
      }),
    );
    expect(connections.send).toHaveBeenCalledWith(
      "MZFORMAT",
      expect.objectContaining({
        type: "response.create",
        response: expect.objectContaining({
          output_modalities: ["audio"],
          instructions: expect.stringContaining("Greet the caller briefly"),
        }),
      }),
    );
  });

  it("supports a bounded server VAD production override", async () => {
    config.get.mockImplementation((key: string) => {
      if (key === "openai.realtimeVadMode") return "server_vad";
      if (key === "openai.realtimeVadThreshold") return 0.5;
      if (key === "openai.realtimeVadSilenceDurationMs") return 400;
      if (key === "openai.realtimeVadPrefixPaddingMs") return 300;
      if (key === "openai.realtimeTranscriptionModel") return "gpt-4o-mini-transcribe";
      return undefined;
    });
    agentContext.load.mockResolvedValue(contextFor("MZSERVER"));
    sessions.create.mockResolvedValue({
      session: { id: "realtime-server-vad" },
      conversationId: "conversation-server-vad",
      tenant: { organizationId: "org-MZSERVER" },
    });

    await gateway.start({
      streamSid: "MZSERVER",
      callSid: "CASERVER",
      sendToTwilio: jest.fn().mockReturnValue(true),
      closeTwilio: jest.fn(),
    });

    expect(connections.send).toHaveBeenCalledWith(
      "MZSERVER",
      expect.objectContaining({
        type: "session.update",
        session: expect.objectContaining({
          audio: expect.objectContaining({
            input: expect.objectContaining({
              turn_detection: {
                type: "server_vad",
                threshold: 0.5,
                prefix_padding_ms: 300,
                silence_duration_ms: 400,
                create_response: true,
                interrupt_response: true,
              },
            }),
          }),
        }),
      }),
    );
  });
});

function contextFor(streamSid: string) {
  return {
    organizationId: `org-${streamSid}`,
    callId: `call-${streamSid}`,
    callSessionId: `call-session-${streamSid}`,
    agentId: `agent-${streamSid}`,
    agentName: "Reception",
    systemPrompt: "Be helpful.",
    language: "en-US",
    voice: "alloy" as const,
    knowledgeBaseIds: [],
  };
}
