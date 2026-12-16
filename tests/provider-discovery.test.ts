import http from "node:http";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AnthropicProvider } from "../src/providers/anthropic.js";
import {
  extractRawModelEntries,
  resolveMagpieCandidateBaseUrl
} from "../src/providers/discovery.js";
import { GeminiProvider } from "../src/providers/gemini.js";
import { joinUrlPath, proxyFetch, resolveProxyUrlForTarget } from "../src/providers/http.js";
import {
  clearProviderCatalogCache,
  discoverProviderCatalog,
  listProviderDescriptors,
  resolveProvider
} from "../src/providers/index.js";
import { OpenAICompatProvider } from "../src/providers/openai-compat.js";
import { OpenAITerraProvider } from "../src/providers/openai-responses.js";

afterEach(() => {
  clearProviderCatalogCache();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Dynamic Multi-Subscription Discovery, Routing & Secret Redaction", () => {
  it("aggregates all 5 subscription sources, surfaces switched-off status, never probes Ollama, and redacts every secret/email", async () => {
    const home = "/mock/home";
    const files: Record<string, string> = {
      [path.join(home, ".config/magpie/gateway.json")]: JSON.stringify({
        addr: "127.0.0.1:3425",
        host: "TEST",
        version: "0.1.0"
      }),
      [path.join(home, ".codex/auth.json")]: JSON.stringify({
        auth_mode: "chatgpt",
        OPENAI_API_KEY: "sk-SECRET-CODEX-KEY-999999",
        tokens: { access_token: "eyJhbGciOiJTRUNSRVRfVE9LRU4ifQ", refresh_token: "rt-SECRET-REFRESH" }
      }),
      [path.join(home, ".claude/settings.json")]: JSON.stringify({
        env: { ANTHROPIC_AUTH_TOKEN: "sk-ant-SECRET-CLAUDE-TOKEN" }
      }),
      [path.join(home, ".gemini/oauth_creds.json")]: JSON.stringify({
        access_token: "ya29.SECRET_GEMINI_OAUTH",
        refresh_token: "1//SECRET_GEMINI_REFRESH"
      }),
      [path.join(home, ".dsh/settings.yaml")]: [
        "llm-pi-ai:",
        "  providers:",
        "    magpie-responses:",
        "      apiKey: dsh-SECRET-YAML-KEY",
        "      models:",
        "        - id: gateway/deepseek-v4.1-flash",
        "          name: DeepSeek-V4.1-Flash Max 1.064M",
        "          contextWindow: 1064000",
        "          input: [text, image]"
      ].join("\n")
    };

    const mockFs = {
      existsSync: (p: string) => Boolean(files[p]),
      readFileSync: (p: string) => files[p]
    };

    const mockFetch = vi.fn(async (url: string | URL | Request) => {
      const u = String(url);
      if (u === "http://127.0.0.1:3425/v1/models") {
        return new Response(
          JSON.stringify({
            data: [
              { id: "codex/gpt-6.1-terra", owned_by: "codex" },
              { id: "gateway/deepseek-v4.1-flash", owned_by: "gateway" },
              { id: "auto/gpt-6.2-sol", owned_by: "codex" }
            ]
          }),
          { status: 200 }
        );
      }
      if (u.startsWith("https://api.deepseek.com/v1/models")) {
        return new Response(
          JSON.stringify({ data: [{ id: "deepseek-chat" }, { id: "deepseek-reasoner" }] }),
          { status: 200 }
        );
      }
      if (u.startsWith("https://generativelanguage.googleapis.com/v1beta/models")) {
        return new Response("Forbidden", { status: 403 });
      }
      return new Response("Not Found", { status: 404 });
    });

    const mockExec = vi.fn(async (_cmd: string, args: string[]) => {
      if (args[0] === "accounts") {
        return {
          stdout: JSON.stringify([
            { agent: "codex", user: "alice-secret@example.com", plan: "plus", active: true, on: true },
            {
              agent: "gemini",
              user: "bob-secret@gmail.com",
              active: true,
              on: true,
              error: "not read yet: this subscription is switched off in magpie"
            }
          ]),
          stderr: ""
        };
      }
      if (args[0] === "providers") {
        return {
          stdout: [
            "  Codex         codex         chatgpt.com                  ● signed in as alice-secret@example.com  9 of 9 models",
            "  Gemini CLI    gemini        cloudcode-pa.googleapis.com  ○ switched off                              10 models  magpie provider on gemini"
          ].join("\n"),
          stderr: ""
        };
      }
      return { stdout: "", stderr: "" };
    });

    const catalog = await discoverProviderCatalog({
      homeDir: home,
      fsImpl: mockFs,
      fetchImpl: mockFetch as unknown as typeof fetch,
      execCommand: mockExec,
      env: {
        DEEPSEEK_API_KEY: "sk-ds-SECRET-DEEPSEEK-KEY",
        GEMINI_API_KEY: "AIzaSECRET_GEMINI_API_KEY_123456"
      },
      timeoutMs: 800
    });

    expect(catalog.magpieReachable).toBe(true);
    expect(catalog.magpieBaseUrl).toBe("http://127.0.0.1:3425/v1");

    const byId = Object.fromEntries(catalog.sources.map((s) => [s.id, s]));
    expect(byId.chatgpt.status).toBe("connected");
    expect(byId.chatgpt.models.some((m) => m.spec === "magpie:codex/gpt-6.1-terra")).toBe(true);

    expect(byId.claude.status).toBe("unconfigured");
    expect(byId.agy.status).toBe("disabled"); // Gemini switched off in Magpie
    expect(byId.agy.statusDetail).toContain("magpie provider on gemini");
    expect(byId.deepseek.status).toBe("connected");
    expect(byId.deepseek.models.some((m) => m.spec === "magpie:gateway/deepseek-v4.1-flash")).toBe(true);
    expect(byId.deepseek.models.some((m) => m.spec === "deepseek:deepseek-chat")).toBe(true);
    // Enriched metadata from ~/.dsh/settings.yaml
    const dsFlash = byId.deepseek.models.find((m) => m.spec === "magpie:gateway/deepseek-v4.1-flash");
    expect(dsFlash?.contextWindow).toBe(1064000);

    expect(byId.magpie.status).toBe("connected");
    expect(byId.magpie.models).toHaveLength(3);
    expect(catalog.sources.map((s) => s.id)).toEqual(["chatgpt", "claude", "agy", "deepseek", "magpie"]);
    expect((byId as Record<string, unknown>).builtin).toBeUndefined();
    expect(catalog.models.some((m) => m.spec.startsWith("demo:") || m.spec.startsWith("ollama:"))).toBe(false);
    expect(mockFetch.mock.calls.some(([url]) => String(url).includes("11434"))).toBe(false);

    // Security redaction check: zero secrets, tokens, or emails anywhere in serialized catalog
    const serialized = JSON.stringify(catalog);
    for (const secret of [
      "sk-SECRET-CODEX-KEY-999999",
      "eyJhbGciOiJTRUNSRVRfVE9LRU4ifQ",
      "rt-SECRET-REFRESH",
      "sk-ant-SECRET-CLAUDE-TOKEN",
      "ya29.SECRET_GEMINI_OAUTH",
      "1//SECRET_GEMINI_REFRESH",
      "dsh-SECRET-YAML-KEY",
      "sk-ds-SECRET-DEEPSEEK-KEY",
      "AIzaSECRET_GEMINI_API_KEY_123456",
      "alice-secret@example.com",
      "bob-secret@gmail.com"
    ]) {
      expect(serialized).not.toContain(secret);
    }
  });

  it("shows switched-off AGY hint when Gemini is logged into Magpie but switched off", async () => {
    const home = "/mock/empty";
    const mockFs = { existsSync: () => false, readFileSync: () => "" };
    const mockFetch = vi.fn(async () => {
      throw new Error("ECONNREFUSED");
    });
    const mockExec = vi.fn(async (_cmd: string, args: string[]) => {
      if (args[0] === "providers") {
        return {
          stdout: "  Gemini CLI    gemini        cloudcode-pa.googleapis.com  ○ switched off   10 models  magpie provider on gemini\n",
          stderr: ""
        };
      }
      return { stdout: "[]", stderr: "" };
    });

    const catalog = await discoverProviderCatalog({
      homeDir: home,
      fsImpl: mockFs,
      fetchImpl: mockFetch as unknown as typeof fetch,
      execCommand: mockExec,
      env: {},
      timeoutMs: 300
    });

    const byId = Object.fromEntries(catalog.sources.map((s) => [s.id, s]));
    expect(catalog.magpieReachable).toBe(false);
    expect(byId.magpie.status).toBe("unavailable");
    expect(byId.agy.status).toBe("disabled");
    expect(byId.agy.statusDetail).toContain("magpie provider on gemini");
    expect(catalog.sources.map((s) => s.id)).toEqual(["chatgpt", "claude", "agy", "deepseek", "magpie"]);
    expect((byId as Record<string, unknown>).builtin).toBeUndefined();
    expect(catalog.models.some((m) => m.spec === "demo:opendive" || m.spec === "demo:skydive" || m.spec.startsWith("ollama:"))).toBe(false);
  });

  it("excludes demo/ollama specs from catalog and descriptors while preserving resolveProvider() support", async () => {
    const mockFetch = vi.fn(async () => {
      throw new Error("ECONNREFUSED");
    });
    const mockExec = vi.fn(async () => ({ stdout: "", stderr: "" }));
    const mockFs = { existsSync: () => false, readFileSync: () => "" };

    const catalog = await discoverProviderCatalog({
      homeDir: "/mock/empty",
      fsImpl: mockFs,
      fetchImpl: mockFetch as unknown as typeof fetch,
      execCommand: mockExec,
      settings: { provider: "demo:opendive" },
      env: { OPENDIVE_PROVIDER: "ollama:llama3.2-vision" },
      timeoutMs: 300
    });

    expect(catalog.sources.map((s) => s.id)).toEqual(["chatgpt", "claude", "agy", "deepseek", "magpie"]);
    expect(catalog.models.some((m) => /^(?:demo|fake|ollama):/i.test(m.spec))).toBe(false);

    const descriptors = listProviderDescriptors(
      { OPENDIVE_PROVIDER: "ollama:llama3.2-vision" },
      { provider: "demo:opendive" }
    );
    expect(descriptors.some((d) => /^(?:demo|fake|ollama):/i.test(d.spec))).toBe(false);
    expect(descriptors.some((d) => (d.sourceId as string) === "builtin")).toBe(false);

    // resolveProvider() keeps demo:, fake:, and ollama: branches functional
    expect(resolveProvider("demo:opendive").id).toBe("demo:opendive");
    expect(resolveProvider("demo:skydive").id).toBe("demo:opendive");
    expect(resolveProvider("fake:local").id).toBe("demo:opendive");
    expect(resolveProvider("ollama:llama3.2-vision")).toBeInstanceOf(OpenAICompatProvider);
  });

  it("routes magpie:*, deepseek:*, claude:*, agy:*, and gateway openai:<vendor>/<model> specs to the right endpoints", async () => {
    const requests: Array<{ url: string; auth?: string }> = [];
    const encoder = new TextEncoder();

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const headers = (init?.headers ?? {}) as Record<string, string>;
        requests.push({ url, auth: headers.Authorization || headers["x-api-key"] });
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

    const magpieTerra = resolveProvider("magpie:codex/gpt-6.1-terra", {
      MAGPIE_BASE_URL: "http://127.0.0.1:3425/v1"
    });
    expect(magpieTerra).toBeInstanceOf(OpenAITerraProvider);

    const magpieDs = resolveProvider("magpie:gateway/deepseek-v4.1-flash", {
      MAGPIE_BASE_URL: "http://127.0.0.1:3425/v1"
    });
    expect(magpieDs).toBeInstanceOf(OpenAICompatProvider);

    const directDs = resolveProvider("deepseek:deepseek-chat", {
      DEEPSEEK_API_KEY: "ds-test-key"
    });
    expect(directDs).toBeInstanceOf(OpenAICompatProvider);

    const claudeDirect = resolveProvider("claude:claude-sonnet-4-20250514", {
      ANTHROPIC_API_KEY: "ant-test-key"
    });
    expect(claudeDirect).toBeInstanceOf(AnthropicProvider);

    const agyDirect = resolveProvider("agy:gemini-2.5-flash", {
      GEMINI_API_KEY: "gem-test-key"
    });
    expect(agyDirect).toBeInstanceOf(GeminiProvider);

    const gatewaySol = resolveProvider("openai:gateway/gpt-6.1-sol", {
      OPENAI_API_KEY: "magpie",
      OPENAI_BASE_URL: "http://127.0.0.1:3425/v1"
    });
    expect(gatewaySol).toBeInstanceOf(OpenAITerraProvider);

    // Invoke streamPlan on magpieDs & directDs to verify automatic gateway URL routing
    const baseReq = {
      prompt: "test",
      snapshot: {
        timestamp: Date.now(),
        dimensions: { width: 1280, height: 760, scaleFactor: 1 },
        cursor: { x: 100, y: 100 },
        frontmostWindow: null,
        windows: [],
        elements: [],
        frameSeq: 1,
        cursorComposited: false
      },
      settings: {
        launcherShortcut: "Control+Space",
        stopShortcut: "Escape+Escape",
        modelSpeed: "Fastest" as const,
        cursorSpeed: "Fast" as const,
        mode: "drive" as const,
        language: "zh-CN" as const,
        provider: "magpie:gateway/deepseek-v4.1-flash",
        maxFps: 30,
        overlayColor: "#38bdf8",
        drawCursorInVideo: true,
        privacyShield: true,
        autoReview: true,
        speakReplies: false,
        continuousVoice: false,
        showCommands: false,
        startWithHost: true,
        clickQuietPeriodMs: 35,
        textEventDelayMs: 14,
        maxTurns: 8
      },
      history: [],
      signal: new AbortController().signal
    };

    for await (const _ of magpieDs.streamPlan(baseReq)) {
      // consume
    }
    for await (const _ of directDs.streamPlan(baseReq)) {
      // consume
    }

    expect(requests[0].url).toBe("http://127.0.0.1:3425/v1/chat/completions");
    expect(requests[1].url).toBe("https://api.deepseek.com/v1/chat/completions");
    expect(requests[1].auth).toBe("Bearer ds-test-key");
  });

  it("discovers and routes per-vendor providerKeys without env vars and invalidates cache immediately on key change", async () => {
    const requests: Array<{ url: string; auth?: string }> = [];
    const encoder = new TextEncoder();

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        const u = String(url);
        const headers = (init?.headers ?? {}) as Record<string, string>;
        const auth = headers.Authorization || headers["x-api-key"];
        requests.push({ url: u, auth });

        if (init?.method === "POST") {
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
        }

        if (u === "https://api.openai.com/v1/models") {
          if (auth === "Bearer sk-openai-v1") {
            return new Response(JSON.stringify({ data: [{ id: "gpt-4o" }] }), { status: 200 });
          }
          if (auth === "Bearer sk-openai-v2") {
            return new Response(
              JSON.stringify({ data: [{ id: "gpt-4o" }, { id: "gpt-4.1" }] }),
              { status: 200 }
            );
          }
          return new Response("Unauthorized", { status: 401 });
        }
        if (u === "https://api.anthropic.com/v1/models") {
          return new Response(
            JSON.stringify({ data: [{ id: "claude-sonnet-4-20250514" }] }),
            { status: 200 }
          );
        }
        if (u.startsWith("https://generativelanguage.googleapis.com/v1beta/models")) {
          return new Response(
            JSON.stringify({ models: [{ name: "models/gemini-2.5-flash" }] }),
            { status: 200 }
          );
        }
        if (u === "https://api.deepseek.com/v1/models") {
          return new Response(
            JSON.stringify({ data: [{ id: "deepseek-chat" }, { id: "deepseek-reasoner" }] }),
            { status: 200 }
          );
        }
        throw new Error("ECONNREFUSED");
      })
    );

    const settings1 = {
      providerKeys: {
        openai: "sk-openai-v1",
        anthropic: "sk-ant-key-1",
        gemini: "AIzaGeminiKey1",
        deepseek: "sk-ds-key-1"
      }
    };
    const cat1 = await discoverProviderCatalog({ settings: settings1, timeoutMs: 300 });
    expect(cat1.models.some((m) => m.spec === "openai:gpt-4o")).toBe(true);
    expect(cat1.models.some((m) => m.spec === "openai:gpt-4.1")).toBe(false);
    expect(cat1.models.some((m) => m.spec === "anthropic:claude-sonnet-4-20250514")).toBe(true);
    expect(cat1.models.some((m) => m.spec === "gemini:gemini-2.5-flash")).toBe(true);
    expect(cat1.models.some((m) => m.spec === "deepseek:deepseek-chat")).toBe(true);

    // Zero secret leakage in serialized catalog
    const rawCat1 = JSON.stringify(cat1);
    for (const secret of ["sk-openai-v1", "sk-ant-key-1", "AIzaGeminiKey1", "sk-ds-key-1"]) {
      expect(rawCat1).not.toContain(secret);
    }

    // Immediate cache invalidation when providerKeys changes within 30s TTL
    const settings2 = {
      providerKeys: {
        ...settings1.providerKeys,
        openai: "sk-openai-v2"
      }
    };
    const cat2 = await discoverProviderCatalog({ settings: settings2, timeoutMs: 300 });
    expect(cat2.models.some((m) => m.spec === "openai:gpt-4.1")).toBe(true);
    expect(JSON.stringify(cat2)).not.toContain("sk-openai-v2");

    // Verify resolveProvider uses per-vendor keys even when Magpie OPENAI_BASE_URL is injected
    const envWithMagpie = {
      OPENAI_BASE_URL: "http://127.0.0.1:3425/v1",
      OPENAI_API_KEY: "magpie"
    };
    const openaiProv = resolveProvider("openai:gpt-4o", envWithMagpie, settings2);
    const antProv = resolveProvider("anthropic:claude-sonnet-4-20250514", envWithMagpie, settings2);
    const gemProv = resolveProvider("gemini:gemini-2.5-flash", envWithMagpie, settings2);
    const dsProv = resolveProvider("deepseek:deepseek-chat", envWithMagpie, settings2);

    const dummyReq = {
      prompt: "test",
      snapshot: {
        timestamp: Date.now(),
        dimensions: { width: 1280, height: 760, scaleFactor: 1 },
        cursor: { x: 100, y: 100 },
        frontmostWindow: null,
        windows: [],
        elements: [],
        frameSeq: 1,
        cursorComposited: false
      },
      settings: {
        launcherShortcut: "Control+Space",
        stopShortcut: "Escape+Escape",
        modelSpeed: "Fastest" as const,
        cursorSpeed: "Fast" as const,
        mode: "drive" as const,
        language: "zh-CN" as const,
        provider: "openai:gpt-4o",
        maxFps: 30,
        overlayColor: "#38bdf8",
        drawCursorInVideo: true,
        privacyShield: true,
        autoReview: true,
        speakReplies: false,
        continuousVoice: false,
        showCommands: false,
        startWithHost: true,
        clickQuietPeriodMs: 35,
        textEventDelayMs: 14,
        maxTurns: 8
      },
      history: [],
      signal: new AbortController().signal
    };

    requests.length = 0;
    for await (const _ of openaiProv.streamPlan(dummyReq)) {
      // consume
    }
    for await (const _ of dsProv.streamPlan(dummyReq)) {
      // consume
    }
    expect(requests[0].url).toBe("https://api.openai.com/v1/chat/completions");
    expect(requests[0].auth).toBe("Bearer sk-openai-v2");
    expect(requests[1].url).toBe("https://api.deepseek.com/v1/chat/completions");
    expect(requests[1].auth).toBe("Bearer sk-ds-key-1");
    expect(antProv).toBeInstanceOf(AnthropicProvider);
    expect(gemProv).toBeInstanceOf(GeminiProvider);
  });

  it("coexists local customBaseUrl with Magpie, parses {data}/{models}/array payloads + query strings, and routes custom:* cleanly", async () => {
    const encoder = new TextEncoder();
    const requests: Array<{ url: string; auth?: string }> = [];

    // 1. Local gateway (LM Studio) must NOT hijack magpieCandidate
    expect(
      resolveMagpieCandidateBaseUrl({}, { customBaseUrl: "http://127.0.0.1:1234/v1" }, "/mock/none", {
        existsSync: () => false,
        readFileSync: () => ""
      })
    ).toBe("http://127.0.0.1:3425/v1");

    // 2. Query string joining & payload normalization
    expect(joinUrlPath("https://my.openai.azure.com/openai/v1?api-version=2024-10-21", "/models")).toBe(
      "https://my.openai.azure.com/openai/v1/models?api-version=2024-10-21"
    );
    expect(extractRawModelEntries({ data: [{ id: "a" }] }).map((e) => e.id)).toEqual(["a"]);
    expect(extractRawModelEntries({ models: [{ name: "models/b" }] }).map((e) => e.id)).toEqual(["b"]);
    expect(extractRawModelEntries([{ id: "c" }, "d"]).map((e) => e.id)).toEqual(["c", "d"]);

    // 3. OpenRouter multi-vendor grouping + routing via custom:* without falling back to official direct APIs
    const mockFetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      requests.push({ url: u, auth: headers.Authorization || headers["x-api-key"] });

      if (u === "http://127.0.0.1:3425/v1/models") {
        return new Response(
          JSON.stringify({ data: [{ id: "gateway/deepseek-v4.1-flash", owned_by: "gateway" }] }),
          { status: 200 }
        );
      }
      if (u === "https://openrouter.ai/api/v1/models?api-version=2025-01") {
        // Top-level array response!
        return new Response(
          JSON.stringify([
            { id: "anthropic/claude-sonnet-4", owned_by: "anthropic" },
            { id: "google/gemini-2.5-flash", owned_by: "google" },
            { id: "deepseek/deepseek-chat", owned_by: "deepseek" },
            { id: "openai/gpt-4o", owned_by: "openai" },
            { id: "qwen/qwen2.5-vl-72b-instruct", owned_by: "qwen" },
            { id: "openai/text-embedding-3-large", owned_by: "openai" },
            { id: "openai/whisper-1", owned_by: "openai" }
          ]),
          { status: 200 }
        );
      }
      if (u.startsWith("https://openrouter.ai/api/v1/chat/completions")) {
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
      }
      return new Response("Not Found", { status: 404 });
    });

    const settings = {
      customBaseUrl: "https://openrouter.ai/api/v1?api-version=2025-01",
      providerKeys: {
        custom: "sk-or-custom-gateway-key",
        anthropic: "sk-ant-should-not-be-used-for-custom"
      }
    };

    const catalog = await discoverProviderCatalog({
      homeDir: "/mock/empty",
      fsImpl: { existsSync: () => false, readFileSync: () => "" },
      execCommand: async () => ({ stdout: "", stderr: "" }),
      fetchImpl: mockFetch as unknown as typeof fetch,
      settings,
      env: {},
      timeoutMs: 300
    });

    expect(catalog.magpieReachable).toBe(true);
    const byId = Object.fromEntries(catalog.sources.map((s) => [s.id, s]));
    expect(byId.claude.models.some((m) => m.spec === "custom:anthropic/claude-sonnet-4")).toBe(true);
    expect(byId.agy.models.some((m) => m.spec === "custom:google/gemini-2.5-flash")).toBe(true);
    expect(byId.deepseek.models.some((m) => m.spec === "custom:deepseek/deepseek-chat")).toBe(true);
    expect(byId.chatgpt.models.some((m) => m.spec === "custom:openai/gpt-4o")).toBe(true);
    expect(byId.custom.models.some((m) => m.spec === "custom:qwen/qwen2.5-vl-72b-instruct")).toBe(true);
    // Non-chat utility models filtered out
    expect(catalog.models.some((m) => m.modelId?.includes("text-embedding") || m.modelId?.includes("whisper"))).toBe(false);
    // Magpie multimodal deepseek stays supportsVision: true, while text-only deepseek-chat is false
    expect(byId.magpie.models.find((m) => m.spec === "magpie:gateway/deepseek-v4.1-flash")?.supportsVision).toBe(true);
    expect(byId.deepseek.models.find((m) => m.spec === "custom:deepseek/deepseek-chat")?.supportsVision).toBe(false);

    // Selecting custom:anthropic/claude-sonnet-4 routes to OpenRouter with custom key, NOT Anthropic direct
    vi.stubGlobal("fetch", mockFetch);
    const routed = resolveProvider("custom:anthropic/claude-sonnet-4", {}, settings);
    expect(routed).toBeInstanceOf(OpenAICompatProvider);
    requests.length = 0;
    for await (const _ of routed.streamPlan({
      prompt: "hi",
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
      settings: {
        launcherShortcut: "Control+Space",
        stopShortcut: "Escape+Escape",
        modelSpeed: "Fastest",
        cursorSpeed: "Fast",
        mode: "drive",
        language: "zh-CN",
        provider: "custom:anthropic/claude-sonnet-4",
        maxFps: 30,
        overlayColor: "#38bdf8",
        drawCursorInVideo: true,
        privacyShield: true,
        autoReview: true,
        speakReplies: false,
        continuousVoice: false,
        showCommands: false,
        startWithHost: true,
        clickQuietPeriodMs: 35,
        textEventDelayMs: 14,
        maxTurns: 8
      },
      history: [],
      signal: new AbortController().signal
    })) {
      // consume
    }
    expect(requests[0].url).toBe("https://openrouter.ai/api/v1/chat/completions?api-version=2025-01");
    expect(requests[0].auth).toBe("Bearer sk-or-custom-gateway-key");
  });

  it("filters non-chat utility models and marks text-only official models as supportsVision: false without affecting Magpie", async () => {
    const mockFetch = vi.fn(async (url: string | URL | Request) => {
      const u = String(url);
      if (u === "http://127.0.0.1:3425/v1/models") {
        return new Response(
          JSON.stringify({ data: [{ id: "gateway/deepseek-v4.1-flash", owned_by: "gateway" }] }),
          { status: 200 }
        );
      }
      if (u === "https://api.openai.com/v1/models") {
        return new Response(
          JSON.stringify({
            data: [
              { id: "gpt-4o" },
              { id: "text-embedding-3-small" },
              { id: "whisper-1" },
              { id: "tts-1" },
              { id: "dall-e-3" },
              { id: "gpt-image-1" },
              { id: "omni-moderation-latest" },
              { id: "babbage-002" },
              { id: "davinci-002" },
              { id: "gpt-4o-realtime-preview" },
              { id: "gpt-4o-transcribe" },
              { id: "sora-2" },
              { id: "gpt-3.5-turbo" }
            ]
          }),
          { status: 200 }
        );
      }
      if (u === "https://api.deepseek.com/v1/models") {
        return new Response(
          JSON.stringify({ data: [{ id: "deepseek-chat" }, { id: "deepseek-reasoner" }] }),
          { status: 200 }
        );
      }
      if (u.startsWith("https://generativelanguage.googleapis.com/v1beta/models")) {
        return new Response(
          JSON.stringify({
            models: [
              { name: "models/gemini-2.5-flash", supportedGenerationMethods: ["generateContent"] },
              { name: "models/imagen-3.0-generate-002", supportedGenerationMethods: ["generateContent"] },
              { name: "models/veo-2.0-generate-001", supportedGenerationMethods: ["generateContent"] },
              { name: "models/gemini-embedding-001", supportedGenerationMethods: ["generateContent"] }
            ]
          }),
          { status: 200 }
        );
      }
      return new Response("Not Found", { status: 404 });
    });

    const catalog = await discoverProviderCatalog({
      homeDir: "/mock/empty",
      fsImpl: { existsSync: () => false, readFileSync: () => "" },
      execCommand: async () => ({ stdout: "", stderr: "" }),
      fetchImpl: mockFetch as unknown as typeof fetch,
      settings: {
        providerKeys: {
          openai: "sk-openai-filter",
          deepseek: "sk-ds-filter",
          gemini: "AIzaGeminiFilter"
        }
      },
      env: {},
      timeoutMs: 300
    });

    const specs = catalog.models.map((m) => m.spec);
    expect(specs).toContain("openai:gpt-4o");
    expect(specs).toContain("gemini:gemini-2.5-flash");
    expect(specs).toContain("magpie:gateway/deepseek-v4.1-flash");

    for (const banned of [
      "text-embedding",
      "whisper",
      "tts-1",
      "dall-e",
      "gpt-image",
      "moderation",
      "babbage",
      "davinci",
      "realtime",
      "transcribe",
      "sora",
      "imagen",
      "veo"
    ]) {
      expect(specs.some((s) => s.includes(banned))).toBe(false);
    }

    const dsChat = catalog.models.find((m) => m.spec === "deepseek:deepseek-chat");
    const dsReasoner = catalog.models.find((m) => m.spec === "deepseek:deepseek-reasoner");
    const gpt35 = catalog.models.find((m) => m.spec === "openai:gpt-3.5-turbo");
    const magpieDs = catalog.models.find((m) => m.spec === "magpie:gateway/deepseek-v4.1-flash");

    expect(dsChat?.supportsVision).toBe(false);
    expect(dsReasoner?.supportsVision).toBe(false);
    expect(gpt35?.supportsVision).toBe(false);
    expect(magpieDs?.supportsVision).toBe(true);
  });

  it("uses split local (2000ms) vs remote (6000ms) discovery timeouts and routes remote fetch via proxy while bypassing loopback", async () => {
    // 1. Verify split default timeouts (2000ms local vs 6000ms remote) when options.timeoutMs is omitted
    const recordedTimeouts: Array<{ url: string; timeoutMs: number }> = [];
    const origSetTimeout = globalThis.setTimeout;
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
      fn: (...args: unknown[]) => void,
      ms?: number,
      ...rest: unknown[]
    ) => {
      if (ms === 2000 || ms === 6000) {
        recordedTimeouts.push({ url: "", timeoutMs: ms });
      }
      return origSetTimeout(fn, ms, ...rest);
    }) as typeof setTimeout);

    try {
      await discoverProviderCatalog({
        homeDir: "/mock/empty",
        fsImpl: { existsSync: () => false, readFileSync: () => "" },
        execCommand: async () => ({ stdout: "", stderr: "" }),
        fetchImpl: (async () => new Response(JSON.stringify({ data: [] }), { status: 200 })) as typeof fetch,
        settings: { providerKeys: { openai: "sk-timeout-test" } },
        env: {}
      });
    } finally {
      setTimeoutSpy.mockRestore();
    }

    expect(recordedTimeouts.some((t) => t.timeoutMs === 2000)).toBe(true);
    expect(recordedTimeouts.some((t) => t.timeoutMs === 6000)).toBe(true);

    // 2. Verify resolveProxyUrlForTarget & NO_PROXY & loopback bypass
    const proxyEnv: NodeJS.ProcessEnv = {
      HTTPS_PROXY: "http://127.0.0.1:7890",
      HTTP_PROXY: "http://127.0.0.1:7890",
      NO_PROXY: "internal.corp,.local.test"
    };
    expect(resolveProxyUrlForTarget(new URL("http://127.0.0.1:3425/v1/models"), proxyEnv)).toBeNull();
    expect(resolveProxyUrlForTarget(new URL("http://localhost:8765/api/health"), proxyEnv)).toBeNull();
    expect(resolveProxyUrlForTarget(new URL("http://[::1]:3425/v1/models"), proxyEnv)).toBeNull();
    expect(resolveProxyUrlForTarget(new URL("https://internal.corp/v1/models"), proxyEnv)).toBeNull();
    expect(resolveProxyUrlForTarget(new URL("https://api.local.test/v1/models"), proxyEnv)).toBeNull();
    expect(resolveProxyUrlForTarget(new URL("https://api.openai.com/v1/models"), proxyEnv)?.href).toBe(
      "http://127.0.0.1:7890/"
    );

    // 3. Real socket test: target server on loopback bypasses dead proxy, while remote URL routes via mock proxy
    const targetServer = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: "direct-loopback" }));
    });
    const proxyHits: string[] = [];
    const mockProxy = http.createServer((req, res) => {
      proxyHits.push(req.url ?? "");
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: "via-proxy" }));
    });

    await new Promise<void>((r) => targetServer.listen(0, "127.0.0.1", r));
    await new Promise<void>((r) => mockProxy.listen(0, "127.0.0.1", r));

    try {
      const targetPort = (targetServer.address() as { port: number }).port;
      const proxyPort = (mockProxy.address() as { port: number }).port;

      // Loopback MUST bypass proxy even when HTTP_PROXY points to dead port 1
      const loopbackRes = await proxyFetch(
        `http://127.0.0.1:${targetPort}/v1/models`,
        undefined,
        {
          env: { HTTP_PROXY: "http://127.0.0.1:1" },
          forceProxyTransport: true
        }
      );
      expect(await loopbackRes.json()).toEqual({ ok: "direct-loopback" });

      const localhostRes = await proxyFetch(
        `http://localhost:${targetPort}/v1/models`,
        undefined,
        {
          env: { HTTP_PROXY: "http://127.0.0.1:1" },
          forceProxyTransport: true
        }
      );
      expect(await localhostRes.json()).toEqual({ ok: "direct-loopback" });

      // Non-loopback HTTP target MUST route through mockProxy
      const proxiedRes = await proxyFetch(
        "http://api.example.test/v1/models",
        undefined,
        {
          env: { HTTP_PROXY: `http://127.0.0.1:${proxyPort}` },
          forceProxyTransport: true
        }
      );
      expect(await proxiedRes.json()).toEqual({ ok: "via-proxy" });
      expect(proxyHits).toContain("http://api.example.test/v1/models");
    } finally {
      await new Promise<void>((r) => targetServer.close(() => r()));
      await new Promise<void>((r) => mockProxy.close(() => r()));
    }
  });
});
