#!/usr/bin/env node
// OpenDive Model Context Protocol (MCP) Stdio Server (JSON-RPC 2.0)
// Allows Claude Code, Codex, Cursor, or Antigravity to observe & control the desktop
// through the exact same OpenDive DSL, Safety Gate, and Inkwash overlay engine,
// or via a locally running OpenDive HTTP server (default http://127.0.0.1:8765).

import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { SandboxDesktopAdapter } from "../adapters/sandbox.js";
import { HistoryDatabase } from "../core/history-db.js";
import { DesktopSession } from "../core/session.js";
import { assignSomIds, formatSomElementsPrompt, getElementCenter } from "../core/som.js";
import type {
  DesktopSnapshot,
  OpenDiveMacro,
  OpenDiveSettings
} from "../core/types.js";
import { resolveProvider } from "../providers/index.js";
import type { PlannerProvider } from "../providers/types.js";
import { listEnrichedMacros } from "../server/macros-routes.js";

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string };
}

export type McpTransportMode = "session" | "http" | "auto";

export interface OpenDiveMcpServerOptions {
  /** Local OpenDive HTTP server base URL (default: http://127.0.0.1:8765). */
  serverUrl?: string;
  /**
   * Execution transport preference:
   * - "session": use the injected DesktopSession directly (default when session is passed)
   * - "http": always proxy via the local OpenDive HTTP server
   * - "auto": prefer live HTTP server when reachable, otherwise fall back to DesktopSession
   */
  mode?: McpTransportMode;
  /** Optional fetch implementation for HTTP mode / browser routes (injectable for tests). */
  fetchImpl?: typeof fetch;
  /** Optional provider resolver override (used by read-only opendive_ask_screen). */
  providerResolver?: (spec: string, env?: NodeJS.ProcessEnv, settings?: Partial<OpenDiveSettings>) => PlannerProvider;
  /** HTTP request timeout in milliseconds (default: 10000). */
  httpTimeoutMs?: number;
}

export const MCP_TOOLS = [
  {
    name: "opendive_observe",
    description: "Capture current desktop state, active window, visible AX elements, and Privacy Shield status.",
    inputSchema: { type: "object", properties: {} }
  },
  {
    name: "opendive_prompt",
    description: "Run a natural-language voice/text instruction through OpenDive's instant grammar or streaming planner.",
    inputSchema: {
      type: "object",
      properties: { prompt: { type: "string" } },
      required: ["prompt"]
    }
  },
  {
    name: "opendive_execute_dsl",
    description: "Execute one or more OpenDive line-oriented DSL commands (move, click, text, pen1, text1, confirm, release, etc.) through the Safety Gate.",
    inputSchema: {
      type: "object",
      properties: {
        lines: { type: "array", items: { type: "string" } }
      },
      required: ["lines"]
    }
  },
  {
    name: "opendive_annotate",
    description: "Place a frosted glass annotation card (text1) on screen without moving the user's mouse.",
    inputSchema: {
      type: "object",
      properties: {
        x: { type: "number" },
        y: { type: "number" },
        text: { type: "string" },
        color: { type: "string" }
      },
      required: ["x", "y", "text"]
    }
  },
  {
    name: "opendive_clear_annotations",
    description: "Clear all active Inkwash strokes and frosted glass annotations.",
    inputSchema: { type: "object", properties: {} }
  },
  {
    name: "opendive_stop",
    description: "Trigger emergency stop (equivalent to Esc × 2) and release all held keys & mouse buttons.",
    inputSchema: { type: "object", properties: {} }
  },
  {
    name: "opendive_som_inspect",
    description: "Inspect current desktop state and return a structured Set-of-Mark (#N) UI element summary with coordinates.",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "number", description: "Maximum number of SoM elements to return (default 40)." },
        filter: { type: "string", description: "Optional case-insensitive filter matching element role, label, or id." },
        includeFrame: { type: "boolean", description: "Include screenshot frameDataUrl if available (default false)." }
      }
    }
  },
  {
    name: "opendive_ask_screen",
    description: "Read-only visual screen Q&A: analyzes the current screen and returns an answer without moving the mouse or pressing keys.",
    inputSchema: {
      type: "object",
      properties: {
        question: { type: "string", description: "Question about what is currently visible on screen." }
      },
      required: ["question"]
    }
  },
  {
    name: "opendive_list_macros",
    description: "List saved 0ms local macros / replayable workflows.",
    inputSchema: {
      type: "object",
      properties: {
        q: { type: "string", description: "Optional search query matching macro name, trigger, or description." }
      }
    }
  },
  {
    name: "opendive_run_macro",
    description: "Replay a saved 0ms local macro by ID, name, or trigger phrase through the Safety Gate.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Saved macro ID." },
        name: { type: "string", description: "Macro name or trigger phrase (used if id is omitted)." }
      }
    }
  },
  {
    name: "opendive_history_query",
    description: "Query local SQLite task history and step-by-step execution records.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "string", description: "Specific history task ID to fetch full task + step records." },
        q: { type: "string", description: "Keyword filter against task instruction or summary." },
        status: {
          type: "string",
          enum: ["running", "completed", "failed", "cancelled"],
          description: "Optional status filter."
        },
        limit: { type: "number", description: "Max number of tasks to return (default 20)." },
        offset: { type: "number", description: "Pagination offset (default 0)." },
        includeSteps: { type: "boolean", description: "Include step records for each returned task (default false)." }
      }
    }
  },
  {
    name: "opendive_browser_tabs",
    description: "Read open browser tabs or switch to a target tab via the local OpenDive /api/browser/* endpoints.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["list", "switch"],
          description: "Operation to perform: 'list' (default) or 'switch'."
        },
        tabId: { type: "string", description: "Target tab ID when action is 'switch'." },
        index: { type: "number", description: "Target tab index when action is 'switch'." },
        title: { type: "string", description: "Title substring to match when action is 'switch'." },
        url: { type: "string", description: "URL substring to match when action is 'switch'." },
        browser: { type: "string", description: "Optional browser application name filter." }
      }
    }
  }
];

