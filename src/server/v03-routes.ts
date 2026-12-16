// REST API Routes for v0.3.0 Wave 1 Modules:
//   - App Shortcut Playbooks:       GET/POST /api/playbooks
//   - External MCP Client Configs:  GET/POST /api/mcp-clients
//   - External MCP Connected Tools: GET      /api/mcp-clients/tools
//   - Chrome/Arc CDP Bridge:        GET      /api/cdp/status, GET /api/cdp/pages
// Exported for single-line Wave 2 mounting in `src/server/index.ts`.

import type http from "node:http";
import {
  listCdpPages,
  probeCdpStatus,
  type CdpBridgeOptions
} from "../adapters/cdp-bridge.js";
import {
  deleteCustomPlaybook,
  formatPlaybookForPrompt,
  listPlaybooks,
  loadCustomPlaybooks,
  matchAppPlaybook,
  saveCustomPlaybooks,
  upsertCustomPlaybook,
  type AppPlaybook,
  type PlaybooksPathOptions,
  type UpsertPlaybookInput
} from "../core/app-playbooks.js";
import type { DesktopSnapshot, OpenDiveLanguage, OpenDiveSettings } from "../core/types.js";
import {
  deleteMcpClientConfig,
  listSanitizedMcpClientConfigs,
  loadMcpClientConfigs,
  McpClientManager,
  upsertMcpClientConfig,
  validateMcpCommand,
  type McpClientManagerOptions,
  type McpClientsPathOptions,
  type SanitizedMcpServerConfig,
  type UpsertMcpServerInput
} from "../mcp/client.js";
import { readLimitedJsonBody } from "./interaction-routes.js";
import type { ReadJsonBodyFn, SendJsonFn } from "./macros-routes.js";

export interface V03RoutesSessionLike {
  getSettings?(): OpenDiveSettings;
  getLastSnapshot?(): DesktopSnapshot | null;
  getStore?(): { getPersistPath?(): string | null };
}

export interface V03RoutesDeps {
  urlObj?: URL;
  session?: V03RoutesSessionLike;
  persistPath?: string | null;
  playbooksPath?: string | null;
  mcpClientsPath?: string | null;
  env?: NodeJS.ProcessEnv;
  mcpManager?: McpClientManager;
  mcpManagerOptions?: McpClientManagerOptions;
  cdpOptions?: CdpBridgeOptions;
  readJsonBody?: ReadJsonBodyFn;
  sendJson?: SendJsonFn;
}

function defaultSendJson(res: http.ServerResponse, status: number, data: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data));
}

async function safeReadBody(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  readJsonBody: ReadJsonBodyFn,
  sendJson: SendJsonFn
): Promise<Record<string, unknown> | null> {
  try {
    return await readJsonBody(req);
  } catch (err) {
    const statusCode = (err as { statusCode?: number })?.statusCode;
    if (statusCode === 413) {
      res.setHeader("Connection", "close");
      sendJson(res, 413, { error: "Payload Too Large" });
      return null;
    }
    sendJson(res, 400, { error: "Invalid JSON request body" });
    return null;
  }
}

function resolvePersistPath(deps: V03RoutesDeps): string | null | undefined {
  if (deps.persistPath !== undefined) return deps.persistPath;
  return deps.session?.getStore?.()?.getPersistPath?.();
}

function buildPlaybooksOptions(deps: V03RoutesDeps): PlaybooksPathOptions {
  const persistPath = resolvePersistPath(deps);
  return {
    ...(deps.playbooksPath !== undefined ? { playbooksPath: deps.playbooksPath } : {}),
    ...(persistPath !== undefined ? { persistPath } : {}),
    ...(deps.env ? { env: deps.env } : {})
  };
}

function buildMcpOptions(deps: V03RoutesDeps): McpClientsPathOptions {
  const persistPath = resolvePersistPath(deps);
  return {
    ...(deps.mcpClientsPath !== undefined ? { mcpClientsPath: deps.mcpClientsPath } : {}),
    ...(persistPath !== undefined ? { persistPath } : {}),
    ...(deps.env ? { env: deps.env } : {})
  };
}

