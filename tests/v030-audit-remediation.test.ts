import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { normalizeBrowserName } from "../src/adapters/browser-bridge.js";
import type { CdpWebSocketLike } from "../src/adapters/cdp-bridge.js";
import { MacOSDesktopAdapter } from "../src/adapters/macos.js";
import type { DesktopAdapter } from "../src/adapters/types.js";
import { parseOpenDiveLine } from "../src/core/dsl.js";
import { HistoryDatabase } from "../src/core/history-db.js";
import { HybridExecutor } from "../src/core/hybrid-executor.js";
import { MacroRecorder } from "../src/core/macro-recorder.js";
import { compareFrameHashes, DesktopSession } from "../src/core/session.js";
import { OpenDiveMemoryStore } from "../src/core/store.js";
import { makeSafeTempDirSync } from "../src/core/tmpdir.js";
import type { DesktopSnapshot, WindowInfo } from "../src/core/types.js";
import {
  buildSafeMcpChildEnv,
  McpClientManager,
  StdioMcpSession,
  upsertMcpClientConfig,
  validateMcpCommand,
  type McpSpawnFn
} from "../src/mcp/client.js";
import { buildOpenDiveSystemPrompt, type PlanRequest, type PlannerProvider } from "../src/providers/types.js";
import { handleHistoryRoute } from "../src/server/history-routes.js";
import { handleInteractionRequest, type InteractionRouteDeps } from "../src/server/interaction-routes.js";
import { startOpenDiveServer } from "../src/server/index.js";
import { handleV03RoutesRequest, type V03RoutesDeps } from "../src/server/v03-routes.js";
import { normalizeMcpClientsPayload } from "../src/ui/components/PlaybooksAndToolsPanel.js";

const tempDirs: string[] = [];
const serversToClose: http.Server[] = [];

