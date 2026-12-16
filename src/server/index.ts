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
import { OpenDiveMemoryStore } from "../core/store.js";
import type { PlatformName, OpenDiveEnvelope, OpenDiveSettings } from "../core/types.js";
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
import { handleMacrosRoute } from "./macros-routes.js";
import { buildSettingsSections, OpenDiveSettingsSocketServer } from "./settings-sock.js";
import { PermissionsManager } from "./permissions.js";

export interface ServerOptions {
  port: number;
  host?: string;
  platform?: PlatformName;
  provider?: string;
  staticDir?: string;
  persistPath?: string | null;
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
  const session = new DesktopSession({
    adapter,
    providerResolver: (spec, settings) => resolveProvider(spec, process.env, settings),
    store,
    settings: options.provider ? { provider: options.provider } : undefined
  });
  const permissionsManager = new PermissionsManager({ platform: adapter.platform });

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

  const readJsonBody = (req: http.IncomingMessage): Promise<Record<string, unknown>> =>
    new Promise((resolve, reject) => {
      let buf = "";
      req.on("data", (chunk) => (buf += chunk));
      req.on("end", () => {
        try {
          resolve(buf ? (JSON.parse(buf) as Record<string, unknown>) : {});
        } catch (err) {
          reject(err);
        }
      });
      req.on("error", reject);
    });

  const sendJson = (res: http.ServerResponse, status: number, data: unknown) => {
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET,POST,DELETE,OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type"
    });
    res.end(JSON.stringify(data));
  };

  const server = http.createServer(async (req, res) => {
    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET,POST,DELETE,OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type"
      });
      res.end();
      return;
    }

    const urlObj = new URL(req.url ?? "/", `http://${host}:${options.port}`);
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
          macros: store.listMacros(),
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
        const result = await session.submitPrompt(prompt, source);
        sendJson(res, 200, result);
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

      if (await handleMacrosRoute(req, res, pathname, session, readJsonBody, sendJson)) {
        return;
      }

      // Static frontend serving when `--static dist` is provided
      if (options.staticDir) {
        const root = path.resolve(options.staticDir);
        const targetRel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
        let targetPath = path.resolve(root, targetRel);
        if (!targetPath.startsWith(root) || !fs.existsSync(targetPath) || fs.statSync(targetPath).isDirectory()) {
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
      sendJson(res, 500, {
        error: sanitizeStatusText(err instanceof Error ? err.message : String(err))
      });
    }
  });

  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    const reqUrl = new URL(req.url ?? "/", `http://${host}:${options.port}`);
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
          macros: store.listMacros(),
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
            void session.submitPrompt(text, source).then(async () => {
              const s = await session.observe();
              session.emitEvent("desktop.state", {
                snapshot: s,
                sandboxState: adapter.getCustomState?.() ?? null,
                tasks: store.listTasks(),
                notes: store.listNotes()
              });
            });
            break;
          }
          case "computer.commands": {
            const lines = Array.isArray(data.lines) ? data.lines.map(String) : [];
            void session.executeDslBatch(lines, "instant").then(async () => {
              const s = await session.observe();
              session.emitEvent("desktop.state", {
                snapshot: s,
                sandboxState: adapter.getCustomState?.() ?? null,
                tasks: store.listTasks(),
                notes: store.listNotes()
              });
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
            session.resolveConfirm(true);
            break;
          }
          case "confirm.cancel": {
            session.resolveConfirm(false, "user_cancel");
            break;
          }
          case "annotations.clear": {
            session.clearAnnotations("user");
            break;
          }
          case "annotation.dismiss": {
            session.dismissAnnotation(String(data.id ?? ""));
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
  const actualPort = typeof addr === "object" && addr ? addr.port : options.port;

  return {
    port: actualPort,
    host,
    url: `http://${host}:${actualPort}`,
    wsUrl: `ws://${host}:${actualPort}/realtime/od`,
    session,
    settingsSocketPath,
    settingsAuthToken,
    async close() {
      session.off("protocol", broadcast);
      for (const ws of clients) ws.close();
      clients.clear();
      await new Promise<void>((r) => wss.close(() => r()));
      await new Promise<void>((r) => server.close(() => r()));
      if (settingsSock) await settingsSock.close();
    }
  };
}