function parseOptionalPort(rawPort: string | null): number | undefined {
  if (!rawPort) return undefined;
  const n = Number(rawPort.trim());
  if (Number.isInteger(n) && n >= 1 && n <= 65535) {
    return n;
  }
  return undefined;
}

function enrichPlaybookForUi(pb: AppPlaybook) {
  const shortcutHint = pb.shortcuts
    .slice(0, 3)
    .map((sc) => (sc.action ? `${sc.keys} ${sc.action}` : sc.keys))
    .join(" · ");
  return {
    ...pb,
    apps: [...pb.appNames],
    builtIn: pb.source === "builtin",
    ...(shortcutHint ? { shortcutHint } : {})
  };
}

function enrichMcpServerForUi(
  s: SanitizedMcpServerConfig & {
    status?: "connected" | "disconnected" | "disabled";
    connected?: boolean;
    toolCount?: number;
    tools?: unknown[];
    error?: string;
  }
) {
  return {
    ...s,
    hasSecret: s.hasEnv
  };
}

function parseShortcutHintToShortcuts(hint: string): UpsertPlaybookInput["shortcuts"] {
  const parts = hint
    .split("·")
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) return [];
  return parts.map((part) => {
    const firstSpace = part.search(/\s/);
    if (firstSpace === -1) {
      return { keys: part, action: part };
    }
    return {
      keys: part.slice(0, firstSpace).trim(),
      action: part.slice(firstSpace + 1).trim() || part
    };
  });
}

