// REST API Routes for OpenDive Skill Packs (.opendive-pack.json v1)
// Endpoints:
//   GET  /api/packs/builtin
//   POST /api/packs/install/:id
//   POST /api/packs/export
//   POST /api/packs/import

import type http from "node:http";
import { loadCustomPlaybooks } from "../core/app-playbooks.js";
import {
  exportSkillPack,
  getBuiltinSkillPack,
  importSkillPack,
  listBuiltinSkillPacks,
  loadCustomWorkflows,
  type OpenDiveSkillPack,
  type SkillPackExportResult,
  type SkillPackImportResult
} from "../core/skill-packs.js";
import type { DesktopSession } from "../core/session.js";
import { OpenDiveMemoryStore } from "../core/store.js";
import type { OpenDiveEventType } from "../core/types.js";
import type { WorkflowEngine } from "../core/workflow-engine.js";
import { readLimitedJsonBody } from "./interaction-routes.js";
import {
  listEnrichedMacros,
  syncSessionScheduler,
  upsertMacroMetadata,
  type ReadJsonBodyFn,
  type SendJsonFn
} from "./macros-routes.js";

export interface PacksRouteSessionLike {
  getStore(): OpenDiveMemoryStore;
  getWorkflowEngine?(): WorkflowEngine | undefined;
  emitEvent?(type: OpenDiveEventType, data: Record<string, unknown>): unknown;
  runMacro?: DesktopSession["runMacro"];
}

export interface PacksRoutesDeps {
  urlObj?: URL;
  session?: PacksRouteSessionLike;
  store?: OpenDiveMemoryStore;
  workflowEngine?: WorkflowEngine;
  persistPath?: string | null;
  playbooksPath?: string | null;
  workflowsPath?: string | null;
  env?: NodeJS.ProcessEnv;
  readJsonBody?: ReadJsonBodyFn;
  sendJson?: SendJsonFn;
}

const fallbackStore = new OpenDiveMemoryStore(null);

function defaultSendJson(res: http.ServerResponse, status: number, data: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data));
}

async function readOptionalJsonBody(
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
      sendJson(res, 413, { ok: false, error: "Payload Too Large" });
      return null;
    }
    sendJson(res, 400, { ok: false, error: "Invalid JSON request body" });
    return null;
  }
}

function resolveStore(deps: PacksRoutesDeps): OpenDiveMemoryStore {
  return deps.store ?? deps.session?.getStore() ?? fallbackStore;
}

function resolvePersistPath(deps: PacksRoutesDeps, store: OpenDiveMemoryStore): string | null | undefined {
  if (deps.persistPath !== undefined) return deps.persistPath;
  return store.getPersistPath();
}

function isPackInstalled(
  pack: OpenDiveSkillPack,
  deps: PacksRoutesDeps,
  store: OpenDiveMemoryStore
): boolean {
  const persistPath = resolvePersistPath(deps, store);
  const pathOpts = {
    persistPath,
    ...(deps.playbooksPath !== undefined ? { playbooksPath: deps.playbooksPath } : {}),
    ...(deps.workflowsPath !== undefined ? { workflowsPath: deps.workflowsPath } : {}),
    ...(deps.env ? { env: deps.env } : {})
  };
  const customPlaybooks = loadCustomPlaybooks(pathOpts);
  const macros = store.listMacros();
  const customWorkflows = loadCustomWorkflows({ ...pathOpts, store });

  const pbOk =
    pack.playbooks.length === 0 ||
    pack.playbooks.every((pb) =>
      customPlaybooks.some(
        (e) => e.id.toLowerCase() === pb.id.toLowerCase() || e.name.toLowerCase() === pb.name.toLowerCase()
      )
    );
  const macroOk =
    pack.macros.length === 0 ||
    pack.macros.every((m) =>
      macros.some((e) => e.id.toLowerCase() === m.id.toLowerCase() || e.name.toLowerCase() === m.name.toLowerCase())
    );
  const wfOk =
    pack.workflows.length === 0 ||
    pack.workflows.every((wf) =>
      customWorkflows.some((e) => e.id.toLowerCase() === wf.id.toLowerCase() || e.name.toLowerCase() === wf.name.toLowerCase())
    );
  return pbOk && macroOk && wfOk && (pack.playbooks.length + pack.macros.length + pack.workflows.length > 0);
}

function resolveEngine(deps: PacksRoutesDeps): WorkflowEngine | undefined {
  return deps.workflowEngine ?? deps.session?.getWorkflowEngine?.() ?? undefined;
}

