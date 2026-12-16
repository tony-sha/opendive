// REST API Routes for Zero-Dependency SQLite Task History, Guardrails & One-Click Macro Conversion
// Endpoints:
//   GET    /api/history?limit=30&offset=0&q=...&status=...
//   GET    /api/history/stats
//   GET    /api/history/incognito
//   POST   /api/history/incognito
//   GET    /api/history/:id
//   DELETE /api/history/:id
//   DELETE /api/history?q=...
//   POST   /api/history/:id/replay
//   POST   /api/history/:id/save-macro
//   GET    /api/guardrails
//   POST   /api/guardrails

import type http from "node:http";
import {
  type AppGuardrailsConfig,
  getDefaultSensitiveAppPresets,
  loadAppGuardrails,
  mergeWithSensitiveAppPresets,
  normalizeAppGuardrailsConfig,
  resolveGuardrailsPath,
  saveAppGuardrails
} from "../core/app-guardrails.js";
import { normalizeMacroTriggers, sanitizeMacroCommands } from "../core/macros.js";
import type { DesktopSession } from "../core/session.js";
import { listEnrichedMacros, type ReadJsonBodyFn, type SendJsonFn } from "./macros-routes.js";

const inMemoryGuardrailsBySession = new WeakMap<DesktopSession, AppGuardrailsConfig>();

function parseStringList(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.map((item) => String(item).trim()).filter(Boolean);
  }
  if (typeof value === "string") {
    return value
      .split(/[,，\n]/)
      .map((item) => item.trim())
      .filter(Boolean);
  }
  return [];
}

/**
 * Handles /api/history* REST endpoints.
 * Returns true if the request matched a history route and a response was sent.
 */
