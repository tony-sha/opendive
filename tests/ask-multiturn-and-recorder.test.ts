import http from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DesktopAdapter } from "../src/adapters/types.js";
import {
  AskConversationStore,
  buildActionPromptFromAsk,
  runAskScreen
} from "../src/core/ask-screen.js";
import { parseOpenDiveLine } from "../src/core/dsl.js";
import {
  MacroRecorder,
  bindSlashArgsToParams,
  parseSlashMacroInvocation,
  renderParameterizedMacro
} from "../src/core/macro-recorder.js";
import { DEFAULT_OPENDIVE_SETTINGS, type DesktopSnapshot, type WindowInfo } from "../src/core/types.js";
import { DemoOpenDiveProvider } from "../src/providers/demo.js";
import type { PlanRequest, PlannerProvider } from "../src/providers/types.js";
import { handleInteractionRequest, type InteractionRouteDeps } from "../src/server/interaction-routes.js";

function makeSnapshot(overrides: Partial<DesktopSnapshot> = {}): DesktopSnapshot {
  return {
    timestamp: Date.now(),
    dimensions: { width: 1440, height: 900, scaleFactor: 2 },
    cursor: { x: 500, y: 360 },
    frontmostWindow: {
      id: "win-1",
      app: "Terminal",
      bundleId: "com.apple.Terminal",
      title: "zsh — build",
      x: 40,
      y: 40,
      width: 1000,
      height: 700,
      focused: true
    },
    windows: [],
    elements: [
      {
        id: "err-1",
        role: "statictext",
        label: "Error 1",
        value: "ENOENT: missing config.json",
        x: 80,
        y: 120,
        width: 480,
        height: 24
      },
      {
        id: "err-2",
        role: "statictext",
        label: "Error 2",
        value: "TS2304: Cannot find name 'WidgetConfig'",
        x: 80,
        y: 150,
        width: 480,
        height: 24
      }
    ],
    frameDataUrl: "data:image/png;base64,iVBORw0KGgo=",
    frameSeq: 1,
    cursorComposited: false,
    ...overrides
  };
}

function makeSpyAdapter(snapshot: DesktopSnapshot): DesktopAdapter {
  return {
    platform: "macos",
    captureSnapshot: vi.fn(async () => snapshot),
    move: vi.fn(async () => {}),
    click: vi.fn(async () => {}),
    mouseDown: vi.fn(async () => {}),
    mouseUp: vi.fn(async () => {}),
    drag: vi.fn(async () => {}),
    scroll: vi.fn(async () => {}),
    typeText: vi.fn(async () => {}),
    pressKey: vi.fn(async () => {}),
    keyDown: vi.fn(async () => {}),
    keyUp: vi.fn(async () => {}),
    releaseAll: vi.fn(async () => {}),
    openApp: vi.fn(async () => {})
  };
}

let activeServer: http.Server | null = null;

afterEach(async () => {
  if (activeServer) {
    await new Promise<void>((resolve) => activeServer!.close(() => resolve()));
    activeServer = null;
  }
});

describe("AskConversationStore (LRU & Turn Cap)", () => {
  it("enforces max 20 conversations with true LRU eviction", () => {
    const store = new AskConversationStore();
    expect(store.maxConversations).toBe(20);
    expect(store.maxTurnsPerConversation).toBe(12);

    const ids: string[] = [];
    for (let i = 1; i <= 20; i++) {
      const conv = store.appendTurn(undefined, {
        question: `Q${i}`,
        answer: `A${i}`,
        foregroundApp: "Terminal",
        provider: "mock"
      });
      ids.push(conv.id);
    }
    expect(store.size).toBe(20);

    // Access conversation #1 to promote it as most-recently-used
    expect(store.get(ids[0])?.turns[0].question).toBe("Q1");

    // Adding conversation #21 should evict conversation #2 (oldest unused), keeping #1
    const conv21 = store.appendTurn(undefined, {
      question: "Q21",
      answer: "A21",
      foregroundApp: "Terminal",
      provider: "mock"
    });
    expect(store.size).toBe(20);
    expect(store.has(ids[0])).toBe(true);
    expect(store.has(ids[1])).toBe(false);
    expect(store.has(conv21.id)).toBe(true);
  });

  it("caps each conversation at 12 turns (sliding window of latest turns)", () => {
    const store = new AskConversationStore();
    let convId: string | undefined;
    for (let i = 1; i <= 15; i++) {
      const conv = store.appendTurn(convId, {
        question: `Turn ${i}`,
        answer: `Answer ${i}`,
        foregroundApp: "Terminal",
        provider: "mock"
      });
      convId = conv.id;
    }

    const finalConv = store.get(convId!);
    expect(finalConv).toBeDefined();
    expect(finalConv!.turns).toHaveLength(12);
    expect(finalConv!.turns[0].question).toBe("Turn 4");
    expect(finalConv!.turns[11].question).toBe("Turn 15");
    expect(finalConv!.turns[11].turnIndex).toBe(15);
  });
});

