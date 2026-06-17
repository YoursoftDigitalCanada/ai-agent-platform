import { RealtimeEventProcessor } from "./realtime-event-processor";

describe("RealtimeEventProcessor", () => {
  const config = {
    get: jest.fn().mockReturnValue("gpt-realtime"),
  };
  const connections = {
    send: jest.fn(),
    close: jest.fn(),
  };
  const audioBridge = {
    forwardOpenAiAudio: jest.fn(),
  };
  const sessions = {
    connected: jest.fn(),
    failed: jest.fn(),
    recordLatency: jest.fn(),
  };
  const conversations = {
    storeUserTranscript: jest.fn(),
    storeAssistantTranscript: jest.fn(),
  };
  const retrieval = {
    search: jest.fn(),
  };
  const persistence = {
    enqueue: jest.fn((task: () => Promise<unknown>) => {
      void task();
      return true;
    }),
  };
  const metrics = {
    now: jest.fn(() => performance.now()),
    observe: jest.fn(),
    increment: jest.fn(),
  };
  const toolExecutor = {
    execute: jest.fn(),
  };
  const processor = new RealtimeEventProcessor(
    config as never,
    connections as never,
    audioBridge as never,
    sessions as never,
    conversations as never,
    retrieval as never,
    persistence as never,
    metrics as never,
    toolExecutor as never,
  );
  const connection = {
    realtimeSessionId: "realtime-1",
    streamSid: "MZ123",
    callSid: "CA123",
    conversationId: "conversation-1",
    context: {
      organizationId: "org-1",
      callId: "call-1",
      callSessionId: "call-session-1",
      agentId: "agent-1",
      agentName: "Reception",
      systemPrompt: "Be helpful.",
      language: "en-US",
      voice: "alloy" as const,
      knowledgeBaseIds: ["kb-1"],
    },
    sendToTwilio: jest.fn().mockReturnValue(true),
    closeTwilio: jest.fn(),
    ready: true,
    startupAudio: [],
  };

  beforeEach(() => {
    jest.clearAllMocks();
    config.get.mockImplementation((key: string) =>
      key === "openai.realtimeModel" ? "gpt-realtime" : undefined,
    );
    processor.clear(connection.streamSid);
  });

  it("stores caller transcripts, injects tenant-scoped RAG context, and requests a response", async () => {
    retrieval.search.mockResolvedValue([
      {
        chunkId: "chunk-1",
        chunkText: "Office hours are 9 to 5.",
        sourceId: "document-1",
        sourceType: "PDF",
        sourceName: "Hours.pdf",
        relevanceScore: 0.91,
        knowledgeBaseId: "kb-1",
      },
    ]);

    await processor.process(connection, {
      type: "conversation.item.input_audio_transcription.completed",
      transcript: "When are you open?",
    });

    expect(retrieval.search).toHaveBeenCalledWith({
      organizationId: "org-1",
      knowledgeBaseIds: ["kb-1"],
      query: "When are you open?",
      topK: 3,
    });
    expect(connections.send).toHaveBeenCalledWith("MZ123", {
      type: "response.create",
      response: {
        output_modalities: ["audio"],
        instructions: expect.stringContaining("Office hours are 9 to 5."),
      },
    });
  });

  it("continues response generation when retrieval returns no results", async () => {
    retrieval.search.mockResolvedValue([]);

    await processor.process(connection, {
      type: "conversation.item.input_audio_transcription.completed",
      transcript: "Hello",
    });

    expect(connections.send).toHaveBeenCalledTimes(1);
    expect(connections.send).toHaveBeenCalledWith("MZ123", {
      type: "response.create",
      response: { output_modalities: ["audio"] },
    });
  });

  it("does not let slow RAG block realtime response generation", async () => {
    config.get.mockImplementation((key: string) => {
      if (key === "openai.realtimeRagTimeoutMs") return 1;
      if (key === "openai.realtimeModel") return "gpt-realtime";
      return undefined;
    });
    retrieval.search.mockImplementation(() => new Promise(() => undefined));

    await processor.process(connection, {
      type: "conversation.item.input_audio_transcription.completed",
      transcript: "What are your opening hours?",
    });

    expect(metrics.increment).toHaveBeenCalledWith("realtime_rag_timeouts");
    expect(connections.send).toHaveBeenCalledWith("MZ123", {
      type: "response.create",
      response: { output_modalities: ["audio"] },
    });
  });

  it("clears buffered Twilio audio when the caller interrupts", async () => {
    await processor.process(connection, { type: "input_audio_buffer.speech_started" });

    expect(connection.sendToTwilio).toHaveBeenCalledWith({
      event: "clear",
      streamSid: "MZ123",
    });
  });

  it("cancels and truncates unplayed assistant audio during barge-in", async () => {
    await processor.process(connection, {
      type: "response.output_item.added",
      item: { id: "item-1", role: "assistant" },
    });
    await processor.process(connection, {
      type: "response.output_audio.delta",
      delta: Buffer.alloc(800).toString("base64"),
    });
    await processor.process(connection, { type: "input_audio_buffer.speech_started" });

    expect(connections.send).toHaveBeenCalledWith("MZ123", {
      type: "response.cancel",
    });
    expect(connections.send).toHaveBeenCalledWith(
      "MZ123",
      expect.objectContaining({
        type: "conversation.item.truncate",
        item_id: "item-1",
        content_index: 0,
        audio_end_ms: expect.any(Number),
      }),
    );
  });

  it("ignores cancellation errors when no OpenAI response is active", async () => {
    await expect(
      processor.process(connection, {
        type: "error",
        error: {
          message: "Cancellation failed: no active response found",
        },
      }),
    ).resolves.toBeUndefined();
  });

  it("does not cancel a response after completed playback", async () => {
    await processor.process(connection, {
      type: "response.output_item.added",
      item: { id: "item-1", role: "assistant" },
    });
    await processor.process(connection, {
      type: "response.output_audio.delta",
      delta: Buffer.alloc(800).toString("base64"),
    });
    await processor.process(connection, { type: "response.done" });
    connections.send.mockClear();

    await processor.process(connection, { type: "input_audio_buffer.speech_started" });

    expect(connections.send).not.toHaveBeenCalledWith("MZ123", {
      type: "response.cancel",
    });
  });

  it("defers a caller response until an interrupted response is finished", async () => {
    retrieval.search.mockResolvedValue([]);
    await processor.process(connection, { type: "response.created" });

    await processor.process(connection, {
      type: "conversation.item.input_audio_transcription.completed",
      transcript: "Can you help me?",
    });

    expect(connections.send).not.toHaveBeenCalledWith(
      "MZ123",
      expect.objectContaining({ type: "response.create" }),
    );

    await processor.process(connection, { type: "response.done" });

    expect(connections.send).toHaveBeenCalledWith("MZ123", {
      type: "response.create",
      response: { output_modalities: ["audio"] },
    });
  });

  it("does not terminate the call when OpenAI reports an active response race", async () => {
    await expect(
      processor.process(connection, {
        type: "error",
        error: {
          message:
            "Conversation already has an active response in progress. Wait until the response is finished before creating a new one.",
        },
      }),
    ).resolves.toBeUndefined();
  });
});
