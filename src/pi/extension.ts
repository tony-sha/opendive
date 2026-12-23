import { MCP_TOOLS, type McpPlatformMode, type McpToolDefinition } from "../mcp/server.js";
import { OpenDivePiRuntime } from "./runtime.js";
import type {
  PiCommandContext,
  PiExtensionAPI,
  PiSessionContext,
  PiToolResult
} from "./types.js";

export const OPENDIVE_STATE_ENTRY_TYPE = "opendive-state";

/** Curated 12-tool surface for Pi Agent to control Harness Tax while covering the full macOS workflow. */
export const OPENDIVE_PI_TOOL_NAMES = [
  "opendive_permissions",
  "opendive_list_windows",
  "opendive_observe",
  "opendive_som_inspect",
  "opendive_browser_tabs",
  "opendive_stop",
  "opendive_click",
  "opendive_type",
  "opendive_press_key",
  "opendive_scroll",
  "opendive_open_app",
  "opendive_open_url"
] as const;

/**
 * Strictly the 6 pure mutating tools hidden in read-only mode.
 * opendive_browser_tabs (list allowed, switch rejected server-side) and opendive_stop MUST stay active.
 * Never derive this set from !annotations.readOnlyHint.
 */
export const OPENDIVE_MUTATING_TOOL_NAMES: ReadonlySet<string> = new Set([
  "opendive_click",
  "opendive_type",
  "opendive_press_key",
  "opendive_scroll",
  "opendive_open_app",
  "opendive_open_url"
]);

interface ToolPromptMeta {
  label: string;
  snippet: string;
  guidelines?: string[];
}

const TOOL_PROMPT_META: Record<(typeof OPENDIVE_PI_TOOL_NAMES)[number], ToolPromptMeta> = {
  opendive_permissions: {
    label: "OpenDive Permissions",
    snippet: "Inspect macOS TCC permissions, bridge status, and active security policy.",
    guidelines: [
      "Call opendive_permissions first if macOS desktop tools fail with permission or bridge errors."
    ]
  },
  opendive_list_windows: {
    label: "OpenDive List Windows",
    snippet: "List visible desktop windows with CGWindowID, pid, app, title, and bounds.",
    guidelines: [
      "Call opendive_list_windows before observing or acting on a background app to get its canonical windowId."
    ]
  },
  opendive_observe: {
    label: "OpenDive Observe",
    snippet: "Capture desktop or background window AX elements, privacy state, and optional screenshot.",
    guidelines: [
      "Prefer opendive_observe with windowId for background inspection without stealing focus, cursor, or clipboard."
    ]
  },
  opendive_som_inspect: {
    label: "OpenDive SoM Inspect",
    snippet: "Return Set-of-Mark (#N) UI elements with coordinates and optional screenshot."
  },
  opendive_browser_tabs: {
    label: "OpenDive Browser Tabs",
    snippet: "List browser tabs (read-only) or switch tabs (blocked in read-only mode)."
  },
  opendive_stop: {
    label: "OpenDive Stop",
    snippet: "Emergency stop and release all held keys and mouse buttons."
  },
  opendive_click: {
    label: "OpenDive Click",
    snippet: "Click a UI element by elementId or coordinates (supports background windowId/pid).",
    guidelines: [
      "Use opendive_click/opendive_type with elementId and windowId when available; respect REQUIRES_FOREGROUND and PRIVACY_BLOCKED instead of retrying blindly."
    ]
  },
  opendive_type: {
    label: "OpenDive Type",
    snippet: "Type text into an element or focused field, optionally pressing Enter."
  },
  opendive_press_key: {
    label: "OpenDive Press Key",
    snippet: "Press a key or shortcut chord (supports background windowId/pid targeting)."
  },
  opendive_scroll: {
    label: "OpenDive Scroll",
    snippet: "Scroll at current cursor or target coordinates (supports background windowId/pid)."
  },
  opendive_open_app: {
    label: "OpenDive Open App",
    snippet: "Launch or focus an app after Privacy Shield and guardrail checks."
  },
  opendive_open_url: {
    label: "OpenDive Open URL",
    snippet: "Open an http:// or https:// URL in the default browser."
  }
};

function normalizePlatformFlag(raw: unknown): McpPlatformMode {
  if (raw === "macos" || raw === "sandbox" || raw === "auto") {
    return raw;
  }
  return "auto";
}

function resolveBranchReadOnlyOverride(ctx: PiSessionContext): boolean | undefined {
  const branch = ctx.sessionManager?.getBranch?.();
  if (!Array.isArray(branch)) return undefined;
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    if (entry?.type === "custom" && entry.customType === OPENDIVE_STATE_ENTRY_TYPE) {
      const readOnly = (entry.data as { readOnly?: unknown } | undefined)?.readOnly;
      if (typeof readOnly === "boolean") {
        return readOnly;
      }
    }
  }
  return undefined;
}