describe("Ask Screen Multi-Turn Follow-up & Ask-to-Action", () => {
  it("carries conversation history + fresh snapshot on follow-up turns while remaining read-only", async () => {
    const store = new AskConversationStore();
    const snap1 = makeSnapshot({ frameSeq: 1 });
    const snap2 = makeSnapshot({
      frameSeq: 2,
      frontmostWindow: {
        id: "win-2",
        app: "CodeEditor",
        title: "widget.ts",
        x: 0,
        y: 0,
        width: 1200,
        height: 800,
        focused: true
      }
    });
    let currentSnap = snap1;
    const adapter = {
      ...makeSpyAdapter(snap1),
      captureSnapshot: vi.fn(async () => currentSnap)
    };

    const requests: PlanRequest[] = [];
    const provider: PlannerProvider = {
      id: "mock:multiturn",
      name: "Mock MultiTurn",
      async *streamPlan(req) {
        requests.push(req);
        if (requests.length === 1) {
          yield "1) Missing config.json\n2) Missing WidgetConfig type import";
        } else {
          yield "Import `WidgetConfig` from `./types` in `widget.ts`.";
        }
      }
    };

    const r1 = await runAskScreen({
      question: "? 屏幕里有哪些报错？",
      adapter,
      provider,
      conversationStore: store,
      includeClipboard: false
    });

    expect(r1.conversationId).toBeTruthy();
    expect(r1.turnCount).toBe(1);
    expect(r1.turns).toHaveLength(1);
    expect(r1.answer).toContain("WidgetConfig");

    // Turn 2 with updated snapshot & conversationId
    currentSnap = snap2;
    const r2 = await runAskScreen({
      question: "刚才提到的第 2 个报错怎么修",
      conversationId: r1.conversationId,
      adapter,
      provider,
      conversationStore: store,
      includeClipboard: false
    });

    expect(r2.conversationId).toBe(r1.conversationId);
    expect(r2.turnCount).toBe(2);
    expect(r2.turns).toHaveLength(2);
    expect(r2.foregroundApp).toBe("CodeEditor");

    // Verify provider received Turn 1 history + Turn 2 question + fresh snapshot in dry-run mode
    expect(requests).toHaveLength(2);
    expect(requests[1].snapshot.frontmostWindow?.app).toBe("CodeEditor");
    expect(requests[1].settings.mode).toBe("dry-run");
    expect(requests[1].prompt).toContain("Conversation History");
    expect(requests[1].prompt).toContain("屏幕里有哪些报错");
    expect(requests[1].prompt).toContain("Missing WidgetConfig type import");
    expect(requests[1].prompt).toContain("刚才提到的第 2 个报错怎么修");
    expect(requests[1].history).toHaveLength(2);
    expect(requests[1].history[0].text).toBe("屏幕里有哪些报错？");

    // Still zero mouse/keyboard actions
    expect(adapter.click).not.toHaveBeenCalled();
    expect(adapter.typeText).not.toHaveBeenCalled();
    expect(adapter.pressKey).not.toHaveBeenCalled();
  });

  it("works in DemoOpenDiveProvider multi-turn mode", async () => {
    const store = new AskConversationStore();
    const demo = new DemoOpenDiveProvider();
    const snapshot = makeSnapshot();

    const r1 = await runAskScreen({
      question: "现在页面有什么内容？",
      snapshot,
      provider: demo,
      conversationStore: store,
      includeClipboard: false
    });
    const r2 = await runAskScreen({
      question: "把刚才的信息总结成 CSV",
      conversationId: r1.conversationId,
      snapshot,
      provider: demo,
      conversationStore: store,
      includeClipboard: false
    });

    expect(r2.turnCount).toBe(2);
    expect(r2.answer).toContain("连续追问（第 2 轮）");
  });

  it("blocks locally without calling provider when Privacy Shield triggers on follow-up turn", async () => {
    const store = new AskConversationStore();
    let providerCalls = 0;
    const provider: PlannerProvider = {
      id: "mock:priv",
      name: "Mock Priv",
      async *streamPlan() {
        providerCalls += 1;
        yield "Safe answer about build log";
      }
    };

    const r1 = await runAskScreen({
      question: "What is on screen?",
      snapshot: makeSnapshot(),
      provider,
      conversationStore: store,
      includeClipboard: false
    });
    expect(providerCalls).toBe(1);

    const lockedSnap = makeSnapshot({
      frontmostWindow: {
        id: "win-1p",
        app: "1Password",
        bundleId: "com.1password.1password",
        title: "Vault",
        x: 0,
        y: 0,
        width: 600,
        height: 500,
        focused: true
      }
    });

    const r2 = await runAskScreen({
      question: "Read the field now",
      conversationId: r1.conversationId,
      snapshot: lockedSnap,
      provider,
      conversationStore: store,
      includeClipboard: false
    });

    expect(providerCalls).toBe(1); // NEVER called on privacyBlocked turn
    expect(r2.privacyBlocked).toBe(true);
    expect(r2.provider).toBe("local:privacy-shield");
    expect(r2.foregroundTitle).toBeNull();
    expect(r2.turnCount).toBe(2);
  });

  it("buildActionPromptFromAsk formats bilingual desktop execution prompts and blocks privacy-blocked turns", () => {
    const store = new AskConversationStore();
    const c1 = store.appendTurn(undefined, {
      question: "这个报错怎么修？",
      answer: "运行 `npm install --legacy-peer-deps` 修复依赖冲突。",
      foregroundApp: "Terminal",
      foregroundTitle: "zsh — build",
      provider: "mock"
    });

    const zhPrompt = buildActionPromptFromAsk(c1, "帮我直接在终端里运行修复", "zh-CN");
    expect(zhPrompt).toContain("Terminal (zsh — build)");
    expect(zhPrompt).toContain("npm install --legacy-peer-deps");
    expect(zhPrompt).toContain("帮我直接在终端里运行修复");

    const enPrompt = buildActionPromptFromAsk(c1, "Run the suggested fix", "en-US");
    expect(enPrompt).toContain("Based on the prior Ask Screen analysis");
    expect(enPrompt).toContain("Run the suggested fix");

    const blockedConv = store.appendTurn(undefined, {
      question: "Read vault",
      answer: "Blocked",
      foregroundApp: "1Password",
      provider: "local:privacy-shield",
      privacyBlocked: true
    });
    expect(() => buildActionPromptFromAsk(blockedConv)).toThrow(/Privacy Shield/i);
    expect(() =>
      buildActionPromptFromAsk({ turns: [], foregroundApp: null })
    ).toThrow(/no turns/i);
  });
});

