import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SandboxDesktopAdapter } from "../src/adapters/sandbox.js";
import { DesktopSession } from "../src/core/session.js";
import {
  createOpenDiveMcpRuntime,
  MCP_TOOLS,
  OpenDiveMcpServer,
  type OpenDiveMcpRuntime
} from "../src/mcp/server.js";
import { resolveProvider } from "../src/providers/index.js";
import registerOpenDiveExtension, {
  OPENDIVE_MUTATING_TOOL_NAMES,
  OPENDIVE_PI_TOOL_NAMES,
  OPENDIVE_STATE_ENTRY_TYPE
} from "../src/pi/extension.js";
import { OpenDivePiRuntime } from "../src/pi/runtime.js";
import type {
  PiCommandDefinition,
  PiExtensionAPI,
  PiFlagDefinition,
  PiSessionContext,
  PiSessionEntry,
  PiSessionShutdownEvent,
  PiSessionStartEvent,
  PiToolDefinition
} from "../src/pi/types.js";
import loadOpenDiveExtension from "../extensions/opendive.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opendive-pi-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  delete process.env.OPENDIVE_PI_READONLY;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

interface MockPiHarness {
  api: PiExtensionAPI;
  tools: Map<string, PiToolDefinition<Record<string, unknown>, Record<string, unknown>>>;
  commands: Map<string, PiCommandDefinition>;
  flags: Map<string, PiFlagDefinition>;
  flagValues: Map<string, boolean | string>;
  entries: PiSessionEntry[];
  notifications: Array<{ message: string; type?: "info" | "warning" | "error" }>;
  getActiveToolsCalls: number;
  setActiveToolsCalls: string[][];
  getFlagCalls: string[];
  setActiveToolsList(names: string[]): void;
  getActiveToolsList(): string[];
  createContext(): PiSessionContext;
  emitSessionStart(reason?: PiSessionStartEvent["reason"]): Promise<void>;
  emitSessionShutdown(reason?: PiSessionShutdownEvent["reason"]): Promise<void>;
}

function createMockPiHarness(initialTools: string[] = ["read", "write", "edit", "bash", "other_ext_tool"]): MockPiHarness {
  const tools = new Map<string, PiToolDefinition<Record<string, unknown>, Record<string, unknown>>>();
  const commands = new Map<string, PiCommandDefinition>();
  const flags = new Map<string, PiFlagDefinition>();
  const flagValues = new Map<string, boolean | string>();
  const entries: PiSessionEntry[] = [];
  const notifications: Array<{ message: string; type?: "info" | "warning" | "error" }> = [];
  const setActiveToolsCalls: string[][] = [];
  const getFlagCalls: string[] = [];
  let getActiveToolsCalls = 0;
  let activeTools = [...initialTools];
  let sessionStartHandler: ((event: PiSessionStartEvent, ctx: PiSessionContext) => Promise<void> | void) | null = null;
  let sessionShutdownHandler: ((event: PiSessionShutdownEvent, ctx: PiSessionContext) => Promise<void> | void) | null = null;

  const createContext = (): PiSessionContext => ({
    hasUI: true,
    cwd: process.cwd(),
    ui: {
      notify(message, type) {
        notifications.push({ message, type });
      }
    },
    sessionManager: {
      getBranch: () => entries
    }
  });

  const api: PiExtensionAPI = {
    on(event, handler) {
      if (event === "session_start") {
        sessionStartHandler = handler as (event: PiSessionStartEvent, ctx: PiSessionContext) => Promise<void> | void;
      } else if (event === "session_shutdown") {
        sessionShutdownHandler = handler as (event: PiSessionShutdownEvent, ctx: PiSessionContext) => Promise<void> | void;
      }
      return () => {};
    },
    registerTool(tool) {
      tools.set(tool.name, tool as unknown as PiToolDefinition<Record<string, unknown>, Record<string, unknown>>);
      if (tool.defaultActive !== false && !activeTools.includes(tool.name)) {
        activeTools.push(tool.name);
      }
    },
    registerCommand(name, options) {
      commands.set(name, options);
    },
    registerFlag(name, options) {
      flags.set(name, options);
      if (!flagValues.has(name) && options.default !== undefined) {
        flagValues.set(name, options.default);
      }
    },
    getFlag(name) {
      getFlagCalls.push(name);
      return flagValues.get(name);
    },
    appendEntry(customType, data) {
      entries.push({
        type: "custom",
        id: `entry-${entries.length + 1}`,
        parentId: entries.length > 0 ? `entry-${entries.length}` : null,
        timestamp: new Date().toISOString(),
        customType,
        data
      });
    },
    getActiveTools() {
      getActiveToolsCalls += 1;
      return [...activeTools];
    },
    setActiveTools(toolNames) {
      setActiveToolsCalls.push([...toolNames]);
      activeTools = [...toolNames];
    }
  };

  return {
    api,
    tools,
    commands,
    flags,
    flagValues,
    entries,
    notifications,
    get getActiveToolsCalls() {
      return getActiveToolsCalls;
    },
    setActiveToolsCalls,
    getFlagCalls,
    setActiveToolsList(names) {
      activeTools = [...names];
    },
    getActiveToolsList() {
      return [...activeTools];
    },
    createContext,
    async emitSessionStart(reason = "startup") {
      if (sessionStartHandler) {
        await sessionStartHandler({ type: "session_start", reason }, createContext());
      }
    },
    async emitSessionShutdown(reason = "quit") {
      if (sessionShutdownHandler) {
        await sessionShutdownHandler({ type: "session_shutdown", reason }, createContext());
      }
    }
  };
}