interface HttpCallResult<T = Record<string, unknown>> {
  ok: boolean;
  status: number;
  offline: boolean;
  data?: T;
  error?: string;
}

function isToolFailurePayload(output: unknown): boolean {
  return (
    typeof output === "object" &&
    output !== null &&
    "ok" in output &&
    (output as { ok?: unknown }).ok === false
  );
}

function formatDeterministicScreenAnswer(question: string, snapshot: DesktopSnapshot): string {
  const fw = snapshot.frontmostWindow;
  const winDesc = fw
    ? `${fw.app}${fw.title ? ` ("${fw.title}")` : ""}`
    : "No focused window";
  const otherWindows = snapshot.windows
    .filter((w) => !fw || w.id !== fw.id)
    .slice(0, 5)
    .map((w) => `${w.app} ("${w.title}")`);
  const visible = assignSomIds(snapshot.elements, 20);
  const lowerQ = question.toLowerCase();
  const qTokens = lowerQ
    .split(/[\s,.;:?!，。；：？！]+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2);

  const matchingElements = visible.filter((el) => {
    const hay = `${el.role} ${el.label} ${el.value ?? ""}`.toLowerCase();
    return qTokens.some((tok) => hay.includes(tok));
  });

  const highlightPool = (matchingElements.length > 0 ? matchingElements : visible).slice(0, 8);
  const elementLines = highlightPool.map((el) => {
    const center = getElementCenter(el);
    const valPart = el.value ? ` value="${el.value}"` : "";
    return `[#${el.somId}] ${el.role} "${el.label}"${valPart} at (${center.x},${center.y})`;
  });

  const parts = [
    `Frontmost window: ${winDesc} (${snapshot.dimensions.width}x${snapshot.dimensions.height}, cursor at ${snapshot.cursor.x},${snapshot.cursor.y}).`,
    otherWindows.length > 0 ? `Background windows: ${otherWindows.join(", ")}.` : "",
    elementLines.length > 0
      ? `Visible UI elements (${visible.length} total): ${elementLines.join("; ")}.`
      : "No non-secure UI elements detected in the current snapshot."
  ].filter(Boolean);

  return parts.join(" ");
}

function extractAnswerFromDslLines(lines: string[]): string | null {
  const collected: string[] = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (line.toLowerCase().startsWith("done ")) {
      collected.push(line.slice(5).trim());
    } else if (line.toLowerCase().startsWith("speak ")) {
      collected.push(line.slice(6).trim());
    } else if (line.toLowerCase().startsWith("label ")) {
      collected.push(line.slice(6).trim());
    } else {
      const text1Match = line.match(/^text1\s+#[0-9a-fA-F]{3,8}\s+\d+\s+\d+,\d+:(.+)$/);
      if (text1Match) {
        collected.push(text1Match[1].trim());
      }
    }
  }
  const unique = Array.from(new Set(collected.filter(Boolean)));
  return unique.length > 0 ? unique.join(" ") : null;
}