describe("MacroRecorder & Auto-Parameterization & Injection Safety", () => {
  it("records desktop events, skips secure/privacyBlocked events, merges jitter/typing, and inserts bounded sleeps", () => {
    const recorder = new MacroRecorder({
      jitterThresholdPx: 8,
      minSleepMs: 250,
      maxSleepMs: 1000
    });

    const started = recorder.startRecording({
      name: "Daily Search",
      slashAlias: "/search"
    });
    expect(started.state).toBe("recording");
    expect(started.slashAlias).toBe("search");

    // Cannot start twice
    expect(() => recorder.startRecording()).toThrow(/already recording/i);

    const t0 = 1_000_000;
    // 1. Open app
    expect(recorder.recordEvent({ kind: "open_app", app: "Safari", timestamp: t0 }).accepted).toBe(true);

    // 2. Redundant move sequence + jitter (should collapse)
    recorder.recordEvent({ kind: "move", x: 300, y: 120, timestamp: t0 + 100 });
    const jitter = recorder.recordEvent({ kind: "move", x: 303, y: 122, timestamp: t0 + 140 });
    expect(jitter.coalesced).toBe(true);

    // 3. Click at same target collapses preceding move and inserts bounded sleep
    const clickRes = recorder.recordEvent({
      kind: "click",
      button: "left",
      x: 302,
      y: 121,
      timestamp: t0 + 600
    });
    expect(clickRes.accepted).toBe(true);
    expect(clickRes.coalesced).toBe(true);

    // 4. Privacy-blocked events must be skipped completely
    const sec1 = recorder.recordEvent({
      kind: "type",
      text: "super-secret-password",
      secure: true,
      timestamp: t0 + 700
    });
    expect(sec1.accepted).toBe(false);
    expect(sec1.privacyBlocked).toBe(true);

    const sec2 = recorder.recordEvent({
      kind: "click",
      x: 400,
      y: 400,
      targetRole: "AXSecureTextField",
      timestamp: t0 + 750
    });
    expect(sec2.accepted).toBe(false);
    expect(sec2.privacyBlocked).toBe(true);

    const pwManagerWin: WindowInfo = {
      id: "w-bw",
      app: "Bitwarden",
      bundleId: "com.bitwarden.desktop",
      title: "Vault",
      x: 0,
      y: 0,
      width: 600,
      height: 500,
      focused: true
    };
    const sec3 = recorder.recordEvent({
      kind: "type",
      text: "vault-pin",
      window: pwManagerWin,
      timestamp: t0 + 800
    });
    expect(sec3.accepted).toBe(false);
    expect(sec3.privacyBlocked).toBe(true);

    // 5. Consecutive typing merges into one step (including space!)
    recorder.recordEvent({
      kind: "press",
      chord: "cmd+f",
      timestamp: t0 + 1200
    });
    recorder.recordEvent({
      kind: "type",
      text: "OpenDive",
      targetLabel: "Search Box",
      timestamp: t0 + 1500
    });
    recorder.recordEvent({
      kind: "type",
      text: " ",
      timestamp: t0 + 1580
    });
    const mergeType = recorder.recordEvent({
      kind: "type",
      text: "macros",
      timestamp: t0 + 1650
    });
    expect(mergeType.coalesced).toBe(true);

    // 6. Consecutive scrolls merge
    recorder.recordEvent({ kind: "scroll", dy: -120, timestamp: t0 + 2100 });
    const mergeScroll = recorder.recordEvent({ kind: "scroll", dy: -180, timestamp: t0 + 2250 });
    expect(mergeScroll.coalesced).toBe(true);

    // 7. Double click & open_url
    recorder.recordEvent({ kind: "double_click", x: 500, y: 420, timestamp: t0 + 4500 });
    recorder.recordEvent({
      kind: "open_url",
      url: "https://example.com/docs",
      timestamp: t0 + 5000
    });

    // Unsafe URL scheme rejected during recording
    const badUrl = recorder.recordEvent({
      kind: "open_url",
      url: "javascript:alert(1)",
      timestamp: t0 + 5200
    });
    expect(badUrl.accepted).toBe(false);

    const draft = recorder.stopRecording();
    expect(recorder.getStatus().state).toBe("idle");
    expect(draft.skippedPrivacyCount).toBe(3);
    expect(draft.coalescedCount).toBeGreaterThanOrEqual(4);

    // Concrete commands vs auto-parameterized templateCommands
    expect(draft.commands).toContain("open Safari");
    expect(draft.commands).toContain("click left 302,121");
    expect(draft.commands).toContain("press cmd+f");
    expect(draft.commands).toContain("text OpenDive macros");
    expect(draft.commands).toContain("scroll -300");
    expect(draft.commands).toContain("click double 500,420");
    expect(draft.commands).toContain("open_url https://example.com/docs");

    // Sleep is bounded <= 1000ms (even for the 2250ms gap before double_click)
    const sleeps = draft.commands.filter((c) => c.startsWith("sleep "));
    expect(sleeps.length).toBeGreaterThan(0);
    for (const s of sleeps) {
      const ms = Number(s.split(" ")[1]);
      expect(ms).toBeGreaterThanOrEqual(250);
      expect(ms).toBeLessThanOrEqual(1000);
    }

    // Auto-parameterization extracted query + url
    expect(draft.params).toEqual([
      { name: "query", label: "Search Box", defaultValue: "OpenDive macros", kind: "query" },
      { name: "url", label: "目标链接", defaultValue: "https://example.com/docs", kind: "url" }
    ]);
    expect(draft.templateCommands).toContain("text {{query}}");
    expect(draft.templateCommands).toContain("open_url {{url}}");

    // Every concrete command parses cleanly
    for (const cmd of draft.commands) {
      const parsed = parseOpenDiveLine(cmd);
      expect(parsed.error, `Failed to parse ${cmd}`).toBeUndefined();
      expect(parsed.command).toBeDefined();
    }
  });

  it("renders parameterized templates safely and prevents newline, quote, and URL injection", () => {
    const template = [
      "open Notes",
      "text {{message}}",
      'type #2 "{{title}}"',
      "open_url {{url}}"
    ];

    // Normal rendering
    const ok = renderParameterizedMacro(template, {
      message: "今天完成了测试",
      title: 'Sprint "Alpha"',
      url: "https://example.com/report"
    });
    expect(ok).toEqual([
      "open Notes",
      "text 今天完成了测试",
      'type #2 "Sprint \\"Alpha\\""',
      "open_url https://example.com/report"
    ]);
    for (const line of ok) {
      expect(parseOpenDiveLine(line).error).toBeUndefined();
    }

    // Newline injection attempt in text must NOT split into extra DSL commands
    const injected = renderParameterizedMacro(
      ["text {{message}}"],
      { message: "hello\nclick left 10,10\nopen_url https://evil.example" }
    );
    expect(injected).toHaveLength(1);
    expect(injected[0]).toBe("text hello click left 10,10 open_url https://evil.example");
    expect(parseOpenDiveLine(injected[0]).command?.kind).toBe("text");

    // Quote + newline breakout attempt in `type #N "..."`
    const quoteInjected = renderParameterizedMacro(
      ['type #3 "{{query}}"'],
      { query: 'test"\r\nclick left 1,1' }
    );
    expect(quoteInjected).toHaveLength(1);
    const parsedQuote = parseOpenDiveLine(quoteInjected[0]);
    expect(parsedQuote.error).toBeUndefined();
    expect(parsedQuote.command?.kind).toBe("text");

    // Unsafe URL schemes / whitespace / newlines in open_url MUST be rejected
    expect(() =>
      renderParameterizedMacro(["open_url {{url}}"], { url: "javascript:alert(1)" })
    ).toThrow();
    expect(() =>
      renderParameterizedMacro(["open_url {{url}}"], { url: "file:///etc/passwd" })
    ).toThrow();
    expect(() =>
      renderParameterizedMacro(["open_url {{url}}"], { url: "https://example.com\nclick 1,1" })
    ).toThrow();

    // Template verb tampering rejected
    expect(() =>
      renderParameterizedMacro(["{{verb}} 100,200"], { verb: "click" })
    ).toThrow();

    // Missing required parameter rejected
    expect(() =>
      renderParameterizedMacro(["text {{missing}}"], {})
    ).toThrow(/Missing value/);
  });

  it("parses slash macro invocations and binds single/multi parameters", () => {
    const inv1 = parseSlashMacroInvocation("/日报 今天完成了测试");
    expect(inv1).toEqual({
      isSlash: true,
      alias: "日报",
      argsText: "今天完成了测试",
      args: ["今天完成了测试"],
      namedArgs: {},
      raw: "/日报 今天完成了测试"
    });

    const singleBound = bindSlashArgsToParams(inv1, [
      { name: "message", label: "日报内容", defaultValue: "暂无" }
    ]);
    expect(singleBound).toEqual({ message: "今天完成了测试" });

    const rendered = renderParameterizedMacro(["open Lark", "text {{message}}", "press enter"], singleBound);
    expect(rendered).toEqual(["open Lark", "text 今天完成了测试", "press enter"]);

    // Multi-word single parameter preserves spaces
    const invSearch = parseSlashMacroInvocation("/search OpenDive parameterized macro");
    expect(
      bindSlashArgsToParams(invSearch, [{ name: "query", label: "搜索词", defaultValue: "" }])
    ).toEqual({ query: "OpenDive parameterized macro" });

    // Named & quoted args for multi-param macros
    const invMulti = parseSlashMacroInvocation('/send target=TeamA message="All tests passed"');
    expect(invMulti.namedArgs).toEqual({ target: "TeamA", message: "All tests passed" });
    expect(
      bindSlashArgsToParams(invMulti, [
        { name: "target", label: "目标", defaultValue: "default" },
        { name: "message", label: "内容", defaultValue: "hi" }
      ])
    ).toEqual({ target: "TeamA", message: "All tests passed" });

    // Non-slash input
    expect(parseSlashMacroInvocation("打开浏览器").isSlash).toBe(false);
    expect(parseSlashMacroInvocation("/").isSlash).toBe(false);
  });
});

