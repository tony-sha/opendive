import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SandboxDesktopAdapter } from "../src/adapters/sandbox.js";
import { HistoryDatabase } from "../src/core/history-db.js";
import { DesktopSession } from "../src/core/session.js";
import { makeSafeTempDirSync } from "../src/core/tmpdir.js";
import { OpenDiveMcpServer, type JsonRpcResponse } from "../src/mcp/server.js";
import { resolveProvider } from "../src/providers/index.js";
import type { PlannerProvider } from "../src/providers/types.js";
import { formatDoctorReport, runDoctor } from "../src/server/cli.js";
import { startOpenDiveServer, type RunningOpenDiveServer } from "../src/server/index.js";

const cleanupCallbacks: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanupCallbacks.length > 0) {
    const fn = cleanupCallbacks.pop()!;
    await fn();
  }
});

function parseToolOutput<T = Record<string, unknown>>(resp: JsonRpcResponse | null): T {
  const result = resp?.result as { content?: Array<{ text?: string }>; isError?: boolean } | undefined;
  expect(result?.content?.[0]?.text).toBeTruthy();
  return JSON.parse(result!.content![0].text!) as T;
}

describe("OpenDive MCP Server (Full Desktop Agent Tools)", () => {
  it("exposes all 20 tools including opendive_list_windows, inspects SoM #N elements with window metadata, and respects Privacy Shield", async () => {
    const tmpDir = makeSafeTempDirSync("opendive-mcp-som-");
    cleanupCallbacks.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const historyDb = new HistoryDatabase({ persistPath: path.join(tmpDir, "state.json") });
    cleanupCallbacks.push(() => historyDb.close());

    const adapter = new SandboxDesktopAdapter();
    const session = new DesktopSession({
      adapter,
      providerResolver: (spec) => resolveProvider(spec),
      historyDb
    });
    const mcp = new OpenDiveMcpServer(session);

    const listResp = await mcp.handleRequest({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const tools = (listResp?.result as { tools: Array<{ name: string }> }).tools;
    const names = tools.map((t) => t.name);
    expect(names).toHaveLength(20);
    for (const expected of [
      "opendive_permissions",
      "opendive_list_windows",
      "opendive_observe",
      "opendive_prompt",
      "opendive_execute_dsl",
      "opendive_annotate",
      "opendive_clear_annotations",
      "opendive_stop",
      "opendive_som_inspect",
      "opendive_ask_screen",
      "opendive_list_macros",
      "opendive_run_macro",
      "opendive_history_query",
      "opendive_browser_tabs"
    ]) {
      expect(names).toContain(expected);
    }

    const somResp = await mcp.handleRequest({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "opendive_som_inspect", arguments: { filter: "Remove", limit: 10 } }
    });
    const somOut = parseToolOutput<{
      ok: boolean;
      windowId?: string;
      frontmostWindow?: { id: string; app: string; bundleId?: string };
      windows: Array<{
        id: string;
        windowId: string;
        pid?: number;
        bundleId?: string;
        bounds?: { x: number; y: number; width: number; height: number };
      }>;
      bounds?: { x: number; y: number; width: number; height: number };
      elementCount: number;
      elements: Array<{ somId: number; label: string; center: { x: number; y: number } }>;
      somSummary: string;
    }>(somResp);
    expect(somOut.ok).toBe(true);
    expect(somOut.windowId).toBe(somOut.frontmostWindow?.id);
    expect(somOut.bounds).toBeDefined();
    expect(somOut.windows[0].windowId).toBe(somOut.windows[0].id);
    expect(somOut.windows[0].bounds).toBeDefined();
    expect(somOut.elementCount).toBeGreaterThanOrEqual(1);
    expect(somOut.elements[0].label).toContain("Remove");
    expect(somOut.somSummary).toContain("[#");

    // Privacy Shield blocks SoM inspection when Bitwarden is focused
    await adapter.openApp("Bitwarden");
    const blockedSom = await mcp.handleRequest({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "opendive_som_inspect", arguments: {} }
    });
    const blockedOut = parseToolOutput<{
      ok: boolean;
      privacyBlocked?: { app: string };
      frontmostWindow?: Record<string, unknown>;
    }>(blockedSom);
    expect(blockedOut.ok).toBe(false);
    expect(blockedOut.privacyBlocked?.app).toContain("Bitwarden");
    expect("bounds" in blockedOut).toBe(false);
    expect((blockedSom?.result as { isError?: boolean }).isError).toBe(true);
  });

  it("answers opendive_ask_screen read-only without clicking or typing", async () => {
    const adapter = new SandboxDesktopAdapter();
    let inputPosted = false;
    const origClick = adapter.click.bind(adapter);
    const origMove = adapter.move.bind(adapter);
    const origType = adapter.typeText.bind(adapter);
    const origPress = adapter.pressKey.bind(adapter);
    adapter.click = async (...args) => {
      inputPosted = true;
      return origClick(...args);
    };
    adapter.move = async (...args) => {
      inputPosted = true;
      return origMove(...args);
    };
    adapter.typeText = async (...args) => {
      inputPosted = true;
      return origType(...args);
    };
    adapter.pressKey = async (...args) => {
      inputPosted = true;
      return origPress(...args);
    };

    const session = new DesktopSession({
      adapter,
      providerResolver: (spec) => resolveProvider(spec)
    });
    const mcp = new OpenDiveMcpServer(session);

    // Offline / demo deterministic answer
    const askDemoResp = await mcp.handleRequest({
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: {
        name: "opendive_ask_screen",
        arguments: { question: "What duplicate button is on screen? Please click it" }
      }
    });
    const demoOut = parseToolOutput<{
      ok: boolean;
      readOnly: boolean;
      answer: string;
    }>(askDemoResp);
    expect(demoOut.ok).toBe(true);
    expect(demoOut.readOnly).toBe(true);
    expect(demoOut.answer).toContain("Q4 Expenses.xlsx");
    expect(inputPosted).toBe(false);

    // Custom vision/LLM provider mocked in guide/read-only mode
    const mockProvider: PlannerProvider = {
      id: "openai:gpt-4o",
      name: "Mock Vision",
      async *streamPlan(req) {
        expect(req.settings.mode).toBe("guide");
        yield "click left 500,500\n"; // Even if model outputs a click, MCP ask_screen must NEVER execute it
        yield "done Two duplicate charges ($64.50 and $45.00) are visible in Q4 Expenses.\n";
      }
    };
    session.updateSettings({ provider: "openai:gpt-4o" });
    const mcpWithModel = new OpenDiveMcpServer(session, {
      providerResolver: () => mockProvider
    });
    const askModelResp = await mcpWithModel.handleRequest({
      jsonrpc: "2.0",
      id: 11,
      method: "tools/call",
      params: {
        name: "opendive_ask_screen",
        arguments: { question: "Summarize the duplicate charges visible" }
      }
    });
    const modelOut = parseToolOutput<{ ok: boolean; readOnly: boolean; answer: string }>(askModelResp);
    expect(modelOut.ok).toBe(true);
    expect(modelOut.readOnly).toBe(true);
    expect(modelOut.answer).toContain("$64.50");
    expect(inputPosted).toBe(false);

    // Empty question returns clear error without crashing
    const emptyAsk = await mcp.handleRequest({
      jsonrpc: "2.0",
      id: 12,
      method: "tools/call",
      params: { name: "opendive_ask_screen", arguments: { question: "   " } }
    });
    expect((emptyAsk?.result as { isError?: boolean }).isError).toBe(true);
  });

  it("lists & runs macros and queries SQLite task history + steps", async () => {
    const tmpDir = makeSafeTempDirSync("opendive-mcp-hist-");
    cleanupCallbacks.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const persistPath = path.join(tmpDir, "state.json");
    const historyDb = new HistoryDatabase({ persistPath });
    cleanupCallbacks.push(() => historyDb.close());

    const session = new DesktopSession({
      adapter: new SandboxDesktopAdapter(),
      providerResolver: (spec) => resolveProvider(spec),
      historyDb
    });
    const macro = session.getStore().saveMacro({
      name: "Quick Scroll Macro",
      triggers: ["quick scroll"],
      commands: ["move 320,240", "scroll -240"],
      description: "Scrolls down in sandbox"
    });

    await session.submitPrompt("scroll down", "mcp");

    const mcp = new OpenDiveMcpServer(session);

    const listMacros = await mcp.handleRequest({
      jsonrpc: "2.0",
      id: 20,
      method: "tools/call",
      params: { name: "opendive_list_macros", arguments: { q: "Quick" } }
    });
    const listOut = parseToolOutput<{ ok: boolean; count: number; macros: Array<{ id: string }> }>(
      listMacros
    );
    expect(listOut.ok).toBe(true);
    expect(listOut.count).toBe(1);
    expect(listOut.macros[0].id).toBe(macro.id);

    const runMacro = await mcp.handleRequest({
      jsonrpc: "2.0",
      id: 21,
      method: "tools/call",
      params: { name: "opendive_run_macro", arguments: { name: "Quick Scroll Macro" } }
    });
    const runOut = parseToolOutput<{
      macro: { id: string };
      okCount: number;
      results: Array<{ ok: boolean }>;
    }>(runMacro);
    expect(runOut.macro.id).toBe(macro.id);
    expect(runOut.okCount).toBe(2);
    expect(runOut.results).toHaveLength(2);

    const missingMacro = await mcp.handleRequest({
      jsonrpc: "2.0",
      id: 22,
      method: "tools/call",
      params: { name: "opendive_run_macro", arguments: { name: "Does Not Exist" } }
    });
    expect((missingMacro?.result as { isError?: boolean }).isError).toBe(true);

    const histResp = await mcp.handleRequest({
      jsonrpc: "2.0",
      id: 23,
      method: "tools/call",
      params: { name: "opendive_history_query", arguments: { q: "scroll", includeSteps: true } }
    });
    const histOut = parseToolOutput<{
      ok: boolean;
      total: number;
      tasks: Array<{ id: string; instruction: string; steps?: Array<{ command: string }> }>;
    }>(histResp);
    expect(histOut.ok).toBe(true);
    expect(histOut.total).toBeGreaterThanOrEqual(1);
    expect(histOut.tasks[0].steps && histOut.tasks[0].steps.length).toBeGreaterThanOrEqual(1);

    const singleResp = await mcp.handleRequest({
      jsonrpc: "2.0",
      id: 24,
      method: "tools/call",
      params: { name: "opendive_history_query", arguments: { taskId: histOut.tasks[0].id } }
    });
    const singleOut = parseToolOutput<{ ok: boolean; task: { id: string }; steps: unknown[] }>(
      singleResp
    );
    expect(singleOut.ok).toBe(true);
    expect(singleOut.task.id).toBe(histOut.tasks[0].id);
    expect(singleOut.steps.length).toBeGreaterThanOrEqual(1);
  });

  it("handles opendive_browser_tabs against /api/browser/* and gracefully when offline or 404", async () => {
    const session = new DesktopSession({
      adapter: new SandboxDesktopAdapter(),
      providerResolver: (spec) => resolveProvider(spec)
    });

    // 1. Offline / unreachable server returns clear error without crashing
    const offlineMcp = new OpenDiveMcpServer(session, {
      mode: "http",
      serverUrl: "http://127.0.0.1:1",
      httpTimeoutMs: 800
    });
    const offlineResp = await offlineMcp.handleRequest({
      jsonrpc: "2.0",
      id: 30,
      method: "tools/call",
      params: { name: "opendive_browser_tabs", arguments: { action: "list" } }
    });
    const offlineOut = parseToolOutput<{ ok: boolean; offline: boolean; error: string }>(offlineResp);
    expect(offlineOut.ok).toBe(false);
    expect(offlineOut.offline).toBe(true);
    expect(offlineOut.error).toContain("unreachable");
    expect((offlineResp?.result as { isError?: boolean }).isError).toBe(true);

    // 2. Live server with /api/browser/* endpoints
    let activeTabId = "tab-1";
    const mockBrowserServer = http.createServer((req, res) => {
      if (req.url?.startsWith("/api/browser/tabs/switch") && req.method === "POST") {
        let body = "";
        req.on("data", (c) => (body += c));
        req.on("end", () => {
          const parsed = JSON.parse(body || "{}") as { tabId?: string };
          activeTabId = parsed.tabId ?? activeTabId;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ switched: true, activeTabId }));
        });
        return;
      }
      if (req.url?.startsWith("/api/browser/tabs") && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            tabs: [
              { id: "tab-1", title: "OpenDive Docs", active: activeTabId === "tab-1" },
              { id: "tab-2", title: "GitHub PRs", active: activeTabId === "tab-2" },
              { id: "tab-3", title: "Secret Vault (Incognito)", url: "https://vault.example", active: false }
            ]
          })
        );
        return;
      }
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Not found" }));
    });
    await new Promise<void>((r) => mockBrowserServer.listen(0, "127.0.0.1", () => r()));
    cleanupCallbacks.push(() => new Promise<void>((r) => mockBrowserServer.close(() => r())));

    const addr = mockBrowserServer.address() as net.AddressInfo;
    const liveMcp = new OpenDiveMcpServer(session, {
      mode: "http",
      serverUrl: `http://127.0.0.1:${addr.port}`
    });

    const listTabs = await liveMcp.handleRequest({
      jsonrpc: "2.0",
      id: 31,
      method: "tools/call",
      params: { name: "opendive_browser_tabs", arguments: { action: "list" } }
    });
    const tabsOut = parseToolOutput<{ ok: boolean; tabs: Array<{ id: string }>; filteredCount?: number }>(listTabs);
    expect(tabsOut.ok).toBe(true);
    expect(tabsOut.tabs).toHaveLength(2);
    expect(tabsOut.tabs.map((t) => t.id)).not.toContain("tab-3");
    expect(tabsOut.filteredCount).toBe(1);

    const blockedHttpSwitch = await liveMcp.handleRequest({
      jsonrpc: "2.0",
      id: 33,
      method: "tools/call",
      params: {
        name: "opendive_browser_tabs",
        arguments: { action: "switch", title: "Secret Vault (Incognito)" }
      }
    });
    expect((blockedHttpSwitch?.result as { isError?: boolean }).isError).toBe(true);
    expect(parseToolOutput<{ ok: boolean; code: string }>(blockedHttpSwitch).code).toBe("PRIVACY_BLOCKED");

    const switchResp = await liveMcp.handleRequest({
      jsonrpc: "2.0",
      id: 32,
      method: "tools/call",
      params: { name: "opendive_browser_tabs", arguments: { action: "switch", tabId: "tab-2" } }
    });
    const switchOut = parseToolOutput<{ ok: boolean; switched: boolean; activeTabId: string }>(
      switchResp
    );
    expect(switchOut.ok).toBe(true);
    expect(switchOut.activeTabId).toBe("tab-2");
  });

  it("proxies tools over live HTTP OpenDive server in http mode", async () => {
    const tmpDir = makeSafeTempDirSync("opendive-mcp-http-");
    cleanupCallbacks.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const srv: RunningOpenDiveServer = await startOpenDiveServer({
      port: 0,
      host: "127.0.0.1",
      platform: "sandbox",
      persistPath: path.join(tmpDir, "state.json"),
      historyDbPath: path.join(tmpDir, "history.sqlite3"),
      enableSettingsSocket: false
    });
    cleanupCallbacks.push(() => srv.close());

    srv.session.getStore().saveMacro({
      name: "HTTP Macro",
      triggers: ["http macro"],
      commands: ["move 100,100"]
    });
    await srv.session.submitPrompt("scroll down", "text");

    const dummyLocal = new DesktopSession({
      adapter: new SandboxDesktopAdapter(),
      providerResolver: (spec) => resolveProvider(spec)
    });
    const mcp = new OpenDiveMcpServer(dummyLocal, {
      mode: "http",
      serverUrl: srv.url,
      httpTimeoutMs: 12_000
    });

    const somResp = await mcp.handleRequest({
      jsonrpc: "2.0",
      id: 40,
      method: "tools/call",
      params: { name: "opendive_som_inspect", arguments: {} }
    });
    expect(parseToolOutput<{ ok: boolean }>(somResp).ok).toBe(true);

    const macrosResp = await mcp.handleRequest({
      jsonrpc: "2.0",
      id: 41,
      method: "tools/call",
      params: { name: "opendive_list_macros", arguments: {} }
    });
    expect(parseToolOutput<{ ok: boolean; count: number }>(macrosResp).count).toBe(1);

    const histResp = await mcp.handleRequest({
      jsonrpc: "2.0",
      id: 42,
      method: "tools/call",
      params: { name: "opendive_history_query", arguments: {} }
    });
    expect(parseToolOutput<{ ok: boolean; total: number }>(histResp).total).toBeGreaterThanOrEqual(1);

    // Background window targeting in --mode http MUST fail clearly with HTTP_BACKGROUND_UNSUPPORTED
    for (const [toolName, toolArgs] of [
      ["opendive_list_windows", {}],
      ["opendive_observe", { windowId: "12345" }],
      ["opendive_som_inspect", { pid: 4321 }],
      ["opendive_click", { windowId: "12345", x: 10, y: 10 }],
      ["opendive_type", { text: "hello", background: true }],
      ["opendive_press_key", { key: "a", pid: 4321 }],
      ["opendive_scroll", { deltaY: -120, windowId: "12345" }]
    ] as const) {
      const bgResp = await mcp.handleRequest({
        jsonrpc: "2.0",
        id: `http-bg-${toolName}`,
        method: "tools/call",
        params: { name: toolName, arguments: toolArgs }
      });
      expect((bgResp?.result as { isError?: boolean }).isError, `${toolName} isError`).toBe(true);
      const bgOut = parseToolOutput<{ ok: boolean; code: string; hint?: string }>(bgResp);
      expect(bgOut.ok).toBe(false);
      expect(bgOut.code).toBe("HTTP_BACKGROUND_UNSUPPORTED");
      expect(bgOut.hint).toBeTruthy();
    }
  }, 15_000);
});

