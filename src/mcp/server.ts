#!/usr/bin/env node
// OpenDive Model Context Protocol (MCP) Stdio Server (JSON-RPC 2.0)
// Allows Claude Code, Codex, Cursor, or Antigravity to observe & control the desktop
// through the exact same OpenDive DSL, Safety Gate, and Inkwash overlay engine,
// or via a locally running OpenDive HTTP server (default http://127.0.0.1:8765).

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { listBrowserTabs, switchBrowserTab } from "../adapters/browser-bridge.js";
import { getBridgeStatus } from "../adapters/macos-bridge-resolver.js";
import { MacOSDesktopAdapter } from "../adapters/macos.js";
import { SandboxDesktopAdapter } from "../adapters/sandbox.js";
import type {
  AdapterPermissionsInfo,
  BridgeStatusInfo,
  DesktopAdapter,
  ListWindowsOptions
} from "../adapters/types.js";
import { BACKGROUND_CONTROL_ERROR_CODES } from "../core/background-errors.js";
import { HistoryDatabase } from "../core/history-db.js";
import { evaluateBrowserBridgeGuardrail } from "../core/hybrid-executor.js";
import type { McpSecurityProfile } from "../core/safety.js";
import {
  DesktopSession,
  type AtomicActionTargetOptions,
  type HeadlessConfirmationMode
} from "../core/session.js";
import { assignSomIds, formatSomElementsPrompt, getElementCenter } from "../core/som.js";
import { OpenDiveMemoryStore } from "../core/store.js";
import type {
  DesktopSnapshot,
  OpenDiveMacro,
  OpenDiveSettings,
  WindowInfo
} from "../core/types.js";
import { resolveProvider } from "../providers/index.js";
import type { PlannerProvider } from "../providers/types.js";
import { listEnrichedMacros } from "../server/macros-routes.js";
import {
  DEFAULT_MAX_STDIO_MESSAGE_BYTES,
  StdioJsonRpcReader,
  type StdioJsonRpcFraming
} from "./client.js";
import {
  redactAxElement,
  redactDesktopSnapshot,
  redactSecretText,
  redactUnknownOutbound,
  redactWindowInfo,
  redactWindowList
} from "./redaction.js";

export const SUPPORTED_PROTOCOL_VERSIONS = [
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05"
] as const;

export const DEFAULT_MAX_IMAGE_BASE64_CHARS = 450_000;

export const FALLBACK_SERVER_VERSION = "1.2.0";

function readPackageVersion(): string {
  const candidates = [
    fileURLToPath(new URL("../../package.json", import.meta.url)),
    fileURLToPath(new URL("../../../package.json", import.meta.url))
  ];
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(fs.readFileSync(candidate, "utf8")) as { version?: unknown };
      if (typeof parsed.version === "string" && parsed.version.trim()) {
        return parsed.version.trim();
      }
    } catch {
      // Try next candidate
    }
  }
  return FALLBACK_SERVER_VERSION;
}

export const OPENDIVE_SERVER_VERSION = readPackageVersion();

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
  error?: { code: number; message: string; data?: unknown };
}

export type McpTransportMode = "session" | "http" | "auto";
export type McpPlatformMode = "auto" | "macos" | "sandbox";

export interface OpenDiveMcpServerOptions {
  /** Local OpenDive HTTP server base URL (default: http://127.0.0.1:8765). */
  serverUrl?: string;
  /**
   * Execution transport preference:
   * - "session": use the DesktopSession directly (default for constructor & standalone CLI)
   * - "http": always proxy via the local OpenDive HTTP server
   * - "auto": prefer live HTTP server when reachable, otherwise fall back to DesktopSession
   */
  mode?: McpTransportMode;
  /** Native platform selector for standalone stdio server ("auto" | "macos" | "sandbox"). */
  platform?: McpPlatformMode;
  /** Read-only safety mode: hides mutating tools and hard-rejects them with READ_ONLY_MODE. */
  readOnly?: boolean;
  /** Optional allowlist of apps (combined strictly with guardrails.json). */
  allowApps?: string[];
  /** Optional denylist of apps (combined strictly with guardrails.json). */
  denyApps?: string[];
  /** Explicitly opt in to terminal/script-engine apps and cmd+space / ctrl+` shortcuts (default: false). */
  allowTerminal?: boolean;
  /** Explicit path to opendive-mac-bridge binary. */
  bridgePath?: string;
  /** Persistent data directory (state.json, guardrails.json, history.sqlite3). */
  dataDir?: string;
  /** Headless confirmation mode ("fail_closed" default for standalone CLI, "interactive" optional). */
  headlessConfirmation?: HeadlessConfirmationMode;
  /** Optional fetch implementation for HTTP mode (injectable for tests). */
  fetchImpl?: typeof fetch;
  /** Optional provider resolver override (used by read-only opendive_ask_screen). */
  providerResolver?: (spec: string, env?: NodeJS.ProcessEnv, settings?: Partial<OpenDiveSettings>) => PlannerProvider;
  /** HTTP request timeout in milliseconds (default: 10000). */
  httpTimeoutMs?: number;
}

interface McpToolAnnotations {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

interface JsonSchemaProperty {
  type: "string" | "number" | "boolean" | "array";
  description?: string;
  enum?: readonly string[];
  items?: { type: "string" | "number" | "boolean" };
}

export interface McpToolDefinition {
  name: string;
  description: string;
  annotations: McpToolAnnotations;
  inputSchema: {
    type: "object";
    properties: Record<string, JsonSchemaProperty>;
    required?: readonly string[];
    additionalProperties: false;
  };
}

export const MCP_TOOLS: McpToolDefinition[] = [
  {
    name: "opendive_permissions",
    description: "Inspect macOS TCC permissions (Screen Recording, Accessibility, Secure Event Input), native bridge status, and active MCP security policies without triggering popups.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false
    }
  },
  {
    name: "opendive_list_windows",
    description: "List visible desktop windows with canonical CGWindowID, pid, app, bundleId, title, bounds, and state. Titles and bounds are stripped for privacy-blocked or incognito windows.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        app: { type: "string", description: "Optional case-insensitive app name or bundle ID filter." },
        includeMinimized: { type: "boolean", description: "Include minimized windows (default false)." }
      },
      additionalProperties: false
    }
  },
  {
    name: "opendive_observe",
    description: "Capture current desktop state or a specific background window, visible AX elements, and Privacy Shield status. Secret-like tokens in outbound text are redacted. Set includeImage=true to attach a compressed screenshot image content block (pixels cannot be regex-redacted).",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        includeImage: { type: "boolean", description: "Attach a compressed screenshot as an MCP image content block (default false)." },
        includeFrame: { type: "boolean", description: "Alias for includeImage (default false)." },
        windowId: { type: "string", description: "Target window canonical CGWindowID string from opendive_list_windows. Defaults to background mode when provided." },
        pid: { type: "number", description: "Target process ID. Defaults to background mode when provided." },
        background: { type: "boolean", description: "Run strictly in background without stealing focus, cursor, or clipboard. Defaults to true when windowId or pid is provided." },
        includeMenuBar: { type: "boolean", description: "Include target application's menu bar AX elements (default false)." }
      },
      additionalProperties: false
    }
  },
  {
    name: "opendive_som_inspect",
    description: "Inspect current desktop state or a specific background window and return a structured Set-of-Mark (#N) UI element summary with coordinates and window metadata. Set includeImage=true to attach a compressed screenshot image content block (pixels cannot be regex-redacted).",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "number", description: "Maximum number of SoM elements to return (default 40)." },
        filter: { type: "string", description: "Optional case-insensitive filter matching element role, label, or id." },
        includeImage: { type: "boolean", description: "Attach a compressed screenshot as an MCP image content block (default false)." },
        includeFrame: { type: "boolean", description: "Alias for includeImage (default false)." },
        windowId: { type: "string", description: "Target window canonical CGWindowID string from opendive_list_windows. Defaults to background mode when provided." },
        pid: { type: "number", description: "Target process ID. Defaults to background mode when provided." },
        background: { type: "boolean", description: "Run strictly in background without stealing focus, cursor, or clipboard. Defaults to true when windowId or pid is provided." }
      },
      additionalProperties: false
    }
  },
  {
    name: "opendive_ask_screen",
    description: "Read-only visual screen Q&A: analyzes the current screen and returns an answer without moving the mouse or pressing keys.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    inputSchema: {
      type: "object",
      properties: {
        question: { type: "string", description: "Question about what is currently visible on screen." }
      },
      required: ["question"],
      additionalProperties: false
    }
  },
  {
    name: "opendive_list_macros",
    description: "List saved 0ms local macros / replayable workflows.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        q: { type: "string", description: "Optional search query matching macro name, trigger, or description." }
      },
      additionalProperties: false
    }
  },
  {
    name: "opendive_history_query",
    description: "Query local SQLite task history and step-by-step execution records (outbound secrets redacted).",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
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
      },
      additionalProperties: false
    }
  },
  {
    name: "opendive_browser_tabs",
    description: "List open browser tabs (read-only) or switch to a target tab (disabled under --read-only). Uses direct browser bridge in session mode and /api/browser/* in http mode.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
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
      },
      additionalProperties: false
    }
  },
  {
    name: "opendive_click",
    description: "Click a UI element by unredacted elementId (AX-press first) or screen coordinates through OpenDive's full Safety Gate. Supports background window targeting via windowId/pid/background/pageId.",
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        elementId: { type: "string", description: "Element ID from opendive_observe or opendive_som_inspect." },
        x: { type: "number", description: "Target X coordinate." },
        y: { type: "number", description: "Target Y coordinate." },
        button: { type: "string", enum: ["left", "right", "middle"], description: "Mouse button (default 'left')." },
        clicks: { type: "number", description: "Number of clicks (1-3, default 1)." },
        windowId: { type: "string", description: "Target window canonical CGWindowID string from opendive_list_windows. Defaults to background mode when provided." },
        pid: { type: "number", description: "Target process ID. Defaults to background mode when provided." },
        background: { type: "boolean", description: "Run strictly in background without stealing focus, cursor, or clipboard. Defaults to true when windowId or pid is provided." },
        pageId: { type: "string", description: "Optional CDP target page ID for background browser click." }
      },
      additionalProperties: false
    }
  },
  {
    name: "opendive_type",
    description: "Type text into an element (AX-set-value first) or focused field. When submit=true, Enter submission safety is explicitly evaluated in Node before dispatching. Supports background window targeting via windowId/pid/background/pageId.",
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", description: "Text to enter." },
        elementId: { type: "string", description: "Optional target element ID from opendive_observe or opendive_som_inspect." },
        x: { type: "number", description: "Optional target X coordinate to focus before typing." },
        y: { type: "number", description: "Optional target Y coordinate to focus before typing." },
        submit: { type: "boolean", description: "If true, evaluate Enter submit safety and press Enter after typing." },
        windowId: { type: "string", description: "Target window canonical CGWindowID string from opendive_list_windows. Defaults to background mode when provided." },
        pid: { type: "number", description: "Target process ID. Defaults to background mode when provided." },
        background: { type: "boolean", description: "Run strictly in background without stealing focus, cursor, or clipboard. Defaults to true when windowId or pid is provided." },
        pageId: { type: "string", description: "Optional CDP target page ID for background browser input." }
      },
      required: ["text"],
      additionalProperties: false
    }
  },
  {
    name: "opendive_press_key",
    description: "Press a keyboard key or shortcut chord (MCP mode blocks Spotlight cmd+space and IDE terminal ctrl+` unless --allow-terminal; cmd+` remains allowed). Supports background window targeting via windowId/pid/background/pageId.",
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        key: { type: "string", description: "Key name or chord (e.g. 'enter', 'tab', 'a', 'cmd+c')." },
        modifiers: { type: "array", items: { type: "string" }, description: "Optional modifier keys (e.g. ['cmd', 'shift'])." },
        windowId: { type: "string", description: "Target window canonical CGWindowID string from opendive_list_windows. Defaults to background mode when provided." },
        pid: { type: "number", description: "Target process ID. Defaults to background mode when provided." },
        background: { type: "boolean", description: "Run strictly in background without stealing focus, cursor, or clipboard. Defaults to true when windowId or pid is provided." },
        pageId: { type: "string", description: "Optional CDP target page ID for background browser key press." }
      },
      required: ["key"],
      additionalProperties: false
    }
  },
  {
    name: "opendive_scroll",
    description: "Scroll vertically/horizontally at the current cursor or specified screen coordinates. Supports background window targeting via windowId/pid/background/pageId.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        deltaY: { type: "number", description: "Vertical scroll delta (negative scrolls down)." },
        deltaX: { type: "number", description: "Optional horizontal scroll delta." },
        x: { type: "number", description: "Optional X coordinate to move to before scrolling." },
        y: { type: "number", description: "Optional Y coordinate to move to before scrolling." },
        windowId: { type: "string", description: "Target window canonical CGWindowID string from opendive_list_windows. Defaults to background mode when provided." },
        pid: { type: "number", description: "Target process ID. Defaults to background mode when provided." },
        background: { type: "boolean", description: "Run strictly in background without stealing focus, cursor, or clipboard. Defaults to true when windowId or pid is provided." },
        pageId: { type: "string", description: "Optional CDP target page ID for background browser scroll." }
      },
      required: ["deltaY"],
      additionalProperties: false
    }
  },
  {
    name: "opendive_open_app",
    description: "Launch or focus an application after checking target-app Privacy Shield, guardrails, and MCP terminal/allow/deny policies.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        app: { type: "string", description: "Application name, .app path, or bundle identifier." }
      },
      required: ["app"],
      additionalProperties: false
    }
  },
  {
    name: "opendive_open_url",
    description: "Open an http:// or https:// URL in the default browser (non-HTTP schemes are strictly blocked).",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "http:// or https:// URL to open." }
      },
      required: ["url"],
      additionalProperties: false
    }
  },
  {
    name: "opendive_prompt",
    description: "Run a natural-language voice/text instruction through OpenDive's instant grammar or streaming planner.",
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    inputSchema: {
      type: "object",
      properties: { prompt: { type: "string" } },
      required: ["prompt"],
      additionalProperties: false
    }
  },
  {
    name: "opendive_execute_dsl",
    description: "Execute one or more OpenDive line-oriented DSL commands (move, click, text, pen1, text1, confirm, release, etc.) through the Safety Gate.",
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        lines: { type: "array", items: { type: "string" } }
      },
      required: ["lines"],
      additionalProperties: false
    }
  },
  {
    name: "opendive_annotate",
    description: "Place a frosted glass annotation card (text1) on screen without moving the user's mouse.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        x: { type: "number" },
        y: { type: "number" },
        text: { type: "string" },
        color: { type: "string" }
      },
      required: ["x", "y", "text"],
      additionalProperties: false
    }
  },
  {
    name: "opendive_clear_annotations",
    description: "Clear all active Inkwash strokes and frosted glass annotations.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false
    }
  },
  {
    name: "opendive_run_macro",
    description: "Replay a saved 0ms local macro by ID, name, or trigger phrase through the Safety Gate.",
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Saved macro ID." },
        name: { type: "string", description: "Macro name or trigger phrase (used if id is omitted)." }
      },
      additionalProperties: false
    }
  },
  {
    name: "opendive_stop",
    description: "Trigger emergency stop (equivalent to Esc × 2) and release all held keys & mouse buttons.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false
    }
  }
];

