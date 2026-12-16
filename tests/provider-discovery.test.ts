import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AnthropicProvider } from "../src/providers/anthropic.js";
import { GeminiProvider } from "../src/providers/gemini.js";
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
});
