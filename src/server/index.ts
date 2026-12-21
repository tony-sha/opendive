// OpenDive Realtime Server (/realtime/od & /realtime/sd WebSocket + REST API + Unix settings.sock)

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { WebSocket, WebSocketServer } from "ws";
import {
  getActiveBrowserTab,
  listBrowserTabs,
  openBrowserUrl,
  reloadActiveTab,
  switchBrowserTab,
  validateHttpUrl
} from "../adapters/browser-bridge.js";
import {
  cdpClickSelector,
  cdpNavigate,
  cdpTypeSelector,
  extractPageInteractiveElements,
  isPrivateCdpTitle,
  isPrivilegedCdpUrl,
  listCdpPages,
  probeCdpStatus,
  resolveCdpPageIdStrict
} from "../adapters/cdp-bridge.js";
import { LinuxDesktopAdapter } from "../adapters/linux.js";
import { MacOSDesktopAdapter } from "../adapters/macos.js";
import { SandboxDesktopAdapter } from "../adapters/sandbox.js";
import type { DesktopAdapter } from "../adapters/types.js";
import { WindowsDesktopAdapter } from "../adapters/windows.js";
import { AdaptiveModelRouter } from "../core/adaptive-router.js";
import { inferDisplayTargetFromQuestion, runAskScreen } from "../core/ask-screen.js";
import { DesktopMemoryStore } from "../core/desktop-memory.js";
import { evaluateBrowserBridgeGuardrail } from "../core/hybrid-executor.js";
import { DesktopSession } from "../core/session.js";
import {
  MacroRecorder,
  renderParameterizedMacro,
  type MacroParamDefinition
} from "../core/macro-recorder.js";
import { sendMacOSNotification } from "../core/macro-scheduler.js";
import { normalizeSlashAlias } from "../core/macros.js";
import { suggestPrompts } from "../core/prompt-suggest.js";
import { HistoryDatabase } from "../core/history-db.js";
import { OpenDiveMemoryStore } from "../core/store.js";
import type { PlatformName, OpenDiveEnvelope, OpenDiveSettings } from "../core/types.js";
import { WorkflowEngine, type WorkflowStepExecutors } from "../core/workflow-engine.js";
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
import { LiveCompanionAgent } from "../providers/live/live-agent.js";
import { OpenAIRealtimeVoiceBridge } from "../providers/openai-realtime-voice.js";
import { handleGuardrailsRequest, handleHistoryRoute } from "./history-routes.js";
import {
  handleInteractionRequest,
  MAX_INTERACTION_BODY_BYTES,
  PayloadTooLargeError,
  readLimitedJsonBody
} from "./interaction-routes.js";
import { handleLiveRoutesRequest } from "./live-routes.js";
import {
  handleBrowserBridgeRequest,
  handleMacrosRoute,
  listEnrichedMacros,
  stopSessionMacroScheduler,
  syncSessionScheduler,
  upsertMacroMetadata
} from "./macros-routes.js";
import { handleMemoryWorkflowRoutesRequest } from "./memory-workflow-routes.js";
import { handlePacksRoutesRequest } from "./packs-routes.js";
import { handleRouterRoutesRequest } from "./router-routes.js";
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