const MCP_TOOL_MAP = new Map<string, McpToolDefinition>(MCP_TOOLS.map((t) => [t.name, t]));

// Tools always permitted in --read-only mode (opendive_browser_tabs additionally rejects action="switch")
const READ_ONLY_VISIBLE_TOOLS = new Set<string>([
  "opendive_permissions",
  "opendive_list_windows",
  "opendive_observe",
  "opendive_som_inspect",
  "opendive_ask_screen",
  "opendive_list_macros",
  "opendive_history_query",
  "opendive_browser_tabs",
  "opendive_stop"
]);

const MUTATING_TOOLS = new Set<string>([
  "opendive_click",
  "opendive_type",
  "opendive_press_key",
  "opendive_scroll",
  "opendive_open_app",
  "opendive_open_url",
  "opendive_prompt",
  "opendive_execute_dsl",
  "opendive_annotate",
  "opendive_clear_annotations",
  "opendive_run_macro"
]);

const BYPASS_QUEUE_TOOLS = new Set<string>(["opendive_permissions", "opendive_stop"]);

interface McpContentBlocksResult {
  __mcpContentBlocks: true;
  payload: Record<string, unknown>;
  image?: { data: string; mimeType: string };
}

function isMcpContentBlocksResult(val: unknown): val is McpContentBlocksResult {
  return (
    typeof val === "object" &&
    val !== null &&
    (val as { __mcpContentBlocks?: unknown }).__mcpContentBlocks === true
  );
}

interface HttpCallResult<T = Record<string, unknown>> {
  ok: boolean;
  status: number;
  offline: boolean;
  data?: T;
  error?: string;
}

class JsonRpcError extends Error {
  constructor(
    public readonly code: number,
    message: string
  ) {
    super(message);
    this.name = "JsonRpcError";
  }
}

function isToolFailurePayload(output: unknown): boolean {
  return (
    typeof output === "object" &&
    output !== null &&
    "ok" in output &&
    (output as { ok?: unknown }).ok === false
  );
}

function parseImageDataUrl(dataUrl?: string): { data: string; mimeType: string } | null {
  if (typeof dataUrl !== "string") return null;
  const match = /^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/.exec(dataUrl.trim());
  if (!match) return null;
  const data = match[2].trim();
  if (!data) return null;
  return { mimeType: match[1].toLowerCase(), data };
}

interface BackgroundTargetArgs {
  windowId?: string;
  pid?: number;
  background?: boolean;
  pageId?: string;
  includeMenuBar?: boolean;
  hasBackgroundRequest: boolean;
}

function extractBackgroundTargetArgs(args: Record<string, unknown>): BackgroundTargetArgs {
  const windowId =
    typeof args.windowId === "string" && args.windowId.trim() ? args.windowId.trim() : undefined;
  const pid =
    typeof args.pid === "number" && Number.isFinite(args.pid) ? args.pid : undefined;
  const pageId =
    typeof args.pageId === "string" && args.pageId.trim() ? args.pageId.trim() : undefined;
  const explicitBackground = typeof args.background === "boolean" ? args.background : undefined;
  const background =
    explicitBackground !== undefined
      ? explicitBackground
      : windowId !== undefined || pid !== undefined
        ? true
        : undefined;
  const includeMenuBar =
    typeof args.includeMenuBar === "boolean" ? args.includeMenuBar : undefined;
  const hasBackgroundRequest =
    windowId !== undefined || pid !== undefined || explicitBackground === true;

  return {
    ...(windowId !== undefined ? { windowId } : {}),
    ...(pid !== undefined ? { pid } : {}),
    ...(background !== undefined ? { background } : {}),
    ...(pageId !== undefined ? { pageId } : {}),
    ...(includeMenuBar !== undefined ? { includeMenuBar } : {}),
    hasBackgroundRequest
  };
}

function extractWindowBounds(
  win: WindowInfo
): { x: number; y: number; width: number; height: number } | undefined {
  if (win.privacyBlocked || win.isPrivateOrIncognito) return undefined;
  const maybeBounds = (
    win as WindowInfo & {
      bounds?: { x?: number; y?: number; width?: number; height?: number };
    }
  ).bounds;
  if (
    maybeBounds &&
    typeof maybeBounds.x === "number" &&
    typeof maybeBounds.y === "number" &&
    typeof maybeBounds.width === "number" &&
    typeof maybeBounds.height === "number"
  ) {
    return {
      x: maybeBounds.x,
      y: maybeBounds.y,
      width: maybeBounds.width,
      height: maybeBounds.height
    };
  }
  if (
    typeof win.x === "number" &&
    typeof win.y === "number" &&
    typeof win.width === "number" &&
    typeof win.height === "number"
  ) {
    return { x: win.x, y: win.y, width: win.width, height: win.height };
  }
  return undefined;
}

function validateToolArgs(tool: McpToolDefinition, rawArgs: unknown): Record<string, unknown> {
  if (rawArgs === undefined) {
    if (tool.inputSchema.required && tool.inputSchema.required.length > 0) {
      throw new JsonRpcError(
        -32602,
        `Invalid params for "${tool.name}": missing required field "${tool.inputSchema.required[0]}"`
      );
    }
    return {};
  }
  if (!rawArgs || typeof rawArgs !== "object" || Array.isArray(rawArgs)) {
    throw new JsonRpcError(-32602, `Invalid params for "${tool.name}": arguments must be an object`);
  }
  const args = rawArgs as Record<string, unknown>;
  const props = tool.inputSchema.properties;

  for (const key of Object.keys(args)) {
    if (!(key in props)) {
      throw new JsonRpcError(
        -32602,
        `Invalid params for "${tool.name}": unknown property "${key}" (additionalProperties: false)`
      );
    }
  }

  for (const reqKey of tool.inputSchema.required ?? []) {
    if (!(reqKey in args) || args[reqKey] === undefined) {
      throw new JsonRpcError(
        -32602,
        `Invalid params for "${tool.name}": missing required property "${reqKey}"`
      );
    }
  }

  for (const [key, value] of Object.entries(args)) {
    if (value === undefined) continue;
    const schema = props[key];
    if (!schema) continue;

    switch (schema.type) {
      case "string":
        if (typeof value !== "string") {
          throw new JsonRpcError(-32602, `Invalid params for "${tool.name}": "${key}" must be a string`);
        }
        if (schema.enum && !schema.enum.includes(value)) {
          throw new JsonRpcError(
            -32602,
            `Invalid params for "${tool.name}": "${key}" must be one of ${schema.enum.join(", ")}`
          );
        }
        break;
      case "number":
        if (typeof value !== "number" || !Number.isFinite(value)) {
          throw new JsonRpcError(-32602, `Invalid params for "${tool.name}": "${key}" must be a finite number`);
        }
        break;
      case "boolean":
        if (typeof value !== "boolean") {
          throw new JsonRpcError(-32602, `Invalid params for "${tool.name}": "${key}" must be a boolean`);
        }
        break;
      case "array":
        if (!Array.isArray(value)) {
          throw new JsonRpcError(-32602, `Invalid params for "${tool.name}": "${key}" must be an array`);
        }
        if (schema.items) {
          for (let i = 0; i < value.length; i++) {
            const item = value[i];
            if (typeof item !== schema.items.type) {
              throw new JsonRpcError(
                -32602,
                `Invalid params for "${tool.name}": "${key}[${i}]" must be a ${schema.items.type}`
              );
            }
          }
        }
        break;
    }
  }

  return args;
}