export async function handleHistoryRoute(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  urlObj: URL,
  session: DesktopSession,
  readJsonBody: ReadJsonBodyFn,
  sendJson: SendJsonFn
): Promise<boolean> {
  const pathname = urlObj.pathname;
  const method = (req.method ?? "GET").toUpperCase();
  const historyDb = session.getHistoryDb();

  if (pathname === "/api/history" && method === "GET") {
    const limitParam = Number(urlObj.searchParams.get("limit") ?? 30);
    const offsetParam = Number(urlObj.searchParams.get("offset") ?? 0);
    const q = urlObj.searchParams.get("q") ?? undefined;
    const status = urlObj.searchParams.get("status") ?? undefined;
    const result = historyDb.listTasks({
      limit: Number.isFinite(limitParam) ? limitParam : 30,
      offset: Number.isFinite(offsetParam) ? offsetParam : 0,
      q,
      status
    });
    sendJson(res, 200, {
      ...result,
      backend: historyDb.backend,
      incognito: historyDb.isIncognito()
    });
    return true;
  }

  if (pathname === "/api/history/stats" && method === "GET") {
    const benchmark = historyDb.getModelBenchmarkStats();
    sendJson(res, 200, {
      ...benchmark,
      summary: {
        totalTasks: benchmark.totalTasks,
        completedTasks: benchmark.completedTasks,
        successRate: benchmark.overallSuccessRate,
        totalTokens: benchmark.totalTokens,
        estimatedCostUsd: benchmark.totalEstimatedCostUsd
      },
      backend: historyDb.backend
    });
    return true;
  }

  if (pathname === "/api/history/incognito" && method === "GET") {
    sendJson(res, 200, { incognito: historyDb.isIncognito() });
    return true;
  }

  if (pathname === "/api/history/incognito" && method === "POST") {
    const body = await readJsonBody(req);
    const rawVal = body.incognito ?? body.enabled;
    if (typeof rawVal !== "boolean") {
      sendJson(res, 400, { error: "Boolean field 'incognito' or 'enabled' is required" });
      return true;
    }
    historyDb.setIncognito(rawVal);
    session.updateSettings({ incognitoMode: rawVal });
    sendJson(res, 200, { ok: true, incognito: historyDb.isIncognito() });
    return true;
  }

  if (pathname === "/api/history" && method === "DELETE") {
    if (urlObj.searchParams.has("q")) {
      const q = (urlObj.searchParams.get("q") ?? "").trim();
      const deletedCount = q ? historyDb.deleteTasksByKeyword(q) : 0;
      sendJson(res, 200, { ok: true, deletedCount, query: q });
      return true;
    }
    const deletedCount = historyDb.clearAll();
    sendJson(res, 200, { ok: true, deletedCount });
    return true;
  }

  const replayMatch = pathname.match(/^\/api\/history\/([^/]+)\/replay$/);
  if (replayMatch && method === "POST") {
    const id = decodeURIComponent(replayMatch[1]);
    const record = historyDb.getTask(id);
    if (!record) {
      sendJson(res, 404, { error: `History task not found: ${id}` });
      return true;
    }

    try {
      const result = await session.replayHistoryTask(id);
      sendJson(res, 200, result);
    } catch (err) {
      sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }

  const saveMacroMatch = pathname.match(/^\/api\/history\/([^/]+)\/save-macro$/);
  if (saveMacroMatch && method === "POST") {
    const id = decodeURIComponent(saveMacroMatch[1]);
    const record = historyDb.getTask(id);
    if (!record) {
      sendJson(res, 404, { error: `History task not found: ${id}` });
      return true;
    }

    const body = await readJsonBody(req);
    const rawDsl =
      record.task.dslCommands.length > 0
        ? record.task.dslCommands
        : record.steps.filter((s) => s.ok).map((s) => s.command);
    const commands = sanitizeMacroCommands(rawDsl);
    if (commands.length === 0) {
      sendJson(res, 400, { error: `History task ${id} has no replayable DSL commands` });
      return true;
    }

    const name =
      (typeof body.name === "string" && body.name.trim()) ||
      record.task.instruction.trim() ||
      `History ${id}`;
    const rawTriggers = parseStringList(body.triggers);
    const triggers = normalizeMacroTriggers(
      rawTriggers.length > 0 ? rawTriggers : [record.task.instruction, name]
    );
    const description =
      typeof body.description === "string" && body.description.trim()
        ? body.description.trim()
        : record.task.summary ?? undefined;

    const store = session.getStore();
    const macro = store.saveMacro({
      name,
      triggers: triggers.length > 0 ? triggers : [name],
      commands,
      description
    });
    const enrichedList = listEnrichedMacros(store);
    const enrichedMacro = enrichedList.find((m) => m.id === macro.id) ?? macro;
    session.emitEvent("macros.updated", { macros: enrichedList });
    sendJson(res, 200, { macro: enrichedMacro, macros: enrichedList });
    return true;
  }

  const detailMatch = pathname.match(/^\/api\/history\/([^/]+)$/);
  if (detailMatch && method === "GET") {
    const id = decodeURIComponent(detailMatch[1]);
    const record = historyDb.getTask(id);
    if (!record) {
      sendJson(res, 404, { error: `History task not found: ${id}` });
      return true;
    }
    sendJson(res, 200, record);
    return true;
  }

  if (detailMatch && method === "DELETE") {
    const id = decodeURIComponent(detailMatch[1]);
    const deleted = historyDb.deleteTask(id);
    if (!deleted) {
      sendJson(res, 404, { error: `History task not found: ${id}` });
      return true;
    }
    sendJson(res, 200, { ok: true, id });
    return true;
  }

  return false;
}

function parseGuardrailInputList(value: unknown): string[] | null {
  if (Array.isArray(value)) {
    return value.map((item) => String(item).trim()).filter(Boolean);
  }
  if (typeof value === "string") {
    return value
      .split(/[,，\n]/)
      .map((item) => item.trim())
      .filter(Boolean);
  }
  return null;
}

/**
 * Returns the active AppGuardrailsConfig for a DesktopSession (disk-backed or in-memory).
 */
export function getSessionGuardrails(session: DesktopSession): AppGuardrailsConfig {
  const persistPath = session.getStore().getPersistPath();
  const resolvedPath = resolveGuardrailsPath({ persistPath });
  if (resolvedPath) {
    return loadAppGuardrails({ persistPath });
  }
  return inMemoryGuardrailsBySession.get(session) ?? { alwaysConfirmApps: [], blockedApps: [] };
}

/**
 * Handles /api/guardrails REST endpoints (GET / POST) for Wave 2 server wiring.
 * Returns true if the request matched /api/guardrails and a response was sent.
 */
export async function handleGuardrailsRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  urlObj: URL,
  session: DesktopSession,
  readJsonBody: ReadJsonBodyFn,
  sendJson: SendJsonFn
): Promise<boolean> {
  if (urlObj.pathname !== "/api/guardrails") {
    return false;
  }

  const method = (req.method ?? "GET").toUpperCase();
  const persistPath = session.getStore().getPersistPath();
  const resolvedPath = resolveGuardrailsPath({ persistPath });
  const presets = getDefaultSensitiveAppPresets();

  const loadCurrent = (): AppGuardrailsConfig => getSessionGuardrails(session);

  if (method === "GET") {
    const current = loadCurrent();
    sendJson(res, 200, {
      config: current,
      guardrails: current,
      alwaysConfirmApps: current.alwaysConfirmApps,
      blockedApps: current.blockedApps,
      presets,
      path: resolvedPath
    });
    return true;
  }

  if (method === "POST") {
    const body = await readJsonBody(req);
    const payload =
      body.config && typeof body.config === "object" && !Array.isArray(body.config)
        ? (body.config as Record<string, unknown>)
        : body.guardrails && typeof body.guardrails === "object" && !Array.isArray(body.guardrails)
          ? (body.guardrails as Record<string, unknown>)
          : body;

    const current = loadCurrent();
    let nextAlwaysConfirm = current.alwaysConfirmApps;
    let nextBlocked = current.blockedApps;

    const rawAlwaysConfirm =
      "alwaysConfirmApps" in payload
        ? payload.alwaysConfirmApps
        : "confirmApps" in payload
          ? payload.confirmApps
          : undefined;
    if (rawAlwaysConfirm !== undefined) {
      const parsed = parseGuardrailInputList(rawAlwaysConfirm);
      if (!parsed) {
        sendJson(res, 400, { error: "alwaysConfirmApps must be an array or string list" });
        return true;
      }
      nextAlwaysConfirm = parsed;
    }

    if ("blockedApps" in payload) {
      const parsed = parseGuardrailInputList(payload.blockedApps);
      if (!parsed) {
        sendJson(res, 400, { error: "blockedApps must be an array or string list" });
        return true;
      }
      nextBlocked = parsed;
    }

    let candidate: AppGuardrailsConfig = normalizeAppGuardrailsConfig({
      alwaysConfirmApps: nextAlwaysConfirm,
      blockedApps: nextBlocked
    });

    if (body.applyPresets === true) {
      candidate = mergeWithSensitiveAppPresets(candidate);
    }

    if (resolvedPath) {
      const saved = saveAppGuardrails(candidate, { persistPath });
      sendJson(res, 200, {
        ok: true,
        config: saved.config,
        guardrails: saved.config,
        alwaysConfirmApps: saved.config.alwaysConfirmApps,
        blockedApps: saved.config.blockedApps,
        presets,
        path: saved.path
      });
    } else {
      inMemoryGuardrailsBySession.set(session, candidate);
      session.setAppGuardrails(candidate);
      sendJson(res, 200, {
        ok: true,
        config: candidate,
        guardrails: candidate,
        alwaysConfirmApps: candidate.alwaysConfirmApps,
        blockedApps: candidate.blockedApps,
        presets,
        path: null
      });
    }
    return true;
  }

  return false;
}
