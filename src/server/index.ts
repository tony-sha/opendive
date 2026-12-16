// OpenDive Realtime Server (/realtime/od & /realtime/sd WebSocket + REST API + Unix settings.sock)

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { WebSocket, WebSocketServer } from "ws";
import { LinuxDesktopAdapter } from "../adapters/linux.js";
import { MacOSDesktopAdapter } from "../adapters/macos.js";
import { SandboxDesktopAdapter } from "../adapters/sandbox.js";
import type { DesktopAdapter } from "../adapters/types.js";
import { WindowsDesktopAdapter } from "../adapters/windows.js";
import { DesktopSession } from "../core/session.js";
import { MacroRecorder } from "../core/macro-recorder.js";
import { normalizeSlashAlias } from "../core/macros.js";
import { suggestPrompts } from "../core/prompt-suggest.js";
import { HistoryDatabase } from "../core/history-db.js";
import { OpenDiveMemoryStore } from "../core/store.js";
import type { PlatformName, OpenDiveEnvelope, OpenDiveSettings } from "../core/types.js";
import { McpClientManager } from "../mcp/client.js";
import {
  clearProviderCatalogCache,
  discoverProviderCatalog,
  getCachedProviderCatalog,
  listProviderDescriptors,
  resolveProvider,
  sanitizeStatusText,
  type ProviderCatalog
} from "../providers/index.js";
import { OpenAIRealtimeVoiceBridge } from "../providers/openai-realtime-voice.js";
import { handleGuardrailsRequest, handleHistoryRoute } from "./history-routes.js";
import {
  handleInteractionRequest,
  MAX_INTERACTION_BODY_BYTES,
  PayloadTooLargeError,
  readLimitedJsonBody
} from "./interaction-routes.js";
import {
  handleBrowserBridgeRequest,
  handleMacrosRoute,
  listEnrichedMacros,
  stopSessionMacroScheduler,
  syncSessionScheduler,
  upsertMacroMetadata
} from "./macros-routes.js";
import { buildSettingsSections, OpenDiveSettingsSocketServer } from "./settings-sock.js";
import { PermissionsManager } from "./permissions.js";
import { handleV03RoutesRequest } from "./v03-routes.js";

export interface ServerOptions {
  port: number;
  host?: string;
  platform?: PlatformName;
  provider?: string;
  staticDir?: string;
  persistPath?: string | null;
  historyDbPath?: string | null;
  enableSettingsSocket?: boolean;
}

export interface RunningOpenDiveServer {
  port: number;
  host: string;
  url: string;
  wsUrl: string;
  session: DesktopSession;
  settingsSocketPath?: string;
  settingsAuthToken?: string;
  close(): Promise<void>;
}

export const MAX_JSON_BODY_BYTES = MAX_INTERACTION_BODY_BYTES;
export { PayloadTooLargeError };

function extractHostHostname(hostHeader?: string): string | null {
  if (!hostHeader) return null;
  const trimmed = hostHeader.trim().toLowerCase();
  if (!trimmed) return null;
  if (trimmed.startsWith("[")) {
    const endIdx = trimmed.indexOf("]");
    if (endIdx === -1) return null;
    return trimmed.slice(0, endIdx + 1);
  }
  const colonIdx = trimmed.lastIndexOf(":");
  if (colonIdx !== -1 && trimmed.indexOf(":") === colonIdx) {
    return trimmed.slice(0, colonIdx);
  }
  return trimmed;
}

export function isLoopbackHostHeader(hostHeader?: string): boolean {
  const hostname = extractHostHostname(hostHeader);
  return (
    hostname === "127.0.0.1" ||
    hostname === "localhost" ||
    hostname === "[::1]" ||
    hostname === "::1"
  );
}

