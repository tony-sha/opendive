import { afterEach, describe, expect, it, vi } from "vitest";
import { SandboxDesktopAdapter } from "../src/adapters/sandbox.js";
import { DesktopSession } from "../src/core/session.js";
import { DEFAULT_OPENDIVE_SETTINGS } from "../src/core/types.js";
import { AnthropicProvider } from "../src/providers/anthropic.js";
import { GeminiProvider } from "../src/providers/gemini.js";
import { listProviderDescriptors, resolveProvider } from "../src/providers/index.js";
import { OpenAICompatProvider } from "../src/providers/openai-compat.js";
import { OpenAITerraProvider, parseResponsesSseStream } from "../src/providers/openai-responses.js";
import { deriveRealtimeWsUrl, OpenAIRealtimeVoiceBridge } from "../src/providers/openai-realtime-voice.js";
import { resolveReasoningEffort, type PlanRequest, type PlannerProvider } from "../src/providers/types.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("GPT-6.1 Terra Responses API & Multi-Turn Closed-Loop Execution", () => {
  it("resolves openai:gpt-6.1-terra to OpenAI GPT-6.1 Terra provider", () => {
    const p = resolveProvider("openai:gpt-6.1-terra", { OPENAI_API_KEY: "test-key" });
    expect(p.id).toBe("openai:gpt-6.1-terra");
    expect(p.name).toContain("gpt-6.1-terra");
  });

  it("parses OpenAI /v1/responses SSE delta events cleanly", async () => {
    const encoder = new TextEncoder();
    const sse = [
      'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"move 300,200\\n"}\n\n',
      'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"click left 300,200\\ndone\\n"}\n\n',
      "data: [DONE]\n\n"
    ].join("");

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(sse));
        controller.close();
      }
    });

    let collected = "";
    for await (const chunk of parseResponsesSseStream(stream)) {
      collected += chunk;
    }
    expect(collected).toBe("move 300,200\nclick left 300,200\ndone\n");
  });

  it("executes multi-turn closed-loop visual frames when planner emits continue then done", async () => {
    let calls = 0;
    const multiTurnProvider: PlannerProvider = {
      id: "test:terra",
      name: "Test Terra",
      async *streamPlan(_req: PlanRequest) {
        calls += 1;
        if (calls === 1) {
          yield "move 240,560\nclick left 240,560\ncontinue Checking fresh frame\n";
        } else {
          yield "release\ntext Verified on Turn 2\ndone Completed\n";
        }
      }
    };

    const adapter = new SandboxDesktopAdapter();
    const session = new DesktopSession({
      adapter,
      providerResolver: () => multiTurnProvider,
      settings: { provider: "test:terra", maxTurns: 5 }
    });

    const out = await session.submitPrompt("Write verified note", "text");
    expect(calls).toBe(2);
    expect(out.results.every((r) => r.ok)).toBe(true);
    const state = adapter.getCustomState() as { notesBody: string };
    expect(state.notesBody).toContain("Verified on Turn 2");
  });

  it("derives wss Realtime URLs and falls back cleanly to local macOS ASR when no key is set", () => {
    expect(deriveRealtimeWsUrl("https://api.openai.com/v1", "gpt-realtime")).toBe(
      "wss://api.openai.com/v1/realtime?model=gpt-realtime"
    );
    expect(deriveRealtimeWsUrl("http://127.0.0.1:8080/v1/", "gpt-realtime")).toBe(
      "ws://127.0.0.1:8080/v1/realtime?model=gpt-realtime"
    );

    const session = new DesktopSession({
      adapter: new SandboxDesktopAdapter(),
      providerResolver: (spec) => resolveProvider(spec),
      settings: { customApiKey: "" }
    });
    const states: Array<{ state: string; realtimeConnected: boolean }> = [];
    const bridge = new OpenAIRealtimeVoiceBridge(session, {
      onVoiceState: (s) => states.push({ state: s.state, realtimeConnected: s.realtimeConnected }),
      onOutputAudioDelta: () => {}
    });
    const prevKey = process.env.OPENAI_API_KEY;
    delete process.env.OPENAI_API_KEY;
    try {
      bridge.start("zh");
      expect(states).toHaveLength(1);
      expect(states[0]).toEqual({ state: "listening", realtimeConnected: false });
      bridge.stop();
    } finally {
      if (prevKey !== undefined) process.env.OPENAI_API_KEY = prevKey;
    }
  });

  it("maps reasoning_effort safely per model family and routes prefixed gateway models", () => {
    expect(resolveReasoningEffort("gateway/deepseek-v4.1-flash", "Fastest")).toBe("low");
    expect(resolveReasoningEffort("gateway/deepseek-v4.1-flash", "Fast")).toBe("low");
    expect(resolveReasoningEffort("gateway/deepseek-v4.1-flash", "Default")).toBe("high");

    expect(resolveReasoningEffort("gateway/gpt-6.1-sol", "Fastest")).toBe("none");
    expect(resolveReasoningEffort("gateway/gpt-6.1-sol", "Fast")).toBe("low");
    expect(resolveReasoningEffort("gateway/gpt-6.1-sol", "Default")).toBe("high");
    expect(resolveReasoningEffort("codex/gpt-6.1-terra", "Fastest")).toBe("low");
    expect(resolveReasoningEffort("gpt-4o", "Fastest")).toBeUndefined();

    const solProvider = resolveProvider("openai:gateway/gpt-6.1-sol", { OPENAI_API_KEY: "k" });
    expect(solProvider).toBeInstanceOf(OpenAITerraProvider);

    const dsProvider = resolveProvider("openai:gateway/deepseek-v4.1-flash", { OPENAI_API_KEY: "k" });
    expect(dsProvider).toBeInstanceOf(OpenAICompatProvider);

    const listed = listProviderDescriptors(
      { OPENAI_API_KEY: "k", OPENDIVE_PROVIDER: "openai:custom/vision-fast" },
      { provider: "openai:gateway/deepseek-v4.1-flash" }
    );
    expect(listed.some((p) => p.spec === "openai:gateway/deepseek-v4.1-flash")).toBe(true);
    expect(listed.some((p) => p.spec === "openai:gpt-4o")).toBe(true);
    expect(listed.some((p) => p.spec === "openai:custom/vision-fast")).toBe(true);
  });

  it("passes reasoning_effort in OpenAICompatProvider and falls back gracefully on 400 effort errors", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const encoder = new TextEncoder();

    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        bodies.push(body);
        if (bodies.length === 1) {
          return new Response(JSON.stringify({ error: { message: "Unsupported reasoning_effort: none" } }), {
            status: 400
          });
        }
        const sse = 'data: {"choices":[{"delta":{"content":"done\\n"}}]}\n\ndata: [DONE]\n\n';
        return new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(encoder.encode(sse));
              c.close();
            }
          }),
          { status: 200 }
        );
      })
    );

    const provider = new OpenAICompatProvider({
      id: "openai:gateway/deepseek-v4.1-flash",
      name: "DeepSeek",
      baseUrl: "http://127.0.0.1:3425/v1",
      apiKey: "magpie",
      model: "gateway/deepseek-v4.1-flash"
    });

    const out: string[] = [];
    for await (const tok of provider.streamPlan({
      prompt: "test",
      snapshot: {
        timestamp: Date.now(),
        dimensions: { width: 1080, height: 1920, scaleFactor: 2 },
        cursor: { x: 100, y: 100 },
        frontmostWindow: null,
        windows: [],
        elements: [],
        frameSeq: 1,
        cursorComposited: false
      },
      settings: { ...DEFAULT_OPENDIVE_SETTINGS, modelSpeed: "Fastest" },
      history: [],
      signal: new AbortController().signal
    })) {
      out.push(tok);
    }

    expect(out.join("")).toBe("done\n");
    expect(bodies).toHaveLength(2);
    expect(bodies[0].reasoning_effort).toBe("low");
    expect(bodies[1].reasoning_effort).toBeUndefined();
  });

  it("retries reasoning.effort fallback in OpenAITerraProvider and falls back to /chat/completions on 404", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const encoder = new TextEncoder();

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        calls.push({ url, body });
        if (url.endsWith("/responses") && calls.length === 1) {
          return new Response(JSON.stringify({ error: { message: "Unsupported reasoning.effort: none" } }), {
            status: 400
          });
        }
        if (url.endsWith("/responses") && calls.length === 2) {
          return new Response("Not Found", { status: 404 });
        }
        const sse = 'data: {"choices":[{"delta":{"content":"done\\n"}}]}\n\ndata: [DONE]\n\n';
        return new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(encoder.encode(sse));
              c.close();
            }
          }),
          { status: 200 }
        );
      })
    );

    const provider = new OpenAITerraProvider({
      id: "openai:gateway/gpt-6.1-sol",
      name: "Sol",
      baseUrl: "http://127.0.0.1:3425/v1",
      apiKey: "magpie",
      model: "gateway/gpt-6.1-sol"
    });

    const out: string[] = [];
    for await (const tok of provider.streamPlan({
      prompt: "test",
      snapshot: {
        timestamp: Date.now(),
        dimensions: { width: 1080, height: 1920, scaleFactor: 2 },
        cursor: { x: 100, y: 100 },
        frontmostWindow: null,
        windows: [],
        elements: [],
        frameSeq: 1,
        cursorComposited: false
      },
      settings: { ...DEFAULT_OPENDIVE_SETTINGS, modelSpeed: "Fastest" },
      history: [],
      signal: new AbortController().signal
    })) {
      out.push(tok);
    }

    expect(out.join("")).toBe("done\n");
    expect(calls.map((c) => c.url)).toEqual([
      "http://127.0.0.1:3425/v1/responses",
      "http://127.0.0.1:3425/v1/responses",
      "http://127.0.0.1:3425/v1/chat/completions"
    ]);
    expect(calls[0].body.reasoning).toEqual({ effort: "none" });
    expect(calls[1].body.reasoning).toEqual({ effort: "low" });
  });

  it("falls back to /chat/completions when /responses returns HTTP 400 indicating unsupported endpoint/path", async () => {
    const urls: string[] = [];
    const encoder = new TextEncoder();

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        urls.push(url);
        if (url.endsWith("/responses")) {
          return new Response(
            JSON.stringify({ error: { message: "Unknown url: POST /v1/responses" } }),
            { status: 400 }
          );
        }
        const sse = 'data: {"choices":[{"delta":{"content":"done\\n"}}]}\n\ndata: [DONE]\n\n';
        return new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(encoder.encode(sse));
              c.close();
            }
          }),
          { status: 200 }
        );
      })
    );

    const provider = new OpenAITerraProvider({
      id: "openai:gpt-6.1-terra",
      name: "Terra",
      baseUrl: "https://custom-gw.example.com/v1",
      apiKey: "test-key",
      model: "gpt-6.1-terra"
    });

    const out: string[] = [];
    for await (const tok of provider.streamPlan({
      prompt: "test",
      snapshot: {
        timestamp: Date.now(),
        dimensions: { width: 1080, height: 1920, scaleFactor: 2 },
        cursor: { x: 100, y: 100 },
        frontmostWindow: null,
        windows: [],
        elements: [],
        frameSeq: 1,
        cursorComposited: false
      },
      settings: { ...DEFAULT_OPENDIVE_SETTINGS, modelSpeed: "Fastest" },
      history: [],
      signal: new AbortController().signal
    })) {
      out.push(tok);
    }

    expect(out.join("")).toBe("done\n");
    expect(urls).toEqual([
      "https://custom-gw.example.com/v1/responses",
      "https://custom-gw.example.com/v1/chat/completions"
    ]);
  });

  it("surfaces actionable bilingual vision-unsupported errors across all four providers", async () => {
    const req = {
      prompt: "click",
      snapshot: {
        timestamp: Date.now(),
        dimensions: { width: 1280, height: 760, scaleFactor: 1 },
        cursor: { x: 0, y: 0 },
        frontmostWindow: null,
        windows: [],
        elements: [],
        frameDataUrl: "data:image/png;base64,iVBORw0KGgo=",
        frameSeq: 1,
        cursorComposited: false
      },
      settings: DEFAULT_OPENDIVE_SETTINGS,
      history: [],
      signal: new AbortController().signal
    };

    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({ error: { message: "This model does not support image_url input." } }),
          { status: 400 }
        )
      )
    );

    const providers = [
      new OpenAICompatProvider({
        id: "deepseek:deepseek-chat",
        name: "DeepSeek",
        baseUrl: "https://api.deepseek.com/v1",
        apiKey: "k",
        model: "deepseek-chat"
      }),
      new OpenAITerraProvider({
        id: "openai:gpt-text",
        name: "OpenAI",
        baseUrl: "https://api.openai.com/v1",
        apiKey: "k",
        model: "gpt-text"
      }),
      new AnthropicProvider("claude-2.1", "k"),
      new GeminiProvider("gemini-1.0-pro", "k")
    ];

    for (const p of providers) {
      let caught: Error | null = null;
      try {
        for await (const _ of p.streamPlan(req)) {
          // consume
        }
      } catch (err) {
        caught = err as Error;
      }
      expect(caught).not.toBeNull();
      expect(caught!.message).toContain("不支持图片/多模态输入");
      expect(caught!.message).toContain("Switch to a vision-capable model");
    }
  });

  it("uses systemPromptOverride and maxTokens directly across all four providers without injecting OpenDive DSL", async () => {
    const capturedPayloads: Array<{ url: string; body: Record<string, unknown> }> = [];
    const encoder = new TextEncoder();

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        capturedPayloads.push({ url, body });

        let sse = 'data: {"choices":[{"delta":{"content":"Plain answer"}}]}\n\ndata: [DONE]\n\n';
        if (url.endsWith("/responses")) {
          sse =
            'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"Plain answer"}\n\n';
        } else if (url.endsWith("/messages")) {
          sse =
            'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Plain answer"}}\n\n';
        } else if (url.includes(":streamGenerateContent")) {
          sse =
            'data: {"candidates":[{"content":{"parts":[{"text":"Plain answer"}]}}]}\n\n';
        }

        return new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(encoder.encode(sse));
              c.close();
            }
          }),
          { status: 200 }
        );
      })
    );

    const customSystem = "You are a strict plain-text Q&A assistant. Never emit DSL.";
    const req: PlanRequest = {
      prompt: "What is on screen?",
      systemPromptOverride: customSystem,
      maxTokens: 777,
      snapshot: {
        timestamp: Date.now(),
        dimensions: { width: 1280, height: 760, scaleFactor: 1 },
        cursor: { x: 0, y: 0 },
        frontmostWindow: null,
        windows: [],
        elements: [],
        frameSeq: 1,
        cursorComposited: false
      },
      settings: { ...DEFAULT_OPENDIVE_SETTINGS, modelSpeed: "Fastest" },
      history: [],
      signal: new AbortController().signal
    };

    const providers: PlannerProvider[] = [
      new OpenAICompatProvider({
        id: "custom:gpt-4o",
        name: "Compat",
        baseUrl: "https://api.example.com/v1",
        apiKey: "k",
        model: "gpt-4o"
      }),
      new OpenAITerraProvider({
        id: "openai:gpt-6.1-terra",
        name: "Terra",
        baseUrl: "https://api.example.com/v1",
        apiKey: "k",
        model: "gpt-6.1-terra"
      }),
      new AnthropicProvider("claude-sonnet-4-20250514", "k"),
      new GeminiProvider("gemini-2.5-flash", "k")
    ];

    for (const p of providers) {
      let text = "";
      for await (const chunk of p.streamPlan(req)) {
        text += chunk;
      }
      expect(text).toBe("Plain answer");
    }

    expect(capturedPayloads).toHaveLength(4);

    // 1. OpenAI Chat Completions
    const compatMsgs = capturedPayloads[0].body.messages as Array<{ role: string; content: string }>;
    expect(compatMsgs[0]).toEqual({ role: "system", content: customSystem });
    expect(capturedPayloads[0].body.max_tokens).toBe(777);

    // 2. OpenAI Responses API
    expect(capturedPayloads[1].body.instructions).toBe(customSystem);
    expect(capturedPayloads[1].body.max_output_tokens).toBe(777);

    // 3. Anthropic Messages API
    expect(capturedPayloads[2].body.system).toBe(customSystem);
    expect(capturedPayloads[2].body.max_tokens).toBe(777);

    // 4. Gemini generateContent API
    expect(capturedPayloads[3].body.system_instruction).toEqual({
      parts: [{ text: customSystem }]
    });
    expect(capturedPayloads[3].body.generationConfig).toMatchObject({ maxOutputTokens: 777 });
  });
});
