// REST API Routes for Local Macros / Workflows, Slash Completion, Schedules & Browser Bridge
// Endpoints:
//   GET    /api/macros
//   GET    /api/macros/slash?q=...
//   GET    /api/macros/schedules
//   POST   /api/macros
//   POST   /api/tasks/:id/save-macro
//   POST   /api/macros/:id/schedule
//   POST   /api/macros/:id/run
//   DELETE /api/macros/:id
// Exported for Wave 2 mounting:
//   GET    /api/browser/tabs
//   POST   /api/browser/action

import fs from "node:fs";
import type http from "node:http";
import path from "node:path";
import {
  closeMatchingTab,
  getActiveBrowserTab,
  listBrowserTabs,
  normalizeBrowserName,
  openBrowserUrl,
  reloadActiveTab,
  switchBrowserTab,
  validateHttpUrl,
  type BrowserBridgeOptions,
  type BrowserTabInfo
} from "../adapters/browser-bridge.js";
import { loadAppGuardrails, type AppGuardrailsConfig } from "../core/app-guardrails.js";
import { evaluateBrowserBridgeGuardrail } from "../core/hybrid-executor.js";
import { MacroScheduler } from "../core/macro-scheduler.js";
import { renderParameterizedMacro, type MacroParamDefinition } from "../core/macro-recorder.js";
import {
  matchSlashMacros,
  normalizeMacroHotkey,
  normalizeSlashAlias,
  sanitizeMacroCommands,
  validateAndNormalizeMacroSchedule,
  type MacroScheduleConfig,
  type MacroWorkflow
} from "../core/macros.js";
import type { DesktopSession } from "../core/session.js";
import type { OpenDiveMemoryStore } from "../core/store.js";
import { DEFAULT_OPENDIVE_SETTINGS, type OpenDiveMacro } from "../core/types.js";

export type ReadJsonBodyFn = (req: http.IncomingMessage) => Promise<Record<string, unknown>>;
export type SendJsonFn = (res: http.ServerResponse, status: number, data: unknown) => void;

interface MacroExtendedMeta {
  slashAlias?: string;
  hotkey?: string;
  schedule?: MacroScheduleConfig;
}

const storeMetaMap = new WeakMap<OpenDiveMemoryStore, Map<string, MacroExtendedMeta>>();
const sessionSchedulerMap = new WeakMap<DesktopSession, MacroScheduler>();

function getMetaSidecarPath(store: OpenDiveMemoryStore): string | null {
  const persistPath = store.getPersistPath();
  if (!persistPath) return null;
  return `${persistPath}.macros-meta.json`;
}

function getStoreMeta(store: OpenDiveMemoryStore): Map<string, MacroExtendedMeta> {
  let map = storeMetaMap.get(store);
  if (map) return map;

  map = new Map<string, MacroExtendedMeta>();
  const sidecarPath = getMetaSidecarPath(store);
  if (sidecarPath && fs.existsSync(sidecarPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(sidecarPath, "utf8")) as Record<string, MacroExtendedMeta>;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [id, meta] of Object.entries(parsed)) {
          if (meta && typeof meta === "object") {
            map.set(id, meta);
          }
        }
      }
    } catch {
      // Ignore corrupted sidecar metadata
    }
  }
  storeMetaMap.set(store, map);
  return map;
}