export function isAllowedLocalOrigin(originHeader: string | undefined, expectedPort: number): boolean {
  if (!originHeader) return true;
  let parsed: URL;
  try {
    parsed = new URL(originHeader);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:") return false;
  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === "127.0.0.1" || host === "localhost" || host === "[::1]" || host === "::1";
  if (!isLoopback) return false;
  const originPort = parsed.port ? Number(parsed.port) : 80;
  return originPort === expectedPort;
}

export function createAdapterForPlatform(platform: PlatformName): DesktopAdapter {
  switch (platform) {
    case "macos":
      return new MacOSDesktopAdapter();
    case "linux":
      return new LinuxDesktopAdapter();
    case "windows":
      return new WindowsDesktopAdapter();
    case "sandbox":
    default:
      return new SandboxDesktopAdapter();
  }
}

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon"
};

export async function startOpenDiveServer(options: ServerOptions): Promise<RunningOpenDiveServer> {
  const host = options.host ?? "127.0.0.1";
  const adapter = createAdapterForPlatform(options.platform ?? "sandbox");
  const store = new OpenDiveMemoryStore(options.persistPath ?? null);
  const historyDb = new HistoryDatabase({
    dbPath: options.historyDbPath,
    persistPath: options.persistPath ?? null
  });
  const mcpManager = new McpClientManager({
    persistPath: options.persistPath ?? null
  });
  const session = new DesktopSession({
    adapter,
    providerResolver: (spec, settings) => resolveProvider(spec, process.env, settings),
    store,
    historyDb,
    mcpManager,
    settings: options.provider ? { provider: options.provider } : undefined
  });
  const permissionsManager = new PermissionsManager({ platform: adapter.platform });
  const macroRecorder = new MacroRecorder();

  const allocateUniqueRecordedSlashAlias = (
    preferredAlias: string | undefined,
    macroName: string
  ): string => {
    const used = new Set(
      listEnrichedMacros(store)
        .map((m) => m.slashAlias?.trim().toLowerCase())
        .filter((v): v is string => Boolean(v))
    );
    const cleanedPref = normalizeSlashAlias(preferredAlias);
    if (cleanedPref && !used.has(cleanedPref.toLowerCase())) {
      return cleanedPref;
    }
    const slug = (cleanedPref || macroName)
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 20);
    const base = slug && !/^[\d-]+$/.test(slug) ? slug : "demo";
    if (!used.has(base)) {
      return base;
    }
    let idx = 1;
    while (used.has(`${base}-${idx}`)) {
      idx += 1;
    }
    return `${base}-${idx}`;
  };

  let settingsSock: OpenDiveSettingsSocketServer | null = null;
  let settingsSocketPath: string | undefined;
  let settingsAuthToken: string | undefined;

  if (options.enableSettingsSocket !== false) {
    settingsSock = new OpenDiveSettingsSocketServer(session);
    const info = await settingsSock.start();
    settingsSocketPath = info.socketPath;
    settingsAuthToken = info.authToken;
  }

  const clients = new Set<WebSocket>();
  const broadcast = (envelope: OpenDiveEnvelope) => {
    const payload = JSON.stringify(envelope);
    for (const ws of clients) {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(payload);
      }
    }
  };

  session.on("protocol", broadcast);
  syncSessionScheduler(session);

  // Warm up provider discovery cache asynchronously without blocking server startup
  void discoverProviderCatalog({ settings: session.getSettings() }).catch(() => {});

  const getCatalog = async (forceRefresh = false): Promise<ProviderCatalog> => {
    try {
      return await discoverProviderCatalog({
        settings: session.getSettings(),
        forceRefresh
      });
    } catch {
      const fallback = listProviderDescriptors(process.env, session.getSettings());
      return {
        sources: [],
        models: fallback,
        fetchedAt: Date.now(),
        magpieBaseUrl: null,
        magpieReachable: false,
        totalModels: fallback.length
      };
    }
  };

  let actualPort = options.port;

  const readJsonBody = (req: http.IncomingMessage): Promise<Record<string, unknown>> =>
    readLimitedJsonBody(req, MAX_JSON_BODY_BYTES);

  const sendJson = (res: http.ServerResponse, status: number, data: unknown) => {
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8"
    });
    res.end(JSON.stringify(data));
  };

  const server = http.createServer(async (req, res) => {
    if (!isLoopbackHostHeader(req.headers.host)) {
      sendJson(res, 403, { error: "Forbidden: non-loopback Host header" });
      return;
    }
    const originHeader = typeof req.headers.origin === "string" ? req.headers.origin : undefined;
    if (!isAllowedLocalOrigin(originHeader, actualPort)) {
      sendJson(res, 403, { error: "Forbidden: cross-origin request rejected" });
      return;
    }

    if (req.method === "OPTIONS") {
      const optHeaders: Record<string, string> = {
        "Access-Control-Allow-Methods": "GET,POST,DELETE,OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type"
      };
      if (originHeader) {
        optHeaders["Access-Control-Allow-Origin"] = originHeader;
        optHeaders["Vary"] = "Origin";
      }
      res.writeHead(204, optHeaders);
      res.end();
      return;
    }

    const rawUrlPath = (req.url ?? "/").split("?")[0] ?? "/";
    let decodedRawPath = rawUrlPath;
    try {
      decodedRawPath = decodeURIComponent(rawUrlPath);
    } catch {
      sendJson(res, 400, { error: "Bad request path" });
      return;
    }
    if (/(?:^|\/)\.\.(?:\/|$)/.test(rawUrlPath) || /(?:^|\/)\.\.(?:\/|$)/.test(decodedRawPath)) {
      sendJson(res, 403, { error: "Forbidden: path traversal rejected" });
      return;
    }

    const urlObj = new URL(req.url ?? "/", `http://${host}:${actualPort}`);
    const pathname = urlObj.pathname;

    try {
      if (pathname === "/api/health") {
        const cached = getCachedProviderCatalog();
        sendJson(res, 200, {
          ok: true,
          sessionId: session.sessionId,
          platform: adapter.platform,
          settingsSocketPath,
          providers: cached ? cached.models : listProviderDescriptors(process.env, session.getSettings())
        });
        return;
      }

      if (pathname === "/api/providers" && req.method === "GET") {
        const catalog = await getCatalog(false);
        sendJson(res, 200, catalog);
        return;
      }

      if (pathname === "/api/providers/refresh" && req.method === "POST") {
        const catalog = await getCatalog(true);
        sendJson(res, 200, catalog);
        return;
      }

      if (pathname === "/api/state") {
        const [snapshot, catalog] = await Promise.all([
          session.observe(),
          getCatalog(false)
        ]);
        const pubSettings = session.getPublicSettings();
        sendJson(res, 200, {
          sessionId: session.sessionId,
          platform: adapter.platform,
          settings: pubSettings,
          settingsSections: buildSettingsSections(pubSettings),
          overlay: session.getOverlayState(),
          snapshot,
          sandboxState: adapter.getCustomState?.() ?? null,
          tasks: store.listTasks(),
          notes: store.listNotes(),
          macros: listEnrichedMacros(store),
          history: store.getHistoryPage(0, 40).entries,
          telemetry: session.getProfiler().getSummary(),
          providers: catalog.models,
          providerCatalog: catalog
        });
        return;
      }

      if (pathname === "/api/settings" && req.method === "POST") {
        const patch = (await readJsonBody(req)) as Partial<OpenDiveSettings>;
        if ("providerKeys" in patch || "customApiKey" in patch || "customBaseUrl" in patch) {
          clearProviderCatalogCache();
        }
        const updated = session.updateSettings(patch);
        sendJson(res, 200, { settings: updated });
        return;
      }

      if (pathname === "/api/prompt" && req.method === "POST") {
        const body = await readJsonBody(req);
        const prompt = String(body.prompt ?? "");
        const source = body.source === "voice" ? "voice" : "text";
        const includeClipboard =
          typeof body.includeClipboard === "boolean" ? body.includeClipboard : undefined;
        const result = await session.submitPrompt(prompt, source, { includeClipboard });
        sendJson(res, 200, result);
        return;
      }

      if (pathname === "/api/session/stop" && req.method === "POST") {
        const body = await readJsonBody(req).catch((): Record<string, unknown> => ({}));
        const scope =
          typeof body.scope === "string" && body.scope.trim() ? body.scope.trim() : "api_stop";
        const reason =
          typeof body.reason === "string" && body.reason.trim()
            ? body.reason.trim()
            : "Stopped via API";
        await session.emergencyStop(scope, reason);
        sendJson(res, 200, { ok: true, overlay: session.getOverlayState() });
        return;
      }

      if (pathname === "/api/dsl" && req.method === "POST") {
        const body = await readJsonBody(req);
        const lines = Array.isArray(body.lines)
          ? body.lines.map(String)
          : String(body.script ?? "").split("\n");
        const results = await session.executeDslBatch(lines, "instant");
        sendJson(res, 200, { results });
        return;
      }

      if ((pathname === "/api/sandbox/reset" || pathname === "/api/session/reset") && req.method === "POST") {
        await session.resetSession();
        if (adapter instanceof SandboxDesktopAdapter) {
          adapter.reset();
        }
        const snapshot = await session.observe();
        const tasks = store.listTasks();
        const notes = store.listNotes();
        session.emitEvent("desktop.state", {
          snapshot,
          sandboxState: adapter.getCustomState?.() ?? null,
          tasks,
          notes
        });
        sendJson(res, 200, {
          ok: true,
          overlay: session.getOverlayState(),
          snapshot,
          tasks,
          notes
        });
        return;
      }

      if (pathname === "/api/sandbox/focus" && req.method === "POST") {
        const body = await readJsonBody(req);
        if (adapter.focusWindow && typeof body.windowId === "string") {
          await adapter.focusWindow(body.windowId);
        }
        const snapshot = await session.observe();
        session.emitEvent("desktop.state", {
          snapshot,
          sandboxState: adapter.getCustomState?.() ?? null
        });
        sendJson(res, 200, { ok: true, snapshot });
        return;
      }

      if (pathname === "/api/notes" && req.method === "POST") {
        const body = await readJsonBody(req);
        const note = store.writeNote(String(body.path ?? "notes.md"), String(body.contents ?? ""));
        sendJson(res, 200, { note, notes: store.listNotes() });
        return;
      }

      if (pathname === "/api/permissions" && req.method === "GET") {
        const state = await permissionsManager.getState();
        sendJson(res, 200, state);
        return;
      }

      if (pathname === "/api/permissions" && req.method === "POST") {
        const body = await readJsonBody(req);
        if (!body.permissions || typeof body.permissions !== "object" || Array.isArray(body.permissions)) {
          sendJson(res, 400, { error: "Missing permissions object in request body." });
          return;
        }
        const state = permissionsManager.reportNative({
          source: typeof body.source === "string" ? body.source : undefined,
          bundleId: typeof body.bundleId === "string" ? body.bundleId : undefined,
          reportedAt: typeof body.reportedAt === "number" ? body.reportedAt : undefined,
          permissions: body.permissions as Record<string, unknown>
        });
        sendJson(res, 200, state);
        return;
      }

      if (pathname === "/api/permissions/open" && req.method === "POST") {
        const body = await readJsonBody(req);
        const result = await permissionsManager.openPermissionSettings(body.permission);
        sendJson(res, result.statusCode, result.body);
        return;
      }

      if (pathname === "/api/suggest" && req.method === "GET") {
        const q = urlObj.searchParams.get("q") ?? "";
        const langParam = urlObj.searchParams.get("lang");
        const lang =
          langParam === "en-US" || langParam === "zh-CN"
            ? langParam
            : session.getSettings().language;
        const lastWin = session.getLastSnapshot()?.frontmostWindow ?? null;
        const app = urlObj.searchParams.get("app") ?? lastWin?.app ?? undefined;
        const title = urlObj.searchParams.get("title") ?? lastWin?.title ?? undefined;
        const result = suggestPrompts({
          q,
          lang,
          app,
          title,
          historyTasks: session.getHistoryDb().listTasks({ limit: 120 }).tasks,
          macros: listEnrichedMacros(store)
        });
        sendJson(res, 200, result);
        return;
      }

      if (await handleMacrosRoute(req, res, pathname, session, readJsonBody, sendJson)) {
        return;
      }

      if (await handleBrowserBridgeRequest(req, res, urlObj, readJsonBody, sendJson, undefined, session)) {
        return;
      }

      if (await handleGuardrailsRequest(req, res, urlObj, session, readJsonBody, sendJson)) {
        return;
      }

      if (await handleHistoryRoute(req, res, urlObj, session, readJsonBody, sendJson)) {
        return;
      }

      if (
        await handleInteractionRequest(req, res, {
          urlObj,
          session,
          macroRecorder,
          readJsonBody,
          sendJson,
          onSubmitAction: async (actionPrompt) => {
            const runPromise = session.submitPrompt(actionPrompt, "text");
            const outcome = await Promise.race([
              runPromise.then((res) => ({
                started: true,
                completed: true,
                taskId: res.taskId,
                historyTaskId: res.historyTaskId,
                commandCount: res.results.length
              })),
              new Promise<{ started: true; completed: false }>((resolve) =>
                setTimeout(() => resolve({ started: true, completed: false }), 2500)
              )
            ]);
            void runPromise.catch(() => {});
            return outcome;
          },
          onSaveMacro: (draft) => {
            const uniqueAlias = allocateUniqueRecordedSlashAlias(draft.slashAlias, draft.name);
            const triggers = Array.from(
              new Set([...draft.triggers, uniqueAlias, `/${uniqueAlias}`].map((t) => t.trim()).filter(Boolean))
            );
            const saved = store.saveMacro({
              name: draft.name,
              triggers,
              commands: draft.commands,
              templateCommands: draft.templateCommands,
              params: draft.params,
              description: draft.description
            });
            upsertMacroMetadata(store, saved.id, { slashAlias: uniqueAlias });
            const enrichedList = listEnrichedMacros(store);
            session.emitEvent("macros.updated", { macros: enrichedList });
            return enrichedList.find((m) => m.id === saved.id) ?? saved;
          }
        })
      ) {
        return;
      }

      if (
        await handleV03RoutesRequest(req, res, {
          urlObj,
          session,
          persistPath: options.persistPath,
          mcpManager,
          readJsonBody,
          sendJson
        })
      ) {
        return;
      }

      // Static frontend serving when `--static dist` is provided
      if (options.staticDir) {
        const root = path.resolve(options.staticDir);
        let decodedPath = pathname;
        try {
          decodedPath = decodeURIComponent(pathname);
        } catch {
          sendJson(res, 400, { error: "Bad request path" });
          return;
        }
        const targetRel = decodedPath === "/" ? "index.html" : decodedPath.replace(/^\/+/, "");
        let targetPath = path.resolve(root, targetRel);
        const insideRoot = targetPath === root || targetPath.startsWith(root + path.sep);
        if (!insideRoot) {
          sendJson(res, 403, { error: "Forbidden" });
          return;
        }
        if (!fs.existsSync(targetPath) || fs.statSync(targetPath).isDirectory()) {
          targetPath = path.join(root, "index.html");
        }
        if (fs.existsSync(targetPath)) {
          const ext = path.extname(targetPath);
          res.writeHead(200, { "Content-Type": MIME_TYPES[ext] ?? "application/octet-stream" });
          fs.createReadStream(targetPath).pipe(res);
          return;
        }
      }

      sendJson(res, 404, { error: "Not found" });
    } catch (err) {
      if (err instanceof PayloadTooLargeError || (err as { statusCode?: number })?.statusCode === 413) {
        res.setHeader("Connection", "close");
        sendJson(res, 413, { error: "Payload Too Large" });
        return;
      }
      if (err instanceof SyntaxError) {
        sendJson(res, 400, { error: "Invalid JSON request body" });
        return;
      }
      sendJson(res, 500, {
        error: sanitizeStatusText(err instanceof Error ? err.message : String(err))
      });
    }
  });

  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    const originHeader = typeof req.headers.origin === "string" ? req.headers.origin : undefined;
    if (!isLoopbackHostHeader(req.headers.host) || !isAllowedLocalOrigin(originHeader, actualPort)) {
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    const reqUrl = new URL(req.url ?? "/", `http://${host}:${actualPort}`);
    if (reqUrl.pathname !== "/realtime/od" && reqUrl.pathname !== "/realtime/sd") {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, req);
    });
  });
  wss.on("error", (err) => {
    console.error("[opendive] WebSocketServer error:", err);
  });

  wss.on("connection", async (ws) => {
    clients.add(ws);
    ws.on("error", () => {
      clients.delete(ws);
    });
    const voiceBridge = new OpenAIRealtimeVoiceBridge(session, {
      onVoiceState: (st) => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(
            JSON.stringify({
              id: `evt_v_${Date.now().toString(36)}`,
              session: session.sessionId,
              ts: Date.now(),
              type: "voice.state",
              data: st
            })
          );
        }
      },
      onOutputAudioDelta: (audio) => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(
            JSON.stringify({
              id: `evt_a_${Date.now().toString(36)}`,
              session: session.sessionId,
              ts: Date.now(),
              type: "output.audio.delta",
              data: { audio }
            })
          );
        }
      }
    });
    try {
      const [snap, catalog] = await Promise.all([
        session.observe(),
        getCatalog(false)
      ]);
      const recStatus = macroRecorder.getStatus();
      const bootstrapEnv: OpenDiveEnvelope = {
        id: `evt_boot_${Date.now().toString(36)}`,
        session: session.sessionId,
        ts: Date.now(),
        type: "session.created",
        data: {
          sessionId: session.sessionId,
          platform: adapter.platform,
          settings: session.getPublicSettings(),
          overlay: session.getOverlayState(),
          snapshot: snap,
          sandboxState: adapter.getCustomState?.() ?? null,
          tasks: store.listTasks(),
          notes: store.listNotes(),
          macros: listEnrichedMacros(store),
          recorderState: {
            recording: recStatus.state === "recording",
            stepCount: recStatus.eventCount,
            name: recStatus.name
          },
          telemetry: session.getProfiler().getSummary(),
          providers: catalog.models,
          providerCatalog: catalog
        }
      };
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(bootstrapEnv));
      }
    } catch (err) {
      console.error("[opendive] WS bootstrap failed:", err);
      if (ws.readyState === WebSocket.OPEN) {
        ws.close();
      }
      return;
    }

    ws.on("message", async (raw) => {
      try {
        const msg = JSON.parse(raw.toString("utf8")) as {
          type: string;
          data?: Record<string, unknown>;
        };
        const data = msg.data ?? {};

        switch (msg.type) {
          case "input.text.append": {
            const text = String(data.text ?? "");
            const source = data.source === "voice" ? "voice" : "text";
            const includeClipboard =
              typeof data.includeClipboard === "boolean" ? data.includeClipboard : undefined;
            void session
              .submitPrompt(text, source, { includeClipboard })
              .then(async () => {
                const s = await session.observe();
                session.emitEvent("desktop.state", {
                  snapshot: s,
                  sandboxState: adapter.getCustomState?.() ?? null,
                  tasks: store.listTasks(),
                  notes: store.listNotes()
                });
              })
              .catch((err) => {
                const reason = sanitizeStatusText(err instanceof Error ? err.message : String(err));
                session.emitEvent("computer.input.nack", {
                  scope: "ws_error",
                  reason
                });
                session.emitEvent("overlay.state", { ...session.getOverlayState() });
              });
            break;
          }
          case "computer.commands": {
            const lines = Array.isArray(data.lines) ? data.lines.map(String) : [];
            void session
              .executeDslBatch(lines, "instant")
              .then(async () => {
                const s = await session.observe();
                session.emitEvent("desktop.state", {
                  snapshot: s,
                  sandboxState: adapter.getCustomState?.() ?? null,
                  tasks: store.listTasks(),
                  notes: store.listNotes()
                });
              })
              .catch((err) => {
                const reason = sanitizeStatusText(err instanceof Error ? err.message : String(err));
                session.emitEvent("computer.input.nack", {
                  scope: "ws_error",
                  reason
                });
                session.emitEvent("overlay.state", { ...session.getOverlayState() });
              });
            break;
          }
          case "computer.input.nack": {
            const scope = String(data.scope ?? "escape");
            if (scope === "escape") {
              await session.handleEscapePress();
            } else if (scope === "mouse_override") {
              await session.handlePhysicalMouseMove(Number(data.x ?? 0), Number(data.y ?? 0));
            } else {
              await session.emergencyStop(scope, String(data.reason ?? "User stopped OpenDive"));
            }
            break;
          }
          case "confirm.approve": {
            const confirmId = typeof data.id === "string" && data.id.trim() ? data.id.trim() : undefined;
            session.resolveConfirm(true, undefined, confirmId);
            break;
          }
          case "confirm.cancel": {
            const confirmId = typeof data.id === "string" && data.id.trim() ? data.id.trim() : undefined;
            session.resolveConfirm(false, "user_cancel", confirmId);
            break;
          }
          case "annotations.clear": {
            session.clearAnnotations("user");
            break;
          }
          case "annotation.dismiss":
          case "annotations.remove": {
            const ids: string[] = [];
            if (Array.isArray(data.ids)) {
              for (const item of data.ids) {
                if (typeof item === "string" && item.trim()) {
                  ids.push(item.trim());
                }
              }
            }
            if (typeof data.id === "string" && data.id.trim() && !ids.includes(data.id.trim())) {
              ids.push(data.id.trim());
            }
            if (ids.length > 0) {
              session.dismissAnnotations(ids);
            }
            break;
          }
          case "settings.update": {
            const patch = data as Partial<OpenDiveSettings>;
            if ("providerKeys" in patch || "customApiKey" in patch || "customBaseUrl" in patch) {
              clearProviderCatalogCache();
            }
            session.updateSettings(patch);
            break;
          }
          case "input.audio.start": {
            voiceBridge.start(String(data.language ?? "zh"));
            break;
          }
          case "input.audio.append": {
            if (typeof data.audio === "string") {
              voiceBridge.appendAudio(data.audio);
            }
            break;
          }
          case "input.audio.stop": {
            voiceBridge.stop();
            break;
          }
          case "input.frame.push": {
            session.getProfiler().recordFrame(Boolean(data.sent ?? true), Number(data.fps ?? 30));
            break;
          }
          case "memory.history.request": {
            const page = store.getHistoryPage(Number(data.afterCursor ?? 0), Number(data.limit ?? 30));
            session.emitEvent("memory.history.page", page);
            break;
          }
          case "canvas.list": {
            session.emitEvent("canvas.list", { canvases: session.getOverlayState().canvases });
            break;
          }
          case "task.dismiss": {
            const taskId = Number(data.taskId);
            store.updateTaskState(taskId, "dismissed");
            session.emitEvent("task.dismiss", { taskId, tasks: store.listTasks() });
            break;
          }
          default:
            break;
        }
      } catch {
        // Ignore malformed client messages
      }
    });

    ws.on("close", () => {
      voiceBridge.stop();
      clients.delete(ws);
    });
  });

  await new Promise<void>((resolve) => server.listen(options.port, host, () => resolve()));
  const addr = server.address();
  actualPort = typeof addr === "object" && addr ? addr.port : options.port;

  return {
    port: actualPort,
    host,
    url: `http://${host}:${actualPort}`,
    wsUrl: `ws://${host}:${actualPort}/realtime/od`,
    session,
    settingsSocketPath,
    settingsAuthToken,
    async close() {
      stopSessionMacroScheduler(session);
      session.off("protocol", broadcast);
      for (const ws of clients) ws.close();
      clients.clear();
      await new Promise<void>((r) => wss.close(() => r()));
      await new Promise<void>((r) => server.close(() => r()));
      if (settingsSock) await settingsSock.close();
      historyDb.close();
    }
  };
}
