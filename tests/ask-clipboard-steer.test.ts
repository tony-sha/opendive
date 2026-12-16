import http from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DesktopAdapter } from "../src/adapters/types.js";
import { detectAskIntent, runAskScreen, sanitizeAskAnswer } from "../src/core/ask-screen.js";
import {
  classifyClipboardKind,
  formatClipboardBadgeLabel,
  readClipboardContext,
  sanitizeClipboardText
} from "../src/core/clipboard-context.js";
import { formatSteerPromptContext, TaskSteerController } from "../src/core/steer-controller.js";
import { DEFAULT_OPENDIVE_SETTINGS, type DesktopSnapshot, type WindowInfo } from "../src/core/types.js";
import { DemoOpenDiveProvider } from "../src/providers/demo.js";
import { buildOpenDiveSystemPrompt, type PlanRequest, type PlannerProvider } from "../src/providers/types.js";
import { handleInteractionRequest, type InteractionRouteDeps } from "../src/server/interaction-routes.js";

function makeSnapshot(overrides: Partial<DesktopSnapshot> = {}): DesktopSnapshot {
  return {
    timestamp: Date.now(),
    dimensions: { width: 1440, height: 900, scaleFactor: 2 },
    cursor: { x: 640, y: 400 },
    frontmostWindow: {
      id: "win-1",
      app: "Terminal",
      bundleId: "com.apple.Terminal",
      title: "zsh — npm test",
      x: 40,
      y: 40,
      width: 1000,
      height: 700,
      focused: true
    },
    windows: [],
    elements: [
      {
        id: "err-line",
        role: "statictext",
        label: "Error Summary",
        value: "TypeError: Cannot read properties of undefined (reading 'map')",
        x: 80,
        y: 120,
        width: 500,
        height: 24
      },
      {
        id: "secret-field",
        role: "secure_textfield",
        label: "Token",
        value: "should-never-appear",
        secure: true,
        x: 80,
        y: 180,
        width: 300,
        height: 30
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

describe("Ask Screen Intent Detection & Read-Only Engine", () => {
  it("recognizes explicit read-only ask prefixes and cleans the question", () => {
    expect(detectAskIntent("? 这个报错什么意思")).toEqual({
      isAsk: true,
      question: "这个报错什么意思",
      prefix: "?",
      raw: "? 这个报错什么意思"
    });
    expect(detectAskIntent("？这是什么页面")).toEqual({
      isAsk: true,
      question: "这是什么页面",
      prefix: "？",
      raw: "？这是什么页面"
    });
    expect(detectAskIntent("问：总结当前窗口内容")).toEqual({
      isAsk: true,
      question: "总结当前窗口内容",
      prefix: "问：",
      raw: "问：总结当前窗口内容"
    });
    expect(detectAskIntent("/ask summarize this error")).toEqual({
      isAsk: true,
      question: "summarize this error",
      prefix: "/ask",
      raw: "/ask summarize this error"
    });
    expect(detectAskIntent("ask: what is the exit code?")).toEqual({
      isAsk: true,
      question: "what is the exit code?",
      prefix: "ask:",
      raw: "ask: what is the exit code?"
    });

    // Empty prefix or normal action commands must not trigger Ask mode
    expect(detectAskIntent("?   ").isAsk).toBe(false);
    expect(detectAskIntent("/ask").isAsk).toBe(false);
    expect(detectAskIntent("点击发送按钮").isAsk).toBe(false);
    expect(detectAskIntent("ask John to check the PR").isAsk).toBe(false);
  });

  it("streams read-only Markdown answer with zero mouse/keyboard actions and strips leaked DSL", async () => {
    const snapshot = makeSnapshot();
    const adapter = makeSpyAdapter(snapshot);
    let capturedReq: PlanRequest | null = null;

    const provider: PlannerProvider = {
      id: "mock:vision",
      name: "Mock Vision",
      async *streamPlan(req) {
        capturedReq = req;
        yield "### 报错原因\n";
        yield "- `undefined` 上调用了 `.map()`。\n";
        yield "click left 100,200\n";
        yield "move #1\n";
        yield "```ts\nconst safe = list?.map(x => x) ?? [];\n```\n";
        yield "done\n";
      }
    };

    const streamedChunks: string[] = [];
    const result = await runAskScreen({
      question: "? 这个报错怎么修",
      adapter,
      provider,
      settings: { language: "zh-CN" },
      clipboardOptions: {
        readClipboard: async () => "TypeError: Cannot read properties of undefined (reading 'map')"
      },
      onChunk: (chunk) => streamedChunks.push(chunk)
    });

    // Zero mouse/keyboard interference
    expect(adapter.captureSnapshot).toHaveBeenCalledTimes(1);
    expect(adapter.move).not.toHaveBeenCalled();
    expect(adapter.click).not.toHaveBeenCalled();
    expect(adapter.typeText).not.toHaveBeenCalled();
    expect(adapter.pressKey).not.toHaveBeenCalled();

    // Prompt carries AX summary and sanitized clipboard, never secure field values
    expect(capturedReq).not.toBeNull();
    expect(capturedReq!.systemPromptOverride).toContain("OpenDive Ask Screen");
    expect(capturedReq!.systemPromptOverride).toContain("READ-ONLY");
    expect(capturedReq!.systemPromptOverride).not.toContain("OpenDive Line DSL");
    expect(buildOpenDiveSystemPrompt(capturedReq!)).toBe(capturedReq!.systemPromptOverride);
    expect(capturedReq!.maxTokens).toBeGreaterThanOrEqual(1024);
    expect(capturedReq!.prompt).toContain("ASK_SCREEN_READ_ONLY_MODE");
    expect(capturedReq!.prompt).toContain("TypeError: Cannot read properties of undefined");
    expect(capturedReq!.prompt).not.toContain("should-never-appear");
    expect(capturedReq!.settings.mode).toBe("dry-run");

    // Result shape and DSL stripping (while preserving code blocks)
    expect(streamedChunks.length).toBeGreaterThan(0);
    expect(result.provider).toBe("mock:vision");
    expect(result.foregroundApp).toBe("Terminal");
    expect(result.clipboardUsed).toBe(true);
    expect(result.clipboardKind).toBe("error");
    expect(result.answer).toContain("### 报错原因");
    expect(result.answer).toContain("const safe = list?.map(x => x) ?? [];");
    expect(result.answer).not.toMatch(/^(?:click|move|done)\b/m);
  });

  it("produces clean read-only Markdown in demo mode with zero DSL", async () => {
    const snapshot = makeSnapshot();
    const demo = new DemoOpenDiveProvider();
    const res = await runAskScreen({
      question: "问：当前界面有哪些信息？",
      snapshot,
      provider: demo,
      includeClipboard: false
    });

    expect(res.provider).toBe("demo:opendive");
    expect(res.foregroundApp).toBe("Terminal");
    expect(res.answer).toContain("屏幕只读解答");
    expect(res.answer).not.toContain("click left");
    expect(res.answer).not.toContain("text1 ");
  });

  it("respects AbortSignal mid-stream and when pre-aborted", async () => {
    const snapshot = makeSnapshot();
    const ac = new AbortController();
    let yielded = 0;

    const slowProvider: PlannerProvider = {
      id: "mock:slow",
      name: "Slow Provider",
      async *streamPlan(req) {
        for (let i = 0; i < 10; i++) {
          if (req.signal.aborted) return;
          yielded += 1;
          yield `Part ${i}\n`;
          await new Promise((r) => setTimeout(r, 15));
        }
      }
    };

    const res = await runAskScreen({
      question: "Explain screen",
      snapshot,
      provider: slowProvider,
      includeClipboard: false,
      signal: ac.signal,
      onChunk: () => {
        ac.abort();
      }
    });

    expect(res.aborted).toBe(true);
    expect(yielded).toBe(1);

    const preAborted = new AbortController();
    preAborted.abort();
    const streamSpy = vi.fn(slowProvider.streamPlan);
    const res2 = await runAskScreen({
      question: "Explain screen",
      snapshot,
      provider: { id: "mock:spy", name: "Spy", streamPlan: streamSpy },
      includeClipboard: false,
      signal: preAborted.signal
    });
    expect(res2.aborted).toBe(true);
    expect(streamSpy).not.toHaveBeenCalled();
  });

  it("withholds screen and clipboard context when Privacy Shield triggers", async () => {
    const bitwardenSnapshot = makeSnapshot({
      frontmostWindow: {
        id: "w-bw",
        app: "Bitwarden",
        bundleId: "com.bitwarden.desktop",
        title: "Vault",
        x: 0,
        y: 0,
        width: 600,
        height: 500,
        focused: true
      }
    });
    let seenReq: PlanRequest | null = null;
    const provider: PlannerProvider = {
      id: "mock:privacy",
      name: "Mock Privacy",
      async *streamPlan(req) {
        seenReq = req;
        yield "Privacy Shield active.";
      }
    };

    const res = await runAskScreen({
      question: "? What is on screen?",
      snapshot: bitwardenSnapshot,
      provider,
      selectionText: "secret selected token",
      clipboardOptions: { readClipboard: async () => "normal clipboard text" }
    });

    expect(res.privacyBlocked).toBe(true);
    expect(res.clipboardUsed).toBe(false);
    expect(res.foregroundTitle).toBeNull();
    expect(seenReq).toBeNull();
    expect(res.answer).toMatch(/Privacy Shield|隐私保护/);
  });

  it("sanitizeAskAnswer removes standalone DSL lines while keeping code blocks intact", () => {
    const raw = [
      "Here is a summary:",
      "move 100,200",
      "click left 100,200",
      "```bash",
      "open https://example.com",
      "```",
      "continue",
      "done"
    ].join("\n");
    const cleaned = sanitizeAskAnswer(raw);
    expect(cleaned).toContain("Here is a summary:");
    expect(cleaned).toContain("open https://example.com");
    expect(cleaned).not.toContain("move 100,200");
    expect(cleaned).not.toContain("click left 100,200");
    expect(cleaned).not.toMatch(/^(?:continue|done)$/m);
  });

  it("extracts natural language text after `done ` prefix instead of stripping to empty string", async () => {
    expect(sanitizeAskAnswer("done 现在屏幕里在显示终端窗口，正在执行测试。")).toBe(
      "现在屏幕里在显示终端窗口，正在执行测试。"
    );
    expect(sanitizeAskAnswer("DONE Summary of the active editor tab")).toBe(
      "Summary of the active editor tab"
    );
    expect(sanitizeAskAnswer("done   ")).toBe("");
    expect(sanitizeAskAnswer("done click left 10,20")).toBe("");

    const snapshot = makeSnapshot();
    const provider: PlannerProvider = {
      id: "mock:done-prefix",
      name: "Mock Done Prefix",
      async *streamPlan() {
        yield "done 当前屏幕显示 Terminal 窗口，提示 TypeError。\n";
      }
    };
    const res = await runAskScreen({
      question: "现在屏幕里在显示什么",
      snapshot,
      provider,
      includeClipboard: false
    });
    expect(res.answer).toBe("当前屏幕显示 Terminal 窗口，提示 TypeError。");
  });
});

describe("Privacy-Sanitized Clipboard Context", () => {
  it("blocks private keys, API tokens, JWTs, bearer headers, and password-like strings", async () => {
    const sensitiveSamples = [
      "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA...\n-----END RSA PRIVATE KEY-----",
      "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAA...\n-----END OPENSSH PRIVATE KEY-----",
      ["sk-proj", "abc1234567890XYZdefghijklmnop"].join("-"),
      ["sk-ant-api03", "1234567890abcdefABCDEF"].join("-"),
      ["ghp", "1234567890abcdefghijklmnopqrstuvwxyz"].join("_"),
      ["github_pat", "11ABCDEFG_1234567890abcdefghijklm"].join("_"),
      ["AIza", "SyDummyKeyValue1234567890abcdefg"].join(""),
      "Bearer eyJhbGciOiJIUzI1NiJ9.payloadvalue123456.sig",
      ["xoxb", "123456789012", "1234567890123", "abcdefghijklmnop"].join("-"),
      "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
      "postgres://admin:SuperSecret99@db.example.com:5432/prod",
      "API_KEY=my_super_secret_token_987654",
      "P@ssw0rd!2026",
      "xK9#mP2$vL8q",
      `${"normal log line\n".repeat(120)}${["ghp", "hiddenTrailingSecretToken1234567890"].join("_")}`
    ];

    for (const sample of sensitiveSamples) {
      const res = await readClipboardContext({
        readClipboard: async () => sample
      });
      expect(res.available, `Expected redaction for: ${sample.slice(0, 40)}`).toBe(false);
      expect(res.redacted, `Expected redacted=true for: ${sample.slice(0, 40)}`).toBe(true);
    }
  });

  it("blocks clipboard reading when password manager or secure input is active", async () => {
    const readerSpy = vi.fn(async () => "harmless text");
    const protectedWin: WindowInfo = {
      id: "w-1p",
      app: "1Password",
      bundleId: "com.1password.1password",
      title: "All Items",
      x: 0,
      y: 0,
      width: 600,
      height: 600,
      focused: true
    };

    const r1 = await readClipboardContext({
      readClipboard: readerSpy,
      frontmostWindow: protectedWin
    });
    expect(r1).toMatchObject({ available: false, redacted: true });
    expect(readerSpy).not.toHaveBeenCalled();

    const r2 = await readClipboardContext({
      readClipboard: readerSpy,
      hasSecureInput: true
    });
    expect(r2).toMatchObject({ available: false, redacted: true });
    expect(readerSpy).not.toHaveBeenCalled();
  });

  it("reads via injectable pbpaste command, classifies kinds, and enforces 1500-char cap", async () => {
    const execMock = vi.fn(async () => "TypeError: ENOENT no such file\n  at run (index.ts:10:2)");
    const errRes = await readClipboardContext({
      platform: "darwin",
      execCommand: execMock
    });

    expect(execMock).toHaveBeenCalledWith("pbpaste", []);
    expect(errRes).toMatchObject({
      available: true,
      redacted: false,
      kind: "error",
      truncated: false
    });
    expect(formatClipboardBadgeLabel(errRes, "zh-CN")).toBe("已感知剪贴板 · 报错日志");

    expect(classifyClipboardKind("https://github.com/openai/openai-node")).toBe("url");
    expect(classifyClipboardKind("export function hello() {\n  return 42;\n}")).toBe("code");
    expect(classifyClipboardKind("Meeting notes for tomorrow morning.")).toBe("text");

    const longText = "a".repeat(2200);
    const clamped = sanitizeClipboardText(longText);
    expect(clamped.available).toBe(true);
    if (clamped.available) {
      expect(clamped.charCount).toBe(2200);
      expect(clamped.text.length).toBe(1500);
      expect(clamped.truncated).toBe(true);
      expect(clamped.preview.length).toBeLessThanOrEqual(120);
    }
  });
});

describe("TaskSteerController Pause / Resume / Steer State Machine", () => {
  it("suspends at turn boundary when paused and resumes cleanly", async () => {
    const ctrl = new TaskSteerController({ maxTurns: 6, stepLabel: "Turn 1" });
    const snapshots: boolean[] = [];
    const unsub = ctrl.subscribe((s) => snapshots.push(s.paused));

    ctrl.pause();
    expect(ctrl.getState().paused).toBe(true);

    let resolved = false;
    const waitPromise = ctrl.waitIfPaused().then((proceed) => {
      resolved = true;
      return proceed;
    });

    await new Promise((r) => setTimeout(r, 20));
    expect(resolved).toBe(false);

    ctrl.resume();
    expect(await waitPromise).toBe(true);
    expect(ctrl.getState().paused).toBe(false);
    expect(snapshots).toEqual([true, false]);
    unsub();
  });

  it("auto-wakes paused execution on steer() and preserves steerHistory", async () => {
    const ctrl = new TaskSteerController({ maxTurns: 8 });
    ctrl.startRun({ maxTurns: 8, stepLabel: "Clicking item" });
    ctrl.setProgress({ currentTurn: 2, stepLabel: "Turn 2/8" });
    ctrl.pause();

    const waitPromise = ctrl.waitIfPaused();
    await new Promise((r) => setTimeout(r, 15));

    const afterSteer = ctrl.steer("不对，点下面那行");
    expect(afterSteer.paused).toBe(false);
    expect(afterSteer.pendingSteer).toBe("不对，点下面那行");
    expect(afterSteer.steerHistory).toHaveLength(1);
    expect(afterSteer.steerHistory[0].turn).toBe(2);

    expect(await waitPromise).toBe(true);

    const consumed = ctrl.consumePendingSteer();
    expect(consumed).toBe("不对，点下面那行");
    expect(ctrl.getState().pendingSteer).toBeNull();
    expect(ctrl.getState().steerHistory[0].consumedAt).toBeTypeOf("number");
    expect(formatSteerPromptContext(consumed!, ctrl.getState().steerHistory)).toContain(
      "USER STEER CORRECTION"
    );
  });

  it("unblocks immediately without deadlock when AbortSignal fires while paused", async () => {
    const ctrl = new TaskSteerController();
    ctrl.pause();

    // Pre-aborted signal returns false immediately
    const preAc = new AbortController();
    preAc.abort();
    expect(await ctrl.waitIfPaused(preAc.signal)).toBe(false);

    // Mid-wait abort unblocks immediately
    const ac = new AbortController();
    const waiter = ctrl.waitIfPaused(ac.signal);
    setTimeout(() => ac.abort(), 15);
    const proceed = await waiter;
    expect(proceed).toBe(false);
  });
});

describe("Interaction REST Routes (/api/ask, /api/context/clipboard, /api/session/pause|resume|steer|steer-state)", () => {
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

  it("serves all Ask, Clipboard, and Steer REST endpoints end-to-end", async () => {
    const steerController = new TaskSteerController({ maxTurns: 10, stepLabel: "Running" });
    let clipboardValue = "npm ERR! code ERESOLVE";
    const snapshot = makeSnapshot();

    const provider: PlannerProvider = {
      id: "mock:rest",
      name: "Mock REST Provider",
      async *streamPlan(req) {
        yield `Answered: ${req.prompt.split("## User Question\n").pop()?.trim() ?? ""}`;
      }
    };

    const baseUrl = await startRouteServer({
      steerController,
      snapshot,
      provider,
      getSettings: () => ({ ...DEFAULT_OPENDIVE_SETTINGS }),
      clipboardOptions: {
        readClipboard: async () => clipboardValue
      }
    });

    // 1. POST /api/ask
    const askRes = await fetch(`${baseUrl}/api/ask`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ question: "? 为什么 npm 报错" })
    });
    expect(askRes.status).toBe(200);
    const askJson = (await askRes.json()) as {
      answer: string;
      foregroundApp: string;
      clipboardUsed: boolean;
      clipboardKind: string;
    };
    expect(askJson.answer).toContain("为什么 npm 报错");
    expect(askJson.foregroundApp).toBe("Terminal");
    expect(askJson.clipboardUsed).toBe(true);
    expect(askJson.clipboardKind).toBe("error");

    const badAskRes = await fetch(`${baseUrl}/api/ask`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ question: "  " })
    });
    expect(badAskRes.status).toBe(400);

    // 2. GET /api/context/clipboard (safe -> redacted)
    const clipRes1 = await fetch(`${baseUrl}/api/context/clipboard`);
    expect(clipRes1.status).toBe(200);
    expect(await clipRes1.json()).toMatchObject({
      available: true,
      redacted: false,
      kind: "error"
    });

    clipboardValue = "sk-live-secret1234567890abcdef";
    const clipRes2 = await fetch(`${baseUrl}/api/context/clipboard`);
    expect(clipRes2.status).toBe(200);
    expect(await clipRes2.json()).toMatchObject({
      available: false,
      redacted: true
    });

    // 3. Pause / Resume / Steer / Steer-State
    const pauseRes = await fetch(`${baseUrl}/api/session/pause`, { method: "POST" });
    expect(pauseRes.status).toBe(200);
    expect((await pauseRes.json()) as { state: { paused: boolean } }).toMatchObject({
      ok: true,
      state: { paused: true }
    });

    const stateRes1 = await fetch(`${baseUrl}/api/session/steer-state`);
    expect(stateRes1.status).toBe(200);
    expect(await stateRes1.json()).toMatchObject({ paused: true, maxTurns: 10 });

    const resumeRes = await fetch(`${baseUrl}/api/session/resume`, { method: "POST" });
    expect(resumeRes.status).toBe(200);
    expect((await resumeRes.json()) as { state: { paused: boolean } }).toMatchObject({
      ok: true,
      state: { paused: false }
    });

    const badSteerRes = await fetch(`${baseUrl}/api/session/steer`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ instruction: "" })
    });
    expect(badSteerRes.status).toBe(400);

    const steerRes = await fetch(`${baseUrl}/api/session/steer`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ instruction: "点下面那个按钮" })
    });
    expect(steerRes.status).toBe(200);
    expect(await steerRes.json()).toMatchObject({
      ok: true,
      instruction: "点下面那个按钮",
      state: {
        paused: false,
        pendingSteer: "点下面那个按钮"
      }
    });

    // 4. Unmatched route falls through
    const notFoundRes = await fetch(`${baseUrl}/api/unknown-route`);
    expect(notFoundRes.status).toBe(404);
  });
});