function flushStoreMeta(store: OpenDiveMemoryStore): void {
  const sidecarPath = getMetaSidecarPath(store);
  if (!sidecarPath) return;
  const map = getStoreMeta(store);
  const obj: Record<string, MacroExtendedMeta> = {};
  for (const [id, meta] of map.entries()) {
    if (meta.slashAlias || meta.hotkey || meta.schedule) {
      obj[id] = meta;
    }
  }
  try {
    fs.mkdirSync(path.dirname(sidecarPath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(sidecarPath, JSON.stringify(obj, null, 2), { encoding: "utf8", mode: 0o600 });
    fs.chmodSync(sidecarPath, 0o600);
  } catch {
    // Non-fatal persistence failure
  }
}

function enrichMacro(store: OpenDiveMemoryStore, macro: OpenDiveMacro): MacroWorkflow {
  const meta = getStoreMeta(store).get(macro.id);
  if (!meta) return { ...macro };
  return {
    ...macro,
    ...(meta.slashAlias ? { slashAlias: meta.slashAlias } : {}),
    ...(meta.hotkey ? { hotkey: meta.hotkey, shortcutLabel: meta.hotkey } : {}),
    ...(meta.schedule ? { schedule: { ...meta.schedule, kind: meta.schedule.mode } as MacroScheduleConfig } : {})
  };
}

export function listEnrichedMacros(store: OpenDiveMemoryStore): MacroWorkflow[] {
  return store.listMacros().map((m) => enrichMacro(store, m));
}

function updateMacroMeta(
  store: OpenDiveMemoryStore,
  macroId: string,
  patch: {
    slashAlias?: string | null;
    hotkey?: string | null;
    schedule?: MacroScheduleConfig | null;
  }
): void {
  const map = getStoreMeta(store);
  const current: MacroExtendedMeta = { ...(map.get(macroId) ?? {}) };

  if (patch.slashAlias === null) {
    delete current.slashAlias;
  } else if (patch.slashAlias !== undefined) {
    const norm = normalizeSlashAlias(patch.slashAlias);
    if (norm) current.slashAlias = norm;
    else delete current.slashAlias;
  }

  if (patch.hotkey === null) {
    delete current.hotkey;
  } else if (patch.hotkey !== undefined) {
    const norm = normalizeMacroHotkey(patch.hotkey);
    if (norm) current.hotkey = norm;
    else delete current.hotkey;
  }

  if (patch.schedule === null) {
    delete current.schedule;
  } else if (patch.schedule !== undefined) {
    current.schedule = { ...patch.schedule };
  }

  if (!current.slashAlias && !current.hotkey && !current.schedule) {
    map.delete(macroId);
  } else {
    map.set(macroId, current);
  }
  flushStoreMeta(store);
}

export const upsertMacroMetadata = updateMacroMeta;

/**
 * Returns (creating if needed) the session-scoped MacroScheduler instance.
 */
export function getSessionMacroScheduler(session: DesktopSession): MacroScheduler {
  let scheduler = sessionSchedulerMap.get(session);
  if (scheduler) return scheduler;

  const store = session.getStore();
  scheduler = new MacroScheduler({
    listMacros: () => listEnrichedMacros(store),
    onExecute: async (macro) => session.runMacro(macro.id),
    onUpdateLastRun: (macroId, lastRunAt) => {
      const map = getStoreMeta(store);
      const current = map.get(macroId);
      if (current?.schedule) {
        current.schedule = { ...current.schedule, lastRunAt };
        map.set(macroId, current);
        flushStoreMeta(store);
      }
    }
  });
  sessionSchedulerMap.set(session, scheduler);
  return scheduler;
}

/**
 * Stops and clears the session-scoped MacroScheduler if active.
 */
export function stopSessionMacroScheduler(session: DesktopSession): void {
  const scheduler = sessionSchedulerMap.get(session);
  if (scheduler) {
    scheduler.stop();
  }
}

export function syncSessionScheduler(session: DesktopSession): MacroScheduler {
  const scheduler = getSessionMacroScheduler(session);
  const macros = listEnrichedMacros(session.getStore());
  const hasEnabled = macros.some((m) => m.schedule?.enabled === true);
  if (hasEnabled) {
    scheduler.start();
  } else {
    scheduler.stop();
  }
  return scheduler;
}

function parseStringList(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.map((item) => String(item).trim()).filter(Boolean);
  }
  if (typeof value === "string") {
    return value
      .split(/[\n,]/)
      .map((item) => item.trim())
      .filter(Boolean);
  }
  return [];
}

function parseCommandList(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.map((item) => String(item));
  }
  if (typeof value === "string") {
    return value.split(/\r?\n/);
  }
  return [];
}

function parseRequestUrl(req: http.IncomingMessage, urlOrPathname: URL | string): URL {
  if (urlOrPathname instanceof URL) return urlOrPathname;
  return new URL(req.url ?? urlOrPathname, "http://127.0.0.1");
}

/**
 * Handles /api/browser/* REST endpoints (`GET /api/browser/tabs` and `POST /api/browser/action`).
 * Enforces Privacy Shield and App Guardrails (`blockedApps`) before dispatching browser automation.
 */