function formatDeterministicScreenAnswer(question: string, snapshot: DesktopSnapshot): string {
  const fw = redactWindowInfo(snapshot.frontmostWindow);
  const winDesc = fw
    ? `${fw.app}${fw.title ? ` ("${fw.title}")` : ""}`
    : "No focused window";
  const otherWindows = snapshot.windows
    .filter((w) => !fw || w.id !== fw.id)
    .slice(0, 5)
    .map((w) => {
      const rw = redactWindowInfo(w)!;
      return `${rw.app} ("${rw.title}")`;
    });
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
    const safeEl = redactAxElement(el);
    const center = getElementCenter(el);
    const valPart = safeEl.value ? ` value="${safeEl.value}"` : "";
    return `[#${safeEl.somId}] ${safeEl.role} "${safeEl.label}"${valPart} at (${center.x},${center.y})`;
  });

  const parts = [
    `Frontmost window: ${winDesc} (${snapshot.dimensions.width}x${snapshot.dimensions.height}, cursor at ${snapshot.cursor.x},${snapshot.cursor.y}).`,
    otherWindows.length > 0 ? `Background windows: ${otherWindows.join(", ")}.` : "",
    elementLines.length > 0
      ? `Visible UI elements (${visible.length} total): ${elementLines.join("; ")}.`
      : "No non-secure UI elements detected in the current snapshot."
  ].filter(Boolean);

  return redactSecretText(parts.join(" "));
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

interface QueuedTask {
  idKey: string | null;
  controller: AbortController;
  cancelled: boolean;
  execute: () => Promise<JsonRpcResponse | null>;
  resolve: (resp: JsonRpcResponse | null) => void;
  reqId: string | number | null;
}

function getAbortReasonMessage(signal?: AbortSignal): string {
  if (!signal) return "Request cancelled";
  const reason = signal.reason;
  if (reason instanceof Error && reason.message) return reason.message;
  if (typeof reason === "string" && reason.trim()) return reason.trim();
  return "Request cancelled";
}

function bridgeAbortSignal(
  externalSignal: AbortSignal | undefined,
  controller: AbortController
): () => void {
  if (!externalSignal) return () => {};
  const onAbort = () => {
    if (!controller.signal.aborted) {
      controller.abort(externalSignal.reason ?? new Error("Request cancelled"));
    }
  };
  if (externalSignal.aborted) {
    onAbort();
    return () => {};
  }
  externalSignal.addEventListener("abort", onAbort, { once: true });
  return () => {
    externalSignal.removeEventListener("abort", onAbort);
  };
}

function createAbortedToolResponse(id: string | number | null, reason = "Request cancelled"): JsonRpcResponse {
  return {
    jsonrpc: "2.0",
    id,
    result: {
      content: [
        {
          type: "text",
          text: JSON.stringify({ ok: false, code: "ABORTED", error: reason }, null, 2)
        }
      ],
      isError: true
    }
  };
}

function formatJsonRpcFrame(payload: string, framing: StdioJsonRpcFraming): Buffer {
  if (framing === "content-length") {
    const body = Buffer.from(payload, "utf8");
    const header = Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "utf8");
    return Buffer.concat([header, body]);
  }
  return Buffer.from(`${payload}\n`, "utf8");
}

function resolveDefaultDataDir(): string {
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library/Application Support/OpenDive");
  }
  return path.join(os.homedir(), ".opendive");
}