function notify(
  ctx: PiCommandContext,
  message: string,
  level: "info" | "warning" | "error" = "info"
): void {
  if (ctx?.ui && typeof ctx.ui.notify === "function") {
    ctx.ui.notify(message, level);
  }
}

function formatPermissionsStatus(
  details: Record<string, unknown>,
  activeOpenDiveCount: number
): string {
  const tcc = (details.tcc as Record<string, unknown> | undefined) ?? {};
  const security = (details.security as Record<string, unknown> | undefined) ?? {};
  const lines = [
    `OpenDive v${String(details.version ?? "unknown")} (${String(details.platform ?? "unknown")} / engine: ${String(details.engineStatus ?? "unknown")})`,
    `Active tools: ${activeOpenDiveCount}/${OPENDIVE_PI_TOOL_NAMES.length} | readOnly: ${String(security.readOnly ?? false)} | allowTerminal: ${String(security.allowTerminal ?? false)} | confirmation: ${String(security.headlessConfirmation ?? "fail_closed")}`,
    `TCC: screenRecording=${String(tcc.screenRecording ?? "unknown")}, accessibility=${String(tcc.accessibility ?? "unknown")}, secureEventInput=${String(tcc.secureEventInput ?? "unknown")}`
  ];
  const guidance = Array.isArray(details.guidance) ? details.guidance : [];
  for (const item of guidance) {
    if (typeof item === "string" && item.trim()) {
      lines.push(`Guidance: ${item.trim()}`);
    }
  }
  return lines.join("\n");
}

function formatWindowsList(details: Record<string, unknown>, appFilter: string): string {
  if (details.ok === false) {
    return `OpenDive list_windows failed: ${String(details.error ?? details.code ?? "Unknown error")}`;
  }
  const windows = Array.isArray(details.windows)
    ? (details.windows as Array<Record<string, unknown>>)
    : [];
  if (windows.length === 0) {
    return appFilter ? `No visible windows matching "${appFilter}".` : "No visible windows found.";
  }
  const lines = [`OpenDive windows (${windows.length}):`];
  for (const win of windows) {
    const id = String(win.id ?? win.windowId ?? "?");
    const app = String(win.app ?? "Unknown");
    const pid = win.pid !== undefined ? `pid=${String(win.pid)}` : "";
    if (win.privacyBlocked || win.isPrivateOrIncognito) {
      lines.push(`- [${id}] ${app} [privacy-blocked]${pid ? ` (${pid})` : ""}`);
      continue;
    }
    const title = typeof win.title === "string" && win.title.trim() ? ` — "${win.title.trim()}"` : "";
    const dims =
      typeof win.width === "number" && typeof win.height === "number"
        ? ` ${win.width}x${win.height}`
        : "";
    const suffix = [pid, dims.trim()].filter(Boolean).join(", ");
    lines.push(`- [${id}] ${app}${title}${suffix ? ` (${suffix})` : ""}`);
  }
  return lines.join("\n");
}