function createTempDir(prefix = "opendive-audit-rem-"): string {
  const dir = makeSafeTempDirSync(prefix);
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (serversToClose.length > 0) {
    const srv = serversToClose.pop()!;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeWindow(overrides: Partial<WindowInfo> = {}): WindowInfo {
  return {
    id: "win-1",
    app: "Notes",
    bundleId: "com.apple.Notes",
    title: "Daily Notes",
    x: 0,
    y: 0,
    width: 1200,
    height: 800,
    focused: true,
    ...overrides
  };
}

function makeSnapshot(overrides: Partial<DesktopSnapshot> = {}): DesktopSnapshot {
  return {
    timestamp: Date.now(),
    dimensions: { width: 1440, height: 900, scaleFactor: 2 },
    cursor: { x: 400, y: 400 },
    frontmostWindow: makeWindow(),
    windows: [makeWindow()],
    elements: [
      {
        id: "btn-submit",
        somId: 1,
        role: "button",
        label: "Submit",
        x: 500,
        y: 600,
        width: 100,
        height: 36
      }
    ],
    frameSeq: 1,
    cursorComposited: false,
    ...overrides
  };
}

function makeSpyAdapter(
  getSnap: () => DesktopSnapshot,
  overrides: Partial<DesktopAdapter> = {}
): DesktopAdapter & { clicks: Array<{ x: number; y: number }>; typed: string[] } {
  const clicks: Array<{ x: number; y: number }> = [];
  const typed: string[] = [];
  return {
    platform: "macos",
    clicks,
    typed,
    captureSnapshot: async () => getSnap(),
    move: async () => {},
    click: async (x, y) => {
      clicks.push({ x, y });
    },
    mouseDown: async () => {},
    mouseUp: async () => {},
    drag: async () => {},
    scroll: async () => {},
    typeText: async (text) => {
      typed.push(text);
    },
    pressKey: async () => {},
    keyDown: async () => {},
    keyUp: async () => {},
    releaseAll: async () => {},
    openApp: async () => {},
    ...overrides
  };
}

function createMockMcpSpawn(options: {
  tools?: Array<{ name: string; description?: string; inputSchema?: Record<string, unknown> }>;
  onCall?: (name: string, args: Record<string, unknown>) => unknown;
  ignoreSigterm?: boolean;
  killSignals?: Array<NodeJS.Signals | number | undefined>;
  capturedEnv?: Record<string, string | undefined>;
}): McpSpawnFn {
  return ((_cmd, _args, spawnOpts) => {
    if (options.capturedEnv) {
      Object.assign(options.capturedEnv, spawnOpts.env);
    }

    const child = new EventEmitter() as unknown as ChildProcessWithoutNullStreams & {
      killed: boolean;
      kill: (sig?: NodeJS.Signals | number) => boolean;
    };
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();

    (child as unknown as { stdin: PassThrough }).stdin = stdin;
    (child as unknown as { stdout: PassThrough }).stdout = stdout;
    (child as unknown as { stderr: PassThrough }).stderr = stderr;
    child.killed = false;
    child.kill = (sig?: NodeJS.Signals | number) => {
      options.killSignals?.push(sig);
      child.killed = true;
      if (options.ignoreSigterm && sig === "SIGTERM") {
        // Deliberately ignore SIGTERM and stay alive until SIGKILL
        return true;
      }
      stdout.end();
      stderr.end();
      queueMicrotask(() => {
        child.emit("exit", 0, typeof sig === "string" ? sig : null);
        child.emit("close", 0, typeof sig === "string" ? sig : null);
      });
      return true;
    };

    const sendResponse = (payload: unknown) => {
      stdout.write(JSON.stringify(payload) + "\n");
    };

    let buf = "";
    stdin.on("data", (chunk: Buffer | string) => {
      buf += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
      let idx: number;
      while ((idx = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line) as { id?: number; method: string; params?: Record<string, unknown> };
        if (msg.id == null) continue;
        if (msg.method === "initialize") {
          sendResponse({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              protocolVersion: "2024-11-05",
              serverInfo: { name: "mock-mcp", version: "1.0.0" },
              capabilities: { tools: {} }
            }
          });
        } else if (msg.method === "tools/list") {
          sendResponse({
            jsonrpc: "2.0",
            id: msg.id,
            result: { tools: options.tools ?? [] }
          });
        } else if (msg.method === "tools/call") {
          const p = msg.params ?? {};
          const toolName = String(p.name ?? "");
          const toolArgs = (p.arguments ?? {}) as Record<string, unknown>;
          const content = options.onCall
            ? options.onCall(toolName, toolArgs)
            : [{ type: "text", text: `ok:${toolName}` }];
          sendResponse({
            jsonrpc: "2.0",
            id: msg.id,
            result: { content, isError: false }
          });
        }
      }
    });

    if (!options.ignoreSigterm) {
      stdin.on("finish", () => {
        queueMicrotask(() => {
          if (!child.killed) {
            child.emit("exit", 0, null);
            child.emit("close", 0, null);
          }
        });
      });
    }

    return child;
  }) as McpSpawnFn;
}

describe("OpenDive v0.3.0 Audit Remediation (6 P0 + 7 P1)", () => {
  it("P0-1: rejects empty macro commands in store.saveMacro and cancels saving 0-step macro on /api/recorder/stop", async () => {
    const store = new OpenDiveMemoryStore(null);
    expect(() =>
      store.saveMacro({
        name: "Empty Macro",
        triggers: ["empty"],
        commands: []
      })
    ).toThrow(/empty/i);

    const macroRecorder = new MacroRecorder();
    const onSaveMacro = vi.fn(async () => ({ id: "should-not-save" }));
    const deps: InteractionRouteDeps = {
      macroRecorder,
      onSaveMacro
    };
    const server = http.createServer(async (req, res) => {
      const handled = await handleInteractionRequest(req, res, deps);
      if (!handled) {
        res.writeHead(404);
        res.end();
      }
    });
    serversToClose.push(server);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    const startRes = await fetch(`${baseUrl}/api/recorder/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Demo" })
    });
    expect(startRes.status).toBe(200);

    // Stop immediately with 0 events -> returns HTTP 400 with clear message & must NOT invoke onSaveMacro
    const stopRes = await fetch(`${baseUrl}/api/recorder/stop`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ language: "zh-CN" })
    });
    expect(stopRes.status).toBe(400);
    const stopJson = (await stopRes.json()) as {
      ok: boolean;
      empty: boolean;
      saved: boolean;
      error: string;
      message: string;
      commands: string[];
    };
    expect(stopJson.ok).toBe(false);
    expect(stopJson.empty).toBe(true);
    expect(stopJson.saved).toBe(false);
    expect(stopJson.commands).toEqual([]);
    expect(stopJson.error).toContain("未录到任何操作步骤");
    expect(stopJson.message).toContain("未录到任何操作步骤");
    expect(onSaveMacro).not.toHaveBeenCalled();
  });

  it("auto-names blank-name recorded macros, assigns unique slash aliases, and syncs recorder.state over WS", async () => {
    const dataDir = createTempDir("opendive-rec-ws-");
    const srv = await startOpenDiveServer({
      port: 0,
      host: "127.0.0.1",
      platform: "sandbox",
      persistPath: path.join(dataDir, "state.json"),
      enableSettingsSocket: false
    });

    const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/realtime/od`);
    try {
      const wsEvents: Array<{ type: string; data: Record<string, unknown> }> = [];
      ws.on("message", (raw) => {
        const msg = JSON.parse(String(raw)) as { type: string; data: Record<string, unknown> };
        wsEvents.push(msg);
      });
      await new Promise<void>((resolve, reject) => {
        ws.once("open", () => resolve());
        ws.once("error", reject);
      });

      const waitForEvent = async (pred: (e: { type: string; data: Record<string, unknown> }) => boolean) => {
        for (let i = 0; i < 240; i += 1) {
          const hit = wsEvents.find(pred);
          if (hit) return hit;
          await new Promise((r) => setTimeout(r, 50));
        }
        return undefined;
      };

    const boot = await waitForEvent((e) => e.type === "session.created");
    expect(boot?.data.recorderState).toMatchObject({ recording: false, stepCount: 0 });

    // 1. Start recording without a name (zh-CN)
    const start1 = await fetch(`${srv.url}/api/recorder/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({})
    });
    expect(start1.status).toBe(200);
    const evStart1 = await waitForEvent((e) => e.type === "recorder.state" && e.data.recording === true);
    expect(evStart1?.data).toMatchObject({ recording: true, stepCount: 0 });

    // Record real click + type steps
    await fetch(`${srv.url}/api/recorder/event`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ kind: "click", x: 180, y: 240, button: "left" })
    });
    await fetch(`${srv.url}/api/recorder/event`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ kind: "type", text: "hello" })
    });
    const evStep2 = await waitForEvent(
      (e) => e.type === "recorder.state" && e.data.recording === true && e.data.stepCount === 2
    );
    expect(evStep2).toBeDefined();

    // Stop with blank name -> auto-named `演示宏 HH:mm:ss` + unique slash alias `demo`
    const stop1 = await fetch(`${srv.url}/api/recorder/stop`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ save: true, language: "zh-CN" })
    });
    expect(stop1.status).toBe(200);
    const stop1Json = (await stop1.json()) as {
      ok: boolean;
      macro: { id: string; name: string; slashAlias?: string; commands: string[] };
    };
    expect(stop1Json.ok).toBe(true);
    expect(stop1Json.macro.name).toMatch(/^演示宏 \d{2}:\d{2}:\d{2}$/);
    expect(stop1Json.macro.slashAlias).toBe("demo");
    expect(stop1Json.macro.commands.length).toBeGreaterThanOrEqual(2);

    const evStop1 = await waitForEvent(
      (e) => e.type === "recorder.state" && e.data.recording === false && e.data.stepCount === 2
    );
    expect(evStop1).toBeDefined();

    // 2. Second blank-name recording (zh-CN) gets non-conflicting slash alias `demo-1`
    await fetch(`${srv.url}/api/recorder/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({})
    });
    await fetch(`${srv.url}/api/recorder/event`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ kind: "click", x: 300, y: 360, button: "left" })
    });
    const stop2 = await fetch(`${srv.url}/api/recorder/stop`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ save: true, language: "zh-CN" })
    });
    expect(stop2.status).toBe(200);
    const stop2Json = (await stop2.json()) as {
      ok: boolean;
      macro: { id: string; name: string; slashAlias?: string };
    };
    expect(stop2Json.macro.name).toMatch(/^演示宏 \d{2}:\d{2}:\d{2}$/);
    expect(stop2Json.macro.slashAlias).toBe("demo-1");

    // 3. English blank-name recording gets `Recorded Macro HH:mm:ss`
    await fetch(`${srv.url}/api/recorder/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({})
    });
    await fetch(`${srv.url}/api/recorder/event`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ kind: "click", x: 320, y: 380, button: "left" })
    });
    const stop3 = await fetch(`${srv.url}/api/recorder/stop`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ save: true, language: "en-US" })
    });
    expect(stop3.status).toBe(200);
    const stop3Json = (await stop3.json()) as {
      ok: boolean;
      macro: { id: string; name: string; slashAlias?: string };
    };
    expect(stop3Json.macro.name).toMatch(/^Recorded Macro \d{2}:\d{2}:\d{2}$/);
    expect(stop3Json.macro.slashAlias).toBeTruthy();
    expect(stop3Json.macro.slashAlias).not.toBe("demo");
    expect(stop3Json.macro.slashAlias).not.toBe("demo-1");

    const macrosList = await (await fetch(`${srv.url}/api/macros`)).json() as {
      macros: Array<{ id: string }>;
    };
    expect(macrosList.macros).toHaveLength(3);
    } finally {
      ws.close();
      await srv.close();
    }
  }, 20_000);

  it("P0-2 & P0-6: wires external MCP tools into DesktopSession DSL + prompt and returns live status in /api/mcp-clients & UI", async () => {
    const dataDir = createTempDir();
    const env = { ...process.env, OPENDIVE_DATA_DIR: dataDir };
    const toolCalls: Array<{ name: string; args: Record<string, unknown> }> = [];

    upsertMcpClientConfig(
      {
        id: "docs-mcp",
        name: "Docs MCP",
        command: "node",
        args: ["docs-server.js"],
        enabled: true,
        timeoutMs: 2000
      },
      { env }
    );

    const mcpManager = new McpClientManager({
      env,
      spawnFn: createMockMcpSpawn({
        tools: [{ name: "search_kb", description: "Search internal knowledge base" }],
        onCall: (name, args) => {
          toolCalls.push({ name, args });
          return [{ type: "text", text: `Found 2 docs for ${String(args.query ?? "")}` }];
        }
      })
    });

    // 1. P0-6: GET /api/mcp-clients returns live connected + toolCount + tools, and UI normalizer merges /tools
    const v03Server = http.createServer(async (req, res) => {
      const urlObj = new URL(req.url ?? "/", "http://127.0.0.1");
      const handled = await handleV03RoutesRequest(req, res, { urlObj, env, mcpManager });
      if (!handled) {
        res.writeHead(404);
        res.end();
      }
    });
    serversToClose.push(v03Server);
    await new Promise<void>((r) => v03Server.listen(0, "127.0.0.1", () => r()));
    const v03Port = (v03Server.address() as { port: number }).port;

    const clientsRes = await fetch(`http://127.0.0.1:${v03Port}/api/mcp-clients`);
    expect(clientsRes.status).toBe(200);
    const clientsJson = (await clientsRes.json()) as {
      servers: Array<{ id: string; status: string; connected: boolean; toolCount: number }>;
    };
    expect(clientsJson.servers[0]).toMatchObject({
      id: "docs-mcp",
      status: "connected",
      connected: true,
      toolCount: 1
    });

    const uiNormalized = normalizeMcpClientsPayload(
      { servers: [{ id: "docs-mcp", name: "Docs MCP", command: "node", args: ["docs-server.js"], enabled: true }] },
      { servers: [{ id: "docs-mcp", ok: true, toolCount: 1 }], tools: [{ serverId: "docs-mcp", name: "search_kb" }] }
    );
    expect(uiNormalized[0]).toMatchObject({
      id: "docs-mcp",
      status: "connected",
      toolCount: 1
    });

    // 2. P0-2: DesktopSession injects MCP tools into system prompt and executes `mcp` DSL
    const parsedMcp = parseOpenDiveLine('mcp docs-mcp search_kb {"query":"shortcuts"}');
    expect(parsedMcp.command).toMatchObject({
      kind: "mcp",
      serverId: "docs-mcp",
      toolName: "search_kb",
      args: { query: "shortcuts" }
    });

    const capturedRequests: PlanRequest[] = [];
    let turn = 0;
    const provider: PlannerProvider = {
      id: "mock:mcp-session",
      name: "Mock MCP Session",
      async *streamPlan(req) {
        capturedRequests.push(req);
        turn += 1;
        if (turn === 1) {
          yield 'mcp docs-mcp search_kb {"query":"shortcuts"}\ncontinue check result';
        } else {
          yield "done Found docs via MCP";
        }
      }
    };

    const session = new DesktopSession({
      adapter: makeSpyAdapter(() => makeSnapshot()),
      providerResolver: () => provider,
      mcpManager,
      settings: { provider: "mock:mcp-session", approvalPolicy: "smart_risk", maxTurns: 3 }
    });

    const out = await session.submitPrompt("Search shortcuts in docs MCP", "text", {
      includeClipboard: false
    });
    expect(turn).toBe(2);
    expect(toolCalls).toEqual([{ name: "search_kb", args: { query: "shortcuts" } }]);
    const sysPrompt = buildOpenDiveSystemPrompt(capturedRequests[0]!);
    expect(sysPrompt).toContain("## Connected External MCP Tools");
    expect(sysPrompt).toContain("docs-mcp search_kb");
    expect(sysPrompt).toContain("mcp <serverId> <toolName>");
    expect(capturedRequests[1]?.prompt).toContain("[mcp:result] Found 2 docs for shortcuts");
    expect(out.results.some((r) => r.ok && r.reason?.includes("Found 2 docs for shortcuts"))).toBe(true);
  });

  it("P0-3: perceptual pgrid1 frameHash tolerates clock/cursor micro-changes on first click and blocks drastic page changes", async () => {
    const baseCells = "8".repeat(128);
    // 2 cells differ (e.g., cursor blink or small indicator) -> similarity = 126/128 = 0.984 > 0.6
    const microChangedCells = "22" + "8".repeat(126);
    expect(compareFrameHashes(`pgrid1:${baseCells}`, `pgrid1:${microChangedCells}`)).toBeGreaterThan(0.95);

    // 80 cells change dramatically (modal dismissed / page switched) -> similarity = 48/128 = 0.375 < 0.6
    const drasticChangedCells = "1".repeat(80) + "8".repeat(48);
    expect(compareFrameHashes(`pgrid1:${baseCells}`, `pgrid1:${drasticChangedCells}`)).toBeLessThan(0.6);

    // ScreenCaptureKit fallback sck:<display>:<frame>
    expect(compareFrameHashes("sck:1:42", "sck:1:43")).toBeGreaterThanOrEqual(0.8);
    expect(compareFrameHashes("sck:1:42", "sck:1:46")).toBeLessThan(0.6);
    expect(compareFrameHashes("sck:1:42", "sck:2:42")).toBe(0);

    // Integration inside DesktopSession:
    // 1. Micro-changed pgrid1 hash does NOT false-reject first click
    let currentHash = `pgrid1:${baseCells}`;
    let snapCalls = 0;
    const adapter1 = makeSpyAdapter(() => {
      snapCalls += 1;
      return makeSnapshot({
        frameHash: snapCalls === 1 ? currentHash : `pgrid1:${microChangedCells}`
      });
    });
    const session1 = new DesktopSession({
      adapter: adapter1,
      providerResolver: () => ({
        id: "mock:ok",
        name: "Mock OK",
        async *streamPlan() {
          yield "click 550,618\ndone clicked";
        }
      }),
      settings: { provider: "mock:ok", approvalPolicy: "full_access", maxTurns: 2 }
    });
    const res1 = await session1.submitPrompt("Click button", "text", { includeClipboard: false });
    expect(adapter1.clicks).toHaveLength(1);
    expect(res1.results.some((r) => r.reason?.includes("stale_context"))).toBe(false);

    // 2. Drastic pgrid1 change (same app/title, modal disappeared) accurately triggers stale_context
    let snapCalls2 = 0;
    let turn2 = 0;
    const adapter2 = makeSpyAdapter(() => {
      snapCalls2 += 1;
      return makeSnapshot({
        frameHash: snapCalls2 === 1 ? `pgrid1:${baseCells}` : `pgrid1:${drasticChangedCells}`
      });
    });
    const session2 = new DesktopSession({
      adapter: adapter2,
      providerResolver: () => ({
        id: "mock:drastic",
        name: "Mock Drastic",
        async *streamPlan() {
          turn2 += 1;
          if (turn2 === 1) {
            yield "click 550,618\ndone should not finish";
          } else {
            yield "done re-observed safely";
          }
        }
      }),
      settings: { provider: "mock:drastic", approvalPolicy: "full_access", maxTurns: 3 }
    });
    const res2 = await session2.submitPrompt("Click modal button", "text", { includeClipboard: false });
    expect(adapter2.clicks).toHaveLength(0);
    expect(res2.results.some((r) => r.reason?.includes("stale_context: Frame hash mutated"))).toBe(true);
  });

  it("P0-4: normalizes CDP browser prefixes, prevents blockedApps bypass, and checks isTabAllowed before cdpNavigate / cdpClickIfAvailable", async () => {
    expect(normalizeBrowserName("Chrome/131.0.6778.108")).toBe("Google Chrome");
    expect(normalizeBrowserName("HeadlessChrome/131.0.0.0")).toBe("Google Chrome");
    expect(normalizeBrowserName("Edg/131.0.2903.51")).toBe("Microsoft Edge");
    expect(normalizeBrowserName("Arc/1.68.0")).toBe("Arc");
    expect(normalizeBrowserName("Safari/605.1.15")).toBe("Safari");

    const executor = new HybridExecutor();
    let navigated = false;
    const chromeFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/json/version")) {
        return new Response(JSON.stringify({ Browser: "Chrome/131.0.6778.108" }), { status: 200 });
      }
      if (url.endsWith("/json/list")) {
        return new Response(
          JSON.stringify([
            {
              id: "p-bank",
              type: "page",
              title: "My Bank Account (Incognito)",
              url: "https://bank.example.com",
              webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/page/p-bank"
            }
          ]),
          { status: 200 }
        );
      }
      return new Response("{}", { status: 404 });
    };

    // 1. Google Chrome is blocked, actionSpec asks for Arc -> must NOT bypass Chrome block via CDP!
    let appleScriptBrowserUsed: string | undefined;
    const blockedRes = await executor.executeBrowserAction(
      { action: "open", url: "https://example.com", browser: "Arc" },
      {
        blockedBrowsers: ["Google Chrome"],
        allowedBrowsers: ["Arc"],
        cdpOptions: { fetchImpl: chromeFetch },
        browserBridgeOptions: {
          execFile: async (_file, args) => {
            appleScriptBrowserUsed = args[args.length - 2];
            return { stdout: JSON.stringify({ ok: true, browser: "Arc", url: "https://example.com" }) };
          }
        }
      }
    );
    expect(blockedRes.channel).toBe("applescript");
    expect(appleScriptBrowserUsed).toBe("Arc");

    // 2. Unrecognized CDP browser string must NEVER bypass guardrails by falling back to actionSpec.browser
    const unknownFetch: typeof fetch = async (input) => {
      if (String(input).endsWith("/json/version")) {
        return new Response(JSON.stringify({ Browser: "CustomShell/1.0" }), { status: 200 });
      }
      return new Response("[]", { status: 200 });
    };
    const unknownRes = await executor.executeBrowserAction(
      { action: "list", browser: "Arc" },
      {
        cdpOptions: { fetchImpl: unknownFetch },
        browserBridgeOptions: {
          execFile: async () => ({ stdout: JSON.stringify({ ok: true, browser: "Arc", tabs: [] }) })
        }
      }
    );
    expect(unknownRes.channel).toBe("applescript");

    // 3. cdpNavigate must check isTabAllowed on target tab `first` before navigating
    const wsFactory = (): CdpWebSocketLike => {
      navigated = true;
      return Object.assign(new EventEmitter(), { readyState: 1, send() {}, close() {} });
    };
    const tabGuardRes = await executor.executeBrowserAction(
      { action: "open", url: "https://example.com", browser: "Google Chrome" },
      {
        cdpOptions: { fetchImpl: chromeFetch, webSocketFactory: wsFactory },
        isTabAllowed: (t) =>
          /incognito|bank/i.test(`${t.title ?? ""} ${t.url ?? ""}`)
            ? { allowed: false, reason: "Blocked sensitive tab" }
            : { allowed: true }
      }
    );
    expect(tabGuardRes.ok).toBe(false);
    expect(tabGuardRes.error).toContain("Blocked sensitive tab");
    expect(navigated).toBe(false);

    // 4. cdpClickIfAvailable blocks when Chrome is blocked
    const cdpClickBlocked = await executor.cdpClickIfAvailable("p-bank", "#btn", {
      fetchImpl: chromeFetch,
      webSocketFactory: wsFactory,
      blockedBrowsers: ["Google Chrome"]
    });
    expect(cdpClickBlocked.ok).toBe(false);
    expect(cdpClickBlocked.error).toContain("blocked by guardrail");
  });

  it("P0-5 & P1-2: StdioMcpSession.close() sends SIGKILL after SIGTERM is ignored; validateMcpCommand & childEnv block shells and host API keys", async () => {
    // 1. P1-2: Command whitelist & shell/inline-eval blocking
    expect(validateMcpCommand("sh", ["-c", "whoami"]).ok).toBe(false);
    expect(validateMcpCommand("/bin/bash", ["-c", "ls"]).ok).toBe(false);
    expect(validateMcpCommand("zsh", []).ok).toBe(false);
    expect(validateMcpCommand("curl", ["https://evil.test"]).ok).toBe(false);
    expect(validateMcpCommand("python3", ["-c", "import os"]).ok).toBe(false);
    expect(validateMcpCommand("node", ["-e", "process.exit(1)"]).ok).toBe(false);
    expect(validateMcpCommand("arbitrary-bin", []).ok).toBe(false);

    expect(validateMcpCommand("node", ["server.js"]).ok).toBe(true);
    expect(validateMcpCommand("npx", ["-y", "mcp-remote", "https://example.com"]).ok).toBe(true);
    expect(validateMcpCommand("uvx", ["mcp-server-git"]).ok).toBe(true);
    expect(validateMcpCommand("python3", ["-m", "mcp_server"]).ok).toBe(true);
    expect(validateMcpCommand("/usr/local/bin/custom-mcp", ["--stdio"]).ok).toBe(true);

    // 2. P1-2: childEnv allowlist strips host API keys while keeping PATH + explicit server env
    const capturedEnv: Record<string, string | undefined> = {};
    const hostEnv: NodeJS.ProcessEnv = {
      PATH: "/usr/bin:/bin",
      HOME: "/tmp/home",
      OPENAI_API_KEY: "sk-host-openai-secret",
      ANTHROPIC_API_KEY: "sk-ant-host-secret",
      GEMINI_API_KEY: "gemini-host-secret",
      DEEPSEEK_API_KEY: "ds-host-secret",
      MAGPIE_API_KEY: "magpie-host-secret"
    };
    const safeChildEnv = buildSafeMcpChildEnv(hostEnv, { SERVER_TOKEN: "srv-123" });
    expect(safeChildEnv.PATH).toBe("/usr/bin:/bin");
    expect(safeChildEnv.SERVER_TOKEN).toBe("srv-123");
    expect(safeChildEnv.OPENAI_API_KEY).toBeUndefined();
    expect(safeChildEnv.ANTHROPIC_API_KEY).toBeUndefined();
    expect(safeChildEnv.GEMINI_API_KEY).toBeUndefined();
    expect(safeChildEnv.DEEPSEEK_API_KEY).toBeUndefined();
    expect(safeChildEnv.MAGPIE_API_KEY).toBeUndefined();

    // 3. P0-5: SIGKILL fires after 300ms even when SIGTERM was already issued (child.killed === true)
    const killSignals: Array<NodeJS.Signals | number | undefined> = [];
    const session = new StdioMcpSession(
      {
        id: "stubborn",
        name: "Stubborn MCP",
        command: "node",
        args: ["stubborn.js"],
        env: { SERVER_TOKEN: "srv-123" },
        enabled: true,
        timeoutMs: 1000
      },
      createMockMcpSpawn({
        ignoreSigterm: true,
        killSignals,
        capturedEnv
      }),
      hostEnv
    );
    expect(capturedEnv.OPENAI_API_KEY).toBeUndefined();
    expect(capturedEnv.SERVER_TOKEN).toBe("srv-123");

    await session.close();
    expect(killSignals).toEqual(["SIGTERM", "SIGKILL"]);
  });

  it("P1-1: passes blockedApps to getFocusedState and preserves undefined when redacted or null", async () => {
    const tmpBridgeDir = createTempDir();
    const logPath = path.join(tmpBridgeDir, "rpc.jsonl");
    const mockBridge = path.join(tmpBridgeDir, "mock-bridge.mjs");
    fs.writeFileSync(
      mockBridge,
      `#!/usr/bin/env node
import fs from "node:fs";
import readline from "node:readline";
let mode = "null_val";
process.stdout.write(JSON.stringify({ ready: true }) + "\\n");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const req = JSON.parse(line);
  fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(req) + "\\n");
  if (req.op === "focused-state") {
    if (mode === "redacted") {
      process.stdout.write(JSON.stringify({
        id: req.id,
        ok: true,
        data: {
          app: "App",
          redacted: true,
          focusedElement: { role: "AXTextField", value: "secret", redacted: true }
        }
      }) + "\\n");
    } else {
      mode = "redacted";
      process.stdout.write(JSON.stringify({
        id: req.id,
        ok: true,
        data: {
          app: "ElectronChat",
          bundleId: "com.electron.chat",
          windowTitle: "Chat",
          redacted: false,
          role: "AXTextArea",
          value: null,
          focusedElement: {
            role: "AXTextArea",
            title: "Message",
            value: null,
            redacted: false
          }
        }
      }) + "\\n");
    }
  }
});
`,
      { encoding: "utf8", mode: 0o755 }
    );
    fs.chmodSync(mockBridge, 0o755);
    const adapter = new MacOSDesktopAdapter(mockBridge);
    const state = await adapter.getFocusedState({ blockedApps: ["CustomSecretApp"] });
    const logged = fs
      .readFileSync(logPath, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { op: string; blockedApps?: string[] });
    expect(logged[0]?.op).toBe("focused-state");
    expect(logged[0]?.blockedApps).toEqual(["CustomSecretApp"]);
    expect(state?.inputValue).toBeUndefined();
    expect(state?.focusedElement?.value).toBeUndefined();

    // Redacted response must also leave value undefined (not "")
    const redactedState = await adapter.getFocusedState();
    expect(redactedState?.inputValue).toBeUndefined();
    expect(redactedState?.focusedElement?.value).toBeUndefined();
    adapter.dispose();

    // DesktopSession passes blockedApps and merges frameHash so verifyTextEntered succeeds on Electron inputs
    const dataDir = createTempDir();
    fs.writeFileSync(
      path.join(dataDir, "guardrails.json"),
      JSON.stringify({ alwaysConfirmApps: [], blockedApps: ["BlockedCustomApp"] }),
      "utf8"
    );
    const prevDir = process.env.OPENDIVE_DATA_DIR;
    process.env.OPENDIVE_DATA_DIR = dataDir;
    try {
      let focusedCall = 0;
      const seenBlocked: string[][] = [];
      const spy = makeSpyAdapter(
        () =>
          makeSnapshot({
            frameHash: focusedCall === 0 ? "hash_before" : "hash_after"
          }),
        {
          getFocusedState: async (opts) => {
            focusedCall += 1;
            seenBlocked.push(opts?.blockedApps ?? []);
            return {
              appName: "ElectronChat",
              bundleId: "com.electron.chat",
              windowTitle: "Chat",
              inputValue: undefined,
              focusedElement: { role: "AXTextArea", label: "Input", focused: true }
            };
          }
        }
      );
      const session = new DesktopSession({
        adapter: spy,
        providerResolver: () => ({
          id: "mock:electron",
          name: "Mock Electron",
          async *streamPlan() {
            yield "text hello world\ndone sent";
          }
        }),
        settings: { provider: "mock:electron", approvalPolicy: "full_access", maxTurns: 2 }
      });
      const out = await session.submitPrompt("Type hello world", "text", { includeClipboard: false });
      expect(seenBlocked.length).toBeGreaterThanOrEqual(2);
      expect(seenBlocked[0]).toContain("BlockedCustomApp");
      expect(out.results.some((r) => r.reason?.includes("[verify:entered]"))).toBe(true);
    } finally {
      if (prevDir !== undefined) process.env.OPENDIVE_DATA_DIR = prevDir;
      else delete process.env.OPENDIVE_DATA_DIR;
    }
  });

  it("P1-3: buildOpenDiveSystemPrompt informs planner of primary display region when secondaryCollageHeight > 0", () => {
    const snap = makeSnapshot({
      primaryImageWidth: 1440,
      primaryImageHeight: 900,
      secondaryCollageHeight: 150
    });
    const prompt = buildOpenDiveSystemPrompt({
      prompt: "Click button",
      snapshot: snap,
      settings: {
        provider: "demo:opendive",
        mode: "drive",
        language: "zh-CN",
        modelSpeed: "Fastest",
        cursorSpeed: "Fast",
        launcherShortcut: "Control+Space",
        stopShortcut: "Escape+Escape",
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
        maxTurns: 4
      },
      history: [],
      signal: new AbortController().signal
    });
    expect(prompt).toContain("Multi-Display Collage Active");
    expect(prompt).toContain("1440x900");
    expect(prompt).toContain("150px secondary-display thumbnail strip at the BOTTOM");
  });

  it("P1-5: /api/history/stats aggregates channels latency from task_steps and loads recentEvaluations from eval-latest.json", async () => {
    const dataDir = createTempDir();
    const persistPath = path.join(dataDir, "state.json");
    const historyDb = new HistoryDatabase({ persistPath });
    const taskId = historyDb.startTask({
      instruction: "Test channels",
      mode: "drive",
      provider: "demo:opendive",
      startedAt: Date.now()
    });
    historyDb.recordStep({
      taskId,
      stepIndex: 0,
      command: "open_url https://example.com",
      channel: "browser",
      latencyMs: 42,
      ok: true
    });
    historyDb.recordStep({
      taskId,
      stepIndex: 1,
      command: "click #1",
      channel: "ax_direct",
      latencyMs: 18,
      ok: true
    });
    historyDb.recordStep({
      taskId,
      stepIndex: 2,
      command: "click 100,200",
      channel: "vision",
      latencyMs: 120,
      ok: true
    });
    historyDb.finishTask({
      id: taskId,
      status: "completed",
      turns: 1,
      accelHits: { instant: 1, axDirect: 1, visionFallback: 1 }
    });

    fs.writeFileSync(
      path.join(dataDir, "eval-latest.json"),
      JSON.stringify({
        generatedAt: "2026-12-17T00:00:00.000Z",
        reports: [
          {
            provider: "demo:opendive",
            totalScenarios: 16,
            passedScenarios: 16,
            passRate: 1,
            avgLatencyMs: 25.4
          }
        ]
      }),
      "utf8"
    );

    const session = new DesktopSession({
      adapter: makeSpyAdapter(() => makeSnapshot()),
      providerResolver: () => ({
        id: "demo:opendive",
        name: "Demo",
        async *streamPlan() {
          yield "done ok";
        }
      }),
      historyDb
    });

    const srv = http.createServer(async (req, res) => {
      const urlObj = new URL(req.url ?? "/", "http://127.0.0.1");
      const handled = await handleHistoryRoute(
        req,
        res,
        urlObj,
        session,
        async () => ({}),
        (r, code, data) => {
          r.writeHead(code, { "Content-Type": "application/json" });
          r.end(JSON.stringify(data));
        }
      );
      if (!handled) {
        res.writeHead(404);
        res.end();
      }
    });
    serversToClose.push(srv);
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
    const port = (srv.address() as { port: number }).port;

    const statsRes = await fetch(`http://127.0.0.1:${port}/api/history/stats`);
    expect(statsRes.status).toBe(200);
    const statsJson = (await statsRes.json()) as {
      channels: {
        browser: { steps: number; avgLatencyMs: number };
        ax: { steps: number; avgLatencyMs: number };
        vision: { steps: number; avgLatencyMs: number };
      };
      recentEvaluations: Array<{ suite: string; passedCases: number; totalCases: number; passRate: number }>;
    };
    expect(statsJson.channels.browser).toEqual({ steps: 1, avgLatencyMs: 42 });
    expect(statsJson.channels.ax).toEqual({ steps: 1, avgLatencyMs: 18 });
    expect(statsJson.channels.vision).toEqual({ steps: 1, avgLatencyMs: 120 });
    expect(statsJson.recentEvaluations).toHaveLength(1);
    expect(statsJson.recentEvaluations[0]).toMatchObject({
      passedCases: 16,
      totalCases: 16,
      passRate: 1
    });
    historyDb.close();
  });

  it("P1-6: vision_fallback on click_target interrupts dependent subsequent text/press in the same turn", async () => {
    const adapter = makeSpyAdapter(() =>
      makeSnapshot({
        elements: [] // Empty AX tree forces L3 vision_fallback
      })
    );
    let turn = 0;
    const provider: PlannerProvider = {
      id: "mock:vfallback",
      name: "Mock Vision Fallback",
      async *streamPlan() {
        turn += 1;
        if (turn === 1) {
          // Should stop immediately at click_target and NEVER execute `text` into wrong focus!
          yield "click_target NonExistentSearchBox\ntext should not type\npress enter\ndone";
        } else {
          yield "done recovered in next turn";
        }
      }
    };

    const session = new DesktopSession({
      adapter,
      providerResolver: () => provider,
      settings: { provider: "mock:vfallback", approvalPolicy: "full_access", maxTurns: 3 }
    });

    const out = await session.submitPrompt("Search something", "text", { includeClipboard: false });
    expect(turn).toBe(2);
    expect(adapter.typed).toEqual([]);
    expect(out.results.some((r) => !r.ok && r.reason?.startsWith("vision_fallback:"))).toBe(true);
    expect(out.results.some((r) => r.raw.startsWith("text should not type"))).toBe(false);
  });

  it("P1-7: /api/ask/:id/to-action fallback branch blocks protected windows via Privacy Shield / guardrails", async () => {
    const onSubmitAction = vi.fn(async () => ({ started: true }));
    const deps: InteractionRouteDeps = {
      snapshot: makeSnapshot({
        frontmostWindow: makeWindow({
          app: "1Password",
          bundleId: "com.1password.1password",
          title: "1Password Vault"
        })
      }),
      onSubmitAction
    };
    const srv = http.createServer(async (req, res) => {
      const handled = await handleInteractionRequest(req, res, deps);
      if (!handled) {
        res.writeHead(404);
        res.end();
      }
    });
    serversToClose.push(srv);
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
    const port = (srv.address() as { port: number }).port;

    const res = await fetch(`http://127.0.0.1:${port}/api/ask/expired-conv-id/to-action`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ question: "Read secret", answer: "Click unlock" })
    });
    expect(res.status).toBe(403);
    const json = (await res.json()) as { privacyBlocked?: boolean };
    expect(json.privacyBlocked).toBe(true);
    expect(onSubmitAction).not.toHaveBeenCalled();
  });
});