export class OpenDiveMcpServer {
  private readonly serverUrl: string;
  private readonly mode: McpTransportMode;
  private readonly fetchImpl: typeof fetch;
  private readonly providerResolver: (
    spec: string,
    env?: NodeJS.ProcessEnv,
    settings?: Partial<OpenDiveSettings>
  ) => PlannerProvider;
  private readonly httpTimeoutMs: number;

  constructor(
    private readonly session: DesktopSession,
    options: OpenDiveMcpServerOptions = {}
  ) {
    this.serverUrl = (
      options.serverUrl ??
      process.env.OPENDIVE_SERVER_URL ??
      process.env.OPENDIVE_URL ??
      "http://127.0.0.1:8765"
    ).replace(/\/+$/, "");
    this.mode = options.mode ?? "session";
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.providerResolver =
      options.providerResolver ?? ((spec, env, settings) => resolveProvider(spec, env, settings));
    this.httpTimeoutMs = options.httpTimeoutMs ?? 10_000;
  }

  async handleRequest(req: JsonRpcRequest): Promise<JsonRpcResponse | null> {
    if (req.id === undefined) return null; // notification

    try {
      switch (req.method) {
        case "initialize":
          return {
            jsonrpc: "2.0",
            id: req.id,
            result: {
              protocolVersion: "2024-11-05",
              serverInfo: { name: "opendive", version: "0.3.0" },
              capabilities: { tools: {} }
            }
          };

        case "tools/list":
          return {
            jsonrpc: "2.0",
            id: req.id,
            result: { tools: MCP_TOOLS }
          };

        case "tools/call": {
          const name = String(req.params?.name ?? "");
          const args = (req.params?.arguments ?? {}) as Record<string, unknown>;
          const output = await this.dispatchTool(name, args);
          const isError = isToolFailurePayload(output);
          return {
            jsonrpc: "2.0",
            id: req.id,
            result: {
              content: [{ type: "text", text: JSON.stringify(output, null, 2) }],
              ...(isError ? { isError: true } : {})
            }
          };
        }

        default:
          return {
            jsonrpc: "2.0",
            id: req.id,
            error: { code: -32601, message: `Method not found: ${req.method}` }
          };
      }
    } catch (err) {
      return {
        jsonrpc: "2.0",
        id: req.id,
        error: { code: -32000, message: err instanceof Error ? err.message : String(err) }
      };
    }
  }

