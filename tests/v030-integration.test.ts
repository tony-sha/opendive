import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DesktopAdapter } from "../src/adapters/types.js";
import { HybridExecutor } from "../src/core/hybrid-executor.js";
import { DesktopSession } from "../src/core/session.js";
import { OpenDiveMemoryStore } from "../src/core/store.js";
import type {
  AxElement,
  DesktopSnapshot,
  OpenDiveEnvelope,
  OpenDiveSettings,
  WindowInfo
} from "../src/core/types.js";
import type { PlannerProvider, PlanRequest } from "../src/providers/types.js";
import { startOpenDiveServer, type RunningOpenDiveServer } from "../src/server/index.js";

const tempDirs: string[] = [];
const runningServers: RunningOpenDiveServer[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opendive-v030-int-"));
  tempDirs.push(dir);
  return dir;
}

function makeWindow(overrides: Partial<WindowInfo> = {}): WindowInfo {
  return {
    id: "win-1",
    app: "Lark",
    bundleId: "com.electron.lark",
    title: "Project Alpha Chat",
    x: 0,
    y: 0,
    width: 1440,
    height: 900,
    focused: true,
    ...overrides
  };
}

function makeSnapshot(overrides: Partial<DesktopSnapshot> = {}): DesktopSnapshot {
  const elements: AxElement[] = overrides.elements ?? [
    {
      id: "btn-search",
      somId: 1,
      role: "button",
      label: "Search",
      x: 100,
      y: 60,
      width: 80,
      height: 30
    },
    {
      id: "input-composer",
      somId: 2,
      role: "textarea",
      label: "Message Input",
      value: "",
      x: 200,
      y: 780,
      width: 600,
      height: 44
    },
    {
      id: "btn-send",
      somId: 3,
      role: "button",
      label: "Send",
      x: 820,
      y: 785,
      width: 72,
      height: 34
    }
  ];

  return {
    timestamp: Date.now(),
    dimensions: { width: 1440, height: 900, scaleFactor: 2 },
    displayId: 1,
    cursor: { x: 400, y: 400 },
    frontmostWindow: makeWindow(),
    windows: [makeWindow()],
    elements,
    frameDataUrl: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    frameHash: "hash-aaa",
    frameSeq: 1,
    cursorComposited: false,
    ...overrides
  };
}

function makeSpyAdapter(
  getSnapshot: () => DesktopSnapshot,
  extra?: Partial<DesktopAdapter>
): DesktopAdapter & {
  clicks: Array<{ x: number; y: number }>;
  typed: string[];
  pressed: string[];
} {
  const clicks: Array<{ x: number; y: number }> = [];
  const typed: string[] = [];
  const pressed: string[] = [];

  return {
    platform: "macos",
    clicks,
    typed,
    pressed,
    captureSnapshot: vi.fn(async () => getSnapshot()),
    move: vi.fn(async () => {}),
    click: vi.fn(async (x, y) => {
      clicks.push({ x, y });
    }),
    mouseDown: vi.fn(async () => {}),
    mouseUp: vi.fn(async () => {}),
    drag: vi.fn(async () => {}),
    scroll: vi.fn(async () => {}),
    typeText: vi.fn(async (text) => {
      typed.push(text);
    }),
    pressKey: vi.fn(async (chord) => {
      pressed.push(chord);
    }),
    keyDown: vi.fn(async () => {}),
    keyUp: vi.fn(async () => {}),
    releaseAll: vi.fn(async () => {}),
    openApp: vi.fn(async () => {}),
    ...extra
  };
}