function splitEndpointToCommandArgs(endpoint: string): { command: string; args: string[] } | null {
  const trimmed = endpoint.trim();
  if (!trimmed) return null;
  if (/^https?:\/\//i.test(trimmed)) {
    return { command: "npx", args: ["-y", "mcp-remote", trimmed] };
  }
  const tokens = trimmed.match(/(?:"[^"]*"|'[^']*'|\S)+/g) ?? [];
  const cleaned = tokens.map((t) => t.replace(/^["']|["']$/g, ""));
  if (cleaned.length === 0 || !cleaned[0]) return null;
  return { command: cleaned[0], args: cleaned.slice(1) };
}

/**
 * Handles v0.3.0 Wave 1 REST routes (`/api/playbooks`, `/api/mcp-clients*`, `/api/cdp/*`).
 * Returns `true` if the route matched and a response was sent; otherwise `false`.
 */
export async function handleV03RoutesRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  deps: V03RoutesDeps = {}
): Promise<boolean> {
  const urlObj = deps.urlObj ?? new URL(req.url ?? "/", "http://127.0.0.1");
  const pathname = urlObj.pathname;
  const method = (req.method ?? "GET").toUpperCase();
  const readJsonBody = deps.readJsonBody ?? ((r) => readLimitedJsonBody(r));
  const sendJson = deps.sendJson ?? defaultSendJson;

  // --- App Shortcut Playbooks ---

  if (pathname === "/api/playbooks" && method === "GET") {
    const pathOpts = buildPlaybooksOptions(deps);
    const includeDisabled = urlObj.searchParams.get("includeDisabled") === "true";
    const playbooks = listPlaybooks({ ...pathOpts, includeDisabled });
    const customCount = loadCustomPlaybooks(pathOpts).length;

    const appParam = urlObj.searchParams.get("app");
    const bundleParam = urlObj.searchParams.get("bundleId");
    const langParam = urlObj.searchParams.get("lang");
    const lang: OpenDiveLanguage =
      langParam === "en-US" || langParam === "zh-CN"
        ? langParam
        : deps.session?.getSettings?.().language ?? "zh-CN";

    const lastWin = deps.session?.getLastSnapshot?.()?.frontmostWindow ?? null;
    const matchApp = appParam ?? (bundleParam ? null : lastWin?.app ?? null);
    const matchBundle = bundleParam ?? (appParam ? null : lastWin?.bundleId ?? null);
    const matched =
      matchApp || matchBundle
        ? matchAppPlaybook(matchApp, matchBundle, { playbooks })
        : null;

    sendJson(res, 200, {
      ok: true,
      playbooks: playbooks.map(enrichPlaybookForUi),
      customCount,
      matched,
      promptText: matched ? formatPlaybookForPrompt(matched, lang) : ""
    });
    return true;
  }

  if (pathname === "/api/playbooks" && method === "POST") {
    const body = await safeReadBody(req, res, readJsonBody, sendJson);
    if (!body) return true;

    const pathOpts = buildPlaybooksOptions(deps);
    const action = typeof body.action === "string" ? body.action.trim().toLowerCase() : "upsert";

    if (action === "delete") {
      const id = typeof body.id === "string" ? body.id.trim() : "";
      if (!id) {
        sendJson(res, 400, { error: "Playbook 'id' is required for delete" });
        return true;
      }
      const deletedRes = deleteCustomPlaybook(id, pathOpts);
      sendJson(res, 200, {
        ok: true,
        deleted: deletedRes.deleted,
        playbooks: listPlaybooks(pathOpts).map(enrichPlaybookForUi)
      });
      return true;
    }

    if (action === "reset") {
      saveCustomPlaybooks([], pathOpts);
      sendJson(res, 200, {
        ok: true,
        reset: true,
        playbooks: listPlaybooks(pathOpts).map(enrichPlaybookForUi)
      });
      return true;
    }

    const payload =
      body.playbook && typeof body.playbook === "object" && !Array.isArray(body.playbook)
        ? (body.playbook as Record<string, unknown>)
        : body;
    const payloadId = typeof payload.id === "string" && payload.id.trim() ? payload.id.trim() : undefined;
    const existingMatch = payloadId
      ? listPlaybooks({ ...pathOpts, includeDisabled: true }).find(
          (p) => p.id.toLowerCase() === payloadId.toLowerCase()
        )
      : undefined;

    const name =
      typeof payload.name === "string" && payload.name.trim()
        ? payload.name.trim()
        : existingMatch?.name ?? "";
    if (!name) {
      sendJson(res, 400, { error: "Playbook 'name' is required" });
      return true;
    }

    const appNames = Array.isArray(payload.appNames)
      ? payload.appNames.map(String)
      : Array.isArray(payload.apps)
        ? payload.apps.map(String)
        : existingMatch?.appNames;

    const shortcuts = Array.isArray(payload.shortcuts)
      ? (payload.shortcuts as UpsertPlaybookInput["shortcuts"])
      : typeof payload.shortcutHint === "string" && payload.shortcutHint.trim() && !existingMatch
        ? parseShortcutHintToShortcuts(payload.shortcutHint)
        : existingMatch?.shortcuts;

    const input: UpsertPlaybookInput = {
      ...(payloadId ? { id: payloadId } : {}),
      name,
      ...(typeof payload.category === "string"
        ? { category: payload.category as UpsertPlaybookInput["category"] }
        : existingMatch
          ? { category: existingMatch.category }
          : {}),
      ...(appNames ? { appNames } : {}),
      ...(Array.isArray(payload.bundleIds)
        ? { bundleIds: payload.bundleIds.map(String) }
        : existingMatch?.bundleIds
          ? { bundleIds: existingMatch.bundleIds }
          : {}),
      ...(shortcuts ? { shortcuts } : {}),
      ...(Array.isArray(payload.workflows)
        ? { workflows: payload.workflows.map(String) }
        : existingMatch?.workflows
          ? { workflows: existingMatch.workflows }
          : {}),
      ...(Array.isArray(payload.workflowsZh)
        ? { workflowsZh: payload.workflowsZh.map(String) }
        : existingMatch?.workflowsZh
          ? { workflowsZh: existingMatch.workflowsZh }
          : {}),
      ...(typeof payload.postSendCheck === "string"
        ? { postSendCheck: payload.postSendCheck }
        : existingMatch?.postSendCheck
          ? { postSendCheck: existingMatch.postSendCheck }
          : {}),
      ...(typeof payload.postSendCheckZh === "string"
        ? { postSendCheckZh: payload.postSendCheckZh }
        : existingMatch?.postSendCheckZh
          ? { postSendCheckZh: existingMatch.postSendCheckZh }
          : {}),
      ...(typeof payload.enabled === "boolean" ? { enabled: payload.enabled } : {})
    };

    const saved = upsertCustomPlaybook(input, pathOpts);
    const includeDisabledAfter = Boolean(
      body.playbook || body.includeDisabled === true || payload.enabled === false
    );
    sendJson(res, 200, {
      ok: true,
      playbook: enrichPlaybookForUi(saved.playbook),
      playbooks: listPlaybooks({ ...pathOpts, includeDisabled: includeDisabledAfter }).map(
        enrichPlaybookForUi
      )
    });
    return true;
  }

  // --- External MCP Clients ---

  if (pathname === "/api/mcp-clients" && method === "GET") {
    const mcpOpts = buildMcpOptions(deps);
    const manager =
      deps.mcpManager ??
      new McpClientManager({
        ...mcpOpts,
        ...(deps.mcpManagerOptions ?? {})
      });
    const probeIfStale = urlObj.searchParams.get("probe") !== "false";
    const servers = await manager.getServersWithStatus({ probeIfStale });
    sendJson(res, 200, { ok: true, servers: servers.map(enrichMcpServerForUi) });
    return true;
  }

  if (pathname === "/api/mcp-clients" && method === "POST") {
    const body = await safeReadBody(req, res, readJsonBody, sendJson);
    if (!body) return true;

    const mcpOpts = buildMcpOptions(deps);
    const manager =
      deps.mcpManager ??
      new McpClientManager({
        ...mcpOpts,
        ...(deps.mcpManagerOptions ?? {})
      });
    const action = typeof body.action === "string" ? body.action.trim().toLowerCase() : "upsert";

    if (action === "delete") {
      const id = typeof body.id === "string" ? body.id.trim() : "";
      if (!id) {
        sendJson(res, 400, { error: "MCP server 'id' is required for delete" });
        return true;
      }
      const deletedRes = manager.deleteConfig(id);
      const serversWithStatus = await manager.getServersWithStatus({ probeIfStale: false });
      sendJson(res, 200, {
        ok: true,
        deleted: deletedRes.deleted,
        servers: serversWithStatus.map(enrichMcpServerForUi)
      });
      return true;
    }

    if (action === "toggle") {
      const id = typeof body.id === "string" ? body.id.trim() : "";
      if (!id) {
        sendJson(res, 400, { error: "MCP server 'id' is required for toggle" });
        return true;
      }
      const existing = loadMcpClientConfigs(mcpOpts).find((s) => s.id === id);
      if (!existing) {
        sendJson(res, 404, { error: `MCP server not found: ${id}` });
        return true;
      }
      const toggleInput: UpsertMcpServerInput = {
        id: existing.id,
        name: existing.name,
        command: existing.command,
        args: existing.args,
        enabled: typeof body.enabled === "boolean" ? body.enabled : !existing.enabled,
        timeoutMs: existing.timeoutMs
      };
      const saved = manager.upsertConfig(toggleInput);
      const serversWithStatus = await manager.getServersWithStatus({
        probeIfStale: saved.server.enabled
      });
      const updatedServer =
        serversWithStatus.find((s) => s.id === saved.server.id) ?? saved.server;
      sendJson(res, 200, {
        ok: true,
        server: enrichMcpServerForUi(updatedServer),
        servers: serversWithStatus.map(enrichMcpServerForUi)
      });
      return true;
    }

    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!name) {
      sendJson(res, 400, { error: "MCP server 'name' is required" });
      return true;
    }

    let rawCommand = body.command;
    let rawArgs = body.args ?? [];
    if (typeof rawCommand !== "string" && typeof body.endpoint === "string") {
      const parsedEndpoint = splitEndpointToCommandArgs(body.endpoint);
      if (parsedEndpoint) {
        rawCommand = parsedEndpoint.command;
        rawArgs = parsedEndpoint.args;
      }
    }

    const cmdCheck = validateMcpCommand(rawCommand, rawArgs);
    if (!cmdCheck.ok) {
      sendJson(res, 400, { error: cmdCheck.error });
      return true;
    }

    const envInput =
      body.env === null
        ? null
        : body.env && typeof body.env === "object" && !Array.isArray(body.env)
          ? (body.env as Record<string, string | null>)
          : typeof body.authToken === "string" && body.authToken.trim()
            ? { MCP_AUTH_TOKEN: body.authToken.trim() }
            : undefined;

    const input: UpsertMcpServerInput = {
      ...(typeof body.id === "string" && body.id.trim() ? { id: body.id.trim() } : {}),
      name,
      command: cmdCheck.command,
      args: cmdCheck.args,
      ...(envInput !== undefined ? { env: envInput } : {}),
      ...(typeof body.enabled === "boolean" ? { enabled: body.enabled } : {}),
      ...(typeof body.timeoutMs === "number" ? { timeoutMs: body.timeoutMs } : {})
    };

    const saved = manager.upsertConfig(input);
    const shouldProbe = body.probe === true;
    const serversWithStatus = await manager.getServersWithStatus({ probeIfStale: shouldProbe });
    const updatedServer =
      serversWithStatus.find((s) => s.id === saved.server.id) ?? saved.server;

    sendJson(res, 200, {
      ok: true,
      server: enrichMcpServerForUi(updatedServer),
      servers: serversWithStatus.map(enrichMcpServerForUi)
    });
    return true;
  }

  if (pathname === "/api/mcp-clients/tools" && method === "GET") {
    const mcpOpts = buildMcpOptions(deps);
    const manager =
      deps.mcpManager ??
      new McpClientManager({
        ...mcpOpts,
        ...(deps.mcpManagerOptions ?? {})
      });
    const result = await manager.listConnectedTools();
    sendJson(res, 200, result);
    return true;
  }

  if (pathname === "/api/mcp-clients/tools/call" && method === "POST") {
    const body = await safeReadBody(req, res, readJsonBody, sendJson);
    if (!body) return true;
    const serverId = typeof body.serverId === "string" ? body.serverId.trim() : "";
    const toolName = typeof body.toolName === "string" ? body.toolName.trim() : "";
    if (!serverId || !toolName) {
      sendJson(res, 400, { error: "Both 'serverId' and 'toolName' are required" });
      return true;
    }
    const rawArgs = body.arguments ?? body.args ?? {};
    if (rawArgs !== undefined && (typeof rawArgs !== "object" || rawArgs === null || Array.isArray(rawArgs))) {
      sendJson(res, 400, { error: "MCP tool 'arguments' must be an object" });
      return true;
    }
    const mcpOpts = buildMcpOptions(deps);
    const manager =
      deps.mcpManager ??
      new McpClientManager({
        ...mcpOpts,
        ...(deps.mcpManagerOptions ?? {})
      });
    const callRes = await manager.callExternalTool(
      serverId,
      toolName,
      (rawArgs as Record<string, unknown>) ?? {}
    );
    sendJson(res, callRes.ok ? 200 : 400, callRes);
    return true;
  }

  // --- Chrome / Arc CDP Light Channel ---

  if (pathname === "/api/cdp/status" && method === "GET") {
    const portOverride = parseOptionalPort(urlObj.searchParams.get("port"));
    const status = await probeCdpStatus({
      ...(deps.env ? { env: deps.env } : {}),
      ...(deps.cdpOptions ?? {}),
      ...(portOverride !== undefined ? { port: portOverride } : {})
    });
    sendJson(res, 200, {
      ...status,
      ready: status.available,
      ...(typeof status.pageCount === "number" ? { tabCount: status.pageCount } : {})
    });
    return true;
  }

  if (pathname === "/api/cdp/pages" && method === "GET") {
    const portOverride = parseOptionalPort(urlObj.searchParams.get("port"));
    const includeAllTargets = urlObj.searchParams.get("includeAll") === "true";
    const pages = await listCdpPages({
      ...(deps.env ? { env: deps.env } : {}),
      ...(deps.cdpOptions ?? {}),
      ...(portOverride !== undefined ? { port: portOverride } : {}),
      includeAllTargets
    });
    sendJson(res, 200, pages);
    return true;
  }

  return false;
}

/**
 * Creates a bound HTTP handler for v0.3.0 Wave 1 routes.
 */
export function createV03RoutesRouter(deps: V03RoutesDeps = {}) {
  return (req: http.IncomingMessage, res: http.ServerResponse, urlObj?: URL) =>
    handleV03RoutesRequest(req, res, urlObj ? { ...deps, urlObj } : deps);
}