  private async requestHttp<T = Record<string, unknown>>(
    endpoint: string,
    init: RequestInit = {},
    timeoutOverrideMs?: number
  ): Promise<HttpCallResult<T>> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutOverrideMs ?? this.httpTimeoutMs);
    try {
      const headers: Record<string, string> = {
        ...(init.headers as Record<string, string> | undefined)
      };
      if (init.body && !headers["Content-Type"]) {
        headers["Content-Type"] = "application/json";
      }
      const res = await this.fetchImpl(`${this.serverUrl}${endpoint}`, {
        ...init,
        headers,
        signal: controller.signal
      });
      const text = await res.text();
      let parsed: T | undefined;
      try {
        parsed = text ? (JSON.parse(text) as T) : undefined;
      } catch {
        parsed = undefined;
      }
      if (!res.ok) {
        const errMsg =
          (parsed as { error?: string } | undefined)?.error ||
          `HTTP ${res.status} ${res.statusText}`.trim();
        return { ok: false, status: res.status, offline: false, data: parsed, error: errMsg };
      }
      return { ok: true, status: res.status, offline: false, data: parsed };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        status: 0,
        offline: true,
        error: `OpenDive HTTP server unreachable at ${this.serverUrl}: ${msg}`
      };
    } finally {
      clearTimeout(timer);
    }
  }

  private async isHttpServerReachable(): Promise<boolean> {
    if (this.mode === "session") return false;
    const res = await this.requestHttp<{ ok?: boolean }>("/api/health", {}, Math.min(this.httpTimeoutMs, 1500));
    return res.ok && Boolean(res.data?.ok);
  }

  private async shouldUseHttp(): Promise<boolean> {
    if (this.mode === "http") return true;
    if (this.mode === "auto") return await this.isHttpServerReachable();
    return false;
  }

  private async dispatchTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    switch (name) {
      case "opendive_observe":
        return await this.handleObserve();
      case "opendive_prompt":
        return await this.handlePrompt(args);
      case "opendive_execute_dsl":
        return await this.handleExecuteDsl(args);
      case "opendive_annotate":
        return await this.handleAnnotate(args);
      case "opendive_clear_annotations":
        return await this.handleClearAnnotations();
      case "opendive_stop":
        return await this.handleStop();
      case "opendive_som_inspect":
        return await this.handleSomInspect(args);
      case "opendive_ask_screen":
        return await this.handleAskScreen(args);
      case "opendive_list_macros":
        return await this.handleListMacros(args);
      case "opendive_run_macro":
        return await this.handleRunMacro(args);
      case "opendive_history_query":
        return await this.handleHistoryQuery(args);
      case "opendive_browser_tabs":
        return await this.handleBrowserTabs(args);
      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  }

  private async handleObserve(): Promise<unknown> {
    if (await this.shouldUseHttp()) {
      const res = await this.requestHttp<{ snapshot?: DesktopSnapshot }>("/api/state");
      if (!res.ok) {
        return { ok: false, offline: res.offline, serverUrl: this.serverUrl, error: res.error };
      }
      return res.data?.snapshot ?? null;
    }
    return await this.session.observe();
  }

  private async handlePrompt(args: Record<string, unknown>): Promise<unknown> {
    const prompt = String(args.prompt ?? "").trim();
    if (!prompt) {
      return { ok: false, error: "Prompt must be a non-empty string." };
    }
    if (await this.shouldUseHttp()) {
      const res = await this.requestHttp("/api/prompt", {
        method: "POST",
        body: JSON.stringify({ prompt, source: "text" })
      });
      if (!res.ok) {
        return { ok: false, offline: res.offline, serverUrl: this.serverUrl, error: res.error };
      }
      return res.data;
    }
    return await this.session.submitPrompt(prompt, "mcp");
  }

  private async handleExecuteDsl(args: Record<string, unknown>): Promise<unknown> {
    const lines = Array.isArray(args.lines) ? args.lines.map(String) : [];
    if (await this.shouldUseHttp()) {
      const res = await this.requestHttp("/api/dsl", {
        method: "POST",
        body: JSON.stringify({ lines })
      });
      if (!res.ok) {
        return { ok: false, offline: res.offline, serverUrl: this.serverUrl, error: res.error };
      }
      return res.data;
    }
    return { results: await this.session.executeDslBatch(lines, "mcp") };
  }

  private async handleAnnotate(args: Record<string, unknown>): Promise<unknown> {
    const x = Math.round(Number(args.x ?? 400));
    const y = Math.round(Number(args.y ?? 300));
    const color = String(args.color ?? "#38bdf8");
    const text = String(args.text ?? "Annotation");
    const line = `text1 ${color} 15 ${x},${y}:${text}`;
    if (await this.shouldUseHttp()) {
      const res = await this.requestHttp<{ results?: unknown[] }>("/api/dsl", {
        method: "POST",
        body: JSON.stringify({ lines: [line] })
      });
      if (!res.ok) {
        return { ok: false, offline: res.offline, serverUrl: this.serverUrl, error: res.error };
      }
      const stateRes = await this.requestHttp<{ overlay?: unknown }>("/api/state");
      return { results: res.data?.results ?? [], overlay: stateRes.data?.overlay ?? null };
    }
    const results = await this.session.executeDslBatch([line], "mcp");
    return { results, overlay: this.session.getOverlayState() };
  }

  private async handleClearAnnotations(): Promise<unknown> {
    if (await this.shouldUseHttp()) {
      const res = await this.requestHttp("/api/dsl", {
        method: "POST",
        body: JSON.stringify({ lines: ["erase all"] })
      });
      if (!res.ok) {
        return { ok: false, offline: res.offline, serverUrl: this.serverUrl, error: res.error };
      }
      return { ok: true };
    }
    this.session.clearAnnotations("model");
    return { ok: true };
  }

  private async handleStop(): Promise<unknown> {
    if (await this.shouldUseHttp()) {
      const res = await this.requestHttp("/api/session/stop", {
        method: "POST",
        body: JSON.stringify({ scope: "mcp_stop", reason: "Stopped via MCP" })
      });
      if (!res.ok) {
        return { ok: false, offline: res.offline, serverUrl: this.serverUrl, error: res.error };
      }
      return { ok: true };
    }
    await this.session.emergencyStop("mcp_stop", "Stopped via MCP");
    return { ok: true };
  }

  private async handleSomInspect(args: Record<string, unknown>): Promise<unknown> {
    const rawLimit = Number(args.limit ?? 40);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(200, Math.round(rawLimit)) : 40;
    const filter = typeof args.filter === "string" ? args.filter.trim().toLowerCase() : "";
    const includeFrame = Boolean(args.includeFrame);

    let snapshot: DesktopSnapshot | undefined;
    if (await this.shouldUseHttp()) {
      const res = await this.requestHttp<{ snapshot?: DesktopSnapshot }>("/api/state");
      if (!res.ok || !res.data?.snapshot) {
        return {
          ok: false,
          offline: res.offline,
          serverUrl: this.serverUrl,
          error: res.error ?? "Failed to retrieve desktop snapshot from /api/state."
        };
      }
      snapshot = res.data.snapshot;
    } else {
      snapshot = await this.session.observe();
    }

    if (snapshot.privacyBlocked) {
      return {
        ok: false,
        privacyBlocked: snapshot.privacyBlocked,
        frontmostWindow: snapshot.frontmostWindow,
        elementCount: 0,
        elements: [],
        somSummary: "",
        error: `Privacy Shield active: ${snapshot.privacyBlocked.reason}`
      };
    }

    const withSom = snapshot.elements.some((el) => el.somId !== undefined)
      ? snapshot.elements.filter((el) => !el.secure)
      : assignSomIds(snapshot.elements, limit);

    const filtered = filter
      ? withSom.filter((el) => {
          const hay = `${el.id} ${el.role} ${el.label} ${el.value ?? ""}`.toLowerCase();
          return hay.includes(filter);
        })
      : withSom;

    const sliced = filtered.slice(0, limit);
    return {
      ok: true,
      timestamp: snapshot.timestamp,
      dimensions: snapshot.dimensions,
      cursor: snapshot.cursor,
      frontmostWindow: snapshot.frontmostWindow,
      windows: snapshot.windows.map((w) => ({
        id: w.id,
        app: w.app,
        title: w.title,
        focused: w.focused
      })),
      elementCount: sliced.length,
      elements: sliced.map((el) => ({
        somId: el.somId,
        id: el.id,
        role: el.role,
        label: el.label,
        center: getElementCenter(el),
        rect: { x: el.x, y: el.y, width: el.width, height: el.height },
        ...(el.value !== undefined ? { value: el.value } : {})
      })),
      somSummary: formatSomElementsPrompt(sliced, limit),
      ...(includeFrame && snapshot.frameDataUrl ? { frameDataUrl: snapshot.frameDataUrl } : {})
    };
  }

  private async handleAskScreen(args: Record<string, unknown>): Promise<unknown> {
    const question = String(args.question ?? "").trim();
    if (!question) {
      return { ok: false, readOnly: true, error: "Question must be a non-empty string." };
    }

    const useHttp = await this.shouldUseHttp();
    let snapshot: DesktopSnapshot | undefined;
    let settings: OpenDiveSettings = this.session.getSettings();

    if (useHttp) {
      // Check if the running HTTP server exposes a dedicated read-only /api/ask endpoint
      const askRes = await this.requestHttp<{ ok?: boolean; answer?: string; reply?: string; text?: string }>(
        "/api/ask",
        {
          method: "POST",
          body: JSON.stringify({ question, prompt: question, readOnly: true })
        }
      );
      if (askRes.ok && askRes.data && (askRes.data.answer || askRes.data.reply || askRes.data.text)) {
        return {
          ok: true,
          readOnly: true,
          question,
          answer: askRes.data.answer ?? askRes.data.reply ?? askRes.data.text,
          source: "http:/api/ask"
        };
      }
      if (askRes.offline) {
        return {
          ok: false,
          readOnly: true,
          offline: true,
          serverUrl: this.serverUrl,
          error: askRes.error
        };
      }

      const stateRes = await this.requestHttp<{
        snapshot?: DesktopSnapshot;
        settings?: OpenDiveSettings;
      }>("/api/state");
      if (!stateRes.ok || !stateRes.data?.snapshot) {
        return {
          ok: false,
          readOnly: true,
          offline: stateRes.offline,
          serverUrl: this.serverUrl,
          error: stateRes.error ?? "Failed to inspect screen via /api/state."
        };
      }
      snapshot = stateRes.data.snapshot;
      if (stateRes.data.settings) {
        settings = { ...settings, ...stateRes.data.settings };
      }
    } else {
      snapshot = await this.session.observe();
    }

    if (snapshot.privacyBlocked) {
      return {
        ok: false,
        readOnly: true,
        privacyBlocked: snapshot.privacyBlocked,
        frontmostWindow: snapshot.frontmostWindow,
        error: `Privacy Shield active: ${snapshot.privacyBlocked.reason}`
      };
    }

    const providerSpec = settings.provider || "demo:opendive";
    const somElements = snapshot.elements.some((e) => e.somId !== undefined)
      ? snapshot.elements
      : assignSomIds(snapshot.elements, 40);
    const enrichedSnapshot: DesktopSnapshot = { ...snapshot, elements: somElements };

    // If a non-demo vision/LLM provider is configured, query it in strictly read-only guide mode
    // WITHOUT executing any DSL mouse/keyboard actions.
    if (!providerSpec.startsWith("demo:")) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), Math.max(this.httpTimeoutMs, 8000));
      try {
        const provider = this.providerResolver(providerSpec, process.env, settings);
        const readOnlySettings: OpenDiveSettings = {
          ...settings,
          mode: "guide"
        };
        const readOnlyPrompt = [
          `[READ-ONLY ASK SCREEN — DO NOT MOVE MOUSE, CLICK, OR TYPE]`,
          `Answer the user's question about the current screen concisely inside a single "done <answer>" line.`,
          `Question: ${question}`
        ].join("\n");

        let buffer = "";
        const lines: string[] = [];
        for await (const chunk of provider.streamPlan({
          prompt: readOnlyPrompt,
          snapshot: enrichedSnapshot,
          settings: readOnlySettings,
          history: [],
          signal: controller.signal
        })) {
          buffer += chunk;
          let nl = buffer.indexOf("\n");
          while (nl !== -1) {
            lines.push(buffer.slice(0, nl).trim());
            buffer = buffer.slice(nl + 1);
            nl = buffer.indexOf("\n");
          }
        }
        if (buffer.trim()) lines.push(buffer.trim());

        const answer = extractAnswerFromDslLines(lines) || lines.filter(Boolean).join(" ");
        if (answer) {
          return {
            ok: true,
            readOnly: true,
            question,
            answer,
            provider: providerSpec,
            frontmostWindow: enrichedSnapshot.frontmostWindow,
            elementCount: enrichedSnapshot.elements.length
          };
        }
      } catch (err) {
        // Fall back to deterministic snapshot inspection if remote provider is offline/misconfigured
        const fallback = formatDeterministicScreenAnswer(question, enrichedSnapshot);
        return {
          ok: true,
          readOnly: true,
          question,
          answer: fallback,
          provider: providerSpec,
          fallbackReason: err instanceof Error ? err.message : String(err),
          frontmostWindow: enrichedSnapshot.frontmostWindow,
          elementCount: enrichedSnapshot.elements.length
        };
      } finally {
        clearTimeout(timer);
      }
    }

    return {
      ok: true,
      readOnly: true,
      question,
      answer: formatDeterministicScreenAnswer(question, enrichedSnapshot),
      provider: providerSpec,
      frontmostWindow: enrichedSnapshot.frontmostWindow,
      elementCount: enrichedSnapshot.elements.length
    };
  }

  private async listAllMacros(): Promise<
    { ok: true; macros: OpenDiveMacro[] } | { ok: false; offline: boolean; error: string }
  > {
    if (await this.shouldUseHttp()) {
      const res = await this.requestHttp<{ macros?: OpenDiveMacro[] }>("/api/macros");
      if (!res.ok) {
        return { ok: false, offline: res.offline, error: res.error ?? "Failed to list macros." };
      }
      return { ok: true, macros: Array.isArray(res.data?.macros) ? res.data.macros : [] };
    }
    return { ok: true, macros: listEnrichedMacros(this.session.getStore()) };
  }

  private async handleListMacros(args: Record<string, unknown>): Promise<unknown> {
    const query = typeof args.q === "string" ? args.q.trim().toLowerCase() : "";
    const listed = await this.listAllMacros();
    if (!listed.ok) {
      return { ok: false, offline: listed.offline, serverUrl: this.serverUrl, error: listed.error };
    }
    const filtered = query
      ? listed.macros.filter((m) => {
          const hay = `${m.id} ${m.name} ${m.description ?? ""} ${m.triggers.join(" ")}`.toLowerCase();
          return hay.includes(query);
        })
      : listed.macros;
    return {
      ok: true,
      count: filtered.length,
      macros: filtered
    };
  }

  private async handleRunMacro(args: Record<string, unknown>): Promise<unknown> {
    const idArg = typeof args.id === "string" ? args.id.trim() : "";
    const nameArg = typeof args.name === "string" ? args.name.trim() : "";

    if (!idArg && !nameArg) {
      return { ok: false, error: "Provide either 'id' or 'name' to run a macro." };
    }

    const listed = await this.listAllMacros();
    if (!listed.ok) {
      return { ok: false, offline: listed.offline, serverUrl: this.serverUrl, error: listed.error };
    }

    let target: OpenDiveMacro | undefined;
    if (idArg) {
      target = listed.macros.find((m) => m.id === idArg);
    }
    if (!target && nameArg) {
      const lower = nameArg.toLowerCase();
      target =
        listed.macros.find((m) => m.name.toLowerCase() === lower) ??
        listed.macros.find((m) => m.triggers.some((t) => t.toLowerCase() === lower)) ??
        listed.macros.find((m) => m.name.toLowerCase().includes(lower));
    }

    if (!target) {
      return {
        ok: false,
        error: `Macro not found: ${idArg || nameArg}`
      };
    }

    if (await this.shouldUseHttp()) {
      const res = await this.requestHttp<Record<string, unknown>>(
        `/api/macros/${encodeURIComponent(target.id)}/run`,
        { method: "POST", body: "{}" }
      );
      if (!res.ok) {
        return { ok: false, offline: res.offline, serverUrl: this.serverUrl, error: res.error };
      }
      return res.data;
    }

    return await this.session.runMacro(target.id);
  }

  private async handleHistoryQuery(args: Record<string, unknown>): Promise<unknown> {
    const taskId = typeof args.taskId === "string" ? args.taskId.trim() : "";
    const includeSteps = Boolean(args.includeSteps);
    const useHttp = await this.shouldUseHttp();

    if (taskId) {
      if (useHttp) {
        const res = await this.requestHttp<Record<string, unknown>>(
          `/api/history/${encodeURIComponent(taskId)}`
        );
        if (!res.ok) {
          return {
            ok: false,
            offline: res.offline,
            serverUrl: this.serverUrl,
            error: res.error ?? `History task not found: ${taskId}`
          };
        }
        return { ok: true, ...res.data };
      }
      const record = this.session.getHistoryDb().getTask(taskId);
      if (!record) {
        return { ok: false, error: `History task not found: ${taskId}` };
      }
      return { ok: true, ...record };
    }

    const rawLimit = Number(args.limit ?? 20);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(200, Math.round(rawLimit)) : 20;
    const rawOffset = Number(args.offset ?? 0);
    const offset = Number.isFinite(rawOffset) && rawOffset >= 0 ? Math.round(rawOffset) : 0;
    const q = typeof args.q === "string" && args.q.trim() ? args.q.trim() : undefined;
    const status = typeof args.status === "string" && args.status.trim() ? args.status.trim() : undefined;

    if (useHttp) {
      const params = new URLSearchParams({
        limit: String(limit),
        offset: String(offset)
      });
      if (q) params.set("q", q);
      if (status) params.set("status", status);
      const res = await this.requestHttp<{
        tasks?: Array<{ id: string } & Record<string, unknown>>;
        total?: number;
        backend?: string;
        stats?: unknown;
      }>(`/api/history?${params.toString()}`);
      if (!res.ok || !res.data) {
        return {
          ok: false,
          offline: res.offline,
          serverUrl: this.serverUrl,
          error: res.error ?? "Failed to query history."
        };
      }
      let tasks = res.data.tasks ?? [];
      if (includeSteps && tasks.length > 0) {
        tasks = await Promise.all(
          tasks.map(async (t) => {
            const detail = await this.requestHttp<{ steps?: unknown[] }>(
              `/api/history/${encodeURIComponent(t.id)}`
            );
            return {
              ...t,
              steps: detail.ok && Array.isArray(detail.data?.steps) ? detail.data.steps : []
            };
          })
        );
      }
      return {
        ok: true,
        backend: res.data.backend ?? "http",
        total: res.data.total ?? tasks.length,
        limit,
        offset,
        tasks,
        ...(res.data.stats ? { stats: res.data.stats } : {})
      };
    }

    const historyDb = this.session.getHistoryDb();
    const listRes = historyDb.listTasks({ limit, offset, q, status });
    const tasks = includeSteps
      ? listRes.tasks.map((t) => ({
          ...t,
          steps: historyDb.getTask(t.id)?.steps ?? []
        }))
      : listRes.tasks;

    return {
      ok: true,
      backend: historyDb.backend,
      total: listRes.total,
      limit,
      offset,
      tasks,
      stats: listRes.stats
    };
  }

  private async handleBrowserTabs(args: Record<string, unknown>): Promise<unknown> {
    const action = args.action === "switch" ? "switch" : "list";
    const browser = typeof args.browser === "string" && args.browser.trim() ? args.browser.trim() : undefined;

    if (action === "list") {
      const qs = browser ? `?browser=${encodeURIComponent(browser)}` : "";
      const res = await this.requestHttp<Record<string, unknown>>(`/api/browser/tabs${qs}`);
      if (!res.ok) {
        return {
          ok: false,
          action: "list",
          offline: res.offline,
          endpointUnavailable: !res.offline && (res.status === 404 || res.status === 501),
          status: res.status,
          serverUrl: this.serverUrl,
          error: res.offline
            ? `${res.error} (headless/offline mode: browser tab control requires a running OpenDive HTTP server)`
            : `Browser tab endpoint /api/browser/tabs returned ${res.status}: ${res.error}`
        };
      }
      return {
        ok: true,
        action: "list",
        ...(res.data ?? {})
      };
    }

    const tabId = typeof args.tabId === "string" && args.tabId.trim() ? args.tabId.trim() : undefined;
    const index = typeof args.index === "number" && Number.isFinite(args.index) ? args.index : undefined;
    const title = typeof args.title === "string" && args.title.trim() ? args.title.trim() : undefined;
    const url = typeof args.url === "string" && args.url.trim() ? args.url.trim() : undefined;

    if (!tabId && index === undefined && !title && !url) {
      return {
        ok: false,
        action: "switch",
        error: "When action is 'switch', provide at least one of: tabId, index, title, or url."
      };
    }

    const payload = { tabId, index, title, url, browser };
    let res = await this.requestHttp<Record<string, unknown>>("/api/browser/tabs/switch", {
      method: "POST",
      body: JSON.stringify(payload)
    });

    if (!res.ok && res.status === 404) {
      res = await this.requestHttp<Record<string, unknown>>("/api/browser/switch", {
        method: "POST",
        body: JSON.stringify(payload)
      });
    }

    if (!res.ok) {
      return {
        ok: false,
        action: "switch",
        offline: res.offline,
        endpointUnavailable: !res.offline && (res.status === 404 || res.status === 501),
        status: res.status,
        serverUrl: this.serverUrl,
        error: res.offline
          ? `${res.error} (headless/offline mode: browser tab switching requires a running OpenDive HTTP server)`
          : `Browser tab switch endpoint /api/browser/tabs/switch returned ${res.status}: ${res.error}`
      };
    }

    return {
      ok: true,
      action: "switch",
      ...(res.data ?? {})
    };
  }
}

