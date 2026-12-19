import { EventEmitter } from "node:events";
import http from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import type { DesktopSnapshot } from "../src/core/types.js";
import { GeminiLiveAdapter } from "../src/providers/live/gemini-live.js";
import { LiveCompanionAgent } from "../src/providers/live/live-agent.js";
import { OpenAILiveAdapter } from "../src/providers/live/openai-live.js";
import { QwenOmniLiveAdapter } from "../src/providers/live/qwen-omni-live.js";
import {
  parseRealtimeStyleServerEvents,
  sanitizeLiveErrorMessage
} from "../src/providers/live/types.js";
import type {
  LiveAudioChunkInput,
  LiveConnectConfig,
  LiveEvent,
  LiveToolResult,
  LiveTransportAdapter,
  LiveWebSocketConnectOptions,
  LiveWebSocketLike,
  LiveVideoFrameInput
} from "../src/providers/live/types.js";
import { handleLiveRoutesRequest, probeLiveProviders } from "../src/server/live-routes.js";

class MockLiveWebSocket extends EventEmitter implements LiveWebSocketLike {
  readyState = 0; // CONNECTING
  readonly sentFrames: Array<Record<string, unknown>> = [];
  readonly rawSent: string[] = [];
  closedWith?: { code?: number; reason?: string };

  constructor(
    public readonly url: string,
    public readonly connectOptions?: LiveWebSocketConnectOptions,
    autoOpen = true
  ) {
    super();
    if (autoOpen) {
      queueMicrotask(() => {
        if (this.readyState === 0) {
          this.open();
        }
      });
    }
  }

  open(): void {
    this.readyState = 1; // OPEN
    this.emit("open");
  }

  send(data: string): void {
    this.rawSent.push(data);
    try {
      this.sentFrames.push(JSON.parse(data) as Record<string, unknown>);
    } catch {
      // Ignore non-JSON test payloads
    }
  }

  close(code?: number, reason?: string): void {
    if (this.readyState === 3) return;
    this.readyState = 3; // CLOSED
    this.closedWith = { code, reason };
    this.emit("close", code ?? 1000, reason ?? "");
  }

  emitServerJson(payload: unknown): void {
    this.emit("message", JSON.stringify(payload));
  }

  emitServerError(err: Error | string): void {
    this.emit("error", typeof err === "string" ? new Error(err) : err);
  }
}

function createMockWsTracker(autoOpen = true) {
  const sockets: MockLiveWebSocket[] = [];
  const wsFactory = (url: string, options?: LiveWebSocketConnectOptions) => {
    const ws = new MockLiveWebSocket(url, options, autoOpen);
    sockets.push(ws);
    return ws;
  };
  return { sockets, wsFactory };
}

