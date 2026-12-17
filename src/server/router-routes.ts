// REST API Routes for Adaptive Model Router & Live Cross-Model Evaluation Leaderboard:
//   GET  /api/router/config
//   POST /api/router/config
//   GET  /api/router/recommendation?q=...&app=...
//   GET  /api/router/profile
//   GET  /api/eval/leaderboard
//   POST /api/eval/run

import fs from "node:fs";
import type http from "node:http";
import path from "node:path";
import {
  ADAPTIVE_ROUTER_STRATEGIES,
  AdaptiveModelRouter,
  formatLeaderboardMarkdown,
  isValidRouterStrategy,
  loadAdaptiveRouterConfig,
  loadEvalLeaderboard,
  normalizeAdaptiveRouterConfig,
  resolveEvalLatestPath,
  resolveEvalLeaderboardPath,
  resolveRouterConfigPath,
  saveAdaptiveRouterConfig,
  saveEvalLeaderboard,
  type AdaptiveRouterConfig,
  type AdaptiveRouterStrategy,
  type EvalLeaderboardReport,
  type LeaderboardPathOptions,
  type RouterConfigPathOptions
} from "../core/adaptive-router.js";
import { runLiveEvalMatrix } from "../core/eval/live-matrix.js";
import { EVAL_CATEGORIES, type EvalCategory } from "../core/eval/scenarios.js";
import type { HistoryDatabase } from "../core/history-db.js";
import { DEFAULT_OPENDIVE_SETTINGS, type DesktopSnapshot, type OpenDiveSettings } from "../core/types.js";
import { listProviderDescriptors, type ProviderDescriptor } from "../providers/index.js";
import { readLimitedJsonBody } from "./interaction-routes.js";
import type { ReadJsonBodyFn, SendJsonFn } from "./macros-routes.js";

const DEFAULT_OFFLINE_MATRIX_PROVIDERS = [
  "demo:fast",
  "demo:balanced",
  "demo:accurate"
] as const;

const inMemoryConfigBySession = new WeakMap<object, AdaptiveRouterConfig>();
const inMemoryLeaderboardBySession = new WeakMap<object, EvalLeaderboardReport>();
const defaultMemoryKey = {};

export interface RouterRoutesSessionLike {
  getSettings?(): OpenDiveSettings;
  getLastSnapshot?(): DesktopSnapshot | null;
  getStore?(): { getPersistPath?(): string | null };
  getHistoryDb?(): Pick<HistoryDatabase, "getModelBenchmarkStats">;
  getAdaptiveRouter?(): AdaptiveModelRouter;
}

export interface RouterRoutesDeps {
  urlObj?: URL;
  session?: RouterRoutesSessionLike;
  router?: AdaptiveModelRouter;
  historyDb?: Pick<HistoryDatabase, "getModelBenchmarkStats">;
  persistPath?: string | null;
  routerConfigPath?: string | null;
  leaderboardPath?: string | null;
  latestEvalPath?: string | null;
  env?: NodeJS.ProcessEnv;
  availableProviders?: Array<string | ProviderDescriptor>;
  getAvailableProviders?: () =>
    | Promise<Array<string | ProviderDescriptor>>
    | Array<string | ProviderDescriptor>;
  runEvalMatrix?: (options: {
    providers: string[];
    category?: string;
    scenarioId?: string;
    timeoutMs?: number;
    leaderboardPath?: string | null;
    latestEvalPath?: string | null;
    persistPath?: string | null;
    env?: NodeJS.ProcessEnv;
  }) => Promise<{
    leaderboard: EvalLeaderboardReport;
    suite?: unknown;
    leaderboardPath?: string | null;
    latestEvalPath?: string | null;
  }>;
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

function resolvePersistPath(deps: RouterRoutesDeps): string | null | undefined {
  if (deps.persistPath !== undefined) return deps.persistPath;
  return deps.session?.getStore?.()?.getPersistPath?.();
}

function buildConfigPathOptions(deps: RouterRoutesDeps): RouterConfigPathOptions {
  const persistPath = resolvePersistPath(deps);
  return {
    ...(deps.routerConfigPath !== undefined ? { routerConfigPath: deps.routerConfigPath } : {}),
    ...(persistPath !== undefined ? { persistPath } : {}),
    ...(deps.env ? { env: deps.env } : {})
  };
}

function buildLeaderboardPathOptions(deps: RouterRoutesDeps): LeaderboardPathOptions {
  const persistPath = resolvePersistPath(deps);
  return {
    ...(deps.leaderboardPath !== undefined ? { leaderboardPath: deps.leaderboardPath } : {}),
    ...(deps.latestEvalPath !== undefined ? { latestEvalPath: deps.latestEvalPath } : {}),
    ...(persistPath !== undefined ? { persistPath } : {}),
    ...(deps.env ? { env: deps.env } : {})
  };
}

function getMemoryKey(deps: RouterRoutesDeps): object {
  return deps.session ?? defaultMemoryKey;
}

function normalizeStrategyInput(raw: unknown): AdaptiveRouterStrategy | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim().toLowerCase();
  if (isValidRouterStrategy(trimmed)) return trimmed;
  if (trimmed === "accuracy") return "highest_accuracy";
  if (trimmed === "cost") return "lowest_cost";
  return undefined;
}