describe("OpenDive MCP runtime incremental APIs", () => {
  it("createOpenDiveMcpRuntime does not hijack console.log or bind stdin, and dispose() is idempotent", async () => {
    const originalLog = console.log;
    const beforeDataListeners = process.stdin.listenerCount("data");
    const beforeEndListeners = process.stdin.listenerCount("end");
    const beforeCloseListeners = process.stdin.listenerCount("close");

    const runtime = createOpenDiveMcpRuntime({
      platform: "sandbox",
      dataDir: makeTempDir()
    });

    expect(console.log).toBe(originalLog);
    expect(process.stdin.listenerCount("data")).toBe(beforeDataListeners);
    expect(process.stdin.listenerCount("end")).toBe(beforeEndListeners);
    expect(process.stdin.listenerCount("close")).toBe(beforeCloseListeners);

    const order: string[] = [];
    const origClose = runtime.mcp.close.bind(runtime.mcp);
    const origAdapterDispose = runtime.adapter.dispose?.bind(runtime.adapter);
    const origDbClose = runtime.historyDb.close.bind(runtime.historyDb);

    vi.spyOn(runtime.mcp, "close").mockImplementation(async () => {
      order.push("mcp.close");
      await origClose();
    });
    runtime.adapter.dispose = vi.fn(async () => {
      order.push("adapter.dispose");
      await origAdapterDispose?.();
    });
    vi.spyOn(runtime.historyDb, "close").mockImplementation(() => {
      order.push("historyDb.close");
      origDbClose();
    });

    await Promise.all([runtime.dispose(), runtime.dispose()]);
    await runtime.dispose();

    expect(order).toEqual(["mcp.close", "adapter.dispose", "historyDb.close"]);
  });

  it("setReadOnly/isReadOnly dynamically affect tools/list, executeToolCall, and opendive_permissions", async () => {
    const session = new DesktopSession({
      adapter: new SandboxDesktopAdapter(),
      providerResolver: (spec) => resolveProvider(spec)
    });
    const mcp = new OpenDiveMcpServer(session, { platform: "sandbox", readOnly: false });

    expect(mcp.isReadOnly()).toBe(false);
    const rwList = await mcp.handleRequest({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const rwTools = (rwList?.result as { tools: Array<{ name: string }> }).tools.map((t) => t.name);
    expect(rwTools).toContain("opendive_click");
    expect(rwTools).toContain("opendive_browser_tabs");
    expect(rwTools).toContain("opendive_stop");

    mcp.setReadOnly(true);
    expect(mcp.isReadOnly()).toBe(true);

    const roList = await mcp.handleRequest({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    const roTools = (roList?.result as { tools: Array<{ name: string }> }).tools.map((t) => t.name);
    expect(roTools).not.toContain("opendive_click");
    expect(roTools).toContain("opendive_browser_tabs");
    expect(roTools).toContain("opendive_stop");

    const blockedClick = await mcp.handleRequest({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "opendive_click", arguments: { x: 10, y: 10 } }
    });
    expect((blockedClick?.result as { isError?: boolean }).isError).toBe(true);
    const blockedClickPayload = JSON.parse(
      (blockedClick?.result as { content: Array<{ text: string }> }).content[0].text
    ) as { ok: boolean; code: string };
    expect(blockedClickPayload.ok).toBe(false);
    expect(blockedClickPayload.code).toBe("READ_ONLY_MODE");

    const blockedSwitch = await mcp.handleRequest({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "opendive_browser_tabs", arguments: { action: "switch", tabId: "tab-1" } }
    });
    expect((blockedSwitch?.result as { isError?: boolean }).isError).toBe(true);
    const blockedSwitchPayload = JSON.parse(
      (blockedSwitch?.result as { content: Array<{ text: string }> }).content[0].text
    ) as { ok: boolean; code: string };
    expect(blockedSwitchPayload.code).toBe("READ_ONLY_MODE");

    const perms = await mcp.handleRequest({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "opendive_permissions", arguments: {} }
    });
    const permsPayload = JSON.parse(
      (perms?.result as { content: Array<{ text: string }> }).content[0].text
    ) as { security: { readOnly: boolean } };
    expect(permsPayload.security.readOnly).toBe(true);

    mcp.setReadOnly(false);
    expect(mcp.isReadOnly()).toBe(false);
    const restoredList = await mcp.handleRequest({ jsonrpc: "2.0", id: 6, method: "tools/list" });
    const restoredTools = (restoredList?.result as { tools: Array<{ name: string }> }).tools.map((t) => t.name);
    expect(restoredTools).toContain("opendive_click");
  });

  it("handleRequest bridges external AbortSignal for pre-aborted, queued, active, and bypass calls", async () => {
    const adapter = new SandboxDesktopAdapter();
    const session = new DesktopSession({
      adapter,
      providerResolver: (spec) => resolveProvider(spec)
    });
    const mcp = new OpenDiveMcpServer(session, { platform: "sandbox" });

    // 1. Pre-aborted call should fail immediately without running listWindows
    const listSpy = vi.spyOn(session, "listWindows");
    const preAbort = new AbortController();
    preAbort.abort(new Error("Already cancelled"));
    const preResp = await mcp.handleRequest(
      { jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "opendive_list_windows", arguments: {} } },
      { signal: preAbort.signal }
    );
    expect(listSpy).not.toHaveBeenCalled();
    expect((preResp?.result as { isError?: boolean }).isError).toBe(true);
    const prePayload = JSON.parse(
      (preResp?.result as { content: Array<{ text: string }> }).content[0].text
    ) as { code: string; error: string };
    expect(prePayload.code).toBe("ABORTED");
    expect(prePayload.error).toContain("Already cancelled");

    // 2. Queued call aborted while waiting behind a slow call
    let releaseFirst!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      listSpy.mockImplementationOnce(async () => {
        resolve();
        await new Promise<void>((done) => {
          releaseFirst = done;
        });
        return [];
      });
    });

    const firstPromise = mcp.handleRequest({
      jsonrpc: "2.0",
      id: 11,
      method: "tools/call",
      params: { name: "opendive_list_windows", arguments: {} }
    });
    await firstStarted;

    const queuedAbort = new AbortController();
    const removeSpy = vi.spyOn(queuedAbort.signal, "removeEventListener");
    const queuedPromise = mcp.handleRequest(
      { jsonrpc: "2.0", id: 12, method: "tools/call", params: { name: "opendive_list_windows", arguments: {} } },
      { signal: queuedAbort.signal }
    );

    queuedAbort.abort(new Error("Queued abort"));
    const queuedResp = await queuedPromise;
    expect((queuedResp?.result as { isError?: boolean }).isError).toBe(true);
    expect(
      JSON.parse((queuedResp?.result as { content: Array<{ text: string }> }).content[0].text).code
    ).toBe("ABORTED");
    expect(removeSpy).toHaveBeenCalled();

    // 3. Bypass tool listener cleanup
    const bypassAbort = new AbortController();
    const bypassRemoveSpy = vi.spyOn(bypassAbort.signal, "removeEventListener");
    const permResp = await mcp.handleRequest(
      { jsonrpc: "2.0", id: 13, method: "tools/call", params: { name: "opendive_permissions", arguments: {} } },
      { signal: bypassAbort.signal }
    );
    expect(permResp?.error).toBeUndefined();
    expect(bypassRemoveSpy).toHaveBeenCalled();

    releaseFirst();
    await firstPromise;

    // 4. Active call observes aborted signal
    let observedAborted = false;
    const observeSpy = vi.spyOn(session, "observe").mockImplementationOnce(async (opts) => {
      await new Promise<void>((resolve) => {
        opts?.signal?.addEventListener("abort", () => {
          observedAborted = true;
          resolve();
        }, { once: true });
      });
      throw new Error("Cancelled in flight");
    });
    const activeAbort = new AbortController();
    const activePromise = mcp.handleRequest(
      { jsonrpc: "2.0", id: 14, method: "tools/call", params: { name: "opendive_observe", arguments: {} } },
      { signal: activeAbort.signal }
    );
    await new Promise((r) => setTimeout(r, 10));
    activeAbort.abort(new Error("In-flight cancel"));
    const activeResp = await activePromise;
    expect(observedAborted).toBe(true);
    expect(observeSpy).toHaveBeenCalled();
    expect((activeResp?.result as { isError?: boolean }).isError).toBe(true);
    expect(
      JSON.parse((activeResp?.result as { content: Array<{ text: string }> }).content[0].text).code
    ).toBe("ABORTED");
  });
});