export function createWorkflowExecutors(params: {
  session: DesktopSession;
  store: OpenDiveMemoryStore;
  mcpManager: McpClientManager;
}): WorkflowStepExecutors {
  const { session, store, mcpManager } = params;

  return {
    browserCdp: async (step) => {
      const settings = session.getSettings();
      const guardrails = session.getEffectiveAppGuardrails();
      const frontmostWindow = session.getLastSnapshot()?.frontmostWindow ?? null;
      const guardEval = evaluateBrowserBridgeGuardrail({
        browser: step.browser,
        targetUrl: step.url,
        targetTitle: step.target,
        frontmostWindow,
        privacyShield: settings.privacyShield,
        guardrails
      });
      if (!guardEval.allowed) {
        return {
          ok: false,
          error: guardEval.reason ?? "Blocked by Privacy Shield / App Guardrail"
        };
      }

      const action = step.action ?? "read";
      const portOpt = step.port ? { port: step.port } : undefined;
      const stepExt = step as { pageId?: string; background?: boolean };
      const resolveActiveCdpPageId = async (): Promise<
        { ok: true; pageId: string } | { ok: false; code?: string; error: string }
      > => {
        const cdpProbe = await probeCdpStatus(portOpt).catch(() => null);
        if (!cdpProbe?.available) {
          return { ok: false, error: "CDP debugging port unavailable" };
        }
        const pagesRes = await listCdpPages(portOpt).catch(() => null);
        if (!pagesRes?.available || pagesRes.pages.length === 0) {
          return { ok: false, error: "No CDP pages available" };
        }
        const pageTargets = pagesRes.pages.filter(
          (p) => p.type === "page" && !isPrivilegedCdpUrl(p.url) && !isPrivateCdpTitle(p.title)
        );
        const resolved = resolveCdpPageIdStrict(pageTargets, {
          pageId: stepExt.pageId,
          title: step.target ?? frontmostWindow?.title,
          url: step.url,
          background: Boolean(stepExt.background)
        });
        if (!resolved.ok) {
          return { ok: false, code: resolved.code, error: resolved.error };
        }
        return { ok: true, pageId: resolved.page.id };
      };

      switch (action) {
        case "list": {
          const pagesRes = await listCdpPages(portOpt).catch(() => null);
          if (pagesRes?.available) {
            const safePages = pagesRes.pages.filter(
              (p) => !isPrivilegedCdpUrl(p.url) && !isPrivateCdpTitle(p.title)
            );
            return {
              ok: true,
              output: safePages.map((p) => `${p.title} (${p.url})`).join("\n") || "No CDP pages",
              data: safePages
            };
          }
          const tabsRes = await listBrowserTabs(step.browser);
          return {
            ok: tabsRes.ok,
            output: tabsRes.tabs.map((t) => `${t.title} (${t.url})`).join("\n") || "No browser tabs",
            data: tabsRes.tabs,
            ...(tabsRes.error ? { error: tabsRes.error } : {})
          };
        }
        case "open": {
          const rawUrl = step.url?.trim() || "";
          const check = validateHttpUrl(rawUrl);
          if (!check.ok) {
            return { ok: false, error: check.error };
          }
          const resolvedPage = await resolveActiveCdpPageId();
          if (resolvedPage.ok) {
            const nav = await cdpNavigate(resolvedPage.pageId, check.url, portOpt);
            return { ok: nav.ok, output: nav.url ?? check.url, data: nav, error: nav.error };
          }
          if (resolvedPage.code === "CDP_TARGET_AMBIGUOUS") {
            return { ok: false, error: resolvedPage.error };
          }
          const res = await openBrowserUrl(check.url, step.browser);
          return {
            ok: res.ok,
            output: res.url ?? check.url,
            data: res,
            ...(res.error ? { error: res.error } : {})
          };
        }
        case "switch": {
          const target = step.target?.trim() || "";
          if (!target) return { ok: false, error: "browser_cdp switch requires 'target'" };
          const switched = await switchBrowserTab(target, step.browser);
          return {
            ok: switched.ok,
            output: switched.tab ? `${switched.tab.title} (${switched.tab.url})` : target,
            data: switched,
            ...(switched.ok ? {} : { error: switched.error ?? `No matching browser tab for "${target}"` })
          };
        }
        case "reload": {
          const res = await reloadActiveTab(step.browser);
          return {
            ok: res.ok,
            output: res.tab?.url ?? "Reloaded",
            data: res,
            ...(res.error ? { error: res.error } : {})
          };
        }
        case "click": {
          const selector = step.selector?.trim() || step.target?.trim() || "";
          if (!selector) return { ok: false, error: "browser_cdp click requires 'selector'" };
          const resolvedPage = await resolveActiveCdpPageId();
          if (!resolvedPage.ok) return { ok: false, error: resolvedPage.error };
          const res = await cdpClickSelector(resolvedPage.pageId, selector, portOpt);
          return { ok: res.ok, output: res.selector ?? selector, data: res, error: res.error };
        }
        case "type": {
          const selector = step.selector?.trim() || step.target?.trim() || "";
          if (!selector) return { ok: false, error: "browser_cdp type requires 'selector'" };
          const resolvedPage = await resolveActiveCdpPageId();
          if (!resolvedPage.ok) return { ok: false, error: resolvedPage.error };
          const res = await cdpTypeSelector(resolvedPage.pageId, selector, step.text ?? "", portOpt);
          return { ok: res.ok, output: step.text ?? res.selector ?? "", data: res, error: res.error };
        }
        case "read":
        default: {
          const resolvedPage = await resolveActiveCdpPageId();
          if (resolvedPage.ok) {
            const extracted = await extractPageInteractiveElements(resolvedPage.pageId, portOpt);
            const summary =
              extracted.elements
                .slice(0, 12)
                .map((el) => `[${el.index}] ${el.tag}: ${el.text || el.selector}`)
                .join("; ") ||
              extracted.title ||
              extracted.url ||
              "CDP page ready";
            return {
              ok: extracted.ok,
              output: summary,
              data: extracted,
              ...(extracted.error ? { error: extracted.error } : {})
            };
          }
          if (resolvedPage.code === "CDP_TARGET_AMBIGUOUS") {
            return { ok: false, error: resolvedPage.error };
          }
          const tabRes = await getActiveBrowserTab(step.browser);
          const tab = tabRes.tab;
          return {
            ok: tabRes.ok && Boolean(tab),
            output: tab ? `${tab.title} (${tab.url})` : "No active browser tab",
            data: tabRes,
            ...(tab ? {} : { error: tabRes.error ?? "No active browser tab found" })
          };
        }
      }
    },

    askScreen: async (step, ctx) => {
      const snapshot = await session.observe();
      const settings = session.getSettings();
      const provider = resolveProvider(settings.provider, process.env, settings);
      const res = await runAskScreen({
        question: step.question,
        snapshot,
        provider,
        settings,
        guardrails: session.getAppGuardrails(),
        history: session.getHistory(12),
        signal: ctx.signal
      });
      if (res.privacyBlocked) {
        return {
          ok: false,
          output: "",
          error: res.answer || "Blocked by Privacy Shield",
          data: res
        };
      }
      return {
        ok: !res.aborted,
        output: res.answer,
        data: res,
        ...(res.aborted ? { error: "Ask screen aborted" } : {})
      };
    },

    mcpTool: async (step) => {
      const callRes = await mcpManager.callExternalTool(
        step.serverId,
        step.toolName,
        step.arguments ?? {}
      );
      const outputText = Array.isArray(callRes.content)
        ? (callRes.content as Array<{ text?: unknown }>)
            .map((p) => (typeof p?.text === "string" ? p.text : JSON.stringify(p)))
            .join(" ")
            .trim()
        : typeof callRes.content === "string"
          ? callRes.content.trim()
          : callRes.content !== undefined
            ? JSON.stringify(callRes.content)
            : "";
      return {
        ok: callRes.ok && !callRes.isError,
        output: outputText,
        data: callRes,
        ...(callRes.error ? { error: callRes.error } : {})
      };
    },

    macro: async (step) => {
      const macro = store.getMacro(step.macroId);
      if (!macro) {
        return { ok: false, output: "", error: `Macro not found: ${step.macroId}` };
      }
      let overrideCommands: string[] | undefined;
      const tpl =
        macro.templateCommands && macro.templateCommands.length > 0
          ? macro.templateCommands
          : macro.commands.some((c) => /{{\s*[a-zA-Z_][a-zA-Z0-9_]*\s*}}/.test(c))
            ? macro.commands
            : null;
      if (tpl && step.params) {
        const paramDefs: MacroParamDefinition[] = Array.isArray(macro.params)
          ? macro.params
              .filter((p): p is Exclude<typeof p, string> => typeof p !== "string")
              .map((p) => ({
                name: String(p.name ?? p.key ?? "").trim(),
                label: String(p.label ?? p.name ?? p.key ?? "").trim(),
                defaultValue: String(p.defaultValue ?? p.default ?? ""),
                kind: p.kind
              }))
              .filter((p) => p.name.length > 0)
          : [];
        overrideCommands = renderParameterizedMacro(tpl, step.params, paramDefs);
      }
      const runRes = await session.runMacro(step.macroId, overrideCommands);
      return {
        ok: runRes.okCount === runRes.results.length,
        output: `Macro "${macro.name}": ${runRes.okCount}/${runRes.results.length} succeeded`,
        data: runRes
      };
    },

    dslBatch: async (step) => {
      const results = await session.executeDslBatch(step.commands, "instant");
      const okCount = results.filter((r) => r.ok !== false).length;
      const failed = results.find((r) => r.ok === false);
      return {
        ok: results.every((r) => r.ok !== false),
        output:
          results
            .map((r) => r.reason || r.raw)
            .filter(Boolean)
            .join("; ") || `Executed ${okCount}/${results.length} DSL command(s)`,
        data: results,
        ...(failed ? { error: failed.reason ?? `DSL command failed: ${failed.raw}` } : {})
      };
    },

    desktopPrompt: async (step) => {
      const res = await session.submitPrompt(step.prompt, "text");
      const okCount = res.results.filter((r) => r.ok !== false).length;
      return {
        ok: res.results.every((r) => r.ok !== false),
        output:
          res.results
            .map((r) => r.reason || r.raw)
            .filter(Boolean)
            .join("; ") || `Executed ${okCount}/${res.results.length} command(s)`,
        data: res
      };
    },

    confirmGate: async (step, ctx) => {
      const approved = await session.requestConfirmation({
        reason: step.message,
        title: step.title,
        commandRaw: `workflow:${ctx.workflow.id}:${step.id}`,
        timeoutMs: step.timeoutMs ?? 15000,
        signal: ctx.signal
      });
      return {
        approved,
        reason: approved ? "Confirmed by user" : "Rejected or cancelled during workflow gate"
      };
    },

    notify: async (step, ctx) => {
      const res = await sendMacOSNotification(
        step.title ?? `OpenDive · ${ctx.workflow.name}`,
        step.message
      );
      return {
        ok: res.ok,
        output: step.message,
        ...(res.error ? { error: res.error } : {})
      };
    }
  };
}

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
  const memoryStore = new DesktopMemoryStore({
    persistPath: options.persistPath ?? null
  });
  const adaptiveRouter = new AdaptiveModelRouter({
    historyDb,
    configPathOptions: { persistPath: options.persistPath ?? null },
    leaderboardPathOptions: { persistPath: options.persistPath ?? null }
  });
  const session: DesktopSession = new DesktopSession({
    adapter,
    providerResolver: (spec, settings) => resolveProvider(spec, process.env, settings),
    store,
    historyDb,
    mcpManager,
    memoryStore,
    adaptiveRouter,
    availableProvidersResolver: () =>
      getCachedProviderCatalog()?.models ?? listProviderDescriptors(process.env, session.getSettings()),
    settings: options.provider ? { provider: options.provider } : undefined
  });
  const workflowExecutors = createWorkflowExecutors({ session, store, mcpManager });
  const workflowEngine = new WorkflowEngine({
    persistPath: options.persistPath ?? null,
    executors: workflowExecutors
  });
  session.setWorkflowEngine(workflowEngine);

  const liveAgent = new LiveCompanionAgent({
    captureFrame: async () => {
      return await session.observe({
        maxImageEdge: 1024,
        jpegQuality: 0.58,
        maxBase64Chars: 180_000,
        somEnabled: false,
        skipAxElements: true,
        liveFrame: true
      });
    },
    onDelegateTask: async (instruction, context) => {
      const res = await session.submitPrompt(instruction, "voice", {
        signal: context.signal
      });
      const okCount = res.results.filter((r) => r.ok).length;
      const failedReasons = res.results
        .filter((r) => !r.ok)
        .map((r) => r.reason || r.raw)
        .filter(Boolean);
      const taskRecord = store.listTasks().find((t) => t.id === res.taskId);
      const taskReason = taskRecord?.reason?.trim() ?? "";
      const emptyFailed =
        res.results.length === 0 &&
        (taskRecord?.state === "aborted" ||
          /^(?:Failed:|失败[:：])/i.test(taskReason) ||
          /\bFailed:|Unable to find application/i.test(taskReason));
      const ok =
        res.results.length > 0
          ? okCount === res.results.length && failedReasons.length === 0
          : !emptyFailed;
      return {
        ok,
        summary: ok
          ? `Executed ${okCount}/${res.results.length} desktop command(s).`
          : failedReasons[0] ||
            taskReason ||
            `Desktop task failed (${okCount}/${res.results.length} command(s) succeeded).`,
        taskId: res.taskId,
        okCount,
        total: res.results.length
      };
    },
    onInspectScreenHd: async (question, { signal, display }) => {
      const effectiveDisplay = display ?? inferDisplayTargetFromQuestion(question);
      const snapshot = await session.observe(
        effectiveDisplay
          ? {
              displayTarget: effectiveDisplay,
              ...(effectiveDisplay === "all" ? { includeSecondaryDisplays: true } : {}),
              ...(effectiveDisplay !== "active" ? { focusWindowCrop: false } : {})
            }
          : undefined
      );
      if (snapshot.privacyBlocked) {
        return {
          ok: false,
          privacyBlocked: true,
          answer: `Blocked by Privacy Shield (${snapshot.privacyBlocked.app}: ${snapshot.privacyBlocked.reason}).`
        };
      }
      const settings = session.getSettings();
      const provider = resolveProvider(settings.provider, process.env, settings);
      const res = await runAskScreen({
        question,
        snapshot,
        provider,
        settings,
        guardrails: session.getAppGuardrails(),
        displayTarget: effectiveDisplay,
        history: session.getHistory(12),
        signal
      });
      if (res.privacyBlocked) {
        return {
          ok: false,
          privacyBlocked: true,
          answer: res.answer || "Blocked by Privacy Shield"
        };
      }
      return {
        ok: !res.aborted,
        answer: res.answer
      };
    },
    getAppGuardrails: () => session.getAppGuardrails(),
    privacyShieldEnabled: () => session.getSettings().privacyShield !== false
  });
  const clients = new Set<WebSocket>();
  const nativeAudioClients = new Set<WebSocket>();
  const hasNativeAudioClient = (): boolean => nativeAudioClients.size > 0;
  session.setLiveAgent(liveAgent);
  const unsubscribeLiveEvents = liveAgent.onEvent((evt) => {
    const status = liveAgent.getStatus();
    const nativeAudioPlayback = hasNativeAudioClient();
    if (evt.type === "closed") {
      session.emitEvent("live.stopped", { ...status, active: false, nativeAudioPlayback });
      session.emitEvent("live.state", { ...status, eventType: evt.type, nativeAudioPlayback });
      return;
    }
    if (evt.type === "audio_out") {
      session.emitEvent("output.audio.delta", {
        audio: evt.audioBase64,
        sampleRateHz: evt.sampleRateHz,
        ...(evt.mimeType ? { mimeType: evt.mimeType } : {}),
        live: true,
        ...(status.serverInstanceId ? { serverInstanceId: status.serverInstanceId } : {}),
        ...(status.sessionGeneration !== undefined
          ? { sessionGeneration: status.sessionGeneration }
          : {})
      });
      return;
    }
    if (evt.type === "assistant_text") {
      session.emitEvent("live.assistant_text", {
        text: evt.text,
        final: evt.final,
        ...status
      });
      return;
    }
    if (evt.type === "transcript") {
      session.emitEvent("live.transcript", { text: evt.text, final: evt.final, ...status });
    } else if (evt.type === "tool_call") {
      session.emitEvent("live.delegated", {
        callId: evt.callId,
        name: evt.name,
        args: evt.args
      });
    } else if (evt.type === "tool_result") {
      session.emitEvent("live.tool_completed", {
        callId: evt.callId,
        name: evt.name,
        ok: evt.ok,
        summary: evt.summary,
        ...status
      });
    }
    if (evt.type === "connected" || evt.type === "error" || evt.type === "barge_in") {
      session.emitEvent("live.state", { ...status, eventType: evt.type, nativeAudioPlayback });
    }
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
          providerCatalog: catalog,
          nativeAudioPlayback: hasNativeAudioClient()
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
        const source = body.source === "voice" ? "voice" : body.source === "mcp" ? "mcp" : "text";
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
        const source =
          body.source === "mcp" ? "mcp" : body.source === "model" ? "model" : "instant";
        const results = await session.executeDslBatch(lines, source);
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

      if (
        await handleLiveRoutesRequest(req, res, {
          urlObj,
          session,
          agent: liveAgent,
          hasNativeAudioClient,
          readJsonBody,
          sendJson
        })
      ) {
        return;
      }

      if (
        await handleMemoryWorkflowRoutesRequest(req, res, {
          urlObj,
          session,
          memoryStore,
          workflowEngine,
          workflowExecutors,
          persistPath: options.persistPath,
          readJsonBody,
          sendJson
        })
      ) {
        return;
      }

      if (
        await handleRouterRoutesRequest(req, res, {
          urlObj,
          session,
          router: adaptiveRouter,
          historyDb,
          persistPath: options.persistPath,
          getAvailableProviders: async () => (await getCatalog(false)).models,
          readJsonBody,
          sendJson
        })
      ) {
        return;
      }

      if (
        await handlePacksRoutesRequest(req, res, {
          urlObj,
          session,
          store,
          workflowEngine,
          persistPath: options.persistPath,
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

  wss.on("connection", async (ws, req) => {
    clients.add(ws);
    const clientHeader = String(req.headers["x-opendive-client"] ?? "").toLowerCase();
    if (clientHeader === "macos-native") {
      const prevNative = hasNativeAudioClient();
      nativeAudioClients.add(ws);
      if (!prevNative) {
        session.emitEvent("live.state", {
          ...liveAgent.getStatus(),
          nativeAudioPlayback: true
        });
      }
    }
    ws.on("error", () => {
      const wasNative = nativeAudioClients.delete(ws);
      clients.delete(ws);
      if (wasNative && !hasNativeAudioClient()) {
        session.emitEvent("live.state", {
          ...liveAgent.getStatus(),
          nativeAudioPlayback: false
        });
      }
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
          providerCatalog: catalog,
          nativeAudioPlayback: hasNativeAudioClient()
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
          case "client.hello": {
            const isNativeMac = data.client === "macos-native" && data.audioPlayback !== false;
            if (isNativeMac && !nativeAudioClients.has(ws)) {
              const prevNative = hasNativeAudioClient();
              nativeAudioClients.add(ws);
              if (!prevNative) {
                session.emitEvent("live.state", {
                  ...liveAgent.getStatus(),
                  nativeAudioPlayback: true
                });
              }
            }
            break;
          }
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
            const current = liveAgent.getStatus();
            const hasSessionGeneration = typeof data.sessionGeneration === "number";
            const payloadInstanceId =
              typeof data.serverInstanceId === "string" ? data.serverInstanceId.trim() : "";
            const hasSessionBinding = hasSessionGeneration || payloadInstanceId.length > 0;
            if (
              hasSessionGeneration &&
              data.sessionGeneration !== current.sessionGeneration
            ) {
              break;
            }
            if (payloadInstanceId && payloadInstanceId !== current.serverInstanceId) {
              break;
            }
            if (current.active) {
              const st = liveAgent.setMicEnabled(true);
              session.emitEvent("live.state", { ...st, eventType: "mic_started" });
            } else if (!hasSessionBinding) {
              voiceBridge.start(String(data.language ?? "zh"));
            }
            break;
          }
          case "input.audio.append": {
            if (typeof data.audio === "string") {
              const current = liveAgent.getStatus();
              const hasSessionGeneration = typeof data.sessionGeneration === "number";
              const payloadInstanceId =
                typeof data.serverInstanceId === "string" ? data.serverInstanceId.trim() : "";
              const hasSessionBinding = hasSessionGeneration || payloadInstanceId.length > 0;
              if (
                hasSessionGeneration &&
                data.sessionGeneration !== current.sessionGeneration
              ) {
                break;
              }
              if (payloadInstanceId && payloadInstanceId !== current.serverInstanceId) {
                break;
              }
              if (current.active) {
                const sampleRateHz =
                  typeof data.sampleRateHz === "number" &&
                  Number.isFinite(data.sampleRateHz) &&
                  data.sampleRateHz >= 8000 &&
                  data.sampleRateHz <= 48000
                    ? Math.round(data.sampleRateHz)
                    : 24000;
                liveAgent.pushAudioChunk(
                  { pcm16Base64: data.audio, sampleRateHz },
                  sampleRateHz
                );
              } else if (!hasSessionBinding) {
                voiceBridge.appendAudio(data.audio);
              }
            }
            break;
          }
          case "input.audio.stop": {
            const current = liveAgent.getStatus();
            const hasSessionGeneration = typeof data.sessionGeneration === "number";
            const payloadInstanceId =
              typeof data.serverInstanceId === "string" ? data.serverInstanceId.trim() : "";
            const hasSessionBinding = hasSessionGeneration || payloadInstanceId.length > 0;
            if (
              hasSessionGeneration &&
              data.sessionGeneration !== current.sessionGeneration
            ) {
              break;
            }
            if (payloadInstanceId && payloadInstanceId !== current.serverInstanceId) {
              break;
            }
            if (current.active) {
              const st = liveAgent.setMicEnabled(false);
              session.emitEvent("live.state", { ...st, eventType: "mic_stopped" });
            } else if (!hasSessionBinding) {
              voiceBridge.stop();
            }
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
      const wasNative = nativeAudioClients.delete(ws);
      clients.delete(ws);
      if (wasNative && !hasNativeAudioClient()) {
        session.emitEvent("live.state", {
          ...liveAgent.getStatus(),
          nativeAudioPlayback: false
        });
      }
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
      unsubscribeLiveEvents();
      workflowEngine.cancelActiveRuns("Server closed");
      await liveAgent.stop("server_closed").catch(() => {});
      session.off("protocol", broadcast);
      for (const ws of clients) ws.close();
      clients.clear();
      await new Promise<void>((r) => wss.close(() => r()));
      await new Promise<void>((r) => server.close(() => r()));
      if (settingsSock) await settingsSock.close();
      memoryStore.close();
      historyDb.close();
    }
  };
}