export class OpenDiveMcpServer {
  private readonly serverUrl: string;
  private readonly mode: McpTransportMode;
  private readonly platform: McpPlatformMode;
  private readOnly: boolean;
  private readonly allowApps: string[];
  private readonly denyApps: string[];
  private readonly allowTerminal: boolean;
  private readonly fetchImpl: typeof fetch;
  private readonly providerResolver: (
    spec: string,
    env?: NodeJS.ProcessEnv,
    settings?: Partial<OpenDiveSettings>
  ) => PlannerProvider;
  private readonly httpTimeoutMs: number;
  private readonly activeControllers = new Map<string, AbortController>();
  private readonly queue: QueuedTask[] = [];
  private processingQueue = false;
  private closeCallback?: () => Promise<void> | void;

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
    this.platform = options.platform ?? (session.getAdapter().platform === "macos" ? "macos" : "sandbox");
    this.readOnly = Boolean(options.readOnly);
    this.allowApps = Array.isArray(options.allowApps) ? [...options.allowApps] : [];
    this.denyApps = Array.isArray(options.denyApps) ? [...options.denyApps] : [];
    this.allowTerminal = Boolean(options.allowTerminal);
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.providerResolver =
      options.providerResolver ?? ((spec, env, settings) => resolveProvider(spec, env, settings));
    this.httpTimeoutMs = options.httpTimeoutMs ?? 10_000;
  }

  /** Dynamically toggles read-only safety mode without restarting queued requests. */
  setReadOnly(value: boolean): void {
    this.readOnly = Boolean(value);
  }

  /** Returns whether read-only safety mode is currently enabled. */
  isReadOnly(): boolean {
    return this.readOnly;
  }

  /** Attaches a cleanup callback invoked by `close()` (used by startMcpStdioServer). */
  setCloseCallback(cb: () => Promise<void> | void): void {
    this.closeCallback = cb;
  }

  /** Gracefully stops the server, cancels queued requests, and runs attached cleanup hooks. */
  async close(): Promise<void> {
    while (this.queue.length > 0) {
      const task = this.queue.shift()!;
      task.cancelled = true;
      task.controller.abort(new Error("Server closed"));
      if (task.idKey) this.activeControllers.delete(task.idKey);
      task.resolve(task.reqId !== null ? createAbortedToolResponse(task.reqId, "Server closed") : null);
    }
    for (const ctrl of this.activeControllers.values()) {
      ctrl.abort(new Error("Server closed"));
    }
    this.activeControllers.clear();
    if (this.closeCallback) {
      const cb = this.closeCallback;
      this.closeCallback = undefined;
      await cb();
    }
  }

  private getVisibleTools(): McpToolDefinition[] {
    if (!this.readOnly) return MCP_TOOLS;
    return MCP_TOOLS.filter((t) => READ_ONLY_VISIBLE_TOOLS.has(t.name));
  }

  async handleRequest(
    req: JsonRpcRequest,
    options?: { signal?: AbortSignal }
  ): Promise<JsonRpcResponse | null> {
    if (!req || typeof req !== "object") {
      return {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Invalid Request" }
      };
    }

    // Notifications (no id)
    if (req.method === "notifications/cancelled") {
      this.handleCancelledNotification(req.params);
      return null;
    }
    if (req.method === "notifications/initialized" || req.id === undefined) {
      return null;
    }

    const reqId = req.id;

    // Bypass queue for control/metadata requests
    if (req.method === "initialize") {
      const requested =
        typeof req.params?.protocolVersion === "string" ? req.params.protocolVersion.trim() : "";
      const negotiated = (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
        ? requested
        : SUPPORTED_PROTOCOL_VERSIONS[0];
      return {
        jsonrpc: "2.0",
        id: reqId,
        result: {
          protocolVersion: negotiated,
          serverInfo: { name: "opendive", version: OPENDIVE_SERVER_VERSION },
          capabilities: { tools: {} }
        }
      };
    }

    if (req.method === "ping") {
      return { jsonrpc: "2.0", id: reqId, result: {} };
    }

    if (req.method === "tools/list") {
      return {
        jsonrpc: "2.0",
        id: reqId,
        result: { tools: this.getVisibleTools() }
      };
    }

    if (req.method !== "tools/call") {
      return {
        jsonrpc: "2.0",
        id: reqId,
        error: { code: -32601, message: `Method not found: ${req.method}` }
      };
    }

    // Validate tool existence & arguments strictly BEFORE queueing (-32602)
    const rawName = req.params?.name;
    if (typeof rawName !== "string" || !rawName.trim()) {
      return {
        jsonrpc: "2.0",
        id: reqId,
        error: { code: -32602, message: "Invalid params: tool 'name' must be a non-empty string" }
      };
    }
    const name = rawName.trim();
    const toolDef = MCP_TOOL_MAP.get(name);
    if (!toolDef) {
      return {
        jsonrpc: "2.0",
        id: reqId,
        error: { code: -32602, message: `Unknown tool: ${name}` }
      };
    }

    let validatedArgs: Record<string, unknown>;
    try {
      validatedArgs = validateToolArgs(toolDef, req.params?.arguments);
    } catch (err) {
      if (err instanceof JsonRpcError) {
        return {
          jsonrpc: "2.0",
          id: reqId,
          error: { code: err.code, message: err.message }
        };
      }
      return {
        jsonrpc: "2.0",
        id: reqId,
        error: { code: -32602, message: err instanceof Error ? err.message : String(err) }
      };
    }

    // Respect pre-aborted caller signal before running or queueing tool calls
    if (options?.signal?.aborted) {
      return createAbortedToolResponse(reqId, getAbortReasonMessage(options.signal));
    }

    // Bypass FIFO queue for opendive_permissions and opendive_stop
    if (BYPASS_QUEUE_TOOLS.has(name)) {
      const controller = new AbortController();
      const idKey = reqId !== null ? String(reqId) : null;
      if (idKey) this.activeControllers.set(idKey, controller);
      const detachExternalAbort = bridgeAbortSignal(options?.signal, controller);
      try {
        return await this.executeToolCall(reqId, name, validatedArgs, controller.signal);
      } finally {
        detachExternalAbort();
        if (idKey && this.activeControllers.get(idKey) === controller) {
          this.activeControllers.delete(idKey);
        }
      }
    }

    // Strictly serialize all DesktopSession-touching tool calls in a FIFO queue
    const controller = new AbortController();
    const idKey = reqId !== null ? String(reqId) : null;
    if (idKey) this.activeControllers.set(idKey, controller);

    const externalSignal = options?.signal;
    let detachExternalAbort = () => {};
    let settled = false;

    return await new Promise<JsonRpcResponse | null>((resolve) => {
      const settle = (resp: JsonRpcResponse | null) => {
        if (settled) return;
        settled = true;
        detachExternalAbort();
        if (idKey && this.activeControllers.get(idKey) === controller) {
          this.activeControllers.delete(idKey);
        }
        resolve(resp);
      };

      const task: QueuedTask = {
        idKey,
        controller,
        cancelled: false,
        reqId,
        resolve: settle,
        execute: async () => {
          try {
            return await this.executeToolCall(reqId, name, validatedArgs, controller.signal);
          } finally {
            detachExternalAbort();
            if (idKey && this.activeControllers.get(idKey) === controller) {
              this.activeControllers.delete(idKey);
            }
          }
        }
      };

      if (externalSignal) {
        const onExternalAbort = () => {
          const reason = getAbortReasonMessage(externalSignal);
          if (!controller.signal.aborted) {
            controller.abort(externalSignal.reason ?? new Error(reason));
          }
          const qIdx = this.queue.indexOf(task);
          if (qIdx !== -1) {
            this.queue.splice(qIdx, 1);
            task.cancelled = true;
            settle(task.reqId !== null ? createAbortedToolResponse(task.reqId, reason) : null);
          }
        };
        externalSignal.addEventListener("abort", onExternalAbort, { once: true });
        detachExternalAbort = () => {
          externalSignal.removeEventListener("abort", onExternalAbort);
        };
      }

      this.queue.push(task);
      void this.drainQueue();
    });
  }

  private handleCancelledNotification(params?: Record<string, unknown>): void {
    const rawId = params?.requestId;
    if (rawId === undefined || rawId === null) return;
    const idKey = String(rawId);
    const reason =
      typeof params?.reason === "string" && params.reason.trim()
        ? params.reason.trim()
        : "Cancelled by client";

    // Remove from FIFO queue immediately if not started yet
    const qIdx = this.queue.findIndex((t) => t.idKey === idKey);
    if (qIdx !== -1) {
      const [task] = this.queue.splice(qIdx, 1);
      task.cancelled = true;
      task.controller.abort(new Error(reason));
      this.activeControllers.delete(idKey);
      task.resolve(task.reqId !== null ? createAbortedToolResponse(task.reqId, reason) : null);
      return;
    }

    const active = this.activeControllers.get(idKey);
    if (active) {
      active.abort(new Error(reason));
    }
  }

  private async drainQueue(): Promise<void> {
    if (this.processingQueue) return;
    this.processingQueue = true;
    try {
      while (this.queue.length > 0) {
        const task = this.queue.shift()!;
        if (task.cancelled || task.controller.signal.aborted) {
          if (task.idKey && this.activeControllers.get(task.idKey) === task.controller) {
            this.activeControllers.delete(task.idKey);
          }
          task.resolve(
            task.reqId !== null
              ? createAbortedToolResponse(task.reqId, getAbortReasonMessage(task.controller.signal))
              : null
          );
          continue;
        }
        try {
          const resp = await task.execute();
          task.resolve(resp);
        } catch (err) {
          task.resolve({
            jsonrpc: "2.0",
            id: task.reqId,
            result: {
              content: [
                {
                  type: "text",
                  text: JSON.stringify(
                    {
                      ok: false,
                      code: task.controller.signal.aborted ? "ABORTED" : "EXECUTION_ERROR",
                      error: err instanceof Error ? err.message : String(err)
                    },
                    null,
                    2
                  )
                }
              ],
              isError: true
            }
          });
        }
      }
    } finally {
      this.processingQueue = false;
    }
  }

  private async executeToolCall(
    reqId: string | number | null,
    name: string,
    args: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<JsonRpcResponse> {
    if (signal.aborted) {
      return createAbortedToolResponse(reqId, getAbortReasonMessage(signal));
    }

    if (this.readOnly) {
      if (MUTATING_TOOLS.has(name)) {
        return this.buildToolJsonResponse(reqId, {
          ok: false,
          code: "READ_ONLY_MODE",
          error: `Tool "${name}" is disabled in --read-only mode.`
        });
      }
      if (name === "opendive_browser_tabs" && args.action === "switch") {
        return this.buildToolJsonResponse(reqId, {
          ok: false,
          code: "READ_ONLY_MODE",
          action: "switch",
          error: "Browser tab switching is disabled in --read-only mode."
        });
      }
    }

    try {
      const output = await this.dispatchTool(name, args, signal);
      if (isMcpContentBlocksResult(output)) {
        const isError = isToolFailurePayload(output.payload);
        const content: Array<
          | { type: "text"; text: string }
          | { type: "image"; data: string; mimeType: string }
        > = [{ type: "text", text: JSON.stringify(output.payload, null, 2) }];
        if (output.image) {
          content.push({
            type: "image",
            data: output.image.data,
            mimeType: output.image.mimeType
          });
        }
        return {
          jsonrpc: "2.0",
          id: reqId,
          result: {
            content,
            ...(isError ? { isError: true } : {})
          }
        };
      }
      return this.buildToolJsonResponse(reqId, output);
    } catch (err) {
      if (err instanceof JsonRpcError) {
        return {
          jsonrpc: "2.0",
          id: reqId,
          error: { code: err.code, message: err.message }
        };
      }
      const message = err instanceof Error ? err.message : String(err);
      return this.buildToolJsonResponse(reqId, {
        ok: false,
        code: signal.aborted ? "ABORTED" : "EXECUTION_ERROR",
        error: message
      });
    }
  }

  private buildToolJsonResponse(reqId: string | number | null, output: unknown): JsonRpcResponse {
    const isError = isToolFailurePayload(output);
    return {
      jsonrpc: "2.0",
      id: reqId,
      result: {
        content: [{ type: "text", text: JSON.stringify(output, null, 2) }],
        ...(isError ? { isError: true } : {})
      }
    };
  }

  private async requestHttp<T = Record<string, unknown>>(
    endpoint: string,
    init: RequestInit = {},
    timeoutOverrideMs?: number,
    externalSignal?: AbortSignal
  ): Promise<HttpCallResult<T>> {
    const controller = new AbortController();
    const onExternalAbort = () => controller.abort(externalSignal?.reason);
    if (externalSignal) {
      if (externalSignal.aborted) {
        return {
          ok: false,
          status: 0,
          offline: false,
          error: "Operation cancelled"
        };
      }
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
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
      if (externalSignal) {
        externalSignal.removeEventListener("abort", onExternalAbort);
      }
    }
  }

  private async isHttpServerReachable(signal?: AbortSignal): Promise<boolean> {
    if (this.mode === "session") return false;
    const res = await this.requestHttp<{ ok?: boolean }>(
      "/api/health",
      {},
      Math.min(this.httpTimeoutMs, 1500),
      signal
    );
    return res.ok && Boolean(res.data?.ok);
  }

  private async shouldUseHttp(signal?: AbortSignal): Promise<boolean> {
    if (this.mode === "http") return true;
    if (this.mode === "auto") return await this.isHttpServerReachable(signal);
    return false;
  }

  private async dispatchTool(
    name: string,
    args: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<unknown> {
    switch (name) {
      case "opendive_permissions":
        return await this.handlePermissions();
      case "opendive_list_windows":
        return await this.handleListWindows(args, signal);
      case "opendive_observe":
        return await this.handleObserve(args, signal);
      case "opendive_som_inspect":
        return await this.handleSomInspect(args, signal);
      case "opendive_ask_screen":
        return await this.handleAskScreen(args, signal);
      case "opendive_list_macros":
        return await this.handleListMacros(args, signal);
      case "opendive_history_query":
        return await this.handleHistoryQuery(args, signal);
      case "opendive_browser_tabs":
        return await this.handleBrowserTabs(args, signal);
      case "opendive_click":
        return await this.handleClick(args, signal);
      case "opendive_type":
        return await this.handleType(args, signal);
      case "opendive_press_key":
        return await this.handlePressKey(args, signal);
      case "opendive_scroll":
        return await this.handleScroll(args, signal);
      case "opendive_open_app":
        return await this.handleOpenApp(args, signal);
      case "opendive_open_url":
        return await this.handleOpenUrl(args, signal);
      case "opendive_prompt":
        return await this.handlePrompt(args, signal);
      case "opendive_execute_dsl":
        return await this.handleExecuteDsl(args, signal);
      case "opendive_annotate":
        return await this.handleAnnotate(args, signal);
      case "opendive_clear_annotations":
        return await this.handleClearAnnotations(signal);
      case "opendive_run_macro":
        return await this.handleRunMacro(args, signal);
      case "opendive_stop":
        return await this.handleStop();
      default:
        throw new JsonRpcError(-32602, `Unknown tool: ${name}`);
    }
  }

  private async handlePermissions(): Promise<unknown> {
    const adapter = this.session.getAdapter();
    const readBridgeStatus = (): BridgeStatusInfo | null => {
      if (adapter.platform !== "macos") return null;
      const macAdapter = adapter as DesktopAdapter & { getBridgeStatus?: () => BridgeStatusInfo };
      return typeof macAdapter.getBridgeStatus === "function"
        ? macAdapter.getBridgeStatus()
        : getBridgeStatus();
    };
    let bridgeStatus: BridgeStatusInfo | null = readBridgeStatus();
    let permissions: AdapterPermissionsInfo | { error: string } | null = null;
    const skipRpcWhileCompiling = Boolean(bridgeStatus?.compiling);
    if (!skipRpcWhileCompiling && typeof adapter.getPermissions === "function") {
      try {
        permissions = await adapter.getPermissions();
      } catch (err) {
        permissions = {
          error: err instanceof Error ? err.message : String(err)
        };
      }
    }

    const permInfo =
      permissions && "screenRecording" in permissions ? permissions : null;
    if (adapter.platform === "macos") {
      bridgeStatus = readBridgeStatus();
      if (
        permInfo?.source === "bridge" &&
        bridgeStatus &&
        !bridgeStatus.compiling &&
        bridgeStatus.state !== "ready"
      ) {
        bridgeStatus = {
          ...bridgeStatus,
          state: "ready",
          compiling: false
        };
      }
    }
    const screenRecording =
      typeof permInfo?.screenRecording === "boolean" ? permInfo.screenRecording : null;
    const accessibility =
      typeof permInfo?.accessibility === "boolean" ? permInfo.accessibility : null;
    const secureEventInput =
      typeof permInfo?.secureEventInput === "boolean" ? permInfo.secureEventInput : null;

    const engineStatus =
      adapter.platform === "sandbox"
        ? "sandbox"
        : bridgeStatus?.compiling
          ? "compiling"
          : permInfo?.source === "bridge"
            ? "ready"
            : permInfo?.source === "fallback"
              ? "fallback"
              : bridgeStatus?.state ?? "ready";

    const guidance: string[] = [];
    if (screenRecording === false || accessibility === false) {
      guidance.push(
        "Grant Screen Recording and Accessibility permissions to the host app (Claude Desktop / Cursor / Terminal) in System Settings -> Privacy & Security, then RESTART the host app so macOS 15+ refreshes its TCC cache."
      );
    }
    if (engineStatus === "compiling") {
      guidance.push("Native opendive-mac-bridge is currently compiling asynchronously in the background; retry shortly.");
    } else if (bridgeStatus?.hint && engineStatus !== "ready") {
      guidance.push(bridgeStatus.hint);
    }

    const mcpProfile = this.session.getMcpSecurityProfile();
    return {
      ok: true,
      platform: adapter.platform,
      configuredPlatform: this.platform,
      mode: this.mode,
      version: OPENDIVE_SERVER_VERSION,
      engineStatus,
      ...(bridgeStatus ? { bridge: bridgeStatus } : {}),
      ...(permissions ? { native: permissions } : {}),
      tcc: {
        screenRecording,
        accessibility,
        secureEventInput
      },
      security: {
        readOnly: this.readOnly,
        headlessConfirmation: this.session.getHeadlessConfirmation(),
        allowTerminal: mcpProfile ? Boolean(mcpProfile.allowTerminal) : this.allowTerminal,
        allowApps: mcpProfile?.allowApps ?? this.allowApps,
        denyApps: mcpProfile?.denyApps ?? this.denyApps
      },
      ...(guidance.length > 0 ? { guidance } : {})
    };
  }

  private buildHttpBackgroundUnsupported(toolName: string): Record<string, unknown> {
    return {
      ok: false,
      code: BACKGROUND_CONTROL_ERROR_CODES.HTTP_BACKGROUND_UNSUPPORTED,
      tool: toolName,
      mode: this.mode,
      error: `Background window control is not supported in --mode http for "${toolName}".`,
      hint: "Run the MCP server in standalone session mode (--mode session or omit --server-url) to use windowId, pid, or background targeting."
    };
  }

  private async handleListWindows(
    args: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<unknown> {
    if (this.mode === "http") {
      return this.buildHttpBackgroundUnsupported("opendive_list_windows");
    }

    const listOpts: ListWindowsOptions = {
      ...(typeof args.app === "string" && args.app.trim() ? { app: args.app.trim() } : {}),
      ...(typeof args.includeMinimized === "boolean" ? { includeMinimized: args.includeMinimized } : {})
    };

    const windows = await this.session.listWindows(listOpts);

    if (signal.aborted) {
      return { ok: false, code: "ABORTED", error: "Request cancelled" };
    }

    const redacted = redactWindowList(windows);
    return {
      ok: true,
      count: redacted.length,
      windows: redacted
    };
  }

  private async handleObserve(
    args: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<unknown> {
    const includeImage = Boolean(args.includeImage || args.includeFrame);
    const target = extractBackgroundTargetArgs(args);

    if (this.mode === "http" && target.hasBackgroundRequest) {
      return this.buildHttpBackgroundUnsupported("opendive_observe");
    }

    let snapshot: DesktopSnapshot | null = null;

    if (!target.hasBackgroundRequest && (await this.shouldUseHttp(signal))) {
      const res = await this.requestHttp<{ snapshot?: DesktopSnapshot }>("/api/state", {}, undefined, signal);
      if (!res.ok) {
        return {
          ok: false,
          code: signal.aborted ? "ABORTED" : "EXECUTION_ERROR",
          offline: res.offline,
          serverUrl: this.serverUrl,
          error: res.error
        };
      }
      snapshot = res.data?.snapshot ?? null;
    } else {
      snapshot = await this.session.observe({
        signal,
        ...(includeImage ? { maxBase64Chars: DEFAULT_MAX_IMAGE_BASE64_CHARS } : {}),
        ...(target.windowId !== undefined ? { windowId: target.windowId } : {}),
        ...(target.pid !== undefined ? { pid: target.pid } : {}),
        ...(target.background !== undefined ? { background: target.background } : {}),
        ...(target.includeMenuBar !== undefined ? { includeMenuBar: target.includeMenuBar } : {})
      });
    }

    if (!snapshot) {
      return { ok: false, code: "EXECUTION_ERROR", error: "No desktop snapshot available." };
    }

    // Clone & redact WITHOUT touching session internal lastSnapshot
    const redacted = redactDesktopSnapshot(snapshot);
    const imageBlock =
      includeImage && !snapshot.privacyBlocked ? parseImageDataUrl(snapshot.frameDataUrl) : null;

    // Never include raw frameDataUrl / thumbnailDataUrl in JSON text block
    const {
      frameDataUrl: _dropFrame,
      thumbnailDataUrl: _dropThumb,
      ...safePayload
    } = redacted;

    if (imageBlock) {
      return {
        __mcpContentBlocks: true,
        payload: {
          ok: true,
          ...safePayload,
          imageAttached: true
        },
        image: imageBlock
      } satisfies McpContentBlocksResult;
    }

    return safePayload;
  }

  private buildBackgroundActionTarget(target: BackgroundTargetArgs): AtomicActionTargetOptions {
    return {
      ...(target.windowId !== undefined ? { windowId: target.windowId } : {}),
      ...(target.pid !== undefined ? { pid: target.pid } : {}),
      ...(target.background !== undefined ? { background: target.background } : {}),
      ...(target.pageId !== undefined ? { pageId: target.pageId } : {})
    };
  }

  private async handleClick(args: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
    const target = extractBackgroundTargetArgs(args);
    if (this.mode === "http" && target.hasBackgroundRequest) {
      return this.buildHttpBackgroundUnsupported("opendive_click");
    }
    const bgTarget = this.buildBackgroundActionTarget(target);
    return await this.session.executeAtomicAction(
      {
        kind: "click",
        ...(typeof args.elementId === "string" ? { elementId: args.elementId } : {}),
        ...(typeof args.x === "number" ? { x: args.x } : {}),
        ...(typeof args.y === "number" ? { y: args.y } : {}),
        ...(args.button === "left" || args.button === "right" || args.button === "middle"
          ? { button: args.button }
          : {}),
        ...(typeof args.clicks === "number" ? { clicks: args.clicks } : {}),
        ...bgTarget
      },
      { signal }
    );
  }

  private async handleType(args: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
    const target = extractBackgroundTargetArgs(args);
    if (this.mode === "http" && target.hasBackgroundRequest) {
      return this.buildHttpBackgroundUnsupported("opendive_type");
    }
    const bgTarget = this.buildBackgroundActionTarget(target);
    return await this.session.executeAtomicAction(
      {
        kind: "type",
        text: String(args.text),
        ...(typeof args.elementId === "string" ? { elementId: args.elementId } : {}),
        ...(typeof args.x === "number" ? { x: args.x } : {}),
        ...(typeof args.y === "number" ? { y: args.y } : {}),
        ...(typeof args.submit === "boolean" ? { submit: args.submit } : {}),
        ...bgTarget
      },
      { signal }
    );
  }

  private async handlePressKey(args: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
    const target = extractBackgroundTargetArgs(args);
    if (this.mode === "http" && target.hasBackgroundRequest) {
      return this.buildHttpBackgroundUnsupported("opendive_press_key");
    }
    const bgTarget = this.buildBackgroundActionTarget(target);
    return await this.session.executeAtomicAction(
      {
        kind: "press_key",
        key: String(args.key),
        ...(Array.isArray(args.modifiers) ? { modifiers: args.modifiers.map(String) } : {}),
        ...bgTarget
      },
      { signal }
    );
  }

  private async handleScroll(args: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
    const target = extractBackgroundTargetArgs(args);
    if (this.mode === "http" && target.hasBackgroundRequest) {
      return this.buildHttpBackgroundUnsupported("opendive_scroll");
    }
    const bgTarget = this.buildBackgroundActionTarget(target);
    return await this.session.executeAtomicAction(
      {
        kind: "scroll",
        deltaY: Number(args.deltaY),
        ...(typeof args.deltaX === "number" ? { deltaX: args.deltaX } : {}),
        ...(typeof args.x === "number" ? { x: args.x } : {}),
        ...(typeof args.y === "number" ? { y: args.y } : {}),
        ...bgTarget
      },
      { signal }
    );
  }

  private async handleOpenApp(args: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
    return await this.session.executeAtomicAction(
      {
        kind: "open_app",
        app: String(args.app)
      },
      { signal }
    );
  }

  private async handleOpenUrl(args: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
    return await this.session.executeAtomicAction(
      {
        kind: "open_url",
        url: String(args.url)
      },
      { signal }
    );
  }

  private async handlePrompt(args: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
    const prompt = String(args.prompt ?? "").trim();
    if (!prompt) {
      return { ok: false, code: "EXECUTION_ERROR", error: "Prompt must be a non-empty string." };
    }
    if (await this.shouldUseHttp(signal)) {
      const res = await this.requestHttp(
        "/api/prompt",
        {
          method: "POST",
          body: JSON.stringify({ prompt, source: "mcp" })
        },
        undefined,
        signal
      );
      if (!res.ok) {
        return {
          ok: false,
          code: signal.aborted ? "ABORTED" : "EXECUTION_ERROR",
          offline: res.offline,
          serverUrl: this.serverUrl,
          error: res.error
        };
      }
      return res.data;
    }
    return await this.session.submitPrompt(prompt, "mcp");
  }

  private async handleExecuteDsl(
    args: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<unknown> {
    const lines = Array.isArray(args.lines) ? args.lines.map(String) : [];
    if (await this.shouldUseHttp(signal)) {
      const res = await this.requestHttp(
        "/api/dsl",
        {
          method: "POST",
          body: JSON.stringify({ lines, source: "mcp" })
        },
        undefined,
        signal
      );
      if (!res.ok) {
        return {
          ok: false,
          code: signal.aborted ? "ABORTED" : "EXECUTION_ERROR",
          offline: res.offline,
          serverUrl: this.serverUrl,
          error: res.error
        };
      }
      return res.data;
    }
    const results = await this.session.executeDslBatch(lines, "mcp", { signal });
    if (signal.aborted) {
      return { ok: false, code: "ABORTED", error: "DSL batch cancelled", results };
    }
    return { results };
  }

  private async handleAnnotate(
    args: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<unknown> {
    const x = Math.round(Number(args.x ?? 400));
    const y = Math.round(Number(args.y ?? 300));
    const color = String(args.color ?? "#38bdf8");
    const text = String(args.text ?? "Annotation");
    const line = `text1 ${color} 15 ${x},${y}:${text}`;
    if (await this.shouldUseHttp(signal)) {
      const res = await this.requestHttp<{ results?: unknown[] }>(
        "/api/dsl",
        {
          method: "POST",
          body: JSON.stringify({ lines: [line], source: "mcp" })
        },
        undefined,
        signal
      );
      if (!res.ok) {
        return {
          ok: false,
          code: signal.aborted ? "ABORTED" : "EXECUTION_ERROR",
          offline: res.offline,
          serverUrl: this.serverUrl,
          error: res.error
        };
      }
      const stateRes = await this.requestHttp<{ overlay?: unknown }>("/api/state", {}, undefined, signal);
      return { results: res.data?.results ?? [], overlay: stateRes.data?.overlay ?? null };
    }
    const results = await this.session.executeDslBatch([line], "mcp", { signal });
    return { results, overlay: this.session.getOverlayState() };
  }

  private async handleClearAnnotations(signal: AbortSignal): Promise<unknown> {
    if (await this.shouldUseHttp(signal)) {
      const res = await this.requestHttp(
        "/api/dsl",
        {
          method: "POST",
          body: JSON.stringify({ lines: ["erase all"], source: "mcp" })
        },
        undefined,
        signal
      );
      if (!res.ok) {
        return {
          ok: false,
          code: signal.aborted ? "ABORTED" : "EXECUTION_ERROR",
          offline: res.offline,
          serverUrl: this.serverUrl,
          error: res.error
        };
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
        return {
          ok: false,
          code: "EXECUTION_ERROR",
          offline: res.offline,
          serverUrl: this.serverUrl,
          error: res.error
        };
      }
      return { ok: true };
    }
    await this.session.emergencyStop("mcp_stop", "Stopped via MCP");
    return { ok: true };
  }

  private async handleSomInspect(
    args: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<unknown> {
    const rawLimit = Number(args.limit ?? 40);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(200, Math.round(rawLimit)) : 40;
    const filter = typeof args.filter === "string" ? args.filter.trim().toLowerCase() : "";
    const includeImage = Boolean(args.includeImage || args.includeFrame);
    const target = extractBackgroundTargetArgs(args);

    if (this.mode === "http" && target.hasBackgroundRequest) {
      return this.buildHttpBackgroundUnsupported("opendive_som_inspect");
    }

    let snapshot: DesktopSnapshot | undefined;
    if (!target.hasBackgroundRequest && (await this.shouldUseHttp(signal))) {
      const res = await this.requestHttp<{ snapshot?: DesktopSnapshot }>("/api/state", {}, undefined, signal);
      if (!res.ok || !res.data?.snapshot) {
        return {
          ok: false,
          code: signal.aborted ? "ABORTED" : "EXECUTION_ERROR",
          offline: res.offline,
          serverUrl: this.serverUrl,
          error: res.error ?? "Failed to retrieve desktop snapshot from /api/state."
        };
      }
      snapshot = res.data.snapshot;
    } else {
      snapshot = await this.session.observe({
        signal,
        ...(includeImage ? { maxBase64Chars: DEFAULT_MAX_IMAGE_BASE64_CHARS } : {}),
        ...(target.windowId !== undefined ? { windowId: target.windowId } : {}),
        ...(target.pid !== undefined ? { pid: target.pid } : {}),
        ...(target.background !== undefined ? { background: target.background } : {})
      });
    }

    if (snapshot.privacyBlocked) {
      return {
        ok: false,
        code: "PRIVACY_BLOCKED",
        privacyBlocked: {
          ...snapshot.privacyBlocked,
          reason: redactSecretText(snapshot.privacyBlocked.reason)
        },
        frontmostWindow: redactWindowInfo(snapshot.frontmostWindow),
        ...(snapshot.targetWindow !== undefined
          ? { targetWindow: redactWindowInfo(snapshot.targetWindow) }
          : {}),
        elementCount: 0,
        elements: [],
        somSummary: "",
        error: `Privacy Shield active: ${redactSecretText(snapshot.privacyBlocked.reason)}`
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
    // Outbound redaction strictly on cloned elements — internal lastSnapshot stays raw for AX targeting
    const redactedSliced = sliced.map((el) => redactAxElement(el));
    const imageBlock = includeImage ? parseImageDataUrl(snapshot.frameDataUrl) : null;
    const effectiveWin = snapshot.targetWindow ?? snapshot.frontmostWindow;
    const safeEffective = redactWindowInfo(effectiveWin);
    const effectiveBounds = effectiveWin ? extractWindowBounds(effectiveWin) : undefined;

    const payload: Record<string, unknown> = {
      ok: true,
      timestamp: snapshot.timestamp,
      dimensions: snapshot.dimensions,
      cursor: snapshot.cursor,
      ...(snapshot.captureScope ? { captureScope: snapshot.captureScope } : {}),
      ...(safeEffective ? { windowId: safeEffective.id } : {}),
      ...(safeEffective?.pid !== undefined ? { pid: safeEffective.pid } : {}),
      ...(safeEffective?.bundleId !== undefined ? { bundleId: safeEffective.bundleId } : {}),
      ...(effectiveBounds ? { bounds: effectiveBounds } : {}),
      frontmostWindow: redactWindowInfo(snapshot.frontmostWindow),
      ...(snapshot.targetWindow !== undefined
        ? { targetWindow: redactWindowInfo(snapshot.targetWindow) }
        : {}),
      windows: snapshot.windows.map((w) => {
        const rw = redactWindowInfo(w)!;
        const wBounds = extractWindowBounds(w);
        return {
          id: rw.id,
          windowId: rw.id,
          ...(rw.pid !== undefined ? { pid: rw.pid } : {}),
          ...(rw.bundleId !== undefined ? { bundleId: rw.bundleId } : {}),
          app: rw.app,
          title: rw.title,
          focused: rw.focused,
          ...(rw.privacyBlocked !== undefined ? { privacyBlocked: rw.privacyBlocked } : {}),
          ...(rw.isPrivateOrIncognito !== undefined
            ? { isPrivateOrIncognito: rw.isPrivateOrIncognito }
            : {}),
          ...(wBounds ? { bounds: wBounds } : {})
        };
      }),
      elementCount: redactedSliced.length,
      elements: redactedSliced.map((el) => ({
        somId: el.somId,
        id: el.id,
        role: el.role,
        label: el.label,
        center: getElementCenter(el),
        rect: { x: el.x, y: el.y, width: el.width, height: el.height },
        ...(el.value !== undefined ? { value: el.value } : {})
      })),
      somSummary: redactSecretText(formatSomElementsPrompt(redactedSliced, limit)),
      ...(imageBlock ? { imageAttached: true } : {})
    };

    if (imageBlock) {
      return {
        __mcpContentBlocks: true,
        payload,
        image: imageBlock
      } satisfies McpContentBlocksResult;
    }

    return payload;
  }

  private async handleAskScreen(
    args: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<unknown> {
    const question = String(args.question ?? "").trim();
    if (!question) {
      return {
        ok: false,
        code: "EXECUTION_ERROR",
        readOnly: true,
        error: "Question must be a non-empty string."
      };
    }

    const useHttp = await this.shouldUseHttp(signal);
    let snapshot: DesktopSnapshot | undefined;
    let settings: OpenDiveSettings = this.session.getSettings();

    if (useHttp) {
      const askRes = await this.requestHttp<{ ok?: boolean; answer?: string; reply?: string; text?: string }>(
        "/api/ask",
        {
          method: "POST",
          body: JSON.stringify({ question, prompt: question, readOnly: true })
        },
        undefined,
        signal
      );
      if (askRes.ok && askRes.data && (askRes.data.answer || askRes.data.reply || askRes.data.text)) {
        return {
          ok: true,
          readOnly: true,
          question,
          answer: redactSecretText(String(askRes.data.answer ?? askRes.data.reply ?? askRes.data.text)),
          source: "http:/api/ask"
        };
      }
      if (askRes.offline) {
        return {
          ok: false,
          code: "EXECUTION_ERROR",
          readOnly: true,
          offline: true,
          serverUrl: this.serverUrl,
          error: askRes.error
        };
      }

      const stateRes = await this.requestHttp<{
        snapshot?: DesktopSnapshot;
        settings?: OpenDiveSettings;
      }>("/api/state", {}, undefined, signal);
      if (!stateRes.ok || !stateRes.data?.snapshot) {
        return {
          ok: false,
          code: signal.aborted ? "ABORTED" : "EXECUTION_ERROR",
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
      snapshot = await this.session.observe({ signal });
    }

    if (snapshot.privacyBlocked) {
      return {
        ok: false,
        code: "PRIVACY_BLOCKED",
        readOnly: true,
        privacyBlocked: {
          ...snapshot.privacyBlocked,
          reason: redactSecretText(snapshot.privacyBlocked.reason)
        },
        frontmostWindow: redactWindowInfo(snapshot.frontmostWindow),
        error: `Privacy Shield active: ${redactSecretText(snapshot.privacyBlocked.reason)}`
      };
    }

    const providerSpec = settings.provider || "demo:opendive";
    const somElements = snapshot.elements.some((e) => e.somId !== undefined)
      ? snapshot.elements
      : assignSomIds(snapshot.elements, 40);
    const enrichedSnapshot: DesktopSnapshot = { ...snapshot, elements: somElements };
    const safeFrontmost = redactWindowInfo(enrichedSnapshot.frontmostWindow);

    if (!providerSpec.startsWith("demo:")) {
      const controller = new AbortController();
      const onExternalAbort = () => controller.abort(signal.reason);
      signal.addEventListener("abort", onExternalAbort, { once: true });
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
          if (controller.signal.aborted) break;
          buffer += chunk;
          let nl = buffer.indexOf("\n");
          while (nl !== -1) {
            lines.push(buffer.slice(0, nl).trim());
            buffer = buffer.slice(nl + 1);
            nl = buffer.indexOf("\n");
          }
        }
        if (buffer.trim()) lines.push(buffer.trim());

        if (signal.aborted) {
          return { ok: false, code: "ABORTED", readOnly: true, error: "Request cancelled" };
        }

        const answer = extractAnswerFromDslLines(lines) || lines.filter(Boolean).join(" ");
        if (answer) {
          return {
            ok: true,
            readOnly: true,
            question,
            answer: redactSecretText(answer),
            provider: providerSpec,
            frontmostWindow: safeFrontmost,
            elementCount: enrichedSnapshot.elements.length
          };
        }
      } catch (err) {
        if (signal.aborted) {
          return { ok: false, code: "ABORTED", readOnly: true, error: "Request cancelled" };
        }
        const fallback = formatDeterministicScreenAnswer(question, enrichedSnapshot);
        return {
          ok: true,
          readOnly: true,
          question,
          answer: fallback,
          provider: providerSpec,
          fallbackReason: redactSecretText(err instanceof Error ? err.message : String(err)),
          frontmostWindow: safeFrontmost,
          elementCount: enrichedSnapshot.elements.length
        };
      } finally {
        clearTimeout(timer);
        signal.removeEventListener("abort", onExternalAbort);
      }
    }

    return {
      ok: true,
      readOnly: true,
      question,
      answer: formatDeterministicScreenAnswer(question, enrichedSnapshot),
      provider: providerSpec,
      frontmostWindow: safeFrontmost,
      elementCount: enrichedSnapshot.elements.length
    };
  }

  private async listAllMacros(
    signal?: AbortSignal
  ): Promise<{ ok: true; macros: OpenDiveMacro[] } | { ok: false; offline: boolean; error: string }> {
    if (await this.shouldUseHttp(signal)) {
      const res = await this.requestHttp<{ macros?: OpenDiveMacro[] }>("/api/macros", {}, undefined, signal);
      if (!res.ok) {
        return { ok: false, offline: res.offline, error: res.error ?? "Failed to list macros." };
      }
      return { ok: true, macros: Array.isArray(res.data?.macros) ? res.data.macros : [] };
    }
    return { ok: true, macros: listEnrichedMacros(this.session.getStore()) };
  }

  private async handleListMacros(
    args: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<unknown> {
    const query = typeof args.q === "string" ? args.q.trim().toLowerCase() : "";
    const listed = await this.listAllMacros(signal);
    if (!listed.ok) {
      return {
        ok: false,
        code: signal.aborted ? "ABORTED" : "EXECUTION_ERROR",
        offline: listed.offline,
        serverUrl: this.serverUrl,
        error: listed.error
      };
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

  private async handleRunMacro(
    args: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<unknown> {
    const idArg = typeof args.id === "string" ? args.id.trim() : "";
    const nameArg = typeof args.name === "string" ? args.name.trim() : "";

    if (!idArg && !nameArg) {
      return {
        ok: false,
        code: "EXECUTION_ERROR",
        error: "Provide either 'id' or 'name' to run a macro."
      };
    }

    const listed = await this.listAllMacros(signal);
    if (!listed.ok) {
      return {
        ok: false,
        code: signal.aborted ? "ABORTED" : "EXECUTION_ERROR",
        offline: listed.offline,
        serverUrl: this.serverUrl,
        error: listed.error
      };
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
        code: "EXECUTION_ERROR",
        error: `Macro not found: ${idArg || nameArg}`
      };
    }

    if (await this.shouldUseHttp(signal)) {
      const res = await this.requestHttp<Record<string, unknown>>(
        `/api/macros/${encodeURIComponent(target.id)}/run`,
        { method: "POST", body: "{}" },
        undefined,
        signal
      );
      if (!res.ok) {
        return {
          ok: false,
          code: signal.aborted ? "ABORTED" : "EXECUTION_ERROR",
          offline: res.offline,
          serverUrl: this.serverUrl,
          error: res.error
        };
      }
      return res.data;
    }

    return await this.session.runMacro(target.id, undefined, { signal });
  }

  private async handleHistoryQuery(
    args: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<unknown> {
    const taskId = typeof args.taskId === "string" ? args.taskId.trim() : "";
    const includeSteps = Boolean(args.includeSteps);
    const useHttp = await this.shouldUseHttp(signal);

    if (taskId) {
      if (useHttp) {
        const res = await this.requestHttp<Record<string, unknown>>(
          `/api/history/${encodeURIComponent(taskId)}`,
          {},
          undefined,
          signal
        );
        if (!res.ok) {
          return {
            ok: false,
            code: signal.aborted ? "ABORTED" : "EXECUTION_ERROR",
            offline: res.offline,
            serverUrl: this.serverUrl,
            error: res.error ?? `History task not found: ${taskId}`
          };
        }
        return redactUnknownOutbound({ ok: true, ...res.data });
      }
      const record = this.session.getHistoryDb().getTask(taskId);
      if (!record) {
        return { ok: false, code: "EXECUTION_ERROR", error: `History task not found: ${taskId}` };
      }
      return redactUnknownOutbound({ ok: true, ...record });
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
      }>(`/api/history?${params.toString()}`, {}, undefined, signal);
      if (!res.ok || !res.data) {
        return {
          ok: false,
          code: signal.aborted ? "ABORTED" : "EXECUTION_ERROR",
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
              `/api/history/${encodeURIComponent(t.id)}`,
              {},
              undefined,
              signal
            );
            return {
              ...t,
              steps: detail.ok && Array.isArray(detail.data?.steps) ? detail.data.steps : []
            };
          })
        );
      }
      return redactUnknownOutbound({
        ok: true,
        backend: res.data.backend ?? "http",
        total: res.data.total ?? tasks.length,
        limit,
        offset,
        tasks,
        ...(res.data.stats ? { stats: res.data.stats } : {})
      });
    }

    const historyDb = this.session.getHistoryDb();
    const listRes = historyDb.listTasks({ limit, offset, q, status });
    const tasks = includeSteps
      ? listRes.tasks.map((t) => ({
          ...t,
          steps: historyDb.getTask(t.id)?.steps ?? []
        }))
      : listRes.tasks;

    return redactUnknownOutbound({
      ok: true,
      backend: historyDb.backend,
      total: listRes.total,
      limit,
      offset,
      tasks,
      stats: listRes.stats
    });
  }

  private async handleBrowserTabs(
    args: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<unknown> {
    const action = args.action === "switch" ? "switch" : "list";
    const browser = typeof args.browser === "string" && args.browser.trim() ? args.browser.trim() : undefined;
    const useHttp = await this.shouldUseHttp(signal);
    const frontmostWindow = this.session.getLastSnapshot()?.frontmostWindow ?? null;
    const privacyShield = this.session.getSettings().privacyShield;
    const guardrails = this.session.getEffectiveAppGuardrails();

    // Direct local browser bridge in session mode (and auto fallback when HTTP server offline)
    if (!useHttp) {
      if (action === "list") {
        if (browser) {
          const browserGuard = evaluateBrowserBridgeGuardrail({
            browser,
            frontmostWindow,
            privacyShield,
            guardrails
          });
          if (!browserGuard.allowed) {
            return {
              ok: false,
              code: "PRIVACY_BLOCKED",
              action: "list",
              error: browserGuard.reason ?? "Blocked by Privacy Shield / App Guardrail."
            };
          }
        }
        const res = await listBrowserTabs(browser);
        if (!res.ok) {
          return {
            ok: false,
            code: "EXECUTION_ERROR",
            action: "list",
            error: res.error ?? "Failed to list browser tabs via local bridge."
          };
        }
        const filteredTabs = res.tabs.filter((tab) => {
          const rawTab = tab as { privacyBlocked?: boolean; isPrivateOrIncognito?: boolean };
          if (rawTab.privacyBlocked || rawTab.isPrivateOrIncognito) return false;
          const tabGuard = evaluateBrowserBridgeGuardrail({
            browser: tab.browser ?? res.browser ?? browser,
            targetTitle: tab.title,
            targetUrl: tab.url,
            frontmostWindow,
            privacyShield,
            guardrails
          });
          return tabGuard.allowed;
        });
        const filteredCount = res.tabs.length - filteredTabs.length;
        return redactUnknownOutbound({
          ok: true,
          action: "list",
          browser: res.browser,
          tabs: filteredTabs,
          ...(filteredCount > 0 ? { filteredCount } : {})
        });
      }

      if (this.readOnly) {
        return {
          ok: false,
          code: "READ_ONLY_MODE",
          action: "switch",
          error: "Browser tab switching is disabled in --read-only mode."
        };
      }

      const tabId = typeof args.tabId === "string" && args.tabId.trim() ? args.tabId.trim() : undefined;
      const index = typeof args.index === "number" && Number.isFinite(args.index) ? args.index : undefined;
      const title = typeof args.title === "string" && args.title.trim() ? args.title.trim() : undefined;
      const url = typeof args.url === "string" && args.url.trim() ? args.url.trim() : undefined;
      const queryOrIndex = tabId ?? index ?? title ?? url;
      if (queryOrIndex === undefined) {
        return {
          ok: false,
          code: "EXECUTION_ERROR",
          action: "switch",
          error: "When action is 'switch', provide at least one of: tabId, index, title, or url."
        };
      }

      const guardEval = evaluateBrowserBridgeGuardrail({
        browser,
        targetTitle: title,
        targetUrl: url,
        frontmostWindow,
        privacyShield,
        guardrails
      });
      if (!guardEval.allowed) {
        return {
          ok: false,
          code: "PRIVACY_BLOCKED",
          action: "switch",
          error: guardEval.reason ?? "Blocked by Privacy Shield / App Guardrail."
        };
      }

      // Resolve the actual target tab first and re-verify Privacy Shield / App Guardrails
      // so index or fuzzy matching cannot switch into an incognito or blocked tab.
      const listed = await listBrowserTabs(browser);
      if (!listed.ok) {
        return {
          ok: false,
          code: "EXECUTION_ERROR",
          action: "switch",
          error: listed.error ?? "Failed to resolve target browser tab before switching."
        };
      }

      const needle = String(queryOrIndex).trim().toLowerCase();
      const isNumeric = /^\d+$/.test(needle);
      const numericIdx = isNumeric ? Number(needle) : -1;
      const resolvedTab =
        isNumeric && numericIdx >= 1 && numericIdx <= listed.tabs.length
          ? listed.tabs[numericIdx - 1]
          : listed.tabs.find(
              (tab) =>
                tab.title.toLowerCase().includes(needle) ||
                tab.url.toLowerCase().includes(needle)
            );

      if (!resolvedTab) {
        return {
          ok: false,
          code: "EXECUTION_ERROR",
          action: "switch",
          error: `No tab matched: ${String(queryOrIndex)}`
        };
      }

      const rawResolvedTab = resolvedTab as { privacyBlocked?: boolean; isPrivateOrIncognito?: boolean };
      if (rawResolvedTab.privacyBlocked || rawResolvedTab.isPrivateOrIncognito) {
        return {
          ok: false,
          code: "PRIVACY_BLOCKED",
          action: "switch",
          error: "Target browser tab is private/incognito or blocked by Privacy Shield."
        };
      }

      const resolvedGuard = evaluateBrowserBridgeGuardrail({
        browser: resolvedTab.browser ?? browser,
        targetTitle: resolvedTab.title,
        targetUrl: resolvedTab.url,
        frontmostWindow,
        privacyShield,
        guardrails
      });
      if (!resolvedGuard.allowed) {
        return {
          ok: false,
          code: "PRIVACY_BLOCKED",
          action: "switch",
          error: resolvedGuard.reason ?? "Target browser tab blocked by Privacy Shield / App Guardrail."
        };
      }

      const res = await switchBrowserTab(queryOrIndex, browser);
      if (!res.ok) {
        return {
          ok: false,
          code: "EXECUTION_ERROR",
          action: "switch",
          error: res.error ?? "Failed to switch browser tab via local bridge."
        };
      }
      return redactUnknownOutbound({
        ok: true,
        action: "switch",
        browser: res.browser,
        tab: res.tab
      });
    }

    // HTTP proxy mode (preserves /api/browser/* behavior for explicit --mode http)
    if (action === "list") {
      if (browser) {
        const browserGuard = evaluateBrowserBridgeGuardrail({
          browser,
          frontmostWindow,
          privacyShield,
          guardrails
        });
        if (!browserGuard.allowed) {
          return {
            ok: false,
            code: "PRIVACY_BLOCKED",
            action: "list",
            error: browserGuard.reason ?? "Blocked by Privacy Shield / App Guardrail."
          };
        }
      }
      const qs = browser ? `?browser=${encodeURIComponent(browser)}` : "";
      const res = await this.requestHttp<Record<string, unknown>>(
        `/api/browser/tabs${qs}`,
        {},
        undefined,
        signal
      );
      if (!res.ok) {
        return {
          ok: false,
          code: signal.aborted ? "ABORTED" : "EXECUTION_ERROR",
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
      const data = { ...(res.data ?? {}) };
      if (Array.isArray(data.tabs)) {
        const rawTabs = data.tabs as Array<Record<string, unknown>>;
        const filteredTabs = rawTabs.filter((tab) => {
          if (tab.privacyBlocked || tab.isPrivateOrIncognito) return false;
          const tabGuard = evaluateBrowserBridgeGuardrail({
            browser: typeof tab.browser === "string" ? tab.browser : browser,
            targetTitle: typeof tab.title === "string" ? tab.title : undefined,
            targetUrl: typeof tab.url === "string" ? tab.url : undefined,
            frontmostWindow,
            privacyShield,
            guardrails
          });
          return tabGuard.allowed;
        });
        data.tabs = filteredTabs;
        const filteredCount = rawTabs.length - filteredTabs.length;
        if (filteredCount > 0) data.filteredCount = filteredCount;
      }
      return redactUnknownOutbound({
        ok: true,
        action: "list",
        ...data
      });
    }

    const tabId = typeof args.tabId === "string" && args.tabId.trim() ? args.tabId.trim() : undefined;
    const index = typeof args.index === "number" && Number.isFinite(args.index) ? args.index : undefined;
    const title = typeof args.title === "string" && args.title.trim() ? args.title.trim() : undefined;
    const url = typeof args.url === "string" && args.url.trim() ? args.url.trim() : undefined;

    if (!tabId && index === undefined && !title && !url) {
      return {
        ok: false,
        code: "EXECUTION_ERROR",
        action: "switch",
        error: "When action is 'switch', provide at least one of: tabId, index, title, or url."
      };
    }

    const httpSwitchGuard = evaluateBrowserBridgeGuardrail({
      browser,
      targetTitle: title,
      targetUrl: url,
      frontmostWindow,
      privacyShield,
      guardrails
    });
    if (!httpSwitchGuard.allowed) {
      return {
        ok: false,
        code: "PRIVACY_BLOCKED",
        action: "switch",
        error: httpSwitchGuard.reason ?? "Blocked by Privacy Shield / App Guardrail."
      };
    }

    const payload = { tabId, index, title, url, browser };
    let res = await this.requestHttp<Record<string, unknown>>(
      "/api/browser/tabs/switch",
      {
        method: "POST",
        body: JSON.stringify(payload)
      },
      undefined,
      signal
    );

    if (!res.ok && res.status === 404) {
      res = await this.requestHttp<Record<string, unknown>>(
        "/api/browser/switch",
        {
          method: "POST",
          body: JSON.stringify(payload)
        },
        undefined,
        signal
      );
    }

    if (!res.ok) {
      const privacyBlocked =
        res.status === 403 ||
        res.data?.blocked === true ||
        res.data?.code === "PRIVACY_BLOCKED";
      return {
        ok: false,
        code: signal.aborted
          ? "ABORTED"
          : privacyBlocked
            ? "PRIVACY_BLOCKED"
            : "EXECUTION_ERROR",
        action: "switch",
        offline: res.offline,
        endpointUnavailable: !res.offline && (res.status === 404 || res.status === 501),
        status: res.status,
        serverUrl: this.serverUrl,
        error: res.offline
          ? `${res.error} (headless/offline mode: browser tab switching requires a running OpenDive HTTP server)`
          : privacyBlocked
            ? res.error
            : `Browser tab switch endpoint /api/browser/tabs/switch returned ${res.status}: ${res.error}`
      };
    }

    if (res.data?.ok === false) {
      const privacyBlocked = res.data.blocked === true || res.data.code === "PRIVACY_BLOCKED";
      return redactUnknownOutbound({
        ok: false,
        code: privacyBlocked ? "PRIVACY_BLOCKED" : "EXECUTION_ERROR",
        action: "switch",
        ...res.data
      });
    }

    return redactUnknownOutbound({
      ok: true,
      action: "switch",
      ...(res.data ?? {})
    });
  }
}

export interface OpenDiveMcpRuntime {
  mcp: OpenDiveMcpServer;
  session: DesktopSession;
  adapter: DesktopAdapter;
  store: OpenDiveMemoryStore;
  historyDb: HistoryDatabase;
  /** Idempotently shuts down mcp -> adapter -> historyDb in strict order. */
  dispose: () => Promise<void>;
}

/**
 * Creates an in-process OpenDive MCP runtime without hijacking console.log
 * or binding process.stdin / process.stdout.
 */
export function createOpenDiveMcpRuntime(
  options: OpenDiveMcpServerOptions = {}
): OpenDiveMcpRuntime {
  const platformMode: McpPlatformMode = options.platform ?? "auto";
  const resolvedMode: McpTransportMode =
    options.mode ?? (options.serverUrl ? "http" : "session");

  const dataDir =
    options.dataDir?.trim() ||
    process.env.OPENDIVE_DATA_DIR?.trim() ||
    resolveDefaultDataDir();

  let adapter: DesktopAdapter;
  if (platformMode === "sandbox") {
    adapter = new SandboxDesktopAdapter();
  } else if (platformMode === "macos") {
    if (process.platform !== "darwin") {
      throw new Error(
        `Platform "macos" is only supported on macOS (current: ${process.platform}). Pass --platform sandbox for virtual testing.`
      );
    }
    adapter = new MacOSDesktopAdapter(options.bridgePath, { dataDir });
  } else {
    // "auto": use native macOS adapter on darwin; NEVER silently degrade to sandbox on non-macOS
    if (process.platform !== "darwin") {
      throw new Error(
        `OpenDive native MCP server requires macOS (current: ${process.platform}). To run without a macOS desktop (e.g. Linux CI), explicitly pass --platform sandbox.`
      );
    }
    adapter = new MacOSDesktopAdapter(options.bridgePath, { dataDir });
  }

  // Trigger non-blocking async bridge warm-up (never blocks initialize / tools/list / ping)
  if (typeof adapter.ensureBridge === "function") {
    void Promise.resolve(adapter.ensureBridge()).catch((err) => {
      console.error("[opendive-mcp] Background bridge warmup warning:", err);
    });
  }

  const persistPath =
    process.env.OPENDIVE_DB?.trim() || path.join(path.resolve(dataDir), "state.json");

  const store = new OpenDiveMemoryStore(persistPath);
  const historyDb = new HistoryDatabase({ persistPath });
  const mcpSecurityProfile: McpSecurityProfile = {
    enabled: true,
    allowTerminal: Boolean(options.allowTerminal),
    ...(options.allowApps && options.allowApps.length > 0 ? { allowApps: options.allowApps } : {}),
    ...(options.denyApps && options.denyApps.length > 0 ? { denyApps: options.denyApps } : {})
  };

  const session = new DesktopSession({
    adapter,
    providerResolver: (spec, settings) => resolveProvider(spec, process.env, settings),
    store,
    historyDb,
    headlessConfirmation: options.headlessConfirmation ?? "fail_closed",
    mcpSecurityProfile
  });

  // Sync merged guardrails (guardrails.json + permanent protected apps + MCP terminal blocks) to adapter
  void session.syncAdapterBlockedApps().catch((err) => {
    console.error("[opendive-mcp] Failed to sync blocked apps to adapter:", err);
  });

  const mcp = new OpenDiveMcpServer(session, {
    ...options,
    mode: resolvedMode,
    platform: platformMode,
    headlessConfirmation: options.headlessConfirmation ?? "fail_closed"
  });

  let disposePromise: Promise<void> | null = null;
  const dispose = (): Promise<void> => {
    if (!disposePromise) {
      disposePromise = (async () => {
        try {
          await mcp.close();
        } catch {
          // Ensure adapter and historyDb cleanup still run
        }
        try {
          if (typeof adapter.dispose === "function") {
            await adapter.dispose();
          }
        } catch {
          // Ignore adapter dispose errors on shutdown
        }
        try {
          historyDb.close();
        } catch {
          // Ignore db close errors on shutdown
        }
      })();
    }
    return disposePromise;
  };

  return { mcp, session, adapter, store, historyDb, dispose };
}

export function startMcpStdioServer(options: OpenDiveMcpServerOptions = {}): OpenDiveMcpServer {
  // Hijack console.log -> console.error ONLY for the lifetime of the stdio server
  const originalConsoleLog = console.log;
  console.log = (...logArgs: unknown[]) => {
    console.error(...logArgs);
  };

  let restored = false;
  const restoreConsole = () => {
    if (restored) return;
    restored = true;
    console.log = originalConsoleLog;
  };

  let runtime: OpenDiveMcpRuntime;
  try {
    runtime = createOpenDiveMcpRuntime(options);
  } catch (err) {
    restoreConsole();
    throw err;
  }

  const { mcp, adapter, historyDb } = runtime;

  const writeResponse = (resp: JsonRpcResponse, framing: StdioJsonRpcFraming) => {
    process.stdout.write(formatJsonRpcFrame(JSON.stringify(resp), framing));
  };

  const reader = new StdioJsonRpcReader({
    maxMessageBytes: DEFAULT_MAX_STDIO_MESSAGE_BYTES,
    onParseError: ({ error, framing }) => {
      writeResponse(
        {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: `Parse error: ${error.message}` }
        },
        framing
      );
    }
  });

  const onData = (chunk: Buffer | string) => {
    reader.push(chunk, (msg, framing) => {
      // Do NOT await inside reader loop so notifications/cancelled, ping, and opendive_stop
      // can bypass FIFO-queued calls immediately.
      void mcp
        .handleRequest(msg as JsonRpcRequest)
        .then((resp) => {
          if (resp) {
            writeResponse(resp, framing);
          }
        })
        .catch((err) => {
          const msgId = msg.id !== undefined ? msg.id : null;
          if (msgId !== null) {
            writeResponse(
              {
                jsonrpc: "2.0",
                id: msgId,
                error: { code: -32000, message: err instanceof Error ? err.message : String(err) }
              },
              framing
            );
          }
        });
    });
  };

  let closed = false;
  const cleanup = async () => {
    if (closed) return;
    closed = true;
    process.stdin.off("data", onData);
    process.stdin.off("end", onEnd);
    process.stdin.off("close", onEnd);
    restoreConsole();
    try {
      if (typeof adapter.dispose === "function") {
        await adapter.dispose();
      }
    } catch {
      // Ignore adapter dispose errors on shutdown
    }
    try {
      historyDb.close();
    } catch {
      // Ignore db close errors on shutdown
    }
  };

  const onEnd = () => {
    void mcp.close();
  };

  mcp.setCloseCallback(cleanup);

  process.stdin.on("data", onData);
  process.stdin.on("end", onEnd);
  process.stdin.on("close", onEnd);
  process.stdin.resume();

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
  const args = process.argv.slice(2);
  const opts: OpenDiveMcpServerOptions = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--read-only") opts.readOnly = true;
    else if (arg === "--allow-terminal") opts.allowTerminal = true;
    else if (arg === "--platform" && args[i + 1]) opts.platform = args[++i] as McpPlatformMode;
    else if (arg === "--mode" && args[i + 1]) opts.mode = args[++i] as McpTransportMode;
    else if (arg === "--data-dir" && args[i + 1]) opts.dataDir = args[++i];
    else if (arg === "--bridge" && args[i + 1]) opts.bridgePath = args[++i];
    else if (arg === "--server-url" && args[i + 1]) opts.serverUrl = args[++i];
    else if (arg === "--allow-apps" && args[i + 1]) {
      opts.allowApps = args[++i].split(",").map((s) => s.trim()).filter(Boolean);
    } else if (arg === "--deny-apps" && args[i + 1]) {
      opts.denyApps = args[++i].split(",").map((s) => s.trim()).filter(Boolean);
    } else if (arg === "--headless-confirmation" && args[i + 1]) {
      opts.headlessConfirmation = args[++i] as HeadlessConfirmationMode;
    }
  }
  startMcpStdioServer(opts);
}