afterEach(async () => {
  while (runningServers.length > 0) {
    const s = runningServers.pop()!;
    await s.close();
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe("v0.3.0 Wave 2 End-to-End Integration", () => {
  it("resolves semantic click_target/type_target across L1 AX fuzzy, L2 text decider, and L3 vision fallback", async () => {
    const snap = makeSnapshot({
      elements: [
        {
          id: "btn-search",
          somId: 1,
          role: "button",
          label: "Search",
          x: 100,
          y: 60,
          width: 80,
          height: 30
        },
        {
          id: "btn-ok-1",
          somId: 2,
          role: "button",
          label: "Export CSV",
          x: 300,
          y: 200,
          width: 100,
          height: 32
        },
        {
          id: "btn-ok-2",
          somId: 3,
          role: "button",
          label: "Export JSON",
          x: 420,
          y: 200,
          width: 100,
          height: 32
        },
        {
          id: "input-notes",
          somId: 4,
          role: "textfield",
          label: "Note Editor",
          value: "",
          x: 200,
          y: 400,
          width: 400,
          height: 40
        }
      ]
    });
    const adapter = makeSpyAdapter(() => snap);
    const deciderPrompts: string[] = [];

    const mockProvider: PlannerProvider = {
      id: "mock:l2",
      name: "Mock L2 Provider",
      async *streamPlan(req) {
        if (req.systemPromptOverride?.includes("disambiguation decider")) {
          deciderPrompts.push(req.prompt);
          // L2 MUST NOT include screenshot image
          expect(req.snapshot.frameDataUrl).toBeUndefined();
          yield '{"candidateIndex": 2, "reason": "JSON export requested"}';
          return;
        }
        yield "";
      }
    };

    const session = new DesktopSession({
      adapter,
      providerResolver: () => mockProvider,
      settings: { provider: "mock:l2", approvalPolicy: "full_access" }
    });

    // L1: exact high-confidence match ("Search" -> 140,75)
    // L2: ambiguous "Export" -> L2 decider picks candidate #2 ("Export JSON" -> 470,216)
    // type_target -> focuses input (400,420) and types "hello world"
    // L3: nonexistent element -> fails cleanly with vision_fallback
    const results = await session.executeDslBatch(
      [
        "click_target Search",
        "click_target Export",
        "type_target Note Editor :: hello world",
        "click_target Nonexistent Quantum Button"
      ],
      "model"
    );

    expect(results[0]?.ok).toBe(true);
    expect(results[1]?.ok).toBe(true);
    expect(results[2]?.ok).toBe(true);
    expect(results[3]?.ok).toBe(false);
    expect(results[3]?.reason).toContain("vision_fallback");

    expect(deciderPrompts).toHaveLength(1);
    expect(adapter.clicks).toEqual([
      { x: 140, y: 75 },
      { x: 470, y: 216 },
      { x: 400, y: 420 }
    ]);
    expect(adapter.typed).toEqual(["hello world"]);
  });

  it("blocks stale clicks via DisplayFrameFence on window switch and injects AX Diff + App Playbook + Post-Action Verify across turns", async () => {
    let snap = makeSnapshot({
      frontmostWindow: makeWindow({ app: "Lark", bundleId: "com.electron.lark", title: "Alpha Chat" }),
      elements: [
        {
          id: "input-1",
          somId: 1,
          role: "textarea",
          label: "Message Box",
          value: "",
          x: 200,
          y: 780,
          width: 500,
          height: 40
        }
      ],
      frameHash: "aabbccdd11223344"
    });

    let focusedValue = "";
    const capturedRequests: PlanRequest[] = [];
    let turnCall = 0;

    const adapter = makeSpyAdapter(() => snap, {
      typeText: vi.fn(async (text) => {
        focusedValue = text;
        snap = {
          ...snap,
          elements: [
            {
              id: "input-1",
              somId: 1,
              role: "textarea",
              label: "Message Box",
              value: text,
              x: 200,
              y: 780,
              width: 500,
              height: 40
            },
            {
              id: "badge-draft",
              somId: 2,
              role: "statictext",
              label: "Draft Saved",
              x: 220,
              y: 740,
              width: 100,
              height: 20
            }
          ]
        };
      }),
      getFocusedState: vi.fn(async () => ({
        appName: snap.frontmostWindow?.app ?? "",
        bundleId: snap.frontmostWindow?.bundleId ?? "",
        windowTitle: snap.frontmostWindow?.title ?? "",
        inputValue: focusedValue,
        focusedElement: {
          role: "textarea",
          label: "Message Box",
          value: focusedValue,
          focused: true
        }
      }))
    });

    const provider: PlannerProvider = {
      id: "mock:turns",
      name: "Mock MultiTurn",
      async *streamPlan(req) {
        capturedRequests.push(req);
        turnCall += 1;
        if (turnCall === 1) {
          yield "text Hello Team\ncontinue need next frame";
        } else if (turnCall === 2) {
          // Simulate user switching window right before click executes
          snap = {
            ...snap,
            frontmostWindow: makeWindow({
              id: "win-other",
              app: "Terminal",
              bundleId: "com.apple.Terminal",
              title: "bash"
            }),
            frameHash: "ffeeddcc99887766"
          };
          yield "click 450,800\ndone should not finish";
        } else {
          yield "done Context updated safely";
        }
      }
    };

    const session = new DesktopSession({
      adapter,
      providerResolver: () => provider,
      settings: {
        provider: "mock:turns",
        approvalPolicy: "full_access",
        maxTurns: 4,
        language: "en-US"
      }
    });

    const out = await session.submitPrompt("Send Hello Team in Lark", "text");

    expect(turnCall).toBe(3);
    // Turn 1: full AX summary + Lark App Playbook injected
    expect(capturedRequests[0]?.playbookPrompt).toContain("Lark");
    expect(capturedRequests[0]?.playbookPrompt).toContain("Cmd+K");
    expect(capturedRequests[0]?.axDiffPrompt).toContain("AX Snapshot #1");

    // Turn 2: AX incremental diff (+ADDED Draft Saved & ~CHANGED Message Box value) + post-action verify feedback
    expect(capturedRequests[1]?.axDiffPrompt).toContain("[+ADDED]");
    expect(capturedRequests[1]?.axDiffPrompt).toContain("[~CHANGED]");
    expect(capturedRequests[1]?.prompt).toContain("[verify:entered]");

    // Turn 2 click was fenced by DisplayFrameFence due to window switch -> click never executed
    expect(adapter.clicks).toHaveLength(0);
    const staleResult = out.results.find((r) => r.reason?.includes("stale_context"));
    expect(staleResult).toBeDefined();
    expect(capturedRequests[2]?.prompt).toContain("stale_context:");
  });

  it("prefers CDP over AppleScript in HybridExecutor when CDP is connected and falls back cleanly", async () => {
    const executor = new HybridExecutor();

    const cdpFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/json/version")) {
        return new Response(JSON.stringify({ Browser: "Google Chrome/131.0" }), { status: 200 });
      }
      if (url.endsWith("/json/list")) {
        return new Response(
          JSON.stringify([
            { id: "page-1", type: "page", title: "OpenDive Docs", url: "https://example.com/docs" }
          ]),
          { status: 200 }
        );
      }
      return new Response("{}", { status: 404 });
    };

    const cdpRes = await executor.executeBrowserAction(
      { action: "list", browser: "Google Chrome" },
      {
        cdpOptions: { fetchImpl: cdpFetch },
        browserBridgeOptions: {
          execFile: async () => {
            throw new Error("AppleScript should not be called when CDP is active");
          }
        }
      }
    );
    expect(cdpRes.ok).toBe(true);
    expect(cdpRes.channel).toBe("cdp");
    expect(cdpRes.summaryText).toContain("CDP");

    // Fallback to AppleScript when CDP is down
    const downFetch: typeof fetch = async () => {
      throw new Error("ECONNREFUSED");
    };
    const asRes = await executor.executeBrowserAction(
      { action: "list", browser: "Google Chrome" },
      {
        cdpOptions: { fetchImpl: downFetch },
        browserBridgeOptions: {
          execFile: async () => ({
            stdout: JSON.stringify({
              ok: true,
              browser: "Google Chrome",
              tabs: [
                {
                  browser: "Google Chrome",
                  windowIndex: 1,
                  tabIndex: 1,
                  title: "Fallback Tab",
                  url: "https://example.com",
                  active: true
                }
              ]
            })
          })
        }
      }
    );
    expect(asRes.ok).toBe(true);
    expect(asRes.channel).toBe("applescript");
  });

  it("executes parameterized slash macros safely and rejects newline/URL injection", async () => {
    const adapter = makeSpyAdapter(() => makeSnapshot());
    const store = new OpenDiveMemoryStore(null);
    store.saveMacro({
      id: "mac-report",
      name: "日报",
      triggers: ["日报", "/日报"],
      commands: ["open Notes", "text 今日进展"],
      templateCommands: ["open Notes", "text {{message}}"],
      params: [{ name: "message", label: "内容", defaultValue: "默认进展", kind: "text" }]
    });

    const session = new DesktopSession({
      adapter,
      providerResolver: () => {
        throw new Error("LLM should not be called for slash macro");
      },
      store,
      settings: { approvalPolicy: "full_access" }
    });

    const okRes = await session.submitPrompt("/日报 完成v0.3集成测试", "text");
    expect(okRes.usedMacro).toBe(true);
    expect(adapter.typed).toEqual(["完成v0.3集成测试"]);

    // Newline injection inside parameter stays on a single `text` line and never executes `click`
    adapter.typed.length = 0;
    const injRes = await session.submitPrompt("/日报 hello\nclick left 10,10", "text");
    expect(injRes.usedMacro).toBe(true);
    expect(adapter.clicks).toHaveLength(0);
    expect(adapter.typed).toEqual(["hello click left 10,10"]);

    // Unsafe URL scheme in parameterized URL macro is rejected cleanly
    store.saveMacro({
      id: "mac-open-url",
      name: "openlink",
      triggers: ["/openlink"],
      commands: ["open_url https://example.com"],
      templateCommands: ["open_url {{url}}"],
      params: [{ name: "url", label: "URL", defaultValue: "https://example.com", kind: "url" }]
    });
    const badUrlRes = await session.submitPrompt("/openlink javascript:alert(1)", "text");
    expect(badUrlRes.usedMacro).toBe(true);
    expect(badUrlRes.results[0]?.ok).toBe(false);
    expect(badUrlRes.results[0]?.reason).toContain("Disallowed URL protocol");
  });

  it("mounts all v0.3.0 routes with Host/Origin CSRF protection, Ask-to-action, and Recorder persistence", async () => {
    const dir = createTempDir();
    const server = await startOpenDiveServer({
      port: 0,
      platform: "sandbox",
      provider: "demo:opendive",
      persistPath: path.join(dir, ".opendive-state.json"),
      historyDbPath: path.join(dir, "history.sqlite3"),
      enableSettingsSocket: false
    });
    runningServers.push(server);

    const events: OpenDiveEnvelope[] = [];
    server.session.on("protocol", (env: OpenDiveEnvelope) => events.push(env));

    // 1. Foreign Origin CSRF check -> 403 across all new routes
    for (const route of ["/api/playbooks", "/api/mcp-clients", "/api/cdp/status", "/api/recorder/status"]) {
      const csrfRes = await fetch(`${server.url}${route}`, {
        headers: { Origin: "https://evil.example" }
      });
      expect(csrfRes.status, `CSRF should block ${route}`).toBe(403);
    }

    // 2. /api/playbooks GET & POST (supports both flat & UI nested payload)
    const pbGet = await fetch(`${server.url}/api/playbooks?includeDisabled=true`);
    expect(pbGet.status).toBe(200);
    const pbJson = (await pbGet.json()) as { ok: boolean; playbooks: Array<{ id: string; apps: string[] }> };
    expect(pbJson.ok).toBe(true);
    expect(pbJson.playbooks.some((p) => Array.isArray(p.apps))).toBe(true);

    const pbPost = await fetch(`${server.url}/api/playbooks`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        playbook: {
          id: "custom-ide",
          name: "Custom IDE",
          apps: ["Zed"],
          shortcutHint: "⌘P Quick Open",
          enabled: true
        }
      })
    });
    expect(pbPost.status).toBe(200);
    expect(await pbPost.json()).toMatchObject({ ok: true, playbook: { id: "custom-ide", apps: ["Zed"] } });

    // 3. /api/mcp-clients GET, POST (endpoint + authToken redacted, toggle) & /api/mcp-clients/tools
    const mcpAdd = await fetch(`${server.url}/api/mcp-clients`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: "gh-ext",
        name: "GitHub Helper",
        endpoint: "npx -y @modelcontextprotocol/server-github",
        authToken: "ghp_super_secret_token_do_not_leak",
        enabled: true
      })
    });
    expect(mcpAdd.status).toBe(200);
    const mcpAddText = await mcpAdd.text();
    expect(mcpAddText).not.toContain("ghp_super_secret_token_do_not_leak");
    expect(JSON.parse(mcpAddText).server.hasSecret).toBe(true);

    const mcpToggle = await fetch(`${server.url}/api/mcp-clients`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "toggle", id: "gh-ext", enabled: false })
    });
    expect(mcpToggle.status).toBe(200);
    expect((await mcpToggle.json()).server.enabled).toBe(false);

    const mcpTools = await fetch(`${server.url}/api/mcp-clients/tools`);
    expect(mcpTools.status).toBe(200);
    expect((await mcpTools.json()).ok).toBe(true);

    // 4. /api/cdp/status & /api/cdp/pages
    const cdpStatus = await fetch(`${server.url}/api/cdp/status`);
    expect(cdpStatus.status).toBe(200);
    const cdpStatusJson = (await cdpStatus.json()) as { ready: boolean; available: boolean };
    expect(cdpStatusJson.ready).toBe(cdpStatusJson.available);

    const cdpPages = await fetch(`${server.url}/api/cdp/pages`);
    expect(cdpPages.status).toBe(200);

    // 5. /api/settings voiceAutoSend & includeSecondaryDisplays persistence
    const setRes = await fetch(`${server.url}/api/settings`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ voiceAutoSend: true, includeSecondaryDisplays: true })
    });
    expect(setRes.status).toBe(200);
    const setJson = (await setRes.json()) as { settings: OpenDiveSettings };
    expect(setJson.settings.voiceAutoSend).toBe(true);
    expect(setJson.settings.includeSecondaryDisplays).toBe(true);

    // 6. /api/ask multi-turn + /api/ask/:id/to-action -> real session.submitPrompt
    const ask1 = await fetch(`${server.url}/api/ask`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ question: "当前画面是什么？" })
    });
    expect(ask1.status).toBe(200);
    const ask1Json = (await ask1.json()) as { conversationId: string; turnCount: number };
    expect(ask1Json.turnCount).toBe(1);

    const toAction = await fetch(
      `${server.url}/api/ask/${encodeURIComponent(ask1Json.conversationId)}/to-action`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ instruction: "滚动一下屏幕" })
      }
    );
    expect(toAction.status).toBe(200);
    const toActionJson = (await toAction.json()) as { ok: boolean; submitted: boolean; result: { started: boolean } };
    expect(toActionJson.ok).toBe(true);
    expect(toActionJson.submitted).toBe(true);
    expect(toActionJson.result.started).toBe(true);

    // 7. /api/recorder/* -> saves parameterized macro to store & emits macros.updated
    const recStart = await fetch(`${server.url}/api/recorder/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Demo Macro", slashAlias: "demomac" })
    });
    expect(recStart.status).toBe(200);

    const recEv = await fetch(`${server.url}/api/recorder/event`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ kind: "type", text: "测试内容", targetLabel: "搜索" })
    });
    expect(recEv.status).toBe(200);

    const recStop = await fetch(`${server.url}/api/recorder/stop`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({})
    });
    expect(recStop.status).toBe(200);
    const recStopJson = (await recStop.json()) as {
      ok: boolean;
      macro: { id: string; name: string; slashAlias: string; templateCommands: string[] };
    };
    expect(recStopJson.ok).toBe(true);
    expect(recStopJson.macro.name).toBe("Demo Macro");
    expect(recStopJson.macro.slashAlias).toBe("demomac");
    expect(recStopJson.macro.templateCommands).toContain("text {{query}}");
    expect(events.some((e) => e.type === "macros.updated")).toBe(true);
  });
});