describe("OpenDive Doctor & --fix Self-Healing", () => {
  it("detects & safely fixes 0600 permissions, cleans dead sockets while keeping active sockets, and checks health/Magpie/sqlite", async () => {
    const tmpDataDir = makeSafeTempDirSync("opendive-doc-data-");
    const tmpSockRoot = makeSafeTempDirSync("opendive-doc-sock-");
    cleanupCallbacks.push(() => fs.rmSync(tmpDataDir, { recursive: true, force: true }));
    cleanupCallbacks.push(() => fs.rmSync(tmpSockRoot, { recursive: true, force: true }));

    const stateFile = path.join(tmpDataDir, "state.json");
    const sqliteFile = path.join(tmpDataDir, "history.sqlite3");
    fs.writeFileSync(stateFile, JSON.stringify({ test: true }), { mode: 0o644 });
    fs.writeFileSync(sqliteFile, "sqlite-placeholder", { mode: 0o644 });

    // Create 1 stale dead socket file + 1 active live Unix socket
    const staleDir = path.join(tmpSockRoot, "opendive-stale1");
    fs.mkdirSync(staleDir, { recursive: true });
    const staleSock = path.join(staleDir, "settings.sock");
    fs.writeFileSync(staleSock, "");

    const liveDir = path.join(tmpSockRoot, "opendive-live1");
    fs.mkdirSync(liveDir, { recursive: true });
    const liveSock = path.join(liveDir, "settings.sock");
    const unixServer = net.createServer();
    await new Promise<void>((r) => unixServer.listen(liveSock, () => r()));
    cleanupCallbacks.push(() => new Promise<void>((r) => unixServer.close(() => r())));

    // Start ephemeral OpenDive server + mock Magpie server
    const srv = await startOpenDiveServer({
      port: 0,
      host: "127.0.0.1",
      platform: "sandbox",
      persistPath: path.join(tmpDataDir, "server-state.json"),
      historyDbPath: path.join(tmpDataDir, "server-history.sqlite3"),
      enableSettingsSocket: false
    });
    cleanupCallbacks.push(() => srv.close());

    const mockMagpie = http.createServer((req, res) => {
      if (req.url === "/v1/models") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            data: [{ id: "codex/gpt-5.4", owned_by: "openai" }]
          })
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => mockMagpie.listen(0, "127.0.0.1", () => r()));
    cleanupCallbacks.push(() => new Promise<void>((r) => mockMagpie.close(() => r())));
    const magpiePort = (mockMagpie.address() as net.AddressInfo).port;

    const testEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      MAGPIE_BASE_URL: `http://127.0.0.1:${magpiePort}/v1`
    };

    // Pass 1: Read-only doctor (fix: false) reports warnings without modifying files
    const dryReport = await runDoctor({
      fix: false,
      port: srv.port,
      dataDirs: [tmpDataDir],
      socketScanDirs: [tmpSockRoot],
      homeDir: tmpDataDir,
      env: testEnv
    });
    expect(dryReport.healthOk).toBe(true);
    expect(dryReport.portOccupied).toBe(true);
    expect(dryReport.magpieReachable).toBe(true);
    expect(dryReport.nodeSqliteAvailable).toBe(true);
    expect(dryReport.actions).toHaveLength(0);
    expect(dryReport.checks.some((c) => c.status === "WARN" && c.check.includes("state.json"))).toBe(true);
    expect(dryReport.checks.some((c) => c.status === "WARN" && c.check === "Settings Sockets")).toBe(true);
    expect(fs.existsSync(staleSock)).toBe(true);

    // Pass 2: Doctor with --fix repairs permissions to 0600 and cleans ONLY the stale socket
    const fixReport = await runDoctor({
      fix: true,
      port: srv.port,
      dataDirs: [tmpDataDir],
      socketScanDirs: [tmpSockRoot],
      homeDir: tmpDataDir,
      env: testEnv
    });
    expect(fixReport.actions.filter((a) => a.applied).length).toBeGreaterThanOrEqual(3);
    expect(fs.statSync(stateFile).mode & 0o777).toBe(0o600);
    expect(fs.statSync(sqliteFile).mode & 0o777).toBe(0o600);
    // Data contents preserved intact
    expect(JSON.parse(fs.readFileSync(stateFile, "utf8"))).toEqual({ test: true });
    // Stale socket removed, live socket preserved
    expect(fs.existsSync(staleSock)).toBe(false);
    expect(fs.existsSync(liveSock)).toBe(true);

    const formatted = formatDoctorReport(fixReport);
    expect(formatted).toContain("OpenDive Doctor (--fix)");
    expect(formatted).toContain("Fix Actions:");
    expect(formatted).toContain("node:sqlite");
    expect(formatted).toContain("Magpie Gateway");
  }, 15_000);
});