function createDeferred<T>() {
  let resolve!: (val: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

class ControllableLiveAdapter implements LiveTransportAdapter {
  readonly kind = "qwen-omni-realtime" as const;
  readonly model = "qwen-controllable-model";
  connectGate = createDeferred<void>();
  audioGate = createDeferred<void>();
  private readonly listeners = new Set<(event: LiveEvent) => void>();
  private connected = false;

  onEvent(listener: (event: LiveEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(event: LiveEvent): void {
    for (const listener of this.listeners) listener(event);
  }

  isConnected(): boolean {
    return this.connected;
  }

  async connect(_config?: Partial<LiveConnectConfig>): Promise<void> {
    await this.connectGate.promise;
    this.connected = true;
    this.emit({
      type: "connected",
      provider: this.kind,
      model: this.model,
      timestamp: Date.now()
    });
  }

  sendAudioChunk(_chunk: LiveAudioChunkInput | string, _sampleRateHz?: number): Promise<void> {
    return this.audioGate.promise;
  }

  sendVideoFrame(_frame: LiveVideoFrameInput | string): boolean {
    return true;
  }

  sendText(_text: string): void {}

  bargeIn(): void {}

  sendToolResult(_result: LiveToolResult): void {}

  async close(_reason?: string): Promise<void> {
    this.connected = false;
    this.emit({ type: "closed", timestamp: Date.now() });
  }
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

describe("Live Companion Adapters (Gemini Live, Qwen-Omni-Realtime, OpenAI Realtime)", () => {
  it("GeminiLiveAdapter: sends BidiGenerateContent setup, 16kHz PCM, <=1 FPS JPEG, 24kHz audio_out & toolResponse", async () => {
    const tracker = createMockWsTracker();
    const events: LiveEvent[] = [];
    const secretKey = "AIzaGeminiTestSecretKey123456";
    const adapter = new GeminiLiveAdapter({
      apiKey: secretKey,
      model: "gemini-4-live",
      language: "zh-CN",
      wsFactory: tracker.wsFactory,
      onEvent: (ev) => events.push(ev)
    });

    await adapter.connect();
    expect(tracker.sockets).toHaveLength(1);
    const ws = tracker.sockets[0];
    expect(ws.url).toContain("BidiGenerateContent");
    expect(ws.url).toContain(`key=${secretKey}`);

    // Setup frame
    const setupFrame = ws.sentFrames[0] as {
      setup: {
        model: string;
        generationConfig: { responseModalities: string[] };
        tools: Array<{ functionDeclarations: Array<{ name: string }> }>;
      };
    };
    expect(setupFrame.setup.model).toBe("models/gemini-4-live");
    expect(setupFrame.setup.generationConfig.responseModalities).toEqual(["AUDIO"]);
    expect(setupFrame.setup.tools[0].functionDeclarations[0].name).toBe(
      "delegate_desktop_task"
    );

    // 16kHz PCM16 audio chunk
    adapter.sendAudioChunk({ pcm16Base64: "AQIDBA==", sampleRateHz: 16000 });
    const audioFrame = ws.sentFrames.at(-1) as {
      realtimeInput: { mediaChunks: Array<{ mimeType: string; data: string }> };
    };
    expect(audioFrame.realtimeInput.mediaChunks[0]).toEqual({
      mimeType: "audio/pcm;rate=16000",
      data: "AQIDBA=="
    });

    // Video capped at 1 FPS
    expect(
      adapter.sendVideoFrame({
        data: "data:image/jpeg;base64,/9j/frame1",
        timestamp: 1000
      })
    ).toBe(true);
    expect(
      adapter.sendVideoFrame({
        data: "/9j/frame2_too_soon",
        timestamp: 1500
      })
    ).toBe(false);
    expect(
      adapter.sendVideoFrame({
        data: "/9j/frame3_after_1s",
        timestamp: 2050
      })
    ).toBe(true);

    const videoSent = ws.sentFrames.filter((f) => {
      const chunks = (f.realtimeInput as { mediaChunks?: Array<{ mimeType: string }> })
        ?.mediaChunks;
      return chunks?.[0]?.mimeType === "image/jpeg";
    });
    expect(videoSent).toHaveLength(2);

    // Text turn
    adapter.sendText("帮我打开浏览器");
    expect(ws.sentFrames.at(-1)).toMatchObject({
      clientContent: {
        turns: [{ role: "user", parts: [{ text: "帮我打开浏览器" }] }],
        turnComplete: true
      }
    });

    // Server events: 24kHz audio_out, transcript, interrupted barge_in, tool_call
    ws.emitServerJson({
      serverContent: {
        inputTranscription: { text: "帮我点一下确定" },
        modelTurn: {
          parts: [
            { text: "好的，正在后台执行" },
            { inlineData: { mimeType: "audio/pcm;rate=24000", data: "UklGRg==" } }
          ]
        },
        turnComplete: true
      }
    });

    ws.emitServerJson({
      serverContent: { interrupted: true }
    });

    ws.emitServerJson({
      toolCall: {
        functionCalls: [
          {
            id: "gem_call_1",
            name: "delegate_desktop_task",
            args: { instruction: "点击确定按钮" }
          }
        ]
      }
    });

    expect(events.some((e) => e.type === "transcript" && e.text === "帮我点一下确定")).toBe(
      true
    );
    expect(
      events.some(
        (e) =>
          e.type === "audio_out" &&
          e.sampleRateHz === 24000 &&
          e.audioBase64 === "UklGRg=="
      )
    ).toBe(true);
    expect(events.some((e) => e.type === "barge_in")).toBe(true);
    expect(
      events.some(
        (e) =>
          e.type === "tool_call" &&
          e.callId === "gem_call_1" &&
          e.args.instruction === "点击确定按钮"
      )
    ).toBe(true);

    // Send toolResult back
    adapter.sendToolResult({
      callId: "gem_call_1",
      name: "delegate_desktop_task",
      ok: true,
      output: { summary: "已点击确定" }
    });
    expect(ws.sentFrames.at(-1)).toEqual({
      toolResponse: {
        functionResponses: [
          {
            id: "gem_call_1",
            name: "delegate_desktop_task",
            response: { ok: true, summary: "已点击确定" }
          }
        ]
      }
    });

    await adapter.close();
  });

  it("QwenOmniLiveAdapter: configures semantic_vad, audio/video buffers, barge-in & tool calls", async () => {
    const tracker = createMockWsTracker();
    const events: LiveEvent[] = [];
    const adapter = new QwenOmniLiveAdapter({
      apiKey: "sk-qwen-test-secret-999999",
      model: "qwen3.8-omni-flash-realtime",
      wsFactory: tracker.wsFactory,
      onEvent: (ev) => events.push(ev)
    });

    const connectPromise = adapter.connect();
    await new Promise((r) => setTimeout(r, 0));
    const ws = tracker.sockets[0];
    expect(ws.url).toBe(
      "wss://dashscope.aliyuncs.com/api-ws/v1/realtime?model=qwen3.8-omni-flash-realtime"
    );
    expect(ws.connectOptions?.headers?.Authorization).toBe(
      "Bearer sk-qwen-test-secret-999999"
    );
    expect(adapter.isConnected()).toBe(false);

    const sessionUpdate = ws.sentFrames[0] as {
      type: string;
      session: {
        voice?: string;
        turn_detection: { type: string };
        tools: Array<{ name: string }>;
      };
    };
    expect(sessionUpdate.type).toBe("session.update");
    expect(sessionUpdate.session.voice).toBeUndefined();
    expect(sessionUpdate.session.turn_detection.type).toBe("semantic_vad");
    expect(sessionUpdate.session.tools[0].name).toBe("delegate_desktop_task");

    // Before session.updated, every client input path is gated (audio, video, text, tools)
    expect(
      adapter.sendVideoFrame({ data: "data:image/jpeg;base64,EARLY", timestamp: 1000 })
    ).toBe(false);
    const framesBeforeReady = ws.sentFrames.length;
    adapter.sendAudioChunk(Buffer.alloc(480 * 2, 0x12).toString("base64"), 24000);
    expect(() => adapter.sendText("blocked before session.updated")).toThrow();
    adapter.sendToolResult({
      callId: "blocked_call",
      name: "delegate_desktop_task",
      ok: true,
      output: "blocked"
    });
    expect(ws.sentFrames.length).toBe(framesBeforeReady);

    // Server confirms session.updated for this socket; only now is connect resolved
    ws.emitServerJson({ type: "session.updated" });
    await connectPromise;
    expect(adapter.isConnected()).toBe(true);
    expect(events.filter((e) => e.type === "connected")).toHaveLength(1);

    // 24kHz PCM16 -> 16kHz resampling (480 samples -> 320 samples)
    const pcm24k = Buffer.alloc(480 * 2, 0x12).toString("base64");
    adapter.sendAudioChunk(pcm24k, 24000);
    const audioFrame = ws.sentFrames.at(-1) as { type: string; audio: string };
    expect(audioFrame.type).toBe("input_audio_buffer.append");
    expect(Buffer.from(audioFrame.audio, "base64").length).toBe(320 * 2);

    expect(
      adapter.sendVideoFrame({ data: "data:image/jpeg;base64,BBBB", timestamp: 5000 })
    ).toBe(true);
    expect(ws.sentFrames.at(-1)).toEqual({
      type: "input_image_buffer.append",
      image: "BBBB"
    });

    // Barge-in clears buffer & cancels response, and response.done resets audio priming state
    adapter.bargeIn();
    expect(ws.sentFrames.some((f) => f.type === "response.cancel")).toBe(true);
    expect(ws.sentFrames.some((f) => f.type === "input_audio_buffer.clear")).toBe(true);
    expect(events.some((e) => e.type === "barge_in")).toBe(true);
    ws.emitServerJson({ type: "response.done" });
    expect(
      adapter.sendVideoFrame({ data: "data:image/jpeg;base64,AFTER_DONE", timestamp: 7500 })
    ).toBe(true);
    expect(ws.sentFrames.slice(-2)).toEqual([
      {
        type: "input_audio_buffer.append",
        audio: Buffer.alloc(3200).toString("base64")
      },
      {
        type: "input_image_buffer.append",
        image: "AFTER_DONE"
      }
    ]);

    // Server tool call & duplicate call_id deduplication across function_call_arguments.done + output_item.done
    ws.emitServerJson({
      type: "response.function_call_arguments.done",
      call_id: "qwen_call_1",
      name: "delegate_desktop_task",
      arguments: JSON.stringify({ instruction: "打开终端" })
    });
    ws.emitServerJson({
      type: "response.output_item.done",
      item: {
        type: "function_call",
        call_id: "qwen_call_1",
        name: "delegate_desktop_task",
        arguments: JSON.stringify({ instruction: "打开终端" })
      }
    });
    const qwenCalls = events.filter(
      (e) => e.type === "tool_call" && e.callId === "qwen_call_1"
    );
    expect(qwenCalls).toHaveLength(1);
    expect(
      qwenCalls[0].type === "tool_call" ? qwenCalls[0].args.instruction : undefined
    ).toBe("打开终端");

    adapter.sendToolResult({
      callId: "qwen_call_1",
      name: "delegate_desktop_task",
      ok: true,
      output: "Terminal opened"
    });
    expect(ws.sentFrames.slice(-2)).toEqual([
      {
        type: "conversation.item.create",
        item: {
          type: "function_call_output",
          call_id: "qwen_call_1",
          output: "Terminal opened"
        }
      },
      { type: "response.create" }
    ]);

    await adapter.close();
  });

  it("QwenOmniLiveAdapter: primes 3200B silent audio before first image frame when no audio sent yet, and forwards explicit voice if provided", async () => {
    const tracker = createMockWsTracker();
    const adapter = new QwenOmniLiveAdapter({
      apiKey: "sk-ws-test-qwen-priming-0001",
      model: "qwen3.8-omni-flash-realtime",
      voiceName: "Tina",
      wsFactory: tracker.wsFactory
    });

    const connectPromise = adapter.connect();
    await new Promise((r) => setTimeout(r, 0));
    const ws = tracker.sockets[0];
    const sessionUpdate = ws.sentFrames[0] as {
      type: string;
      session: { voice?: string };
    };
    expect(sessionUpdate.session.voice).toBe("Tina");

    // Calling sendVideoFrame BEFORE session.updated is safely skipped without error
    expect(
      adapter.sendVideoFrame({ data: "data:image/jpeg;base64,SKIP_BEFORE_READY", timestamp: 500 })
    ).toBe(false);
    expect(ws.sentFrames.filter((f) => f.type === "input_image_buffer.append")).toHaveLength(0);

    // After session.updated arrives, sendVideoFrame auto-primes 100ms 16kHz silent PCM16 (3200B)
    ws.emitServerJson({ type: "session.updated" });
    await connectPromise;
    expect(
      adapter.sendVideoFrame({ data: "data:image/jpeg;base64,FRAME1", timestamp: 1000 })
    ).toBe(true);
    expect(ws.sentFrames.slice(-2)).toEqual([
      {
        type: "input_audio_buffer.append",
        audio: Buffer.alloc(3200).toString("base64")
      },
      {
        type: "input_image_buffer.append",
        image: "FRAME1"
      }
    ]);

    // Subsequent video frames do NOT re-send the priming silence frame
    expect(
      adapter.sendVideoFrame({ data: "data:image/jpeg;base64,FRAME2", timestamp: 3000 })
    ).toBe(true);
    expect(ws.sentFrames.at(-1)).toEqual({
      type: "input_image_buffer.append",
      image: "FRAME2"
    });
    expect(
      ws.sentFrames.filter((f) => f.type === "input_audio_buffer.append")
    ).toHaveLength(1);

    // Server input_audio_buffer.cleared resets hasSentAudioChunk so next frame re-primes cleanly
    ws.emitServerJson({ type: "input_audio_buffer.cleared" });
    expect(
      adapter.sendVideoFrame({ data: "data:image/jpeg;base64,FRAME3", timestamp: 5000 })
    ).toBe(true);
    expect(
      ws.sentFrames.filter((f) => f.type === "input_audio_buffer.append")
    ).toHaveLength(2);

    await adapter.close();
  });

  it("QwenOmniLiveAdapter blocks >240KB frames to prevent WS 1009, uses fitting fallback, and surfaces non-1000 WS close reasons into lastError", async () => {
    const tracker = createMockWsTracker();
    const agent = new LiveCompanionAgent({ wsFactory: tracker.wsFactory });
    const startPromise = agent.start({
      provider: "qwen-omni-realtime",
      apiKey: "sk-ws-test-size-guard-0001",
      model: "qwen3.8-omni-flash-realtime"
    });
    await new Promise((r) => setTimeout(r, 0));
    const ws = tracker.sockets[0];
    ws.emitServerJson({ type: "session.updated" });
    await startPromise;

    // 1. Oversized frame (>240KB) without fallback is dropped cleanly without sending
    const hugeBase64 = "A".repeat(260_000);
    expect(
      await agent.pushVideoFrame({
        data: `data:image/jpeg;base64,${hugeBase64}`,
        frameHash: "huge_no_fb",
        timestamp: 1000
      })
    ).toBe(false);
    expect(agent.getStatus().framesSkipped).toBe(1);
    expect(ws.sentFrames.filter((f) => f.type === "input_image_buffer.append")).toHaveLength(0);

    // 2. Oversized main frame WITH fitting fallback uses fallback safely
    const smallFallback = "B".repeat(12_000);
    expect(
      await agent.pushVideoFrame({
        data: `data:image/jpeg;base64,${hugeBase64}`,
        fallbackData: `data:image/jpeg;base64,${smallFallback}`,
        frameHash: "huge_with_fb",
        timestamp: 2500
      })
    ).toBe(true);
    expect(agent.getStatus().framesSent).toBe(1);

    // 3. Valid <=180KB frame sends normally
    const valid180k = "C".repeat(170_000);
    expect(
      await agent.pushVideoFrame({
        data: `data:image/jpeg;base64,${valid180k}`,
        frameHash: "valid_180k",
        timestamp: 4500
      })
    ).toBe(true);
    expect(agent.getStatus().framesSent).toBe(2);

    // 4. Non-1000 server WS close surfaces close reason into status.lastError
    ws.close(1009, "Max frame length of 262144 has been exceeded.");
    const afterClose = agent.getStatus();
    expect(afterClose.active).toBe(false);
    expect(afterClose.state).toBe("error");
    expect(afterClose.lastError).toBe("Max frame length of 262144 has been exceeded.");
    expect(afterClose.lastErrorCode).toBe("1009");
    expect(afterClose.lastErrorProvider).toBe("qwen-omni-realtime");
    expect(afterClose.lastErrorModel).toBe("qwen3.8-omni-flash-realtime");
    expect(afterClose.lastErrorAttempt).toBe(1);
  });

  it("OpenAILiveAdapter: uses server_vad, change-gated input_image <=0.5 FPS, and evicts old image context", async () => {
    const tracker = createMockWsTracker();
    const events: LiveEvent[] = [];
    const adapter = new OpenAILiveAdapter({
      apiKey: "sk-openai-test-secret-777777",
      model: "gpt-realtime",
      maxImageItemsInContext: 2,
      wsFactory: tracker.wsFactory,
      onEvent: (ev) => events.push(ev)
    });

    await adapter.connect();
    const ws = tracker.sockets[0];
    expect(ws.url).toBe("wss://api.openai.com/v1/realtime?model=gpt-realtime");
    expect(ws.connectOptions?.headers?.["OpenAI-Beta"]).toBe("realtime=v1");

    const sessionUpdate = ws.sentFrames[0] as {
      type: string;
      session: { turn_detection: { type: string; interrupt_response: boolean } };
    };
    expect(sessionUpdate.session.turn_detection.type).toBe("server_vad");
    expect(sessionUpdate.session.turn_detection.interrupt_response).toBe(true);

    // Frame 1 at t=0 -> sent
    expect(
      adapter.sendVideoFrame({ data: "frame1", frameHash: "h1", timestamp: 0 })
    ).toBe(true);
    // Same hash at t=3000 (not keepalive) -> change-gated skipped
    expect(
      adapter.sendVideoFrame({ data: "frame1", frameHash: "h1", timestamp: 3000 })
    ).toBe(false);
    // Changed hash at t=1000 (<2000ms for 0.5 FPS) -> rate-limited skipped
    expect(
      adapter.sendVideoFrame({ data: "frame2", frameHash: "h2", timestamp: 1000 })
    ).toBe(false);
    // Changed hash at t=2100 -> sent
    expect(
      adapter.sendVideoFrame({ data: "frame2", frameHash: "h2", timestamp: 2100 })
    ).toBe(true);
    // Changed hash at t=4200 -> sent AND evicts live_img_1 since maxImageItemsInContext=2
    expect(
      adapter.sendVideoFrame({ data: "frame3", frameHash: "h3", timestamp: 4200 })
    ).toBe(true);

    expect(adapter.getActiveImageContextCount()).toBe(2);
    const deleteFrames = ws.sentFrames.filter(
      (f) => f.type === "conversation.item.delete"
    );
    expect(deleteFrames).toEqual([
      { type: "conversation.item.delete", item_id: "live_img_1" }
    ]);

    const imageCreates = ws.sentFrames.filter(
      (f) =>
        f.type === "conversation.item.create" &&
        ((f.item as { content?: Array<{ type: string }> })?.content?.[0]?.type ===
          "input_image")
    );
    expect(imageCreates).toHaveLength(3);

    // server_vad speech_started emits barge_in
    ws.emitServerJson({ type: "input_audio_buffer.speech_started" });
    expect(events.some((e) => e.type === "barge_in")).toBe(true);

    await adapter.close();
  });

  it("redacts API keys and Bearer secrets from WebSocket errors and server error frames", async () => {
    const tracker = createMockWsTracker();
    const events: LiveEvent[] = [];
    const secret = "AIzaSuperSecretToken987654";
    const adapter = new GeminiLiveAdapter({
      apiKey: secret,
      wsFactory: tracker.wsFactory,
      onEvent: (ev) => events.push(ev)
    });

    await adapter.connect();
    const ws = tracker.sockets[0];

    ws.emitServerJson({
      error: {
        status: "UNAUTHENTICATED",
        message: `Handshake failed for wss://host/ws?key=${secret} Bearer sk-leak-123456789`
      }
    });

    ws.emitServerError(
      new Error(`Connection error to ?key=${secret} with ${secret}`)
    );

    const errorEvents = events.filter((e) => e.type === "error");
    expect(errorEvents.length).toBeGreaterThanOrEqual(2);
    for (const ev of errorEvents) {
      if (ev.type === "error") {
        expect(ev.message).not.toContain(secret);
        expect(ev.message).not.toContain("sk-leak-123456789");
        expect(ev.message).toContain("<redacted>");
      }
    }
  });
});

describe("Live connection readiness, generation isolation, and persistent error reporting", () => {
  it("QwenOmniLiveAdapter waits for session.updated and times out initialization", async () => {
    const tracker = createMockWsTracker();
    const events: LiveEvent[] = [];
    const adapter = new QwenOmniLiveAdapter({
      apiKey: "sk-qwen-init-timeout-123456",
      initTimeoutMs: 40,
      wsFactory: tracker.wsFactory,
      onEvent: (ev) => events.push(ev)
    });
    const connectPromise = adapter.connect();
    await new Promise((r) => setTimeout(r, 0));
    const ws = tracker.sockets[0];
    expect(ws.sentFrames[0]?.type).toBe("session.update");
    expect(adapter.isConnected()).toBe(false);
    expect(events.some((e) => e.type === "connected")).toBe(false);

    await expect(connectPromise).rejects.toThrow(/initialization timed out/i);
    expect(
      events.some((e) => e.type === "error" && e.code === "init_timeout" && e.recoverable === false)
    ).toBe(true);
    expect(events.some((e) => e.type === "closed")).toBe(true);
    expect(ws.closedWith?.code).toBe(1001);

    ws.emitServerJson({ type: "session.updated" });
    await new Promise((r) => setTimeout(r, 15));
    expect(adapter.isConnected()).toBe(false);
    expect(events.some((e) => e.type === "connected")).toBe(false);
  });

  it("QwenOmniLiveAdapter cancels a pending connect on close and clears the init timer", async () => {
    const tracker = createMockWsTracker();
    const events: LiveEvent[] = [];
    const adapter = new QwenOmniLiveAdapter({
      apiKey: "sk-qwen-init-cancel-123456",
      initTimeoutMs: 30,
      wsFactory: tracker.wsFactory,
      onEvent: (ev) => events.push(ev)
    });
    const connectPromise = adapter.connect();
    await new Promise((r) => setTimeout(r, 0));
    const ws = tracker.sockets[0];
    expect(ws.sentFrames[0]?.type).toBe("session.update");

    await adapter.close("cancelled_by_test");
    await expect(connectPromise).rejects.toThrow(/aborted/i);
    const eventCountAfterClose = events.length;
    await new Promise((r) => setTimeout(r, 60));
    expect(events.length).toBe(eventCountAfterClose);
    expect(events.some((e) => e.type === "error")).toBe(false);
    expect(adapter.isConnected()).toBe(false);
    ws.emitServerJson({ type: "session.updated" });
    expect(events.some((e) => e.type === "connected")).toBe(false);
  });

  it("ignores a stale start rejection after a newer live session begins", async () => {
    const first = new ControllableLiveAdapter();
    const second = new ControllableLiveAdapter();
    const agent = new LiveCompanionAgent();
    const startA = agent.start({
      provider: "qwen-omni-realtime",
      adapter: first
    });
    await new Promise((r) => setTimeout(r, 0));
    await agent.stop("cancelled");
    first.connectGate.reject(new Error("stale connect failure"));

    const startB = agent.start({
      provider: "qwen-omni-realtime",
      adapter: second
    });
    second.connectGate.resolve();
    await startB;
    await startA;

    const status = agent.getStatus();
    expect(status.active).toBe(true);
    expect(status.state).toBe("connected");
    expect(status.lastError).toBeUndefined();
    await agent.stop();
  });

  it("ignores stale audio failures from an older generation", async () => {
    const first = new ControllableLiveAdapter();
    const second = new ControllableLiveAdapter();
    const agent = new LiveCompanionAgent();
    first.connectGate.resolve();
    await agent.start({
      provider: "qwen-omni-realtime",
      adapter: first,
      micEnabled: true
    });
    expect(agent.pushAudioChunk("AQID", 16000)).toBe(true);
    await new Promise((r) => setTimeout(r, 0));

    await agent.stop("restart_audio");
    second.connectGate.resolve();
    await agent.start({
      provider: "qwen-omni-realtime",
      adapter: second,
      micEnabled: true
    });
    first.audioGate.reject(new Error("stale audio failure"));
    await new Promise((r) => setTimeout(r, 20));

    let status = agent.getStatus();
    expect(status.active).toBe(true);
    expect(status.state).toBe("connected");
    expect(status.lastError).toBeUndefined();
    expect(status.audioChunksSent).toBe(0);

    second.audioGate.resolve();
    expect(agent.pushAudioChunk("BAUG", 16000)).toBe(true);
    await new Promise((r) => setTimeout(r, 20));
    status = agent.getStatus();
    expect(status.audioChunksSent).toBe(1);
    expect(status.lastError).toBeUndefined();
    await agent.stop();
  });

  it("recognizes typed and untyped DashScope errors, classifies recoverability, and sanitizes text", () => {
    const untyped = parseRealtimeStyleServerEvents(
      {
        event_id: "evt_1",
        header: { request_id: "req_1" },
        code: "InvalidParameter",
        message: "Model not exist.",
        request_id: "req_1"
      },
      []
    );
    expect(untyped).toHaveLength(1);
    expect(untyped[0]).toMatchObject({
      type: "error",
      code: "InvalidParameter",
      message: "Model not exist.",
      recoverable: false
    });

    const contentRejection = parseRealtimeStyleServerEvents(
      {
        type: "error",
        error: {
          code: "DataInspectionFailed",
          message: "Input data may contain inappropriate content."
        }
      },
      []
    );
    expect(contentRejection[0]).toMatchObject({
      type: "error",
      code: "DataInspectionFailed",
      recoverable: false
    });

    const transient = parseRealtimeStyleServerEvents(
      { type: "error", error: { message: "rate limit reached, please retry" } },
      []
    );
    expect(transient[0]).toMatchObject({ type: "error", recoverable: true });

    const secret = "sk-live-secret-value-12345678";
    const longMessage =
      `Authorization: Bearer ${secret} https://user:pass@example.com/ws?token=abc123&x=1 ` +
      `${secret} ` +
      "x".repeat(700) +
      "\u0000\n";
    const sanitized = parseRealtimeStyleServerEvents(
      { code: "InternalError", message: longMessage },
      [secret]
    );
    const errorEvent = sanitized[0] as Extract<LiveEvent, { type: "error" }>;
    expect(errorEvent.type).toBe("error");
    expect(errorEvent.message).not.toContain(secret);
    expect(errorEvent.message).not.toContain("abc123");
    expect(errorEvent.message).not.toContain("user:pass");
    expect(errorEvent.message).not.toContain("\u0000");
    expect(errorEvent.message).toContain("<redacted>");
    expect(errorEvent.message.length).toBeLessThanOrEqual(480);
    expect(sanitizeLiveErrorMessage(`Bearer ${secret}`, [])).not.toContain(secret);
  });

  it("preserves a specific terminal error over generic 1006 close until a new start", async () => {
    const tracker = createMockWsTracker();
    const agent = new LiveCompanionAgent({ wsFactory: tracker.wsFactory });
    const startPromise = agent.start({
      provider: "qwen-omni-realtime",
      apiKey: "sk-terminal-error-123456",
      model: "qwen-omni-turbo-realtime"
    });
    await new Promise((r) => setTimeout(r, 0));
    const ws = tracker.sockets[0];
    ws.emitServerJson({
      event_id: "evt_terminal",
      header: {},
      code: "InvalidParameter",
      message: "Model not exist.",
      request_id: "req_terminal"
    });
    ws.close(1006, "abnormal closure");
    await expect(startPromise).rejects.toThrow(/Model not exist/);

    const failed = agent.getStatus();
    expect(failed).toMatchObject({
      active: false,
      state: "error",
      lastError: "Model not exist.",
      lastErrorCode: "InvalidParameter",
      lastErrorProvider: "qwen-omni-realtime",
      lastErrorModel: "qwen-omni-turbo-realtime",
      lastErrorAttempt: 1,
      lastErrorRecoverable: false
    });

    const retryPromise = agent.start({
      provider: "qwen-omni-realtime",
      apiKey: "sk-terminal-error-123456",
      model: "qwen3.8-omni-flash-realtime"
    });
    await new Promise((r) => setTimeout(r, 0));
    const retryWs = tracker.sockets[1];
    retryWs.emitServerJson({ type: "session.updated" });
    await retryPromise;
    const retried = agent.getStatus();
    expect(retried.active).toBe(true);
    expect(retried.state).toBe("connected");
    expect(retried.lastError).toBeUndefined();
    expect(retried.lastErrorCode).toBeUndefined();
    await agent.stop();
  });

  it("marks the session inactive immediately on a terminal upstream error before the socket closes", async () => {
    const tracker = createMockWsTracker();
    const agent = new LiveCompanionAgent({ wsFactory: tracker.wsFactory });
    const startPromise = agent.start({
      provider: "qwen-omni-realtime",
      apiKey: "sk-terminal-mid-session-123456"
    });
    await new Promise((r) => setTimeout(r, 0));
    const ws = tracker.sockets[0];
    ws.emitServerJson({ type: "session.updated" });
    await startPromise;
    expect(agent.getStatus()).toMatchObject({ active: true, state: "connected" });

    ws.emitServerJson({
      type: "error",
      error: {
        code: "DataInspectionFailed",
        message: "Input data may contain inappropriate content."
      }
    });
    expect(agent.getStatus()).toMatchObject({
      active: false,
      state: "error",
      lastError: "Input data may contain inappropriate content.",
      lastErrorCode: "DataInspectionFailed",
      lastErrorRecoverable: false
    });

    ws.close(1006, "abnormal closure");
    await new Promise((r) => setTimeout(r, 20));
    expect(agent.getStatus()).toMatchObject({
      active: false,
      state: "error",
      lastError: "Input data may contain inappropriate content.",
      lastErrorCode: "DataInspectionFailed"
    });
    await agent.stop();
  });

  it("rejects a pending connect on terminal error even when adapter.connect never settles", async () => {
    const stuck = new ControllableLiveAdapter();
    const agent = new LiveCompanionAgent();
    const startPromise = agent.start({
      provider: "qwen-omni-realtime",
      adapter: stuck
    });
    await new Promise((r) => setTimeout(r, 0));
    stuck.emit({
      type: "error",
      code: "DataInspectionFailed",
      message: "blocked before ready",
      recoverable: false,
      timestamp: Date.now()
    });
    await expect(startPromise).rejects.toThrow("blocked before ready");
    expect(agent.getStatus()).toMatchObject({
      active: false,
      state: "error",
      lastError: "blocked before ready",
      lastErrorCode: "DataInspectionFailed",
      lastErrorRecoverable: false
    });

    const second = new ControllableLiveAdapter();
    second.connectGate.resolve();
    await expect(
      agent.start({ provider: "qwen-omni-realtime", adapter: second })
    ).resolves.toMatchObject({ active: true, state: "connected" });
    await agent.stop();
  });

  it("ignores stale socket callbacks, captures, audio and tool completions across restart", async () => {
    const sockets: MockLiveWebSocket[] = [];
    const stickyWsFactory = (url: string, options?: LiveWebSocketConnectOptions) => {
      const ws = new MockLiveWebSocket(url, options, true);
      // Simulate a transport whose detach() does not remove listeners, proving generation guards work.
      (ws as unknown as { off: () => MockLiveWebSocket }).off = () => ws;
      sockets.push(ws);
      return ws;
    };
    const slowCaptureA = createDeferred<LiveVideoFrameInput>();
    const slowCaptureB = createDeferred<LiveVideoFrameInput>();
    const toolGateA = createDeferred<string>();
    const toolGateB = createDeferred<string>();
    let captureCalls = 0;
    let toolCalls = 0;
    const agent = new LiveCompanionAgent({
      wsFactory: stickyWsFactory,
      videoIntervalMs: 1000,
      captureFrame: async () => {
        captureCalls += 1;
        return captureCalls === 1 ? slowCaptureA.promise : slowCaptureB.promise;
      },
      onDelegateTask: async () => {
        toolCalls += 1;
        return toolCalls === 1 ? toolGateA.promise : toolGateB.promise;
      }
    });

    const startA = agent.start({
      provider: "qwen-omni-realtime",
      apiKey: "sk-generation-a-123456"
    });
    await new Promise((r) => setTimeout(r, 0));
    const wsA = sockets[0];
    wsA.emitServerJson({ type: "session.updated" });
    await startA;
    await new Promise((r) => setTimeout(r, 5));
    wsA.emitServerJson({
      type: "response.function_call_arguments.done",
      call_id: "call_A",
      name: "delegate_desktop_task",
      arguments: JSON.stringify({ instruction: "slow task A" })
    });
    await new Promise((r) => setTimeout(r, 5));
    expect(agent.getStatus().pendingDelegations).toBe(1);

    await agent.stop("restart");
    const startB = agent.start({
      provider: "qwen-omni-realtime",
      apiKey: "sk-generation-b-123456"
    });
    await new Promise((r) => setTimeout(r, 0));
    const wsB = sockets[1];
    wsB.emitServerJson({ type: "session.updated" });
    await startB;
    await new Promise((r) => setTimeout(r, 5));
    wsB.emitServerJson({
      type: "response.function_call_arguments.done",
      call_id: "call_B",
      name: "delegate_desktop_task",
      arguments: JSON.stringify({ instruction: "slow task B" })
    });
    await new Promise((r) => setTimeout(r, 5));
    expect(agent.getStatus().pendingDelegations).toBe(1);

    // Stale socket events from the old generation must not touch the new session
    wsA.emitServerJson({ type: "error", error: { message: "stale A error" } });
    wsA.emit("close", 1006, "stale close");
    wsA.emitServerError("stale socket error");
    await new Promise((r) => setTimeout(r, 10));
    let status = agent.getStatus();
    expect(status.active).toBe(true);
    expect(status.state).toBe("connected");
    expect(status.lastError).toBeUndefined();

    // Stale capture and stale tool completion must not mutate the new generation
    slowCaptureA.resolve({ data: "STALE_FRAME", frameHash: "stale" });
    toolGateA.resolve("stale tool result");
    await new Promise((r) => setTimeout(r, 20));
    status = agent.getStatus();
    expect(status.active).toBe(true);
    expect(status.framesSent).toBe(0);
    expect(status.pendingDelegations).toBe(1);
    expect(status.completedDelegations).toBe(0);
    expect(wsB.sentFrames.some((f) => f.type === "input_image_buffer.append")).toBe(false);
    expect(
      wsB.sentFrames.some(
        (f) =>
          f.type === "conversation.item.create" &&
          (f.item as { type?: string; call_id?: string } | undefined)?.call_id === "call_A"
      )
    ).toBe(false);

    slowCaptureB.resolve({ data: "FRESH_FRAME_B", frameHash: "fresh_b" });
    toolGateB.resolve("fresh tool result B");
    await new Promise((r) => setTimeout(r, 20));
    status = agent.getStatus();
    expect(status.pendingDelegations).toBe(0);
    expect(status.completedDelegations).toBe(1);
    expect(
      wsB.sentFrames.some(
        (f) =>
          f.type === "conversation.item.create" &&
          (f.item as { type?: string; call_id?: string } | undefined)?.call_id === "call_B"
      )
    ).toBe(true);
    await agent.stop();
  });

  it("revokes ownership before teardown so post-terminal tool, audio and 1006 callbacks never delegate, inspect or emit audio", async () => {
    const tracker = createMockWsTracker();
    let delegateCalls = 0;
    let inspectCalls = 0;
    let audioOutEvents = 0;
    const agent = new LiveCompanionAgent({
      wsFactory: tracker.wsFactory,
      onDelegateTask: () => {
        delegateCalls += 1;
        return "must not run";
      },
      onInspectScreenHd: () => {
        inspectCalls += 1;
        return "must not run";
      },
      onEvent: (event) => {
        if (event.type === "audio_out") audioOutEvents += 1;
      }
    });

    const startPromise = agent.start({
      provider: "qwen-omni-realtime",
      apiKey: "sk-terminal-cascade-123456"
    });
    await new Promise((r) => setTimeout(r, 0));
    const ws = tracker.sockets[0];
    ws.emitServerJson({ type: "session.updated" });
    await startPromise;
    expect(agent.getStatus()).toMatchObject({ active: true, state: "connected" });

    ws.emitServerJson({
      type: "error",
      error: {
        code: "DataInspectionFailed",
        message: "Input data may contain inappropriate content."
      }
    });
    expect(agent.getStatus()).toMatchObject({
      active: false,
      state: "error",
      lastError: "Input data may contain inappropriate content.",
      lastErrorCode: "DataInspectionFailed",
      lastErrorRecoverable: false
    });

    // Same-burst late callbacks from the terminating session must be inert.
    ws.emitServerJson({
      type: "response.function_call_arguments.done",
      call_id: "late_delegate",
      name: "delegate_desktop_task",
      arguments: JSON.stringify({ instruction: "late delegation" })
    });
    ws.emitServerJson({
      type: "response.function_call_arguments.done",
      call_id: "late_inspect",
      name: "inspect_screen_hd",
      arguments: JSON.stringify({ question: "late inspection", display: "builtin" })
    });
    ws.emitServerJson({ type: "response.audio.delta", delta: "AQIDBA==" });
    expect(agent.pushAudioChunk("AQIDBA==", 16000)).toBe(false);
    ws.close(1006, "abnormal closure");
    await new Promise((r) => setTimeout(r, 20));

    expect(delegateCalls).toBe(0);
    expect(inspectCalls).toBe(0);
    expect(audioOutEvents).toBe(0);
    expect(agent.getStatus().lastError).toBe(
      "Input data may contain inappropriate content."
    );
    expect(
      ws.sentFrames.some(
        (f) =>
          f.type === "conversation.item.create" &&
          (f.item as { type?: string } | undefined)?.type === "function_call_output"
      )
    ).toBe(false);

    const retryPromise = agent.start({
      provider: "qwen-omni-realtime",
      apiKey: "sk-terminal-cascade-123456"
    });
    await new Promise((r) => setTimeout(r, 0));
    const retryWs = tracker.sockets[1];
    retryWs.emitServerJson({ type: "session.updated" });
    await retryPromise;
    expect(agent.getStatus()).toMatchObject({ active: true, state: "connected" });

    // Old socket callbacks must not touch the reconnected session.
    ws.emitServerJson({
      type: "error",
      error: { code: "DataInspectionFailed", message: "stale old-socket error" }
    });
    ws.close(1006, "stale close");
    await new Promise((r) => setTimeout(r, 20));
    expect(agent.getStatus()).toMatchObject({
      active: true,
      state: "connected"
    });
    expect(agent.getStatus().lastError).toBeUndefined();
    expect(delegateCalls).toBe(0);
    expect(inspectCalls).toBe(0);
    expect(audioOutEvents).toBe(0);
    await agent.stop();
  });

  it("invalidates before close, survives reentrant close callbacks, preserves the first error, and cleans up idempotently", async () => {
    let statusDuringClose: boolean | null = null;
    let closeCalls = 0;
    let delegateCalls = 0;
    let audioOutEvents = 0;

    class ReentrantStickyAdapter implements LiveTransportAdapter {
      readonly kind = "qwen-omni-realtime" as const;
      readonly model = "reentrant-model";
      private readonly listeners = new Set<(event: LiveEvent) => void>();
      private connected = false;

      constructor(private readonly onClose?: () => void) {}

      onEvent(listener: (event: LiveEvent) => void): () => void {
        this.listeners.add(listener);
        // Intentionally fail to detach, proving the agent epoch guard is authoritative.
        return () => {};
      }

      emit(event: LiveEvent): void {
        for (const listener of [...this.listeners]) listener(event);
      }

      isConnected(): boolean {
        return this.connected;
      }

      async connect(): Promise<void> {
        this.connected = true;
        this.emit({
          type: "connected",
          provider: this.kind,
          model: this.model,
          timestamp: Date.now()
        });
      }

      sendAudioChunk(): void {
        this.emit({
          type: "audio_out",
          audioBase64: "AQIDBA==",
          sampleRateHz: 24000,
          timestamp: Date.now()
        });
      }

      sendVideoFrame(): boolean {
        return true;
      }

      sendText(): void {}

      bargeIn(): void {}

      sendToolResult(): void {}

      async close(reason?: string): Promise<void> {
        closeCalls += 1;
        this.connected = false;
        void reason;
        this.onClose?.();
        this.emit({
          type: "closed",
          code: 1006,
          reason: "reentrant close",
          timestamp: Date.now()
        });
        this.emit({
          type: "error",
          message: "WebSocket closed (1006)",
          code: "1006",
          recoverable: false,
          timestamp: Date.now()
        });
        this.emit({
          type: "tool_call",
          callId: "reentrant_delegate",
          name: "delegate_desktop_task",
          args: { instruction: "reentrant" },
          timestamp: Date.now()
        });
        this.emit({
          type: "tool_call",
          callId: "reentrant_inspect",
          name: "inspect_screen_hd",
          args: { question: "reentrant", display: "builtin" },
          timestamp: Date.now()
        });
        this.emit({
          type: "audio_out",
          audioBase64: "AQIDBA==",
          sampleRateHz: 24000,
          timestamp: Date.now()
        });
      }
    }

    const agent = new LiveCompanionAgent({
      onDelegateTask: () => {
        delegateCalls += 1;
        return "must not run";
      },
      onInspectScreenHd: () => {
        delegateCalls += 1;
        return "must not run";
      },
      onEvent: (event) => {
        if (event.type === "audio_out") audioOutEvents += 1;
      }
    });
    const first = new ReentrantStickyAdapter(() => {
      statusDuringClose = agent.getStatus().active;
    });
    await agent.start({
      provider: "qwen-omni-realtime",
      adapter: first,
      micEnabled: true
    });

    first.emit({
      type: "error",
      code: "DataInspectionFailed",
      message: "first concrete terminal error",
      recoverable: false,
      timestamp: Date.now()
    });
    expect(statusDuringClose).toBe(false);
    expect(agent.getStatus()).toMatchObject({
      active: false,
      state: "error",
      lastError: "first concrete terminal error",
      lastErrorCode: "DataInspectionFailed",
      lastErrorRecoverable: false
    });
    expect(agent.pushAudioChunk("AQIDBA==", 16000)).toBe(false);
    await new Promise((r) => setTimeout(r, 20));
    expect(closeCalls).toBe(1);
    expect(delegateCalls).toBe(0);
    expect(audioOutEvents).toBe(0);

    // Repeated cleanup is a no-op and cannot re-close the transport or replace the error.
    await agent.stop();
    await agent.stop();
    expect(closeCalls).toBe(1);

    const second = new ReentrantStickyAdapter();
    await agent.start({ provider: "qwen-omni-realtime", adapter: second });
    expect(agent.getStatus()).toMatchObject({ active: true, state: "connected" });
    expect(agent.getStatus().lastError).toBeUndefined();

    // Sticky old listener callbacks cannot affect the new session.
    first.emit({
      type: "error",
      message: "old session error",
      code: "1006",
      recoverable: false,
      timestamp: Date.now()
    });
    first.emit({
      type: "tool_call",
      callId: "old_delegate_after_retry",
      name: "delegate_desktop_task",
      args: { instruction: "old" },
      timestamp: Date.now()
    });
    first.emit({
      type: "audio_out",
      audioBase64: "AQIDBA==",
      sampleRateHz: 24000,
      timestamp: Date.now()
    });
    expect(first.isConnected()).toBe(false);
    await new Promise((r) => setTimeout(r, 20));
    expect(agent.getStatus()).toMatchObject({
      active: true,
      state: "connected"
    });
    expect(agent.getStatus().lastError).toBeUndefined();
    expect(delegateCalls).toBe(0);
    expect(audioOutEvents).toBe(0);
    await agent.stop();
    expect(closeCalls).toBe(2);
  });

  async function startRoutesServer(
    env: NodeJS.ProcessEnv,
    wsFactory: ReturnType<typeof createMockWsTracker>["wsFactory"]
  ) {
    const agent = new LiveCompanionAgent({ wsFactory });
    const server = http.createServer(async (req, res) => {
      const handled = await handleLiveRoutesRequest(req, res, {
        agent,
        env,
        wsFactory
      });
      if (!handled) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Not found" }));
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as { port: number };
    cleanups.push(async () => {
      await agent.stop();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    return { baseUrl: `http://127.0.0.1:${addr.port}`, agent };
  }

  it("returns connecting promptly, persists upstream errors after 3s, and clears them on retry", async () => {
    const tracker = createMockWsTracker();
    const { baseUrl } = await startRoutesServer(
      { DASHSCOPE_API_KEY: "sk-dashscope-route-123456" },
      tracker.wsFactory
    );
    const startedAt = Date.now();
    const startRes = await fetch(`${baseUrl}/api/live/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        provider: "qwen-omni-realtime",
        model: "qwen-omni-turbo-realtime"
      })
    });
    expect(Date.now() - startedAt).toBeLessThan(1000);
    expect(startRes.status).toBe(200);
    const startJson = (await startRes.json()) as {
      ok: boolean;
      status: Record<string, unknown>;
    };
    expect(startJson.ok).toBe(true);
    expect(startJson.status).toMatchObject({
      active: true,
      state: "connecting",
      provider: "qwen-omni-realtime",
      model: "qwen-omni-turbo-realtime"
    });

    const ws = tracker.sockets[0];
    expect(ws.sentFrames[0]?.type).toBe("session.update");
    const blockedText = await fetch(`${baseUrl}/api/live/text`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "should be blocked before ready" })
    });
    expect(blockedText.status).toBe(409);
    expect(ws.sentFrames.some((f) => f.type === "conversation.item.create")).toBe(false);

    ws.emitServerJson({
      event_id: "evt_route_terminal",
      header: {},
      code: "InvalidParameter",
      message: "Model not exist.",
      request_id: "req_route_terminal"
    });
    ws.close(1006, "abnormal closure");
    await new Promise((r) => setTimeout(r, 60));

    const readStatus = async () =>
      (await (await fetch(`${baseUrl}/api/live/status`)).json()) as Record<string, unknown>;
    let status = await readStatus();
    expect(status).toMatchObject({
      active: false,
      state: "error",
      lastError: "Model not exist.",
      lastErrorCode: "InvalidParameter",
      lastErrorProvider: "qwen-omni-realtime",
      lastErrorModel: "qwen-omni-turbo-realtime",
      lastErrorAttempt: 1,
      lastErrorRecoverable: false
    });

    await new Promise((r) => setTimeout(r, 3100));
    status = await readStatus();
    expect(status.lastError).toBe("Model not exist.");
    expect(status.lastErrorCode).toBe("InvalidParameter");
    expect(status.lastErrorRecoverable).toBe(false);

    const retryRes = await fetch(`${baseUrl}/api/live/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        provider: "qwen-omni-realtime",
        model: "qwen3.8-omni-flash-realtime"
      })
    });
    expect(retryRes.status).toBe(200);
    const retryJson = (await retryRes.json()) as { status: Record<string, unknown> };
    expect(retryJson.status.state).toBe("connecting");
    expect(retryJson.status.lastError).toBeUndefined();
    await new Promise((r) => setTimeout(r, 0));
    const retryWs = tracker.sockets[1];
    retryWs.emitServerJson({ type: "session.updated" });
    await new Promise((r) => setTimeout(r, 30));
    status = await readStatus();
    expect(status).toMatchObject({
      active: true,
      state: "connected",
      provider: "qwen-omni-realtime"
    });
    expect(status.lastError).toBeUndefined();

    await fetch(`${baseUrl}/api/live/stop`, { method: "POST" });
    status = await readStatus();
    expect(status).toMatchObject({ active: false, state: "idle" });
    expect(status.lastError).toBeUndefined();
  }, 10000);

  it("returns a definite failure when provider startup fails before the HTTP grace window", async () => {
    const tracker = createMockWsTracker(false);
    const { baseUrl } = await startRoutesServer(
      { DASHSCOPE_API_KEY: "sk-dashscope-definite-fail-123456" },
      tracker.wsFactory
    );
    const startFetch = fetch(`${baseUrl}/api/live/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        provider: "qwen-omni-realtime",
        model: "qwen-omni-turbo-realtime"
      })
    });
    await new Promise((r) => setTimeout(r, 15));
    const ws = tracker.sockets[0];
    expect(ws).toBeDefined();
    ws.open();
    ws.emitServerJson({ code: "InvalidParameter", message: "Model not exist." });
    ws.close(1006, "upstream rejected");
    const res = await startFetch;
    expect(res.status).toBe(502);
    const json = (await res.json()) as {
      ok: boolean;
      error: string;
      status: Record<string, unknown>;
    };
    expect(json.ok).toBe(false);
    expect(json.error).toContain("Model not exist.");
    expect(json.status).toMatchObject({
      active: false,
      state: "error",
      lastError: "Model not exist.",
      lastErrorCode: "InvalidParameter",
      lastErrorProvider: "qwen-omni-realtime",
      lastErrorModel: "qwen-omni-turbo-realtime"
    });
  });
});

describe("LiveCompanionAgent (3 Concurrent Streams, Change-Gating, Privacy Shield & Async Delegation)", () => {
  it("enforces zero implicit mic by default and drops audio/video until explicit start()", async () => {
    const tracker = createMockWsTracker();
    const agent = new LiveCompanionAgent({ wsFactory: tracker.wsFactory });

    const initial = agent.getStatus();
    expect(initial.active).toBe(false);
    expect(initial.micEnabled).toBe(false);
    expect(initial.state).toBe("idle");
    expect(tracker.sockets).toHaveLength(0);

    // Ignored before start()
    expect(agent.pushAudioChunk("AQID")).toBe(false);
    expect(
      await agent.pushVideoFrame({ data: "img", frameHash: "h1" })
    ).toBe(false);
    expect(tracker.sockets).toHaveLength(0);
  });

  it("gates unchanged frames by frameHash with 3s keepalive and strictly drops privacyBlocked / blocked apps", async () => {
    let fakeNow = 10_000;
    const tracker = createMockWsTracker();
    const agent = new LiveCompanionAgent({
      wsFactory: tracker.wsFactory,
      keepaliveIntervalMs: 3000,
      now: () => fakeNow,
      appGuardrails: {
        alwaysConfirmApps: [],
        blockedApps: ["PrivateLedger"]
      }
    });

    await agent.start({
      provider: "gemini-live",
      apiKey: "AIzaLiveTestKey123456789",
      maxVideoFps: 1
    });

    // 1) First frame sent
    expect(
      await agent.pushVideoFrame({
        data: "frameA",
        frameHash: "hash_A",
        appName: "Finder",
        timestamp: fakeNow
      })
    ).toBe(true);

    // 2) Same hash at +1200ms -> skipped
    fakeNow += 1200;
    expect(
      await agent.pushVideoFrame({
        data: "frameA",
        frameHash: "hash_A",
        appName: "Finder",
        timestamp: fakeNow
      })
    ).toBe(false);

    // 3) Same hash at +3000ms -> idle keepalive sent
    fakeNow += 1800;
    expect(
      await agent.pushVideoFrame({
        data: "frameA",
        frameHash: "hash_A",
        appName: "Finder",
        timestamp: fakeNow
      })
    ).toBe(true);

    // 4) Changed hash at +4100ms -> sent immediately
    fakeNow += 1100;
    expect(
      await agent.pushVideoFrame({
        data: "frameB",
        frameHash: "hash_B",
        appName: "Finder",
        timestamp: fakeNow
      })
    ).toBe(true);

    // 5) Privacy-blocked snapshot, password manager, incognito, and blocked app -> ALL dropped!
    fakeNow += 1500;
    const blockedSnapshot: DesktopSnapshot = {
      timestamp: fakeNow,
      dimensions: { width: 1440, height: 900, scaleFactor: 2 },
      cursor: { x: 0, y: 0 },
      frontmostWindow: {
        id: "w1",
        app: "1Password",
        bundleId: "com.1password.1password",
        title: "Vault",
        x: 0,
        y: 0,
        width: 800,
        height: 600,
        focused: true
      },
      windows: [],
      elements: [],
      frameDataUrl: "data:image/jpeg;base64,SECRET_VAULT_PIXELS",
      frameHash: "hash_vault",
      frameSeq: 10,
      cursorComposited: false,
      privacyBlocked: {
        reason: "Password manager protected",
        app: "1Password",
        bundleId: "com.1password.1password"
      }
    };

    expect(await agent.pushVideoFrame(blockedSnapshot)).toBe(false);
    expect(
      await agent.pushVideoFrame({
        data: "SECRET_INCOGNITO_PIXELS",
        frameHash: "hash_incog",
        appName: "Google Chrome",
        windowTitle: "Bank (Incognito)",
        isPrivateOrIncognito: true,
        timestamp: fakeNow + 1500
      })
    ).toBe(false);
    expect(
      await agent.pushVideoFrame({
        data: "SECRET_APP_PIXELS",
        frameHash: "hash_blocked_app",
        appName: "PrivateLedger",
        timestamp: fakeNow + 3000
      })
    ).toBe(false);

    const ws = tracker.sockets[0];
    const rawPayloads = ws.rawSent.join("\n");
    expect(rawPayloads).not.toContain("SECRET_VAULT_PIXELS");
    expect(rawPayloads).not.toContain("SECRET_INCOGNITO_PIXELS");
    expect(rawPayloads).not.toContain("SECRET_APP_PIXELS");

    const status = agent.getStatus();
    expect(status.framesSent).toBe(3);
    expect(status.framesSkipped).toBe(1);
    expect(status.framesBlockedByPrivacy).toBe(3);

    await agent.stop();
  });

  it("runs video, audio/barge-in, and background task delegation concurrently without blocking", async () => {
    const tracker = createMockWsTracker();
    const slowCaptureGate = createDeferred<void>();
    const slowDelegationGate = createDeferred<string>();
    const receivedEvents: LiveEvent[] = [];

    const agent = new LiveCompanionAgent({
      wsFactory: tracker.wsFactory,
      videoIntervalMs: 50,
      captureFrame: async () => {
        // Channel 1 stalls waiting on slow capture
        await slowCaptureGate.promise;
        return { data: "frame_slow", frameHash: "slow_1" };
      },
      onDelegateTask: async (instruction) => {
        // Channel 3 background delegation waits on slow planner execution
        const result = await slowDelegationGate.promise;
        return `${instruction} => ${result}`;
      },
      onEvent: (ev) => receivedEvents.push(ev)
    });

    const startPromise = agent.start({
      provider: "qwen-omni-realtime",
      apiKey: "sk-qwen-concurrent-test",
      micEnabled: true
    });
    await new Promise((r) => setTimeout(r, 0));
    const ws = tracker.sockets[0];
    ws.emitServerJson({ type: "session.updated" });
    await startPromise;

    // Trigger Channel 3 delegate_desktop_task while Channel 1 is blocked
    ws.emitServerJson({
      type: "response.function_call_arguments.done",
      call_id: "call_async_1",
      name: "delegate_desktop_task",
      arguments: JSON.stringify({ instruction: "打开系统设置" })
    });

    // Wait a tick for delegation to enter pending state
    await Promise.resolve();
    expect(agent.getStatus().pendingDelegations).toBe(1);

    // Channel 2 audio & bargeIn proceed immediately without waiting on Channel 1 or Channel 3!
    expect(agent.pushAudioChunk("AUDIO_CHUNK_1", 16000)).toBe(true);
    await new Promise((r) => setTimeout(r, 15));
    expect(ws.sentFrames.some((f) => f.type === "input_audio_buffer.append")).toBe(true);

    // Incoming audio/transcript continues flowing while delegation is still pending
    ws.emitServerJson({
      type: "response.audio.delta",
      delta: "VOICE_WHILE_DELEGATING"
    });
    expect(
      receivedEvents.some(
        (e) => e.type === "audio_out" && e.audioBase64 === "VOICE_WHILE_DELEGATING"
      )
    ).toBe(true);

    // Instant barge-in while delegation is still running
    await agent.bargeIn();
    expect(agent.getStatus().bargeInCount).toBe(1);
    expect(ws.sentFrames.some((f) => f.type === "response.cancel")).toBe(true);

    // Complete background delegation -> tool result sent back asynchronously
    slowDelegationGate.resolve("已打开系统设置");
    await new Promise((r) => setTimeout(r, 15));

    const toolOutputFrame = ws.sentFrames.find(
      (f) =>
        f.type === "conversation.item.create" &&
        (f.item as { type?: string })?.type === "function_call_output"
    ) as { item: { call_id: string; output: string } } | undefined;

    expect(toolOutputFrame).toBeDefined();
    expect(toolOutputFrame?.item.call_id).toBe("call_async_1");
    expect(toolOutputFrame?.item.output).toContain("已打开系统设置");
    expect(agent.getStatus().pendingDelegations).toBe(0);
    expect(agent.getStatus().completedDelegations).toBe(1);

    // Unblock capture and stop cleanly
    slowCaptureGate.resolve();
    await agent.stop();
    expect(agent.getStatus().active).toBe(false);
    expect(agent.getStatus().micEnabled).toBe(false);
  });

  it("keeps Live conversation history free of synthetic desktop context injections and registers inspect_screen_hd with display target", async () => {
    const tracker = createMockWsTracker();
    const agent = new LiveCompanionAgent({
      wsFactory: tracker.wsFactory
    });

    const startPromise = agent.start({
      provider: "qwen-omni-realtime",
      apiKey: "sk-qwen-context-test-1111"
    });
    await new Promise((r) => setTimeout(r, 0));
    const ws = tracker.sockets[0];

    const sessionUpdate = ws.sentFrames[0] as {
      type: string;
      session: {
        instructions: string;
        tools: Array<{ name: string; parameters?: { properties?: Record<string, unknown> } }>;
      };
    };
    expect(sessionUpdate.session.tools.map((t) => t.name)).toEqual([
      "delegate_desktop_task",
      "inspect_screen_hd"
    ]);
    const inspectTool = sessionUpdate.session.tools.find((t) => t.name === "inspect_screen_hd");
    expect(inspectTool?.parameters?.properties).toHaveProperty("display");

    ws.emitServerJson({ type: "session.updated" });
    await startPromise;

    // Push video frames without any synthetic role:"user" conversation.item.create injection
    const sent = await agent.pushVideoFrame({
      data: "iVBORw0KGgo=",
      mimeType: "image/jpeg"
    });
    expect(sent).toBe(true);
    const textContextItems = ws.sentFrames.filter(
      (f) =>
        f.type === "conversation.item.create" &&
        (f.item as { role?: string; type?: string })?.role === "user"
    );
    expect(textContextItems).toHaveLength(0);

    await agent.stop();
  });

  it("executes inspect_screen_hd asynchronously with display target, emits tool_result, and forwards result via sendToolResult to trigger speech", async () => {
    const tracker = createMockWsTracker();
    const events: LiveEvent[] = [];
    let observedQuestion = "";
    let observedDisplay: string | undefined;

    const agent = new LiveCompanionAgent({
      wsFactory: tracker.wsFactory,
      onInspectScreenHd: async (question, opts) => {
        observedQuestion = question;
        observedDisplay = opts?.display;
        return { ok: true, answer: "TypeError: Cannot read properties of undefined at line 42." };
      },
      onEvent: (ev) => events.push(ev)
    });

    const startPromise = agent.start({
      provider: "qwen-omni-realtime",
      apiKey: "sk-qwen-inspect-hd-test"
    });
    await new Promise((r) => setTimeout(r, 0));
    const ws = tracker.sockets[0];
    ws.emitServerJson({ type: "session.updated" });
    await startPromise;

    ws.emitServerJson({
      type: "response.function_call_arguments.done",
      call_id: "call_inspect_hd_1",
      name: "inspect_screen_hd",
      arguments: JSON.stringify({
        question: "Read the red stack trace error on the laptop built-in screen",
        display: "builtin"
      })
    });

    await new Promise((r) => setTimeout(r, 20));
    expect(observedQuestion).toBe("Read the red stack trace error on the laptop built-in screen");
    expect(observedDisplay).toBe("builtin");

    const fnOut = ws.sentFrames.find(
      (f) =>
        f.type === "conversation.item.create" &&
        (f.item as { type?: string; call_id?: string })?.call_id === "call_inspect_hd_1"
    ) as { item: { type: string; output: string } } | undefined;
    expect(fnOut).toBeDefined();
    expect(fnOut?.item.type).toBe("function_call_output");
    expect(fnOut?.item.output).toContain("line 42");
    expect(ws.sentFrames.some((f) => f.type === "response.create")).toBe(true);

    const completedEv = events.find((e) => e.type === "tool_result");
    expect(completedEv).toBeDefined();
    if (completedEv?.type === "tool_result") {
      expect(completedEv.name).toBe("inspect_screen_hd");
      expect(completedEv.ok).toBe(true);
      expect(completedEv.summary).toContain("line 42");
    }

    await agent.stop();
  });
});

describe("Live Companion REST Routes (/api/live/*)", () => {
  async function startTestLiveHttpServer(
    env: NodeJS.ProcessEnv,
    wsFactory: ReturnType<typeof createMockWsTracker>["wsFactory"]
  ) {
    const agent = new LiveCompanionAgent({ wsFactory });
    const server = http.createServer(async (req, res) => {
      const handled = await handleLiveRoutesRequest(req, res, {
        agent,
        env,
        wsFactory
      });
      if (!handled) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Not found" }));
      }
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    cleanups.push(
      async () => {
        await agent.stop();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    );
    return { baseUrl, agent };
  }

  it("probes providers without leaking keys and supports full start/text/barge-in/stop lifecycle", async () => {
    const tracker = createMockWsTracker();
    const secretGemini = "AIzaSecretGeminiRouteKey99999";
    const secretOpenAI = "sk-openai-route-secret-88888";

    const { baseUrl } = await startTestLiveHttpServer(
      {
        GEMINI_API_KEY: secretGemini,
        OPENAI_API_KEY: secretOpenAI
      },
      tracker.wsFactory
    );

    // 1. GET /api/live/providers — zero key leakage
    const providersRes = await fetch(`${baseUrl}/api/live/providers`);
    expect(providersRes.status).toBe(200);
    const providersText = await providersRes.text();
    expect(providersText).not.toContain(secretGemini);
    expect(providersText).not.toContain(secretOpenAI);
    const providersJson = JSON.parse(providersText) as {
      providers: Array<{ id: string; configured: boolean }>;
    };
    expect(providersJson.providers.find((p) => p.id === "gemini-live")?.configured).toBe(
      true
    );
    expect(
      providersJson.providers.find((p) => p.id === "qwen-omni-realtime")?.configured
    ).toBe(false);
    expect(
      providersJson.providers.find((p) => p.id === "openai-realtime")?.configured
    ).toBe(true);

    // 2. GET /api/live/status — OFF by default
    const statusIdleRes = await fetch(`${baseUrl}/api/live/status`);
    expect(statusIdleRes.status).toBe(200);
    const statusIdle = (await statusIdleRes.json()) as {
      active: boolean;
      micEnabled: boolean;
      state: string;
    };
    expect(statusIdle).toMatchObject({
      active: false,
      micEnabled: false,
      state: "idle"
    });

    // 3. Guardrails when idle
    const bargeIdleRes = await fetch(`${baseUrl}/api/live/barge-in`, { method: "POST" });
    expect(bargeIdleRes.status).toBe(409);

    const emptyTextRes = await fetch(`${baseUrl}/api/live/text`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "   " })
    });
    expect(emptyTextRes.status).toBe(400);

    // 4. Unconfigured provider rejected with 400
    const unconfiguredRes = await fetch(`${baseUrl}/api/live/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ provider: "qwen-omni-realtime" })
    });
    expect(unconfiguredRes.status).toBe(400);

    // 5. POST /api/live/start -> 200
    const startRes = await fetch(`${baseUrl}/api/live/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        provider: "openai-realtime",
        model: "gpt-realtime",
        language: "zh-CN"
      })
    });
    expect(startRes.status).toBe(200);
    const startText = await startRes.text();
    expect(startText).not.toContain(secretOpenAI);
    const startJson = JSON.parse(startText) as {
      ok: boolean;
      status: { active: boolean; state: string; provider: string; micEnabled: boolean };
    };
    expect(startJson.ok).toBe(true);
    expect(startJson.status).toMatchObject({
      active: true,
      state: "connected",
      provider: "openai-realtime",
      micEnabled: false
    });

    // Stale transient error clears once a healthy assistant_text / audio_out arrives
    const ws = tracker.sockets[0];
    ws.emitServerJson({
      type: "error",
      error: { message: "transient warning" }
    });
    await new Promise((r) => setTimeout(r, 20));
    expect((await (await fetch(`${baseUrl}/api/live/status`)).json() as { lastError?: string }).lastError).toBe(
      "transient warning"
    );
    ws.emitServerJson({
      type: "response.text.done",
      text: "Recovered cleanly"
    });
    await new Promise((r) => setTimeout(r, 20));
    expect((await (await fetch(`${baseUrl}/api/live/status`)).json() as { lastError?: string }).lastError).toBeUndefined();

    // 6. POST /api/live/text -> 200
    const textRes = await fetch(`${baseUrl}/api/live/text`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "你好，帮我看下当前屏幕" })
    });
    expect(textRes.status).toBe(200);
    expect(
      ws.sentFrames.some(
        (f) =>
          f.type === "conversation.item.create" &&
          JSON.stringify(f).includes("你好，帮我看下当前屏幕")
      )
    ).toBe(true);

    // 7. POST /api/live/barge-in -> 200
    const bargeRes = await fetch(`${baseUrl}/api/live/barge-in`, { method: "POST" });
    expect(bargeRes.status).toBe(200);
    const bargeJson = (await bargeRes.json()) as {
      ok: boolean;
      status: { bargeInCount: number };
    };
    expect(bargeJson.status.bargeInCount).toBe(1);

    // 8. POST /api/live/stop -> 200
    const stopRes = await fetch(`${baseUrl}/api/live/stop`, { method: "POST" });
    expect(stopRes.status).toBe(200);
    const stopJson = (await stopRes.json()) as {
      ok: boolean;
      status: { active: boolean; micEnabled: boolean; state: string };
    };
    expect(stopJson.status).toMatchObject({
      active: false,
      micEnabled: false,
      state: "idle"
    });
  });

  it("exposes monotonic status ordering metadata and rejects stale session mic/audio requests after retry", async () => {
    const tracker = createMockWsTracker();
    const { baseUrl, agent } = await startTestLiveHttpServer(
      { OPENAI_API_KEY: "sk-server-generation-test-123456" },
      tracker.wsFactory
    );

    const start1 = await fetch(`${baseUrl}/api/live/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ provider: "openai-realtime", micEnabled: false })
    });
    expect(start1.status).toBe(200);
    const status1 = (
      (await start1.json()) as { status: Record<string, unknown> }
    ).status;
    expect(typeof status1.serverInstanceId).toBe("string");
    expect(status1.sessionGeneration).toBe(1);
    expect(typeof status1.statusRevision).toBe("number");

    const get1 = (await (await fetch(`${baseUrl}/api/live/status`)).json()) as {
      statusRevision: number;
      serverInstanceId: string;
    };
    expect(get1.statusRevision).toBeGreaterThan(status1.statusRevision as number);
    expect(get1.serverInstanceId).toBe(status1.serverInstanceId);
    expect(new LiveCompanionAgent().getStatus().serverInstanceId).not.toBe(
      get1.serverInstanceId
    );

    await fetch(`${baseUrl}/api/live/stop`, { method: "POST" });
    const start2 = await fetch(`${baseUrl}/api/live/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ provider: "openai-realtime", micEnabled: false })
    });
    expect(start2.status).toBe(200);
    const status2 = (
      (await start2.json()) as { status: Record<string, unknown> }
    ).status;
    expect(status2.sessionGeneration).toBe(2);
    expect(status2.serverInstanceId).toBe(status1.serverInstanceId);

    const staleMic = await fetch(`${baseUrl}/api/live/mic`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: true, sessionGeneration: 1 })
    });
    expect(staleMic.status).toBe(409);
    expect(agent.getStatus().micEnabled).toBe(false);

    const freshMic = await fetch(`${baseUrl}/api/live/mic`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: true, sessionGeneration: 2 })
    });
    expect(freshMic.status).toBe(200);
    expect(agent.getStatus().micEnabled).toBe(true);

    const staleAudio = await fetch(`${baseUrl}/api/live/audio`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        audio: Buffer.alloc(64, 1).toString("base64"),
        sampleRateHz: 24000,
        sessionGeneration: 1
      })
    });
    expect(staleAudio.status).toBe(409);
    expect(agent.getStatus().audioChunksSent).toBe(0);

    const freshAudio = await fetch(`${baseUrl}/api/live/audio`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        audio: Buffer.alloc(64, 1).toString("base64"),
        sampleRateHz: 24000,
        sessionGeneration: 2
      })
    });
    expect(freshAudio.status).toBe(200);
    await new Promise((r) => setTimeout(r, 20));
    expect(agent.getStatus().audioChunksSent).toBe(1);
  });

  it("does not misreport openai-realtime as configured when OPENAI_BASE_URL points to local Magpie proxy or customApiKey", () => {
    // 1. Local loopback HTTP proxy inherited from shell -> configured: false
    const proxied = probeLiveProviders(undefined, {
      OPENAI_API_KEY: "sk-magpie-proxy-key",
      OPENAI_BASE_URL: "http://127.0.0.1:3425/v1"
    });
    expect(proxied.find((p) => p.id === "openai-realtime")?.configured).toBe(false);

    // 2. Generic custom gateway key alone -> configured: false
    const customOnly = probeLiveProviders(
      { customApiKey: "sk-custom-gateway-key", customBaseUrl: "https://gateway.example.com/v1" },
      {}
    );
    expect(customOnly.find((p) => p.id === "openai-realtime")?.configured).toBe(false);

    // 3. Explicit providerKeys.openai -> configured: true even with local OPENAI_BASE_URL in env
    const explicitKey = probeLiveProviders(
      { providerKeys: { openai: "sk-real-openai-key" } },
      {
        OPENAI_API_KEY: "sk-magpie-proxy-key",
        OPENAI_BASE_URL: "http://127.0.0.1:3425/v1"
      }
    );
    expect(explicitKey.find((p) => p.id === "openai-realtime")?.configured).toBe(true);

    // 4. Clean OPENAI_API_KEY without non-OpenAI base URL override -> configured: true
    const cleanEnv = probeLiveProviders(undefined, {
      OPENAI_API_KEY: "sk-real-openai-env-key"
    });
    expect(cleanEnv.find((p) => p.id === "openai-realtime")?.configured).toBe(true);
  });
});