function listEngineRecords(engine: WorkflowEngine | undefined) {
  if (!engine) return undefined;
  return engine.listWorkflows().map((wf) => ({
    id: wf.id,
    name: wf.name,
    ...(wf.description ? { description: wf.description } : {}),
    ...(wf.defaultVars ? { defaultVars: wf.defaultVars } : {}),
    steps: wf.steps as unknown as Array<Record<string, unknown>>
  }));
}

function syncPackWorkflowsToEngine(
  deps: PacksRoutesDeps,
  _store: OpenDiveMemoryStore,
  result: SkillPackImportResult,
  overwrite = false
): void {
  if (!result.ok || result.dryRun || !result.pack) return;
  const engine = resolveEngine(deps);
  if (!engine || result.pack.workflows.length === 0) return;

  for (const wf of result.pack.workflows) {
    if (engine.getWorkflow(wf.id) && !overwrite) continue;
    const steps: Array<Record<string, unknown>> | null =
      Array.isArray(wf.engineSteps) && wf.engineSteps.length > 0
        ? wf.engineSteps
        : wf.commands.length > 0
          ? [
              {
                id: "step_1",
                name: wf.name,
                kind: "dsl_batch",
                commands: [...wf.commands]
              }
            ]
          : null;
    if (!steps || steps.length === 0) continue;
    try {
      engine.saveWorkflow({
        id: wf.id,
        name: wf.name,
        ...(wf.description ? { description: wf.description } : {}),
        ...(wf.defaultVars ? { defaultVars: wf.defaultVars } : {}),
        steps
      });
    } catch {
      // Non-fatal sync if pack workflow has incompatible fields
    }
  }
}

function syncMacrosAfterMutation(
  deps: PacksRoutesDeps,
  store: OpenDiveMemoryStore,
  result: SkillPackImportResult,
  overwrite = false
): void {
  if (!result.ok || result.dryRun || !result.summary) return;
  syncPackWorkflowsToEngine(deps, store, result, overwrite);
  if (result.summary.macros.added === 0 && result.summary.macros.updated === 0) return;

  if (deps.session && typeof deps.session.runMacro === "function") {
    syncSessionScheduler(deps.session as DesktopSession);
  }
  if (deps.session?.emitEvent) {
    deps.session.emitEvent("macros.updated", { macros: listEnrichedMacros(store) });
  }
}

/**
 * Handles `/api/packs/*` REST endpoints for built-in pack discovery, one-click installation,
 * sanitized `.opendive-pack.json` export, and security-checked import (with `dryRun` preview).
 * Returns `true` if the route matched and a response was sent; otherwise `false`.
 */