describe("OpenDivePiRuntime", () => {
  it("lazily initializes, maps text+image and isError+details, forwards AbortSignal, and disposes idempotently", async () => {
    let factoryCalls = 0;
    let disposeCalls = 0;
    let receivedSignal: AbortSignal | undefined;

    const fakeMcp = {
      setReadOnly: vi.fn(),
      isReadOnly: vi.fn(() => false),
      handleRequest: vi.fn(async (req, options?: { signal?: AbortSignal }) => {
        receivedSignal = options?.signal;
        if (req.params?.name === "opendive_observe") {
          return {
            jsonrpc: "2.0" as const,
            id: req.id ?? null,
            result: {
              content: [
                { type: "text", text: JSON.stringify({ ok: true, imageAttached: true }) },
                { type: "image", data: "ZmFrZQ==", mimeType: "image/png" }
              ]
            }
          };
        }
        return {
          jsonrpc: "2.0" as const,
          id: req.id ?? null,
          result: {
            content: [{ type: "text", text: JSON.stringify({ ok: false, code: "PRIVACY_BLOCKED", error: "blocked" }) }],
            isError: true
          }
        };
      })
    };

    const runtime = new OpenDivePiRuntime(
      { platform: "sandbox", readOnly: false, allowTerminal: true },
      (opts) => {
        factoryCalls += 1;
        expect(opts.mode).toBe("session");
        expect(opts.platform).toBe("sandbox");
        expect(opts.allowTerminal).toBe(true);
        expect(opts.headlessConfirmation).toBe("fail_closed");
        return {
          mcp: fakeMcp as unknown as OpenDiveMcpServer,
          session: {} as DesktopSession,
          adapter: new SandboxDesktopAdapter(),
          store: {} as OpenDiveMcpRuntime["store"],
          historyDb: {} as OpenDiveMcpRuntime["historyDb"],
          dispose: async () => {
            disposeCalls += 1;
          }
        };
      }
    );

    expect(factoryCalls).toBe(0);
    expect(runtime.getConfig().initialized).toBe(false);

    // Calling dispose before init is a no-op and never calls factory
    await runtime.dispose();
    expect(factoryCalls).toBe(0);
    expect(disposeCalls).toBe(0);

    // Pre-aborted call returns ABORTED without initializing runtime
    const preAbort = new AbortController();
    preAbort.abort(new Error("stop early"));
    const abortedRes = await runtime.callTool("opendive_observe", {}, preAbort.signal);
    expect(factoryCalls).toBe(0);
    expect(abortedRes.isError).toBe(true);
    expect(abortedRes.details.code).toBe("ABORTED");

    const ctrl = new AbortController();
    const obsRes = await runtime.callTool("opendive_observe", { includeImage: true }, ctrl.signal);
    expect(factoryCalls).toBe(1);
    expect(receivedSignal).toBe(ctrl.signal);
    expect(obsRes.isError).toBe(false);
    expect(obsRes.details).toEqual({ ok: true, imageAttached: true });
    expect(obsRes.content).toHaveLength(2);
    expect(obsRes.content[1]).toEqual({ type: "image", data: "ZmFrZQ==", mimeType: "image/png" });

    const errRes = await runtime.callTool("opendive_click", { x: 1, y: 1 });
    expect(errRes.isError).toBe(true);
    expect(errRes.details).toEqual({ ok: false, code: "PRIVACY_BLOCKED", error: "blocked" });

    await Promise.all([runtime.dispose(), runtime.dispose()]);
    await runtime.dispose();
    expect(disposeCalls).toBe(1);
    expect(runtime.getConfig().initialized).toBe(false);
  });
});