export async function handleBrowserBridgeRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  urlOrPathname: URL | string,
  readJsonBody: ReadJsonBodyFn,
  sendJson: SendJsonFn,
  bridgeOptions?: BrowserBridgeOptions,
  session?: Pick<DesktopSession, "getSettings" | "getAppGuardrails" | "getLastSnapshot"> &
    Partial<Pick<DesktopSession, "getEffectiveAppGuardrails">>,
  explicitGuardrails?: AppGuardrailsConfig | null
): Promise<boolean> {
  const urlObj = parseRequestUrl(req, urlOrPathname);
  const pathname = urlOrPathname instanceof URL ? urlOrPathname.pathname : urlOrPathname;
  const method = (req.method ?? "GET").toUpperCase();

  const settings = session?.getSettings() ?? DEFAULT_OPENDIVE_SETTINGS;
  const guardrails =
    explicitGuardrails ??
    session?.getEffectiveAppGuardrails?.() ??
    session?.getAppGuardrails() ??
    loadAppGuardrails();
  const frontmostWindow = session?.getLastSnapshot()?.frontmostWindow ?? null;

  const checkGuardrail = (params: {
    browser?: string | null;
    targetTitle?: string | null;
    targetUrl?: string | null;
  }) =>
    evaluateBrowserBridgeGuardrail({
      ...params,
      frontmostWindow,
      privacyShield: settings.privacyShield,
      guardrails
    });

  const filterVisibleTabs = (tabs: BrowserTabInfo[]): BrowserTabInfo[] =>
    tabs.filter((t) =>
      checkGuardrail({ browser: t.browser, targetTitle: t.title, targetUrl: t.url }).allowed
    );

  if (pathname === "/api/browser/tabs" && method === "GET") {
    const rawBrowser = urlObj.searchParams.get("browser");
    if (rawBrowser && rawBrowser.trim() && !normalizeBrowserName(rawBrowser)) {
      sendJson(res, 400, {
        ok: false,
        tabs: [],
        error: `Unsupported browser "${rawBrowser}"`,
        fallbackRecommended: true
      });
      return true;
    }
    const guard = checkGuardrail({ browser: rawBrowser });
    if (!guard.allowed) {
      sendJson(res, 403, {
        ok: false,
        blocked: true,
        tabs: [],
        error: guard.reason ?? "Blocked by app guardrail",
        fallbackRecommended: false
      });
      return true;
    }
    if (!rawBrowser && guard.blockedBrowsers && guard.blockedBrowsers.length > 0 && guard.allowedBrowsers) {
      const mergedTabs: BrowserTabInfo[] = [];
      for (const b of guard.allowedBrowsers) {
        const sub = await listBrowserTabs(b, bridgeOptions);
        if (sub.ok) mergedTabs.push(...filterVisibleTabs(sub.tabs));
      }
      sendJson(res, 200, { ok: true, tabs: mergedTabs });
      return true;
    }
    const result = await listBrowserTabs(rawBrowser ?? undefined, bridgeOptions);
    if (result.ok) {
      result.tabs = filterVisibleTabs(result.tabs);
    }
    sendJson(res, 200, result);
    return true;
  }

  if (
    (pathname === "/api/browser/tabs/switch" || pathname === "/api/browser/switch") &&
    method === "POST"
  ) {
    const body = await readJsonBody(req);
    const browser = typeof body.browser === "string" ? body.browser.trim() : undefined;
    if (browser && !normalizeBrowserName(browser)) {
      sendJson(res, 400, {
        ok: false,
        error: `Unsupported browser "${browser}"`,
        fallbackRecommended: true
      });
      return true;
    }
    const target =
      body.queryOrIndex !== undefined
        ? (body.queryOrIndex as string | number)
        : body.index !== undefined
          ? (body.index as string | number)
          : typeof body.title === "string" && body.title.trim()
            ? body.title.trim()
            : typeof body.url === "string" && body.url.trim()
              ? body.url.trim()
              : typeof body.tabId === "string" && body.tabId.trim()
                ? body.tabId.trim()
                : typeof body.query === "string"
                  ? body.query
                  : "";
    if (
      target === "" ||
      (typeof target !== "string" && typeof target !== "number") ||
      (typeof target === "string" && !target.trim())
    ) {
      sendJson(res, 400, {
        ok: false,
        error: "Missing tabId, index, title, url, or query for switch action",
        fallbackRecommended: true
      });
      return true;
    }
    const guard = checkGuardrail({
      browser,
      targetTitle: typeof target === "string" ? target : undefined,
      targetUrl: typeof body.url === "string" && body.url.trim() ? body.url.trim() : undefined
    });
    if (!guard.allowed) {
      sendJson(res, 403, {
        ok: false,
        blocked: true,
        code: "PRIVACY_BLOCKED",
        error: guard.reason ?? "Blocked by app guardrail",
        fallbackRecommended: false
      });
      return true;
    }

    const matchTargetTab = (tabs: BrowserTabInfo[], needleRaw: string | number): BrowserTabInfo | undefined => {
      const needle = String(needleRaw).trim().toLowerCase();
      const isNumeric = /^\d+$/.test(needle);
      const numericIdx = isNumeric ? Number(needle) : -1;
      if (isNumeric && numericIdx >= 1) {
        return tabs[numericIdx - 1] ?? tabs.find((t) => t.tabIndex === numericIdx);
      }
      return tabs.find((tab) => {
        const tabId = (tab as { id?: unknown }).id;
        return (
          (typeof tabId === "string" && tabId.trim().toLowerCase() === needle) ||
          tab.title.toLowerCase().includes(needle) ||
          tab.url.toLowerCase().includes(needle)
        );
      });
    };

    const verifyAndSwitch = async (
      candidateBrowser?: string
    ): Promise<
      | { kind: "blocked"; reason: string }
      | { kind: "switched"; result: Awaited<ReturnType<typeof switchBrowserTab>> }
      | { kind: "unmatched"; result: Awaited<ReturnType<typeof switchBrowserTab>> }
    > => {
      const listed = await listBrowserTabs(candidateBrowser, bridgeOptions);
      if (!listed.ok) {
        return {
          kind: "unmatched",
          result: {
            ok: false,
            browser: candidateBrowser ? (normalizeBrowserName(candidateBrowser) ?? undefined) : undefined,
            tab: null,
            error: listed.error ?? "Failed to resolve target browser tab before switching",
            fallbackRecommended: false
          }
        };
      }
      const resolvedTab = matchTargetTab(listed.tabs, target);
      if (!resolvedTab) {
        return {
          kind: "unmatched",
          result: {
            ok: false,
            browser: listed.browser,
            tab: null,
            error: `No tab matched: ${String(target)}`,
            fallbackRecommended: false
          }
        };
      }
      const rawTab = resolvedTab as BrowserTabInfo & {
        privacyBlocked?: boolean;
        isPrivateOrIncognito?: boolean;
      };
      if (rawTab.privacyBlocked || rawTab.isPrivateOrIncognito) {
        return {
          kind: "blocked",
          reason: "Target browser tab is private/incognito or blocked by Privacy Shield."
        };
      }
      const tabGuard = checkGuardrail({
        browser: resolvedTab.browser ?? candidateBrowser,
        targetTitle: resolvedTab.title,
        targetUrl: resolvedTab.url
      });
      if (!tabGuard.allowed) {
        return {
          kind: "blocked",
          reason: tabGuard.reason ?? "Target browser tab blocked by Privacy Shield / App Guardrail."
        };
      }
      return {
        kind: "switched",
        result: await switchBrowserTab(target, candidateBrowser, bridgeOptions)
      };
    };

    if (!browser && guard.blockedBrowsers && guard.blockedBrowsers.length > 0 && guard.allowedBrowsers) {
      let lastRes: Awaited<ReturnType<typeof switchBrowserTab>> | null = null;
      for (const b of guard.allowedBrowsers) {
        const outcome = await verifyAndSwitch(b);
        if (outcome.kind === "blocked") {
          sendJson(res, 403, {
            ok: false,
            blocked: true,
            code: "PRIVACY_BLOCKED",
            error: outcome.reason,
            fallbackRecommended: false
          });
          return true;
        }
        lastRes = outcome.result;
        if (outcome.kind === "switched" && outcome.result.ok) break;
      }
      sendJson(res, 200, lastRes ?? { ok: false, tab: null, error: "No allowed browser matched" });
      return true;
    }

    const outcome = await verifyAndSwitch(browser);
    if (outcome.kind === "blocked") {
      sendJson(res, 403, {
        ok: false,
        blocked: true,
        code: "PRIVACY_BLOCKED",
        error: outcome.reason,
        fallbackRecommended: false
      });
      return true;
    }
    sendJson(res, 200, outcome.result);
    return true;
  }

  if (pathname === "/api/browser/action" && method === "POST") {
    const body = await readJsonBody(req);
    const action = typeof body.action === "string" ? body.action.trim().toLowerCase() : "";
    const browser = typeof body.browser === "string" ? body.browser.trim() : undefined;

    if (browser && !normalizeBrowserName(browser)) {
      sendJson(res, 400, {
        ok: false,
        error: `Unsupported browser "${browser}"`,
        fallbackRecommended: true
      });
      return true;
    }

    const baseGuard = checkGuardrail({
      browser,
      targetUrl: typeof body.url === "string" ? body.url : undefined,
      targetTitle: typeof body.query === "string" ? body.query : undefined
    });
    if (!baseGuard.allowed) {
      sendJson(res, 403, {
        ok: false,
        blocked: true,
        error: baseGuard.reason ?? "Blocked by app guardrail",
        fallbackRecommended: false
      });
      return true;
    }

    const hasPartialBlocked =
      !browser &&
      Boolean(baseGuard.blockedBrowsers && baseGuard.blockedBrowsers.length > 0) &&
      Boolean(baseGuard.allowedBrowsers && baseGuard.allowedBrowsers.length > 0);

    switch (action) {
      case "list": {
        if (hasPartialBlocked && baseGuard.allowedBrowsers) {
          const mergedTabs: BrowserTabInfo[] = [];
          for (const b of baseGuard.allowedBrowsers) {
            const sub = await listBrowserTabs(b, bridgeOptions);
            if (sub.ok) mergedTabs.push(...filterVisibleTabs(sub.tabs));
          }
          sendJson(res, 200, { ok: true, tabs: mergedTabs });
          return true;
        }
        const listRes = await listBrowserTabs(browser, bridgeOptions);
        if (listRes.ok) {
          listRes.tabs = filterVisibleTabs(listRes.tabs);
        }
        sendJson(res, 200, listRes);
        return true;
      }
      case "active":
      case "getactive": {
        const targetBrowser =
          browser ?? (hasPartialBlocked && baseGuard.allowedBrowsers ? baseGuard.allowedBrowsers[0] : undefined);
        const activeRes = await getActiveBrowserTab(targetBrowser, bridgeOptions);
        if (activeRes.ok && activeRes.tab) {
          const tabGuard = checkGuardrail({
            browser: activeRes.tab.browser,
            targetTitle: activeRes.tab.title,
            targetUrl: activeRes.tab.url
          });
          if (!tabGuard.allowed) {
            sendJson(res, 403, {
              ok: false,
              blocked: true,
              tab: null,
              error: tabGuard.reason ?? "Blocked by Privacy Shield / app guardrail",
              fallbackRecommended: false
            });
            return true;
          }
        }
        sendJson(res, 200, activeRes);
        return true;
      }
      case "switch": {
        const target =
          body.queryOrIndex !== undefined
            ? (body.queryOrIndex as string | number)
            : body.index !== undefined
              ? (body.index as string | number)
              : typeof body.query === "string"
                ? body.query
                : "";
        if (
          target === "" ||
          (typeof target !== "string" && typeof target !== "number") ||
          (typeof target === "string" && !target.trim())
        ) {
          sendJson(res, 400, {
            ok: false,
            error: "Missing queryOrIndex, index, or query for switch action",
            fallbackRecommended: true
          });
          return true;
        }
        if (hasPartialBlocked && baseGuard.allowedBrowsers) {
          let lastRes: Awaited<ReturnType<typeof switchBrowserTab>> | null = null;
          for (const b of baseGuard.allowedBrowsers) {
            const attempt = await switchBrowserTab(target, b, bridgeOptions);
            lastRes = attempt;
            if (attempt.ok) break;
          }
          sendJson(res, 200, lastRes ?? { ok: false, tab: null, error: "No allowed browser matched" });
          return true;
        }
        sendJson(res, 200, await switchBrowserTab(target, browser, bridgeOptions));
        return true;
      }
      case "open": {
        const url = typeof body.url === "string" ? body.url : "";
        const validated = validateHttpUrl(url);
        if (!validated.ok) {
          sendJson(res, 400, {
            ok: false,
            error: validated.error,
            fallbackRecommended: true
          });
          return true;
        }
        const targetBrowser =
          browser ?? (hasPartialBlocked && baseGuard.allowedBrowsers ? baseGuard.allowedBrowsers[0] : undefined);
        sendJson(res, 200, await openBrowserUrl(validated.url, targetBrowser, bridgeOptions));
        return true;
      }
      case "reload": {
        const targetBrowser =
          browser ?? (hasPartialBlocked && baseGuard.allowedBrowsers ? baseGuard.allowedBrowsers[0] : undefined);
        sendJson(res, 200, await reloadActiveTab(targetBrowser, bridgeOptions));
        return true;
      }
      case "close": {
        const query = typeof body.query === "string" ? body.query.trim() : "";
        if (!query) {
          sendJson(res, 400, {
            ok: false,
            error: "Missing query for close action",
            fallbackRecommended: true
          });
          return true;
        }
        if (hasPartialBlocked && baseGuard.allowedBrowsers) {
          let lastRes: Awaited<ReturnType<typeof closeMatchingTab>> | null = null;
          for (const b of baseGuard.allowedBrowsers) {
            const attempt = await closeMatchingTab(query, b, bridgeOptions);
            lastRes = attempt;
            if (attempt.ok) break;
          }
          sendJson(res, 200, lastRes ?? { ok: false, closed: null, error: "No allowed browser matched" });
          return true;
        }
        sendJson(res, 200, await closeMatchingTab(query, browser, bridgeOptions));
        return true;
      }
      default: {
        sendJson(res, 400, {
          ok: false,
          error: `Unsupported browser action "${String(body.action ?? "")}"`,
          fallbackRecommended: true
        });
        return true;
      }
    }
  }

  return false;
}