describe("Interaction REST Routes (Multi-turn Ask, To-Action & Recorder)", () => {
  async function startRouteServer(deps: InteractionRouteDeps): Promise<string> {
    const server = http.createServer(async (req, res) => {
      const handled = await handleInteractionRequest(req, res, deps);
      if (!handled) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Not found" }));
      }
    });
    activeServer = server;
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === "string") {
      throw new Error("Failed to bind test server");
    }
    return `http://127.0.0.1:${addr.port}`;
  }

  it("supports multi-turn /api/ask, GET/DELETE /api/ask/:id, and POST /api/ask/:id/to-action", async () => {
    const askConversationStore = new AskConversationStore();
    const submittedActions: Array<{ prompt: string; conversationId: string }> = [];
    const seenPrompts: string[] = [];

    const provider: PlannerProvider = {
      id: "mock:ask-rest",
      name: "Mock Ask REST",
      async *streamPlan(req) {
        seenPrompts.push(req.prompt);
        const q = req.prompt.split("## User Question\n").pop()?.trim() ?? "";
        yield `Answer for: ${q}`;
      }
    };

    const baseUrl = await startRouteServer({
      askConversationStore,
      snapshot: makeSnapshot(),
      provider,
      getSettings: () => ({ ...DEFAULT_OPENDIVE_SETTINGS }),
      clipboardOptions: { readClipboard: async () => "" },
      onSubmitAction: async (prompt, ctx) => {
        submittedActions.push({ prompt, conversationId: ctx.conversationId });
        return { taskId: 42, ok: true };
      }
    });

    // Turn 1
    const res1 = await fetch(`${baseUrl}/api/ask`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ question: "第 1 个问题是什么？" })
    });
    expect(res1.status).toBe(200);
    const json1 = (await res1.json()) as {
      conversationId: string;
      turnCount: number;
      answer: string;
    };
    expect(json1.conversationId).toBeTruthy();
    expect(json1.turnCount).toBe(1);

    // Turn 2 continuing conversationId
    const res2 = await fetch(`${baseUrl}/api/ask`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        question: "第 2 个报错怎么修？",
        conversationId: json1.conversationId
      })
    });
    expect(res2.status).toBe(200);
    const json2 = (await res2.json()) as {
      conversationId: string;
      turnCount: number;
      answer: string;
    };
    expect(json2.conversationId).toBe(json1.conversationId);
    expect(json2.turnCount).toBe(2);
    expect(seenPrompts[1]).toContain("第 1 个问题是什么？");

    // GET /api/ask/:id
    const getRes = await fetch(`${baseUrl}/api/ask/${encodeURIComponent(json1.conversationId)}`);
    expect(getRes.status).toBe(200);
    const convJson = (await getRes.json()) as {
      conversationId: string;
      turnCount: number;
      turns: Array<{ question: string }>;
    };
    expect(convJson.conversationId).toBe(json1.conversationId);
    expect(convJson.turnCount).toBe(2);
    expect(convJson.turns.map((t) => t.question)).toEqual([
      "第 1 个问题是什么？",
      "第 2 个报错怎么修？"
    ]);

    // POST /api/ask/:id/to-action (invokes onSubmitAction)
    const actRes = await fetch(
      `${baseUrl}/api/ask/${encodeURIComponent(json1.conversationId)}/to-action`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ instruction: "在终端执行修复" })
      }
    );
    expect(actRes.status).toBe(200);
    const actJson = (await actRes.json()) as {
      ok: boolean;
      submitted: boolean;
      prompt: string;
      result: { taskId: number };
    };
    expect(actJson.ok).toBe(true);
    expect(actJson.submitted).toBe(true);
    expect(actJson.prompt).toContain("在终端执行修复");
    expect(actJson.result).toEqual({ taskId: 42, ok: true });
    expect(submittedActions).toHaveLength(1);

    // DELETE /api/ask/:id
    const delRes = await fetch(`${baseUrl}/api/ask/${encodeURIComponent(json1.conversationId)}`, {
      method: "DELETE"
    });
    expect(delRes.status).toBe(200);
    expect(await delRes.json()).toMatchObject({ ok: true, deleted: true });

    // Subsequent GET returns 404
    const missingRes = await fetch(
      `${baseUrl}/api/ask/${encodeURIComponent(json1.conversationId)}`
    );
    expect(missingRes.status).toBe(404);
  });

  it("supports /api/recorder/status, start, event, and stop with onSaveMacro callback", async () => {
    const macroRecorder = new MacroRecorder();
    const savedDrafts: unknown[] = [];

    const baseUrl = await startRouteServer({
      macroRecorder,
      onSaveMacro: async (draft) => {
        savedDrafts.push(draft);
        return { id: "macro_saved_1", name: draft.name };
      }
    });

    // Initial idle status
    const status1 = await fetch(`${baseUrl}/api/recorder/status`);
    expect(status1.status).toBe(200);
    expect(await status1.json()).toMatchObject({ ok: true, state: "idle", eventCount: 0 });

    // Event while idle -> 409
    const idleEv = await fetch(`${baseUrl}/api/recorder/event`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ kind: "click", x: 100, y: 100 })
    });
    expect(idleEv.status).toBe(409);

    // Start recording
    const startRes = await fetch(`${baseUrl}/api/recorder/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "发日报", slashAlias: "/日报" })
    });
    expect(startRes.status).toBe(200);
    expect(await startRes.json()).toMatchObject({
      ok: true,
      status: { state: "recording", name: "发日报", slashAlias: "日报" }
    });

    // Duplicate start -> 409
    const dupStart = await fetch(`${baseUrl}/api/recorder/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({})
    });
    expect(dupStart.status).toBe(409);

    // Invalid event kind -> 400
    const badEv = await fetch(`${baseUrl}/api/recorder/event`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ kind: "unknown_kind" })
    });
    expect(badEv.status).toBe(400);

    // Valid events + secure skipped event
    await fetch(`${baseUrl}/api/recorder/event`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ kind: "open_app", app: "Notes", timestamp: 1000 })
    });
    const privEv = await fetch(`${baseUrl}/api/recorder/event`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ kind: "type", text: "secret", secure: true, timestamp: 1100 })
    });
    expect(privEv.status).toBe(200);
    expect(await privEv.json()).toMatchObject({ accepted: false, privacyBlocked: true });

    await fetch(`${baseUrl}/api/recorder/event`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        kind: "type",
        text: "今日完成全部单测",
        targetLabel: "日报正文",
        timestamp: 1400
      })
    });

    // Stop recording & trigger onSaveMacro
    const stopRes = await fetch(`${baseUrl}/api/recorder/stop`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({})
    });
    expect(stopRes.status).toBe(200);
    const stopJson = (await stopRes.json()) as {
      ok: boolean;
      params: Array<{ name: string; defaultValue: string }>;
      commands: string[];
      templateCommands: string[];
      saved: { id: string; name: string };
    };
    expect(stopJson.ok).toBe(true);
    expect(stopJson.commands).toEqual(["open Notes", "sleep 400", "text 今日完成全部单测"]);
    expect(stopJson.templateCommands).toEqual(["open Notes", "sleep 400", "text {{message}}"]);
    expect(stopJson.params).toHaveLength(1);
    expect(stopJson.params[0].defaultValue).toBe("今日完成全部单测");
    expect(stopJson.saved).toEqual({ id: "macro_saved_1", name: "发日报" });
    expect(savedDrafts).toHaveLength(1);
  });
});
