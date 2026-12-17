import { EventEmitter } from "node:events";
import http from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import type { DesktopSnapshot } from "../src/core/types.js";
import { GeminiLiveAdapter } from "../src/providers/live/gemini-live.js";
import { LiveCompanionAgent } from "../src/providers/live/live-agent.js";
import { OpenAILiveAdapter } from "../src/providers/live/openai-live.js";
import { QwenOmniLiveAdapter } from "../src/providers/live/qwen-omni-live.js";
import type {
  LiveEvent,
  LiveWebSocketConnectOptions,
  LiveWebSocketLike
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

    await adapter.connect();
    const ws = tracker.sockets[0];
    expect(ws.url).toBe(
      "wss://dashscope.aliyuncs.com/api-ws/v1/realtime?model=qwen3.8-omni-flash-realtime"
    );
    expect(ws.connectOptions?.headers?.Authorization).toBe(
      "Bearer sk-qwen-test-secret-999999"
    );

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

    // Server confirms session.updated before video frames are permitted
    expect(
      adapter.sendVideoFrame({ data: "data:image/jpeg;base64,EARLY", timestamp: 1000 })
    ).toBe(false);
    ws.emitServerJson({ type: "session.updated" });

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

    await adapter.connect();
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
    await agent.start({
      provider: "qwen-omni-realtime",
      apiKey: "sk-ws-test-size-guard-0001",
      model: "qwen3.8-omni-flash-realtime"
    });
    const ws = tracker.sockets[0];
    ws.emitServerJson({ type: "session.updated" });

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
    expect(afterClose.state).toBe("closed");
    expect(afterClose.lastError).toBe("Max frame length of 262144 has been exceeded.");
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

    await agent.start({
      provider: "qwen-omni-realtime",
      apiKey: "sk-qwen-concurrent-test",
      micEnabled: true
    });
    const ws = tracker.sockets[0];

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

    await agent.start({
      provider: "qwen-omni-realtime",
      apiKey: "sk-qwen-context-test-1111"
    });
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

    await agent.start({
      provider: "qwen-omni-realtime",
      apiKey: "sk-qwen-inspect-hd-test"
    });
    const ws = tracker.sockets[0];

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