/**
 * Handles /api/macros* and /api/tasks/:id/save-macro REST endpoints.
 * Returns true if the request matched a macro route and a response was sent.
 */
export async function handleMacrosRoute(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  pathname: string,
  session: DesktopSession,
  readJsonBody: ReadJsonBodyFn,
  sendJson: SendJsonFn
): Promise<boolean> {
  const store = session.getStore();
  const method = (req.method ?? "GET").toUpperCase();

  if (pathname === "/api/macros" && method === "GET") {
    sendJson(res, 200, { macros: listEnrichedMacros(store) });
    return true;
  }

  if (pathname === "/api/macros/slash" && method === "GET") {
    const urlObj = parseRequestUrl(req, pathname);
    const q = urlObj.searchParams.get("q") ?? "";
    const matches = matchSlashMacros(q, listEnrichedMacros(store));
    sendJson(res, 200, { query: q, macros: matches });
    return true;
  }

  if (pathname === "/api/macros/schedules" && method === "GET") {
    const scheduler = getSessionMacroScheduler(session);
    sendJson(res, 200, scheduler.getStatus());
    return true;
  }

  if (pathname === "/api/macros" && method === "POST") {
    const body = await readJsonBody(req);
    const id = typeof body.id === "string" && body.id.trim() ? body.id.trim() : undefined;
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!name) {
      sendJson(res, 400, { error: "Macro name is required" });
      return true;
    }

    const rawCommands = parseCommandList(body.commands);
    const commands = sanitizeMacroCommands(rawCommands);
    if (commands.length === 0) {
      sendJson(res, 400, { error: "At least one valid OpenDive DSL command is required" });
      return true;
    }

    let validatedSchedule: MacroScheduleConfig | null | undefined;
    if (body.schedule === null) {
      validatedSchedule = null;
    } else if (body.schedule !== undefined) {
      const check = validateAndNormalizeMacroSchedule(body.schedule);
      if (!check.ok) {
        sendJson(res, 400, { error: check.error });
        return true;
      }
      validatedSchedule = check.schedule;
    }

    const triggers = parseStringList(body.triggers);
    const description = typeof body.description === "string" ? body.description : undefined;
    const saved = store.saveMacro({
      id,
      name,
      triggers: triggers.length > 0 ? triggers : [name],
      commands,
      description
    });

    if (
      body.slashAlias !== undefined ||
      body.hotkey !== undefined ||
      validatedSchedule !== undefined
    ) {
      updateMacroMeta(store, saved.id, {
        ...(body.slashAlias === null
          ? { slashAlias: null }
          : typeof body.slashAlias === "string"
            ? { slashAlias: body.slashAlias }
            : {}),
        ...(body.hotkey === null
          ? { hotkey: null }
          : typeof body.hotkey === "string"
            ? { hotkey: body.hotkey }
            : {}),
        ...(validatedSchedule !== undefined ? { schedule: validatedSchedule } : {})
      });
    }

    syncSessionScheduler(session);
    const enrichedList = listEnrichedMacros(store);
    const macro = enrichMacro(store, saved);
    session.emitEvent("macros.updated", { macros: enrichedList });
    sendJson(res, 200, { macro, macros: enrichedList });
    return true;
  }

  const saveTaskMatch = pathname.match(/^\/api\/tasks\/(\d+)\/save-macro$/);
  if (saveTaskMatch && method === "POST") {
    const taskId = Number(saveTaskMatch[1]);
    const task = store.getTask(taskId);
    if (!task) {
      sendJson(res, 404, { error: `Task #${taskId} not found` });
      return true;
    }

    const body = await readJsonBody(req);
    const name = typeof body.name === "string" && body.name.trim() ? body.name.trim() : undefined;
    const triggers = parseStringList(body.triggers);
    const description = typeof body.description === "string" ? body.description : undefined;

    let validatedSchedule: MacroScheduleConfig | undefined;
    if (body.schedule !== undefined && body.schedule !== null) {
      const check = validateAndNormalizeMacroSchedule(body.schedule);
      if (!check.ok) {
        sendJson(res, 400, { error: check.error });
        return true;
      }
      validatedSchedule = check.schedule;
    }

    try {
      const saved = session.saveTaskAsMacro(taskId, {
        name,
        triggers: triggers.length > 0 ? triggers : undefined,
        description
      });
      if (
        typeof body.slashAlias === "string" ||
        typeof body.hotkey === "string" ||
        validatedSchedule !== undefined
      ) {
        updateMacroMeta(store, saved.id, {
          ...(typeof body.slashAlias === "string" ? { slashAlias: body.slashAlias } : {}),
          ...(typeof body.hotkey === "string" ? { hotkey: body.hotkey } : {}),
          ...(validatedSchedule !== undefined ? { schedule: validatedSchedule } : {})
        });
        syncSessionScheduler(session);
        session.emitEvent("macros.updated", { macros: listEnrichedMacros(store) });
      }
      sendJson(res, 200, {
        macro: enrichMacro(store, saved),
        macros: listEnrichedMacros(store)
      });
    } catch (err) {
      sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }

  const scheduleMatch = pathname.match(/^\/api\/macros\/([^/]+)\/schedule$/);
  if (scheduleMatch && method === "POST") {
    const macroId = decodeURIComponent(scheduleMatch[1]);
    const existing = store.getMacro(macroId);
    if (!existing) {
      sendJson(res, 404, { error: `Macro not found: ${macroId}` });
      return true;
    }

    const body = await readJsonBody(req);
    let validatedSchedule: MacroScheduleConfig | null | undefined;
    const rawScheduleInput =
      body.schedule !== undefined
        ? body.schedule
        : body.mode !== undefined || body.kind !== undefined || body.enabled !== undefined
          ? {
              enabled: body.enabled,
              mode: body.mode ?? body.kind ?? "interval",
              intervalMinutes: body.intervalMinutes,
              dailyTime: body.dailyTime,
              notifyOnComplete: body.notifyOnComplete
            }
          : undefined;
    if (rawScheduleInput === null) {
      validatedSchedule = null;
    } else if (rawScheduleInput !== undefined) {
      const check = validateAndNormalizeMacroSchedule(rawScheduleInput);
      if (!check.ok) {
        sendJson(res, 400, { error: check.error });
        return true;
      }
      validatedSchedule = check.schedule;
    }

    const rawHotkey =
      body.hotkey !== undefined
        ? body.hotkey
        : body.shortcutLabel !== undefined
          ? body.shortcutLabel
          : body.shortcut;

    if (rawHotkey !== undefined && rawHotkey !== null && typeof rawHotkey !== "string") {
      sendJson(res, 400, { error: "hotkey must be a string or null" });
      return true;
    }

    if (
      body.slashAlias !== undefined &&
      body.slashAlias !== null &&
      typeof body.slashAlias !== "string"
    ) {
      sendJson(res, 400, { error: "slashAlias must be a string or null" });
      return true;
    }

    updateMacroMeta(store, macroId, {
      ...(body.slashAlias === null
        ? { slashAlias: null }
        : typeof body.slashAlias === "string"
          ? { slashAlias: body.slashAlias }
          : {}),
      ...(rawHotkey === null
        ? { hotkey: null }
        : typeof rawHotkey === "string"
          ? { hotkey: rawHotkey }
          : {}),
      ...(validatedSchedule !== undefined ? { schedule: validatedSchedule } : {})
    });

    const scheduler = syncSessionScheduler(session);
    const enrichedList = listEnrichedMacros(store);
    const updatedMacro = enrichMacro(store, existing);
    session.emitEvent("macros.updated", { macros: enrichedList });
    sendJson(res, 200, {
      macro: updatedMacro,
      macros: enrichedList,
      scheduler: scheduler.getStatus()
    });
    return true;
  }

  const runMatch = pathname.match(/^\/api\/macros\/([^/]+)\/run$/);
  if (runMatch && method === "POST") {
    const macroId = decodeURIComponent(runMatch[1]);
    const existing = store.getMacro(macroId);
    if (!existing) {
      sendJson(res, 404, { error: `Macro not found: ${macroId}` });
      return true;
    }
    const body = await readJsonBody(req).catch((): Record<string, unknown> => ({}));
    const rawParams =
      body.params && typeof body.params === "object" && !Array.isArray(body.params)
        ? (body.params as Record<string, unknown>)
        : body.variables && typeof body.variables === "object" && !Array.isArray(body.variables)
          ? (body.variables as Record<string, unknown>)
          : null;

    let overrideCommands: string[] | undefined;
    const templateLines =
      existing.templateCommands && existing.templateCommands.length > 0
        ? existing.templateCommands
        : existing.commands.some((c) => /{{\s*[a-zA-Z_][a-zA-Z0-9_]*\s*}}/.test(c))
          ? existing.commands
          : null;

    if (templateLines) {
      const stringParams: Record<string, string> = {};
      if (rawParams) {
        for (const [k, v] of Object.entries(rawParams)) {
          if (v !== undefined && v !== null) {
            stringParams[k] = String(v);
          }
        }
      }
      const paramDefs: MacroParamDefinition[] | undefined = Array.isArray(existing.params)
        ? existing.params
            .filter((p): p is Exclude<typeof p, string> => typeof p !== "string")
            .map((p) => ({
              name: String(p.name ?? p.key ?? "").trim(),
              label: String(p.label ?? p.name ?? p.key ?? "").trim(),
              defaultValue: String(p.defaultValue ?? p.default ?? ""),
              kind: p.kind
            }))
            .filter((p) => p.name.length > 0)
        : undefined;
      try {
        overrideCommands = renderParameterizedMacro(templateLines, stringParams, paramDefs);
      } catch (err) {
        sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
        return true;
      }
    }

    const result = await session.runMacro(macroId, overrideCommands);
    sendJson(res, 200, {
      ...result,
      macro: enrichMacro(store, result.macro)
    });
    return true;
  }

  const deleteMatch = pathname.match(/^\/api\/macros\/([^/]+)$/);
  if (deleteMatch && method === "DELETE") {
    const macroId = decodeURIComponent(deleteMatch[1]);
    const deleted = store.deleteMacro(macroId);
    if (!deleted) {
      sendJson(res, 404, { error: `Macro not found: ${macroId}` });
      return true;
    }
    updateMacroMeta(store, macroId, { slashAlias: null, hotkey: null, schedule: null });
    syncSessionScheduler(session);
    const enrichedList = listEnrichedMacros(store);
    session.emitEvent("macros.updated", { macros: enrichedList });
    sendJson(res, 200, { ok: true, id: macroId, macros: enrichedList });
    return true;
  }

  return false;
}