export default function registerOpenDiveExtension(pi: PiExtensionAPI): void {
  // Zero side effects in factory: do NOT call pi.getFlag(), pi.setActiveTools(), or initialize runtime here.
  const runtime = new OpenDivePiRuntime();

  pi.registerFlag("opendive-readonly", {
    description: "Start OpenDive in read-only mode (hides the 6 pure mutating tools).",
    type: "boolean",
    default: false
  });
  pi.registerFlag("opendive-allow-terminal", {
    description: "Allow OpenDive to target terminal/script-engine apps and terminal shortcuts.",
    type: "boolean",
    default: false
  });
  pi.registerFlag("opendive-platform", {
    description: "OpenDive platform mode: auto | macos | sandbox.",
    type: "string",
    default: "auto"
  });

  const mcpToolMap = new Map<string, McpToolDefinition>(MCP_TOOLS.map((tool) => [tool.name, tool]));
  const openDiveToolNameSet = new Set<string>(OPENDIVE_PI_TOOL_NAMES);

  const applyActiveToolsForReadOnly = (readOnly: boolean): void => {
    const current = pi.getActiveTools();
    if (readOnly) {
      pi.setActiveTools(current.filter((name) => !OPENDIVE_MUTATING_TOOL_NAMES.has(name)));
      return;
    }
    const next = new Set(current);
    for (const name of OPENDIVE_MUTATING_TOOL_NAMES) {
      next.add(name);
    }
    pi.setActiveTools([...next]);
  };

  for (const toolName of OPENDIVE_PI_TOOL_NAMES) {
    const toolDef = mcpToolMap.get(toolName);
    if (!toolDef) {
      throw new Error(`OpenDive Pi extension misconfigured: MCP tool "${toolName}" not found.`);
    }
    const meta = TOOL_PROMPT_META[toolName];
    pi.registerTool<Record<string, unknown>, Record<string, unknown>>({
      name: toolDef.name,
      label: meta.label,
      description: toolDef.description,
      promptSnippet: meta.snippet,
      ...(meta.guidelines ? { promptGuidelines: meta.guidelines } : {}),
      parameters: toolDef.inputSchema as unknown as Record<string, unknown>,
      annotations: toolDef.annotations,
      defaultActive: true,
      execute: async (
        _toolCallId,
        params,
        signal
      ): Promise<PiToolResult<Record<string, unknown>>> => {
        const res = await runtime.callTool(toolDef.name, params ?? {}, signal);
        return {
          content: res.content,
          details: res.details,
          ...(res.isError ? { isError: true } : {})
        };
      }
    });
  }

  pi.on("session_start", async (_event, ctx) => {
    const branchOverride = resolveBranchReadOnlyOverride(ctx);
    const flagReadOnly = pi.getFlag("opendive-readonly");
    const envReadOnly = process.env.OPENDIVE_PI_READONLY === "1";
    const effectiveReadOnly =
      branchOverride !== undefined
        ? branchOverride
        : flagReadOnly === true
          ? true
          : envReadOnly;

    const allowTerminal = pi.getFlag("opendive-allow-terminal") === true;
    const platform = normalizePlatformFlag(pi.getFlag("opendive-platform"));

    runtime.configure({
      readOnly: effectiveReadOnly,
      allowTerminal,
      platform
    });
    applyActiveToolsForReadOnly(effectiveReadOnly);
  });

  pi.on("session_shutdown", async () => {
    await runtime.dispose();
  });

  pi.registerCommand("opendive", {
    description: "Show OpenDive runtime, TCC permissions, and active tool status.",
    handler: async (_args, ctx) => {
      const res = await runtime.callTool("opendive_permissions", {});
      const activeOpenDiveCount = pi
        .getActiveTools()
        .filter((name) => openDiveToolNameSet.has(name)).length;
      if (res.isError) {
        notify(
          ctx,
          `OpenDive status error: ${String(res.details.error ?? res.details.code ?? "Unknown error")}`,
          "error"
        );
        return;
      }
      notify(ctx, formatPermissionsStatus(res.details, activeOpenDiveCount), "info");
    }
  });

  pi.registerCommand("opendive-readonly", {
    description: "Toggle OpenDive read-only mode (on|off) and persist for this session branch.",
    getArgumentCompletions: (prefix) => {
      const needle = prefix.trim().toLowerCase();
      return [
        { value: "on", label: "on", description: "Hide the 6 pure mutating tools" },
        { value: "off", label: "off", description: "Restore the 6 pure mutating tools" }
      ].filter((item) => item.value.startsWith(needle));
    },
    handler: async (args, ctx) => {
      const token = args.trim().toLowerCase();
      if (!token) {
        const mode = runtime.isReadOnly() ? "on" : "off";
        notify(ctx, `OpenDive read-only mode is currently ${mode}. Usage: /opendive-readonly on|off`, "info");
        return;
      }
      let nextReadOnly: boolean;
      if (token === "on" || token === "true" || token === "1") {
        nextReadOnly = true;
      } else if (token === "off" || token === "false" || token === "0") {
        nextReadOnly = false;
      } else {
        notify(ctx, `Invalid argument "${args.trim()}". Usage: /opendive-readonly on|off`, "warning");
        return;
      }

      runtime.setReadOnly(nextReadOnly);
      pi.appendEntry(OPENDIVE_STATE_ENTRY_TYPE, { readOnly: nextReadOnly });
      applyActiveToolsForReadOnly(nextReadOnly);

      if (nextReadOnly) {
        notify(
          ctx,
          "OpenDive read-only enabled: hid 6 mutating tools (opendive_browser_tabs and opendive_stop remain active).",
          "info"
        );
      } else {
        notify(ctx, "OpenDive read-only disabled: restored 6 mutating tools.", "info");
      }
    }
  });

  pi.registerCommand("opendive-windows", {
    description: "List visible desktop windows (optionally filtered by app name or bundle ID).",
    handler: async (args, ctx) => {
      const appFilter = args.trim();
      const res = await runtime.callTool(
        "opendive_list_windows",
        appFilter ? { app: appFilter } : {}
      );
      notify(ctx, formatWindowsList(res.details, appFilter), res.isError ? "error" : "info");
    }
  });

  pi.registerCommand("opendive-stop", {
    description: "Emergency stop OpenDive, release held inputs, and dispose runtime resources.",
    handler: async (_args, ctx) => {
      if (!runtime.getConfig().initialized) {
        notify(ctx, "OpenDive runtime is idle (nothing to stop).", "info");
        return;
      }
      const res = await runtime.callTool("opendive_stop", {});
      await runtime.dispose();
      if (res.isError) {
        notify(
          ctx,
          `OpenDive stop reported an error (runtime disposed): ${String(res.details.error ?? res.details.code ?? "Unknown error")}`,
          "warning"
        );
        return;
      }
      notify(ctx, "OpenDive stopped, held inputs released, and runtime disposed.", "info");
    }
  });
}
