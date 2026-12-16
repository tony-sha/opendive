import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import {
  cdpClickSelector,
  cdpNavigate,
  cdpTypeSelector,
  extractPageInteractiveElements,
  listCdpPages,
  probeCdpStatus,
  resolveCdpPort,
  type CdpWebSocketLike
} from "../src/adapters/cdp-bridge.js";
import {
  deleteCustomPlaybook,
  formatPlaybookForPrompt,
  listPlaybooks,
  matchAppPlaybook,
  resolvePlaybooksPath,
  upsertCustomPlaybook
} from "../src/core/app-playbooks.js";
import {
  verifyMessageSent,
  verifyNavigationChanged,
  verifyTextEntered
} from "../src/core/post-action-verify.js";
import { makeSafeTempDirSync } from "../src/core/tmpdir.js";
import {
  listSanitizedMcpClientConfigs,
  McpClientManager,
  resolveMcpClientsPath,
  upsertMcpClientConfig,
  type McpSpawnFn
} from "../src/mcp/client.js";
import { handleV03RoutesRequest, type V03RoutesDeps } from "../src/server/v03-routes.js";

const tempDirs: string[] = [];
const serversToClose: http.Server[] = [];

function createTempDataDir(): string {
  const dir = makeSafeTempDirSync("opendive-v03-t3-");
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (serversToClose.length > 0) {
    const s = serversToClose.pop()!;
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createMockStdioSpawn(options: {
  tools?: Array<{ name: string; description?: string; inputSchema?: Record<string, unknown> }>;
  onCall?: (name: string, args: Record<string, unknown>) => unknown;
  hangOnMethod?: string;
  crashImmediately?: boolean;
  useContentLength?: boolean;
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
    child.kill = () => {
      child.killed = true;
      stdout.end();
      stderr.end();
      queueMicrotask(() => {
        child.emit("exit", 0, null);
        child.emit("close", 0, null);
      });
      return true;
    };

    if (options.crashImmediately) {
      queueMicrotask(() => {
        stderr.write("fatal startup failure");
        child.emit("close", 1, null);
      });
      return child;
    }

    const sendResponse = (payload: unknown) => {
      const json = JSON.stringify(payload);
      if (options.useContentLength) {
        stdout.write(`Content-Length: ${Buffer.byteLength(json, "utf8")}\r\n\r\n${json}`);
      } else {
        stdout.write(json + "\n");
      }
    };

    let buf = "";
    stdin.on("data", (chunk: Buffer | string) => {
      buf += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
      let idx: number;
      while ((idx = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line) as {
          id?: number;
          method: string;
          params?: Record<string, unknown>;
        };
        if (options.hangOnMethod && msg.method === options.hangOnMethod) {
          continue;
        }
        if (msg.id == null) {
          continue;
        }
        if (msg.method === "initialize") {
          sendResponse({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              protocolVersion: "2024-11-05",
              serverInfo: { name: "mock-ext-mcp", version: "1.0.0" },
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
          const params = msg.params ?? {};
          const toolName = String(params.name ?? "");
          const toolArgs = (params.arguments ?? {}) as Record<string, unknown>;
          const content = options.onCall
            ? options.onCall(toolName, toolArgs)
            : [{ type: "text", text: `called:${toolName}` }];
          sendResponse({
            jsonrpc: "2.0",
            id: msg.id,
            result: { content, isError: false }
          });
        }
      }
    });

    stdin.on("finish", () => {
      queueMicrotask(() => {
        if (!child.killed) {
          child.emit("exit", 0, null);
          child.emit("close", 0, null);
        }
      });
    });

    return child;
  }) as McpSpawnFn;
}

function createMockCdpWebSocket(
  handler: (req: { id: number; method: string; params?: Record<string, unknown> }) => {
    result?: Record<string, unknown>;
    error?: { code: number; message: string };
  }
): { factory: (wsUrl: string) => CdpWebSocketLike; calls: Array<{ method: string; params?: Record<string, unknown> }> } {
  const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
  const factory = (_wsUrl: string): CdpWebSocketLike => {
    const ee = new EventEmitter();
    const ws = Object.assign(ee, {
      readyState: 0,
      send(data: string) {
        const msg = JSON.parse(data) as { id: number; method: string; params?: Record<string, unknown> };
        calls.push({ method: msg.method, params: msg.params });
        const reply = handler(msg);
        queueMicrotask(() => {
          ee.emit(
            "message",
            JSON.stringify({
              id: msg.id,
              ...(reply.error ? { error: reply.error } : { result: reply.result ?? {} })
            })
          );
        });
      },
      close() {
        ws.readyState = 3;
      }
    });
    queueMicrotask(() => {
      ws.readyState = 1;
      ee.emit("open");
    });
    return ws;
  };
  return { factory, calls };
}

describe("Track 3.1: App Playbooks (Builtin Match, Prompt Formatting & 0600 Persistence)", () => {
  it("matches built-in messaging, browser, editor/terminal, and Finder playbooks by appName or bundleId", () => {
    const lark = matchAppPlaybook("Lark", null, { playbooksPath: null });
    expect(lark?.id).toBe("lark");
    expect(lark?.shortcuts.some((s) => s.keys === "Cmd+K")).toBe(true);
    expect(lark?.shortcuts.some((s) => s.keys === "Enter" && s.requiresConfirm === true)).toBe(true);

    const wechat = matchAppPlaybook(null, "com.tencent.xinWeChat", { playbooksPath: null });
    expect(wechat?.id).toBe("wechat");

    const chrome = matchAppPlaybook("Chrome", null, { playbooksPath: null });
    expect(chrome?.id).toBe("chrome");
    expect(chrome?.shortcuts.map((s) => s.keys)).toEqual(
      expect.arrayContaining(["Cmd+L", "Cmd+T", "Cmd+W", "Cmd+R", "Cmd+F"])
    );

    const arc = matchAppPlaybook("Arc", "company.thebrowser.Browser", { playbooksPath: null });
    expect(arc?.id).toBe("arc");

    const vscode = matchAppPlaybook("VS Code", null, { playbooksPath: null });
    expect(vscode?.shortcuts.map((s) => s.keys)).toEqual(
      expect.arrayContaining(["Cmd+P", "Cmd+Shift+P"])
    );

    const finder = matchAppPlaybook("Finder", "com.apple.finder", { playbooksPath: null });
    expect(finder?.shortcuts.map((s) => s.keys)).toEqual(
      expect.arrayContaining(["Cmd+Shift+G", "Cmd+N"])
    );

    const zhPrompt = formatPlaybookForPrompt(lark, "zh-CN");
    expect(zhPrompt).toContain("Cmd+K");
    expect(zhPrompt).toContain("[需确认]");
    expect(zhPrompt).toContain("发送校验");

    const enPrompt = formatPlaybookForPrompt(lark, "en-US");
    expect(enPrompt).toContain("[CONFIRM]");
    expect(enPrompt).toContain("Post-send check");
  });

  it("loads and persists custom overrides to OPENDIVE_DATA_DIR/playbooks.json with 0600 permissions", () => {
    const dataDir = createTempDataDir();
    const env = { ...process.env, OPENDIVE_DATA_DIR: dataDir };

    const resolved = resolvePlaybooksPath({ env });
    expect(resolved).toBe(path.join(dataDir, "playbooks.json"));

    const saved = upsertCustomPlaybook(
      {
        id: "chrome",
        name: "Google Chrome Custom",
        category: "browser",
        appNames: ["Google Chrome", "Chrome"],
        bundleIds: ["com.google.Chrome"],
        shortcuts: [{ keys: "Cmd+Shift+T", action: "Reopen closed tab", actionZh: "重新打开关闭的标签页" }],
        workflows: ["Always reuse existing pinned tabs first."]
      },
      { env }
    );

    expect(saved.path).toBe(resolved);
    const stat = fs.statSync(resolved!);
    expect(stat.mode & 0o777).toBe(0o600);

    const matched = matchAppPlaybook("Chrome", null, { env });
    expect(matched?.source).toBe("custom");
    expect(matched?.name).toBe("Google Chrome Custom");
    expect(matched?.shortcuts[0]?.keys).toBe("Cmd+Shift+T");

    const deleted = deleteCustomPlaybook("chrome", { env });
    expect(deleted.deleted).toBe(true);
    const fallbackBuiltin = matchAppPlaybook("Chrome", null, { env });
    expect(fallbackBuiltin?.source).toBe("builtin");
    expect(listPlaybooks({ env }).length).toBeGreaterThanOrEqual(14);
  });
});

describe("Track 3.2: Post-Action Lightweight Verification", () => {
  it("verifies text entered, detects already-present text to prevent duplicate pasting, and catches missing input", () => {
    const emptyBefore = { inputValue: "", frameHash: "h1" };
    const filledAfter = { inputValue: "hello team", frameHash: "h2" };
    const okRes = verifyTextEntered(emptyBefore, filledAfter, "hello team");
    expect(okRes.verified).toBe(true);
    expect(okRes.status).toBe("entered");
    expect(okRes.confidence).toBeGreaterThan(0.9);

    const alreadyRes = verifyTextEntered(
      { inputValue: "hello team", frameHash: "h1" },
      { inputValue: "hello team", frameHash: "h1" },
      "hello team"
    );
    expect(alreadyRes.verified).toBe(true);
    expect(alreadyRes.status).toBe("already_present");
    expect(alreadyRes.shouldAvoidRetyping).toBe(true);
    expect(alreadyRes.advice.toLowerCase()).toContain("not");

    const failRes = verifyTextEntered(
      { inputValue: "", frameHash: "h1" },
      { inputValue: "", frameHash: "h1" },
      "hello team"
    );
    expect(failRes.verified).toBe(false);
    expect(failRes.status).toBe("not_entered");
    expect(failRes.shouldAvoidRetyping).toBe(false);
  });

  it("verifies message sent when composer clears, and warns against retyping when composer still holds unsent text", () => {
    const sentRes = verifyMessageSent(
      {
        inputValue: "Deploy passed",
        chatAreaText: "Previous message",
        frameHash: "a1"
      },
      {
        inputValue: "",
        chatAreaText: "Previous message\nDeploy passed",
        frameHash: "a2"
      },
      "Deploy passed"
    );
    expect(sentRes.verified).toBe(true);
    expect(sentRes.status).toBe("sent");
    expect(sentRes.confidence).toBeGreaterThan(0.95);
    expect(sentRes.shouldAvoidRetyping).toBe(true);

    const notSentRes = verifyMessageSent(
      {
        inputValue: "Deploy passed",
        chatAreaText: "Previous message",
        frameHash: "a1"
      },
      {
        inputValue: "Deploy passed",
        chatAreaText: "Previous message",
        frameHash: "a1"
      },
      "Deploy passed"
    );
    expect(notSentRes.verified).toBe(false);
    expect(notSentRes.status).toBe("not_sent");
    expect(notSentRes.shouldAvoidRetyping).toBe(true);
    expect(notSentRes.advice).toContain("Do NOT retype");
    expect(notSentRes.advice).toContain("press enter");
  });

  it("verifies navigation/focus changes vs unchanged snapshots", () => {
    const changed = verifyNavigationChanged(
      {
        windowTitle: "Inbox - Mail",
        focusedElement: { id: "btn1", role: "AXButton", label: "Inbox" },
        frameHash: "f1"
      },
      {
        windowTitle: "Compose - Mail",
        focusedElement: { id: "toField", role: "AXTextField", label: "To" },
        frameHash: "f2"
      }
    );
    expect(changed.verified).toBe(true);
    expect(changed.status).toBe("changed");
    expect(changed.signals.titleChanged).toBe(true);
    expect(changed.signals.focusChanged).toBe(true);

    const unchanged = verifyNavigationChanged(
      {
        windowTitle: "Inbox - Mail",
        focusedElement: { id: "btn1", role: "AXButton", label: "Inbox" },
        frameHash: "f1"
      },
      {
        windowTitle: "Inbox - Mail",
        focusedElement: { id: "btn1", role: "AXButton", label: "Inbox" },
        frameHash: "f1"
      }
    );
    expect(unchanged.verified).toBe(false);
    expect(unchanged.status).toBe("unchanged");
  });
});

describe("Track 3.3: External MCP Client Manager (Stdio JSON-RPC 2.0, 0600 Redaction & Timeouts)", () => {
  it("persists mcp-clients.json with 0600 permissions, never leaks env secrets, and preserves masked updates", () => {
    const dataDir = createTempDataDir();
    const env = { ...process.env, OPENDIVE_DATA_DIR: dataDir };
    const cfgPath = resolveMcpClientsPath({ env })!;

    const created = upsertMcpClientConfig(
      {
        id: "github-tools",
        name: "GitHub MCP",
        command: "node",
        args: ["server.js"],
        env: { GITHUB_TOKEN: "ghp_super_secret_12345", API_KEY: "secret_key_abc" },
        enabled: true,
        timeoutMs: 3000
      },
      { env }
    );

    expect(fs.statSync(cfgPath).mode & 0o777).toBe(0o600);
    const serialized = JSON.stringify(created);
    expect(serialized).not.toContain("ghp_super_secret_12345");
    expect(serialized).not.toContain("secret_key_abc");
    expect(created.server.hasEnv).toBe(true);
    expect(created.server.configuredEnvKeys).toEqual(["API_KEY", "GITHUB_TOKEN"]);

    // Updating with masked values must preserve existing secrets
    upsertMcpClientConfig(
      {
        id: "github-tools",
        name: "GitHub MCP Updated",
        command: "node",
        args: ["server.js", "--stdio"],
        env: { GITHUB_TOKEN: "<redacted>", API_KEY: "****" }
      },
      { env }
    );

    const listed = listSanitizedMcpClientConfigs({ env });
    expect(listed).toHaveLength(1);
    expect(listed[0]?.name).toBe("GitHub MCP Updated");
    expect(listed[0]?.configuredEnvKeys).toEqual(["API_KEY", "GITHUB_TOKEN"]);
    expect(JSON.stringify(listed)).not.toContain("ghp_super_secret_12345");

    const rawFile = fs.readFileSync(cfgPath, "utf8");
    expect(rawFile).toContain("ghp_super_secret_12345");
  });

  it("performs initialize -> tools/list -> tools/call handshake via mock stdio and degrades gracefully on timeouts/crashes", async () => {
    const dataDir = createTempDataDir();
    const env = { ...process.env, OPENDIVE_DATA_DIR: dataDir };
    const capturedEnv: Record<string, string | undefined> = {};

    upsertMcpClientConfig(
      {
        id: "healthy-srv",
        name: "Healthy MCP",
        command: "node",
        args: ["mock.js"],
        env: { EXT_SECRET: "token-999" },
        enabled: true,
        timeoutMs: 2000
      },
      { env }
    );

    const manager = new McpClientManager({
      env,
      spawnFn: createMockStdioSpawn({
        tools: [
          {
            name: "search_docs",
            description: "Search documentation",
            inputSchema: { type: "object", properties: { q: { type: "string" } } }
          }
        ],
        onCall: (toolName, args) => [{ type: "text", text: `${toolName}:${args.q}` }],
        useContentLength: true,
        capturedEnv
      })
    });

    const listed = await manager.listConnectedTools();
    expect(listed.ok).toBe(true);
    expect(listed.tools).toHaveLength(1);
    expect(listed.tools[0]?.serverId).toBe("healthy-srv");
    expect(listed.tools[0]?.name).toBe("search_docs");
    expect(capturedEnv.EXT_SECRET).toBe("token-999");

    const callRes = await manager.callExternalTool("healthy-srv", "search_docs", { q: "shortcuts" });
    expect(callRes.ok).toBe(true);
    expect(callRes.content).toEqual([{ type: "text", text: "search_docs:shortcuts" }]);

    // Graceful degradation on unconfigured server
    const missingRes = await manager.callExternalTool("non-existent", "foo", {});
    expect(missingRes.ok).toBe(false);
    expect(missingRes.error).toContain("not configured");

    // Timeout & crash resilience
    upsertMcpClientConfig(
      {
        id: "slow-srv",
        name: "Slow MCP",
        command: "node",
        args: ["slow.js"],
        enabled: true,
        timeoutMs: 250
      },
      { env }
    );

    const timeoutManager = new McpClientManager({
      env,
      spawnFn: createMockStdioSpawn({ hangOnMethod: "tools/list" })
    });
    const timedOutList = await timeoutManager.listConnectedTools();
    expect(timedOutList.ok).toBe(true);
    expect(timedOutList.tools).toEqual([]);
    expect(timedOutList.servers.every((s) => s.ok === false)).toBe(true);

    const crashManager = new McpClientManager({
      env,
      spawnFn: createMockStdioSpawn({ crashImmediately: true })
    });
    const crashCall = await crashManager.callExternalTool("healthy-srv", "search_docs", {});
    expect(crashCall.ok).toBe(false);
    expect(crashCall.error).toBeTruthy();
  });
});

describe("Track 3.4: Chrome / Arc CDP Bridge (HTTP + WS DOM Light Channel & URL Whitelist)", () => {
  it("resolves OPENDIVE_CDP_PORT and gracefully degrades with available:false when debugging port is unreachable", async () => {
    expect(resolveCdpPort({ env: { OPENDIVE_CDP_PORT: "9333" } })).toBe(9333);
    expect(resolveCdpPort({ env: { OPENDIVE_CDP_PORT: "invalid" } })).toBe(9222);

    const unreachableFetch: typeof fetch = async () => {
      throw new Error("connect ECONNREFUSED 127.0.0.1:9222");
    };

    const status = await probeCdpStatus({ fetchImpl: unreachableFetch, probeTimeoutMs: 200 });
    expect(status.available).toBe(false);
    expect(status.fallbackRecommended).toBe(true);
    expect(status.reason).toContain("ECONNREFUSED");

    const pages = await listCdpPages({ fetchImpl: unreachableFetch, probeTimeoutMs: 200 });
    expect(pages.available).toBe(false);
    expect(pages.pages).toEqual([]);
    expect(pages.fallbackRecommended).toBe(true);
  });

  it("extracts interactive DOM elements, clicks/types via mock WS, and enforces strict http/https URL whitelist", async () => {
    const mockPages = [
      {
        id: "page-1",
        type: "page",
        title: "OpenDive Portal",
        url: "https://example.com/app",
        webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/page/page-1"
      },
      {
        id: "bg-1",
        type: "background_page",
        title: "Ext",
        url: "chrome-extension://abc/bg.html"
      }
    ];

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/json/version")) {
        return new Response(
          JSON.stringify({
            Browser: "Chrome/132.0.0.0",
            "Protocol-Version": "1.3",
            webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/browser/1"
          }),
          { status: 200 }
        );
      }
      if (url.endsWith("/json/list")) {
        return new Response(JSON.stringify(mockPages), { status: 200 });
      }
      return new Response("Not Found", { status: 404 });
    };

    const status = await probeCdpStatus({ fetchImpl: mockFetch });
    expect(status.available).toBe(true);
    expect(status.browser).toBe("Chrome/132.0.0.0");
    expect(status.pageCount).toBe(1);

    const pages = await listCdpPages({ fetchImpl: mockFetch });
    expect(pages.available).toBe(true);
    expect(pages.pages).toHaveLength(1);
    expect(pages.pages[0]?.id).toBe("page-1");

    const wsMock = createMockCdpWebSocket((req) => {
      if (req.method === "Runtime.evaluate") {
        const expr = String(req.params?.expression ?? "");
        if (expr.includes("MAX_ITEMS")) {
          return {
            result: {
              result: {
                value: {
                  url: "https://example.com/app",
                  title: "OpenDive Portal",
                  elements: [
                    {
                      index: 1,
                      tag: "button",
                      role: "button",
                      text: "Submit",
                      selector: "#submit-btn",
                      rect: { x: 10, y: 20, width: 100, height: 36 }
                    },
                    {
                      index: 2,
                      tag: "input",
                      role: "input",
                      type: "text",
                      text: "",
                      placeholder: "Search...",
                      selector: 'input[name="q"]',
                      rect: { x: 10, y: 70, width: 220, height: 32 }
                    }
                  ]
                }
              }
            }
          };
        }
        if (expr.includes("clicked: true")) {
          return {
            result: {
              result: {
                value: { found: true, clicked: true, tag: "button", text: "Submit" }
              }
            }
          };
        }
        return {
          result: {
            result: {
              value: { found: true, typedLength: 8, tag: "input" }
            }
          }
        };
      }
      if (req.method === "Page.navigate") {
        return { result: { frameId: "frame-1", loaderId: "loader-1" } };
      }
      return { result: {} };
    });

    const extracted = await extractPageInteractiveElements("page-1", {
      fetchImpl: mockFetch,
      webSocketFactory: wsMock.factory
    });
    expect(extracted.ok).toBe(true);
    expect(extracted.elements).toHaveLength(2);
    expect(extracted.elements[0]?.selector).toBe("#submit-btn");

    const clicked = await cdpClickSelector("page-1", "#submit-btn", {
      fetchImpl: mockFetch,
      webSocketFactory: wsMock.factory
    });
    expect(clicked.ok).toBe(true);
    expect(clicked.detail?.tag).toBe("button");

    const typed = await cdpTypeSelector("page-1", 'input[name="q"]', "opendive", {
      fetchImpl: mockFetch,
      webSocketFactory: wsMock.factory,
      pressEnter: true
    });
    expect(typed.ok).toBe(true);
    expect(typed.detail?.typedLength).toBe(8);

    // URL whitelist rejections happen BEFORE touching WS
    const callCountBefore = wsMock.calls.length;
    for (const badUrl of [
      "javascript:alert(1)",
      "file:///etc/passwd",
      "data:text/html,<h1>x</h1>",
      "chrome://settings"
    ]) {
      const blocked = await cdpNavigate("page-1", badUrl, {
        fetchImpl: mockFetch,
        webSocketFactory: wsMock.factory
      });
      expect(blocked.ok).toBe(false);
      expect(blocked.error).toContain("Disallowed URL protocol");
    }
    expect(wsMock.calls.length).toBe(callCountBefore);

    const navOk = await cdpNavigate("page-1", "https://example.com/next", {
      fetchImpl: mockFetch,
      webSocketFactory: wsMock.factory
    });
    expect(navOk.ok).toBe(true);
    expect(navOk.url).toBe("https://example.com/next");
  });
});

describe("Track 3.5: Wave 1 REST Routes (/api/playbooks, /api/mcp-clients, /api/cdp/*)", () => {
  async function startRouteServer(deps: Omit<V03RoutesDeps, "urlObj">): Promise<string> {
    const server = http.createServer(async (req, res) => {
      const urlObj = new URL(req.url ?? "/", "http://127.0.0.1");
      const handled = await handleV03RoutesRequest(req, res, { ...deps, urlObj });
      if (!handled) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Not found" }));
      }
    });
    serversToClose.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address() as { port: number };
    return `http://127.0.0.1:${addr.port}`;
  }

  it("serves playbooks, sanitized mcp-clients + tools, and cdp status/pages over HTTP", async () => {
    const dataDir = createTempDataDir();
    const env = { ...process.env, OPENDIVE_DATA_DIR: dataDir };
    const mcpManager = new McpClientManager({
      env,
      spawnFn: createMockStdioSpawn({
        tools: [{ name: "ping_ext", description: "Ping external MCP" }]
      })
    });

    const mockCdpFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/json/version")) {
        return new Response(JSON.stringify({ Browser: "Arc/1.0" }), { status: 200 });
      }
      return new Response(
        JSON.stringify([{ id: "p1", type: "page", title: "Docs", url: "https://example.com" }]),
        { status: 200 }
      );
    };

    const baseUrl = await startRouteServer({
      env,
      mcpManager,
      cdpOptions: { fetchImpl: mockCdpFetch }
    });

    // 1. GET /api/playbooks?app=Lark&lang=zh-CN
    const pbGet = await fetch(`${baseUrl}/api/playbooks?app=Lark&lang=zh-CN`);
    expect(pbGet.status).toBe(200);
    const pbData = (await pbGet.json()) as {
      ok: boolean;
      matched: { id: string } | null;
      promptText: string;
      playbooks: unknown[];
    };
    expect(pbData.ok).toBe(true);
    expect(pbData.matched?.id).toBe("lark");
    expect(pbData.promptText).toContain("Cmd+K");

    // 2. POST /api/playbooks upsert + delete
    const pbPost = await fetch(`${baseUrl}/api/playbooks`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: "custom-app",
        name: "Custom App",
        appNames: ["CustomApp"],
        shortcuts: [{ keys: "Cmd+J", action: "Jump" }]
      })
    });
    expect(pbPost.status).toBe(200);
    const pbPostJson = (await pbPost.json()) as { ok: boolean; playbook: { id: string } };
    expect(pbPostJson.playbook.id).toBe("custom-app");

    // 3. POST /api/mcp-clients (must redact env secrets!) & GET /api/mcp-clients
    const mcpPost = await fetch(`${baseUrl}/api/mcp-clients`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: "ext-1",
        name: "External 1",
        command: "node",
        args: ["ext.js"],
        env: { SECRET_TOKEN: "never-leak-this-secret" }
      })
    });
    expect(mcpPost.status).toBe(200);
    const mcpPostText = await mcpPost.text();
    expect(mcpPostText).not.toContain("never-leak-this-secret");

    const mcpGet = await fetch(`${baseUrl}/api/mcp-clients`);
    expect(mcpGet.status).toBe(200);
    const mcpGetText = await mcpGet.text();
    expect(mcpGetText).not.toContain("never-leak-this-secret");
    expect(JSON.parse(mcpGetText).servers[0].configuredEnvKeys).toEqual(["SECRET_TOKEN"]);

    // 4. GET /api/mcp-clients/tools
    const toolsGet = await fetch(`${baseUrl}/api/mcp-clients/tools`);
    expect(toolsGet.status).toBe(200);
    const toolsJson = (await toolsGet.json()) as {
      ok: boolean;
      tools: Array<{ serverId: string; name: string }>;
    };
    expect(toolsJson.ok).toBe(true);
    expect(toolsJson.tools).toEqual([
      expect.objectContaining({ serverId: "ext-1", name: "ping_ext" })
    ]);

    // 5. GET /api/cdp/status & GET /api/cdp/pages
    const cdpStatus = await fetch(`${baseUrl}/api/cdp/status`);
    expect(cdpStatus.status).toBe(200);
    expect((await cdpStatus.json()).browser).toBe("Arc/1.0");

    const cdpPages = await fetch(`${baseUrl}/api/cdp/pages`);
    expect(cdpPages.status).toBe(200);
    expect((await cdpPages.json()).pages).toHaveLength(1);
  });
});