function getSharedRouter(deps: RouterRoutesDeps): AdaptiveModelRouter | undefined {
  return deps.router ?? deps.session?.getAdaptiveRouter?.();
}

function loadCurrentConfig(deps: RouterRoutesDeps): {
  config: AdaptiveRouterConfig;
  path: string | null;
} {
  const pathOpts = buildConfigPathOptions(deps);
  const resolvedPath = resolveRouterConfigPath(pathOpts);
  const sharedRouter = getSharedRouter(deps);
  if (resolvedPath) {
    const diskCfg = loadAdaptiveRouterConfig(pathOpts);
    return {
      config: diskCfg,
      path: resolvedPath
    };
  }
  if (sharedRouter) {
    return {
      config: sharedRouter.getConfig(),
      path: null
    };
  }
  const mem = inMemoryConfigBySession.get(getMemoryKey(deps));
  return {
    config: mem ? { ...mem } : loadAdaptiveRouterConfig(pathOpts),
    path: null
  };
}

function loadCurrentLeaderboard(deps: RouterRoutesDeps): {
  leaderboard: EvalLeaderboardReport | null;
  path: string | null;
} {
  const pathOpts = buildLeaderboardPathOptions(deps);
  const resolvedPath = resolveEvalLeaderboardPath(pathOpts);
  if (resolvedPath) {
    return loadEvalLeaderboard(pathOpts);
  }
  const mem = inMemoryLeaderboardBySession.get(getMemoryKey(deps)) ?? null;
  return { leaderboard: mem, path: null };
}

function parseProviderList(raw: unknown): string[] | null {
  if (Array.isArray(raw)) {
    const cleaned = raw.map((item) => String(item).trim()).filter(Boolean);
    return cleaned.length > 0 ? cleaned : null;
  }
  if (typeof raw === "string") {
    const cleaned = raw
      .split(/[,，\n]/)
      .map((item) => item.trim())
      .filter(Boolean);
    return cleaned.length > 0 ? cleaned : null;
  }
  return null;
}

async function resolveAvailableProviders(
  deps: RouterRoutesDeps,
  queryProviders?: string | null
): Promise<Array<string | ProviderDescriptor>> {
  const parsedQuery = parseProviderList(queryProviders);
  if (parsedQuery) return parsedQuery;

  if (deps.getAvailableProviders) {
    const list = await deps.getAvailableProviders();
    if (Array.isArray(list) && list.length > 0) return list;
  }
  if (Array.isArray(deps.availableProviders) && deps.availableProviders.length > 0) {
    return deps.availableProviders;
  }

  const env = deps.env ?? process.env;
  const settings = deps.session?.getSettings?.();
  return listProviderDescriptors(env, settings);
}

async function executeDefaultLiveMatrix(params: {
  providers: string[];
  category?: string;
  scenarioId?: string;
  timeoutMs?: number;
  leaderboardPath?: string | null;
  latestEvalPath?: string | null;
  persistPath?: string | null;
  env?: NodeJS.ProcessEnv;
}): Promise<{
  leaderboard: EvalLeaderboardReport;
  suite?: unknown;
  leaderboardPath: string | null;
  latestEvalPath: string | null;
}> {
  const safeProviders = params.providers.filter((p) => /^[^\s\0]+$/.test(p));
  if (safeProviders.length === 0) {
    throw new Error("No valid provider specs supplied for eval run");
  }

  let validCategory: EvalCategory | undefined;
  if (params.category) {
    const trimmed = params.category.trim() as EvalCategory;
    if (!EVAL_CATEGORIES.includes(trimmed)) {
      throw new Error(
        `Invalid eval category "${params.category}". Expected one of: ${EVAL_CATEGORIES.join(", ")}`
      );
    }
    validCategory = trimmed;
  }

  const shouldPersist = Boolean(params.leaderboardPath || params.latestEvalPath);
  return await runLiveEvalMatrix({
    providers: safeProviders,
    category: validCategory,
    scenarioId: params.scenarioId,
    timeoutMs: params.timeoutMs,
    env: params.env,
    persist: shouldPersist,
    leaderboardPath: params.leaderboardPath,
    latestEvalPath: params.latestEvalPath,
    persistPath: params.persistPath
  });
}