describe("OpenDive Pi extension registration and lifecycle", () => {
  it("registers 12 curated tools, 3 flags, 4 commands with zero factory side effects", () => {
    const harness = createMockPiHarness();
    registerOpenDiveExtension(harness.api);

    // Zero factory side effects
    expect(harness.getFlagCalls).toHaveLength(0);
    expect(harness.setActiveToolsCalls).toHaveLength(0);

    // 3 flags
    expect([...harness.flags.keys()].sort()).toEqual([
      "opendive-allow-terminal",
      "opendive-platform",
      "opendive-readonly"
    ]);
    expect(harness.flags.get("opendive-readonly")?.default).toBe(false);
    expect(harness.flags.get("opendive-allow-terminal")?.default).toBe(false);
    expect(harness.flags.get("opendive-platform")?.default).toBe("auto");

    // 4 commands
    expect([...harness.commands.keys()].sort()).toEqual([
      "opendive",
      "opendive-readonly",
      "opendive-stop",
      "opendive-windows"
    ]);

    // Exact 12 tools reused verbatim from MCP_TOOLS
    expect(OPENDIVE_PI_TOOL_NAMES).toHaveLength(12);
    expect([...harness.tools.keys()]).toEqual([...OPENDIVE_PI_TOOL_NAMES]);

    // Exact 6 pure mutating tools (browser_tabs and stop MUST remain active)
    expect([...OPENDIVE_MUTATING_TOOL_NAMES].sort()).toEqual([
      "opendive_click",
      "opendive_open_app",
      "opendive_open_url",
      "opendive_press_key",
      "opendive_scroll",
      "opendive_type"
    ]);
    expect(OPENDIVE_MUTATING_TOOL_NAMES.has("opendive_browser_tabs")).toBe(false);
    expect(OPENDIVE_MUTATING_TOOL_NAMES.has("opendive_stop")).toBe(false);

    const mcpMap = new Map(MCP_TOOLS.map((t) => [t.name, t]));
    const guidelineBullets: string[] = [];
    for (const name of OPENDIVE_PI_TOOL_NAMES) {
      const registered = harness.tools.get(name)!;
      expect(registered.parameters).toBe(mcpMap.get(name)!.inputSchema);
      expect(registered.promptSnippet).toBeDefined();
      expect(registered.promptSnippet!.length).toBeLessThanOrEqual(90);
      if (registered.promptGuidelines) {
        guidelineBullets.push(...registered.promptGuidelines);
      }
    }
    expect(guidelineBullets.length).toBeGreaterThanOrEqual(3);
    for (const bullet of guidelineBullets) {
      expect(bullet).toMatch(/opendive_[a-z_]+/);
    }
  });

  it("applies incremental setActiveTools, preserves built-ins, and persists /opendive-readonly across reload", async () => {
    const harness = createMockPiHarness(["read", "write", "edit", "bash", "other_ext_tool"]);
    registerOpenDiveExtension(harness.api);
    harness.flagValues.set("opendive-platform", "sandbox");

    await harness.emitSessionStart("startup");
    expect(harness.getActiveToolsList()).toEqual(
      expect.arrayContaining([
        "read",
        "write",
        "edit",
        "bash",
        "other_ext_tool",
        ...OPENDIVE_PI_TOOL_NAMES
      ])
    );

    // Enable read-only via slash command
    await harness.commands.get("opendive-readonly")!.handler("on", harness.createContext());
    expect(harness.entries).toHaveLength(1);
    expect(harness.entries[0].customType).toBe(OPENDIVE_STATE_ENTRY_TYPE);
    expect(harness.entries[0].data).toEqual({ readOnly: true });

    const afterReadOnly = harness.getActiveToolsList();
    expect(afterReadOnly).toEqual(
      expect.arrayContaining([
        "read",
        "write",
        "edit",
        "bash",
        "other_ext_tool",
        "opendive_permissions",
        "opendive_list_windows",
        "opendive_observe",
        "opendive_som_inspect",
        "opendive_browser_tabs",
        "opendive_stop"
      ])
    );
    for (const mutating of OPENDIVE_MUTATING_TOOL_NAMES) {
      expect(afterReadOnly).not.toContain(mutating);
    }

    // Simulate Pi /reload resetting defaultActive: true tools back on
    harness.setActiveToolsList(["read", "write", "edit", "bash", "other_ext_tool", ...OPENDIVE_PI_TOOL_NAMES]);
    await harness.emitSessionStart("reload");
    const afterReload = harness.getActiveToolsList();
    expect(afterReload).toEqual(
      expect.arrayContaining(["read", "write", "edit", "bash", "other_ext_tool", "opendive_browser_tabs", "opendive_stop"])
    );
    for (const mutating of OPENDIVE_MUTATING_TOOL_NAMES) {
      expect(afterReload).not.toContain(mutating);
    }

    // Disable read-only via slash command (overrides flag and env)
    harness.flagValues.set("opendive-readonly", true);
    process.env.OPENDIVE_PI_READONLY = "1";
    await harness.commands.get("opendive-readonly")!.handler("off", harness.createContext());
    await harness.emitSessionStart("reload");
    const afterOff = harness.getActiveToolsList();
    for (const name of OPENDIVE_PI_TOOL_NAMES) {
      expect(afterOff).toContain(name);
    }
    expect(afterOff).toEqual(expect.arrayContaining(["read", "write", "edit", "bash", "other_ext_tool"]));
  });

  it("honors OPENDIVE_PI_READONLY=1 when flag is default false and no branch override exists", async () => {
    process.env.OPENDIVE_PI_READONLY = "1";
    const harness = createMockPiHarness(["read", "write", "edit", "bash"]);
    registerOpenDiveExtension(harness.api);
    harness.flagValues.set("opendive-platform", "sandbox");

    await harness.emitSessionStart("startup");
    const active = harness.getActiveToolsList();
    expect(active).toEqual(expect.arrayContaining(["read", "write", "edit", "bash", "opendive_browser_tabs", "opendive_stop"]));
    for (const mutating of OPENDIVE_MUTATING_TOOL_NAMES) {
      expect(active).not.toContain(mutating);
    }
  });

  it("executes tools, slash commands, and idempotent session_shutdown cleanly in sandbox mode", async () => {
    const harness = createMockPiHarness(["read", "write", "edit", "bash"]);
    registerOpenDiveExtension(harness.api);
    harness.flagValues.set("opendive-platform", "sandbox");
    await harness.emitSessionStart("startup");

    // Idle /opendive-stop does not crash
    await harness.commands.get("opendive-stop")!.handler("", harness.createContext());
    expect(harness.notifications.at(-1)?.message).toContain("idle");

    // /opendive lazy-initializes and prints permissions status
    await harness.commands.get("opendive")!.handler("", harness.createContext());
    expect(harness.notifications.at(-1)?.message).toContain("sandbox");
    expect(harness.notifications.at(-1)?.message).toContain("Active tools: 12/12");

    // /opendive-windows returns redacted window list
    await harness.commands.get("opendive-windows")!.handler("", harness.createContext());
    expect(harness.notifications.at(-1)?.message).toContain("OpenDive windows");

    // Tool call returns structured details and propagates isError: true
    await harness.commands.get("opendive-readonly")!.handler("on", harness.createContext());
    const clickTool = harness.tools.get("opendive_click")!;
    const clickRes = await clickTool.execute("call-1", { x: 10, y: 20 }, undefined, undefined, harness.createContext());
    expect(clickRes.isError).toBe(true);
    expect(clickRes.details.code).toBe("READ_ONLY_MODE");

    // session_shutdown is idempotent
    await harness.emitSessionShutdown("quit");
    await harness.emitSessionShutdown("quit");

    // Active /opendive-stop works and disposes cleanly
    await harness.tools.get("opendive_list_windows")!.execute("call-2", {}, undefined, undefined, harness.createContext());
    await harness.commands.get("opendive-stop")!.handler("", harness.createContext());
    expect(harness.notifications.at(-1)?.message).toContain("stopped");
  });

  it("extensions/opendive.ts forwards cleanly to the extension factory", async () => {
    const harness = createMockPiHarness();
    await loadOpenDiveExtension(harness.api);
    expect([...harness.tools.keys()]).toEqual([...OPENDIVE_PI_TOOL_NAMES]);
    expect(harness.flags.size).toBe(3);
    expect(harness.commands.size).toBe(4);
  });

  it("skills/opendive-macos/SKILL.md complies with Agent Skills frontmatter rules", () => {
    const skillPath = path.resolve(process.cwd(), "skills/opendive-macos/SKILL.md");
    const raw = fs.readFileSync(skillPath, "utf8");
    const match = /^---\n([\s\S]*?)\n---/.exec(raw);
    expect(match).not.toBeNull();
    const frontmatter = match![1];
    expect(frontmatter).toMatch(/^name:\s*opendive-macos$/m);
    expect(frontmatter).toMatch(/^license:\s*MIT$/m);
    const descMatch = /^description:\s*(.+)$/m.exec(frontmatter);
    expect(descMatch).not.toBeNull();
    expect(descMatch![1].trim().length).toBeGreaterThan(20);
    expect(descMatch![1].trim().length).toBeLessThanOrEqual(1024);
  });
});