export function startMcpStdioServer(options: OpenDiveMcpServerOptions = {}): OpenDiveMcpServer {
  const dataDir = process.env.OPENDIVE_DATA_DIR?.trim();
  const persistPath =
    process.env.OPENDIVE_DB?.trim() ||
    (dataDir ? path.join(path.resolve(dataDir), "state.json") : null);
  const historyDb = new HistoryDatabase({ persistPath });
  const session = new DesktopSession({
    adapter: new SandboxDesktopAdapter(),
    providerResolver: (spec, settings) => resolveProvider(spec, process.env, settings),
    historyDb
  });
  const mcp = new OpenDiveMcpServer(session, {
    mode: options.mode ?? "auto",
    ...options
  });
  const rl = readline.createInterface({ input: process.stdin });
  rl.on("line", async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const req = JSON.parse(trimmed) as JsonRpcRequest;
      const resp = await mcp.handleRequest(req);
      if (resp) process.stdout.write(JSON.stringify(resp) + "\n");
    } catch {
      process.stdout.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Parse error" }
        }) + "\n"
      );
    }
  });
  rl.on("close", () => {
    historyDb.close();
  });
  return mcp;
}

function isDirectEntrypoint(): boolean {
  if (!process.argv[1]) return false;
  try {
    const selfPath = fs.realpathSync(fileURLToPath(import.meta.url));
    const argPath = fs.realpathSync(path.resolve(process.argv[1]));
    return selfPath === argPath;
  } catch {
    return import.meta.url === `file://${process.argv[1]}`;
  }
}

// Run stdio server if invoked directly
if (isDirectEntrypoint()) {
  startMcpStdioServer();
}