const evalInFlightByKey = new Set<object>();

/**
 * Handles Adaptive Model Router & Live Evaluation REST routes:
 *   - `GET /api/router/config`
 *   - `POST /api/router/config`
 *   - `GET /api/router/recommendation?q=...&app=...`
 *   - `GET /api/router/profile`
 *   - `GET /api/eval/leaderboard`
 *   - `POST /api/eval/run`
 */
export async function handleRouterRoutesRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  deps: RouterRoutesDeps = {}
): Promise<boolean> {
  const urlObj = deps.urlObj ?? new URL(req.url ?? "/", "http://127.0.0.1");
  const pathname = urlObj.pathname;
  const method = (req.method ?? "GET").toUpperCase();
  const readJsonBody = deps.readJsonBody ?? ((r) => readLimitedJsonBody(r));
  const sendJson = deps.sendJson ?? defaultSendJson;

  // 1. GET /api/router/config
  if (pathname === "/api/router/config" && method === "GET") {
    const current = loadCurrentConfig(deps);
    sendJson(res, 200, {
      ok: true,
      config: current.config,
      path: current.path
    });
    return true;
  }

  // 2. POST /api/router/config
  if (pathname === "/api/router/config" && method === "POST") {
    const body = await safeReadBody(req, res, readJsonBody, sendJson);
    if (!body) return true;

    const payload =
      body.config && typeof body.config === "object" && !Array.isArray(body.config)
        ? (body.config as Record<string, unknown>)
        : body;

    if ("enabled" in payload && payload.enabled !== undefined && typeof payload.enabled !== "boolean") {
      sendJson(res, 400, { error: "Field 'enabled' must be a boolean" });
      return true;
    }
    if ("strategy" in payload && payload.strategy !== undefined) {
      const mappedStrategy = normalizeStrategyInput(payload.strategy);
      if (!mappedStrategy) {
        sendJson(res, 400, {
          error: `Field 'strategy' must be one of: ${ADAPTIVE_ROUTER_STRATEGIES.join(", ")}`
        });
        return true;
      }
      payload.strategy = mappedStrategy;
    }
    if ("minSamplesForLearning" in payload && payload.minSamplesForLearning !== undefined) {
      const n = Number(payload.minSamplesForLearning);
      if (typeof payload.minSamplesForLearning !== "number" || !Number.isFinite(n) || n < 1) {
        sendJson(res, 400, {
          error: "Field 'minSamplesForLearning' must be a number >= 1"
        });
        return true;
      }
    }
    if (
      "autoEscalateOnStall" in payload &&
      payload.autoEscalateOnStall !== undefined &&
      typeof payload.autoEscalateOnStall !== "boolean"
    ) {
      sendJson(res, 400, { error: "Field 'autoEscalateOnStall' must be a boolean" });
      return true;
    }

    const current = loadCurrentConfig(deps);
    const merged = normalizeAdaptiveRouterConfig({
      ...current.config,
      ...(typeof payload.enabled === "boolean" ? { enabled: payload.enabled } : {}),
      ...(isValidRouterStrategy(payload.strategy) ? { strategy: payload.strategy } : {}),
      ...(typeof payload.minSamplesForLearning === "number"
        ? { minSamplesForLearning: Math.round(payload.minSamplesForLearning) }
        : {}),
      ...(typeof payload.autoEscalateOnStall === "boolean"
        ? { autoEscalateOnStall: payload.autoEscalateOnStall }
        : {})
    });

    const pathOpts = buildConfigPathOptions(deps);
    const resolvedPath = resolveRouterConfigPath(pathOpts);
    const sharedRouter = getSharedRouter(deps);
    if (resolvedPath) {
      const saved = saveAdaptiveRouterConfig(merged, pathOpts);
      sharedRouter?.updateConfig(saved.config);
      sendJson(res, 200, {
        ok: true,
        config: saved.config,
        path: saved.path
      });
    } else {
      sharedRouter?.updateConfig(merged);
      inMemoryConfigBySession.set(getMemoryKey(deps), merged);
      sendJson(res, 200, {
        ok: true,
        config: merged,
        path: null
      });
    }
    return true;
  }

  // Helper to instantiate router with current config, historyDb, and leaderboard
  const buildRouter = (): AdaptiveModelRouter => {
    const currentCfg = loadCurrentConfig(deps).config;
    const currentLb = loadCurrentLeaderboard(deps).leaderboard;
    const sharedRouter = getSharedRouter(deps);
    if (sharedRouter) {
      sharedRouter.updateConfig(currentCfg);
      if (currentLb) {
        sharedRouter.setLeaderboard(currentLb);
      }
      return sharedRouter;
    }
    const historyDb = deps.historyDb ?? deps.session?.getHistoryDb?.() ?? null;
    return new AdaptiveModelRouter({
      historyDb,
      config: currentCfg,
      configPathOptions: buildConfigPathOptions(deps),
      leaderboard: currentLb,
      leaderboardPathOptions: buildLeaderboardPathOptions(deps)
    });
  };

  // 3. GET /api/router/recommendation?q=...&app=...
  if (pathname === "/api/router/recommendation" && method === "GET") {
    const q = (urlObj.searchParams.get("q") ?? "").trim();
    const appParam = urlObj.searchParams.get("app")?.trim();
    const lastWin = deps.session?.getLastSnapshot?.()?.frontmostWindow ?? null;
    const foregroundApp = appParam || lastWin?.app || null;

    const settings = deps.session?.getSettings?.();
    const currentProvider =
      urlObj.searchParams.get("current")?.trim() ||
      urlObj.searchParams.get("currentProvider")?.trim() ||
      settings?.provider ||
      DEFAULT_OPENDIVE_SETTINGS.provider;
    const fallbackProvider =
      urlObj.searchParams.get("fallback")?.trim() ||
      urlObj.searchParams.get("fallbackProvider")?.trim() ||
      settings?.fallbackProvider ||
      undefined;
    const strategyParam = urlObj.searchParams.get("strategy")?.trim();
    const mappedStrategyParam = strategyParam ? normalizeStrategyInput(strategyParam) : undefined;
    if (strategyParam && !mappedStrategyParam) {
      sendJson(res, 400, {
        error: `Invalid strategy "${strategyParam}". Valid: ${ADAPTIVE_ROUTER_STRATEGIES.join(", ")}`
      });
      return true;
    }

    const availableProviders = await resolveAvailableProviders(
      deps,
      urlObj.searchParams.get("providers")
    );

    const router = buildRouter();
    const recommendation = router.recommendModel({
      instruction: q,
      foregroundApp,
      availableProviders,
      currentProvider,
      fallbackProvider,
      context: {
        foregroundApp,
        bundleId: lastWin?.bundleId ?? null,
        windowTitle: lastWin?.title ?? null
      },
      ...(mappedStrategyParam ? { strategyOverride: mappedStrategyParam } : {})
    });

    sendJson(res, 200, {
      ok: true,
      query: q,
      foregroundApp,
      ...recommendation
    });
    return true;
  }

  // 4. GET /api/router/profile
  if (pathname === "/api/router/profile" && method === "GET") {
    const availableProviders = await resolveAvailableProviders(
      deps,
      urlObj.searchParams.get("providers")
    );
    const router = buildRouter();
    const summary = router.getModelProfiles(availableProviders);
    const settings = deps.session?.getSettings?.();
    const sceneProbes: Array<{ sceneKey: "ask" | "browser" | "gui" | "cross_app"; scene: string; instruction: string; app?: string; mode?: "ask" | "drive" }> = [
      { sceneKey: "ask", scene: "Ask Screen", instruction: "What is on the screen?", mode: "ask" },
      { sceneKey: "browser", scene: "Browser Light", instruction: "Switch to Chrome tab", app: "Google Chrome" },
      { sceneKey: "gui", scene: "Standard GUI", instruction: "Open Notes and write summary", app: "Notes" },
      { sceneKey: "cross_app", scene: "Cross-App Flow", instruction: "Copy table from Chrome and send to Slack" }
    ];
    const routes = sceneProbes.map((probe) => {
      const rec = router.recommendModel({
        instruction: probe.instruction,
        foregroundApp: probe.app,
        availableProviders,
        currentProvider: settings?.provider ?? DEFAULT_OPENDIVE_SETTINGS.provider,
        fallbackProvider: settings?.fallbackProvider,
        context: {
          foregroundApp: probe.app ?? null,
          mode: probe.mode ?? "drive",
          isAsk: probe.mode === "ask"
        }
      });
      const topScore = rec.scores.find((s) => s.provider === rec.recommendedProvider) ?? rec.scores[0];
      return {
        sceneKey: probe.sceneKey,
        scene: probe.scene,
        complexity: rec.complexity,
        recommendedModel: rec.recommendedProvider,
        successRate: topScore?.effectiveSuccessRate,
        avgLatencyMs: topScore?.effectiveLatencyMs
      };
    });
    sendJson(res, 200, {
      ok: true,
      ...summary,
      routes
    });
    return true;
  }

  // 5. GET /api/eval/leaderboard
  if (pathname === "/api/eval/leaderboard" && method === "GET") {
    const { leaderboard, path: lbPath } = loadCurrentLeaderboard(deps);
    if (!leaderboard) {
      sendJson(res, 200, {
        ok: true,
        empty: true,
        leaderboard: null,
        models: [],
        markdown: "",
        path: null
      });
      return true;
    }

    const markdown = leaderboard.markdown ?? formatLeaderboardMarkdown(leaderboard);
    sendJson(res, 200, {
      ok: true,
      empty: false,
      leaderboard,
      models: leaderboard.models,
      markdown,
      path: lbPath
    });
    return true;
  }

  // 6. POST /api/eval/run
  if (pathname === "/api/eval/run" && method === "POST") {
    const evalKey = getMemoryKey(deps);
    if (evalInFlightByKey.has(evalKey)) {
      sendJson(res, 409, {
        ok: false,
        error: "An evaluation matrix run is already in progress."
      });
      return true;
    }

    const body = await safeReadBody(req, res, readJsonBody, sendJson);
    if (!body) return true;

    const providers =
      parseProviderList(body.providers ?? body.provider) ?? [
        ...DEFAULT_OFFLINE_MATRIX_PROVIDERS
      ];
    const category =
      typeof body.category === "string" && body.category.trim()
        ? body.category.trim()
        : undefined;
    const scenarioId =
      typeof body.scenarioId === "string" && body.scenarioId.trim()
        ? body.scenarioId.trim()
        : undefined;
    const timeoutMs =
      typeof body.timeoutMs === "number" && Number.isFinite(body.timeoutMs) && body.timeoutMs > 0
        ? Math.round(body.timeoutMs)
        : undefined;

    const lbOpts = buildLeaderboardPathOptions(deps);
    const resolvedLeaderboardPath = resolveEvalLeaderboardPath(lbOpts);
    const resolvedLatestPath = resolveEvalLatestPath(lbOpts);

    evalInFlightByKey.add(evalKey);
    try {
      const result = deps.runEvalMatrix
        ? await deps.runEvalMatrix({
            providers,
            category,
            scenarioId,
            timeoutMs,
            leaderboardPath: resolvedLeaderboardPath,
            latestEvalPath: resolvedLatestPath,
            persistPath: resolvePersistPath(deps),
            env: deps.env
          })
        : await executeDefaultLiveMatrix({
            providers,
            category,
            scenarioId,
            timeoutMs,
            leaderboardPath: resolvedLeaderboardPath,
            latestEvalPath: resolvedLatestPath,
            persistPath: resolvePersistPath(deps),
            env: deps.env
          });

      const leaderboard = result.leaderboard;
      const markdown = leaderboard.markdown ?? formatLeaderboardMarkdown(leaderboard);
      if (!leaderboard.markdown) {
        leaderboard.markdown = markdown;
      }

      if (resolvedLeaderboardPath) {
        if (!fs.existsSync(resolvedLeaderboardPath) || deps.runEvalMatrix) {
          saveEvalLeaderboard(leaderboard, { leaderboardPath: resolvedLeaderboardPath });
        }
        if (resolvedLatestPath && result.suite && (!fs.existsSync(resolvedLatestPath) || deps.runEvalMatrix)) {
          fs.mkdirSync(path.dirname(resolvedLatestPath), { recursive: true, mode: 0o700 });
          fs.writeFileSync(
            resolvedLatestPath,
            JSON.stringify(result.suite, null, 2) + "\n",
            { encoding: "utf8", mode: 0o600 }
          );
          try {
            fs.chmodSync(resolvedLatestPath, 0o600);
          } catch {
            // Non-fatal
          }
        }
      } else {
        inMemoryLeaderboardBySession.set(getMemoryKey(deps), leaderboard);
      }

      sendJson(res, 200, {
        ok: true,
        leaderboard,
        models: leaderboard.models,
        markdown,
        leaderboardPath: result.leaderboardPath ?? resolvedLeaderboardPath,
        latestEvalPath: result.latestEvalPath ?? resolvedLatestPath
      });
    } catch (err) {
      sendJson(res, 500, {
        error: err instanceof Error ? err.message : String(err)
      });
    } finally {
      evalInFlightByKey.delete(evalKey);
    }
    return true;
  }

  return false;
}