export async function handlePacksRoutesRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  deps: PacksRoutesDeps = {}
): Promise<boolean> {
  const urlObj = deps.urlObj ?? new URL(req.url ?? "/", "http://127.0.0.1");
  const pathname = urlObj.pathname;
  const method = (req.method ?? "GET").toUpperCase();
  const readJsonBody = deps.readJsonBody ?? ((r) => readLimitedJsonBody(r));
  const sendJson = deps.sendJson ?? defaultSendJson;

  // 1. GET /api/packs/builtin — List the 3 curated built-in official skill packs
  if (pathname === "/api/packs/builtin" && method === "GET") {
    const store = resolveStore(deps);
    const packs = listBuiltinSkillPacks().map((p) => ({
      ...p,
      installed: isPackInstalled(p, deps, store)
    }));
    sendJson(res, 200, {
      ok: true,
      packs,
      total: packs.length
    });
    return true;
  }

  // 2. POST /api/packs/install/:id — One-click install of a built-in pack
  const installMatch = pathname.match(/^\/api\/packs\/install\/([^/]+)$/);
  if (installMatch && method === "POST") {
    let packId = installMatch[1];
    try {
      packId = decodeURIComponent(packId);
    } catch {
      sendJson(res, 400, { ok: false, error: "Malformed skill pack id" });
      return true;
    }

    const builtin = getBuiltinSkillPack(packId);
    if (!builtin) {
      sendJson(res, 404, { ok: false, error: `Built-in skill pack not found: ${packId}` });
      return true;
    }

    const body = await readOptionalJsonBody(req, res, readJsonBody, sendJson);
    if (!body) return true;

    const dryRun = body.dryRun === true || urlObj.searchParams.get("dryRun") === "true";
    const overwrite = body.overwrite === true || urlObj.searchParams.get("overwrite") === "true";
    const store = resolveStore(deps);
    const persistPath = resolvePersistPath(deps, store);

    const engine = resolveEngine(deps);
    const result = importSkillPack(builtin, {
      store,
      persistPath,
      ...(deps.playbooksPath !== undefined ? { playbooksPath: deps.playbooksPath } : {}),
      ...(deps.workflowsPath !== undefined ? { workflowsPath: deps.workflowsPath } : {}),
      ...(deps.env ? { env: deps.env } : {}),
      dryRun,
      overwrite,
      existingEngineWorkflows: listEngineRecords(engine),
      onMacroSaved: (macro, meta) => upsertMacroMetadata(store, macro.id, meta)
    });

    if (!result.ok) {
      sendJson(res, 400, {
        ok: false,
        dryRun,
        error: result.errors[0] ?? "Failed to install skill pack",
        errors: result.errors,
        warnings: result.warnings
      });
      return true;
    }

    syncMacrosAfterMutation(deps, store, result, overwrite);
    sendJson(res, 200, {
      ok: true,
      installed: !dryRun,
      dryRun,
      pack: result.pack,
      summary: result.summary,
      warnings: result.warnings
    });
    return true;
  }

  // 3. POST /api/packs/export — Export current Playbooks + Macros + Workflows as .opendive-pack.json
  if (pathname === "/api/packs/export" && method === "POST") {
    const body = await readOptionalJsonBody(req, res, readJsonBody, sendJson);
    if (!body) return true;

    const store = resolveStore(deps);
    const persistPath = resolvePersistPath(deps, store);
    const engine = resolveEngine(deps);
    const exportResult: SkillPackExportResult = exportSkillPack({
      store,
      persistPath,
      ...(deps.playbooksPath !== undefined ? { playbooksPath: deps.playbooksPath } : {}),
      ...(deps.workflowsPath !== undefined ? { workflowsPath: deps.workflowsPath } : {}),
      ...(deps.env ? { env: deps.env } : {}),
      macros: listEnrichedMacros(store),
      engineWorkflows: listEngineRecords(engine),
      ...(typeof body.id === "string" ? { id: body.id } : {}),
      ...(typeof body.name === "string" ? { name: body.name } : {}),
      ...(typeof body.description === "string" ? { description: body.description } : {}),
      ...(typeof body.author === "string" ? { author: body.author } : {}),
      ...(typeof body.version === "string" ? { version: body.version } : {}),
      ...(Array.isArray(body.tags) ? { tags: body.tags.map(String) } : {})
    });

    sendJson(res, 200, {
      ok: true,
      filename: `${exportResult.pack.id}.opendive-pack.json`,
      pack: exportResult.pack,
      json: exportResult.json,
      stats: exportResult.stats,
      warnings: exportResult.warnings
    });
    return true;
  }

  // 4. POST /api/packs/import — Validate and safely import an external .opendive-pack.json (supports dryRun)
  if (pathname === "/api/packs/import" && method === "POST") {
    const body = await readOptionalJsonBody(req, res, readJsonBody, sendJson);
    if (!body) return true;

    const dryRun = body.dryRun === true || urlObj.searchParams.get("dryRun") === "true";
    const overwrite = body.overwrite === true || urlObj.searchParams.get("overwrite") === "true";

    let packPayload: unknown;
    if (body.pack !== undefined) {
      packPayload = body.pack;
    } else if (body.raw !== undefined) {
      packPayload = body.raw;
    } else {
      const { dryRun: _d, overwrite: _o, ...rest } = body;
      packPayload = rest;
    }

    const store = resolveStore(deps);
    const persistPath = resolvePersistPath(deps, store);

    const engine = resolveEngine(deps);
    const result = importSkillPack(packPayload, {
      store,
      persistPath,
      ...(deps.playbooksPath !== undefined ? { playbooksPath: deps.playbooksPath } : {}),
      ...(deps.workflowsPath !== undefined ? { workflowsPath: deps.workflowsPath } : {}),
      ...(deps.env ? { env: deps.env } : {}),
      dryRun,
      overwrite,
      existingEngineWorkflows: listEngineRecords(engine),
      onMacroSaved: (macro, meta) => upsertMacroMetadata(store, macro.id, meta)
    });

    if (!result.ok) {
      sendJson(res, 400, {
        ok: false,
        dryRun,
        error: result.errors[0] ?? "Skill pack validation failed",
        errors: result.errors,
        warnings: result.warnings
      });
      return true;
    }

    syncMacrosAfterMutation(deps, store, result, overwrite);
    sendJson(res, 200, {
      ok: true,
      dryRun,
      imported: !dryRun,
      pack: result.pack,
      summary: result.summary,
      warnings: result.warnings
    });
    return true;
  }

  return false;
}

/**
 * Creates a bound HTTP handler for `/api/packs/*` routes.
 */
export function createPacksRoutesRouter(deps: PacksRoutesDeps = {}) {
  return (req: http.IncomingMessage, res: http.ServerResponse, urlObj?: URL) =>
    handlePacksRoutesRequest(req, res, urlObj ? { ...deps, urlObj } : deps);
}
