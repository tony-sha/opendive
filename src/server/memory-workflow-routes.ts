// REST API Routes for Local Personal Desktop Memory & Multi-Step Workflow Engine
// Endpoints:
//   GET    /api/memory
//   POST   /api/memory
//   DELETE /api/memory            (via ?id=... or ?category=...)
//   DELETE /api/memory/:id
//   POST   /api/memory/clear
//   GET    /api/workflows
//   POST   /api/workflows
//   DELETE /api/workflows         (via ?id=...)
//   DELETE /api/workflows/:id
//   POST   /api/workflows/:id/run
//   GET    /api/workflows/runs
// Exported for single-line Wave 2 mounting in `src/server/index.ts`.

import type http from "node:http";
import {
  DESKTOP_MEMORY_CATEGORIES,
  DesktopMemoryError,
  DesktopMemoryStore,
  normalizeMemoryCategoryInput,
  type DesktopMemoryCategory,
  type DesktopMemoryOptions
} from "../core/desktop-memory.js";
import type { OpenDiveLanguage, OpenDiveSettings } from "../core/types.js";
import {
  WorkflowEngine,
  WorkflowValidationError,
  type SaveWorkflowInput,
  type WorkflowEngineOptions,
  type WorkflowStepExecutors
} from "../core/workflow-engine.js";
import { readLimitedJsonBody } from "./interaction-routes.js";
import type { ReadJsonBodyFn, SendJsonFn } from "./macros-routes.js";

export interface MemoryWorkflowSessionLike {
  getSettings?(): OpenDiveSettings;
  getStore?(): { getPersistPath?(): string | null };
  getHistoryDb?(): { isIncognito?(): boolean };
  getMemoryStore?(): DesktopMemoryStore;
  getWorkflowEngine?(): WorkflowEngine | undefined;
}

export interface MemoryWorkflowRoutesDeps {
  urlObj?: URL;
  session?: MemoryWorkflowSessionLike;
  memoryStore?: DesktopMemoryStore;
  workflowEngine?: WorkflowEngine;
  workflowExecutors?: WorkflowStepExecutors;
  persistPath?: string | null;
  memoryDbPath?: string | null;
  workflowsPath?: string | null;
  env?: NodeJS.ProcessEnv;
  incognito?: boolean;
  forceJsonlMemory?: boolean;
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
  sendJson: SendJsonFn,
  allowEmpty = false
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
    if (allowEmpty && err instanceof SyntaxError) {
      return {};
    }
    sendJson(res, 400, { error: "Invalid JSON request body" });
    return null;
  }
}

function resolvePersistPath(deps: MemoryWorkflowRoutesDeps): string | null | undefined {
  if (deps.persistPath !== undefined) return deps.persistPath;
  return deps.session?.getStore?.()?.getPersistPath?.();
}

function resolveIncognitoFlag(deps: MemoryWorkflowRoutesDeps): boolean {
  if (typeof deps.incognito === "boolean") return deps.incognito;
  const sessionStore = deps.session?.getMemoryStore?.();
  if (deps.memoryStore) return deps.memoryStore.isIncognito();
  if (sessionStore) return sessionStore.isIncognito();
  const historyIncognito = deps.session?.getHistoryDb?.()?.isIncognito?.();
  if (typeof historyIncognito === "boolean") return historyIncognito;
  const settingsIncognito = deps.session?.getSettings?.()?.incognitoMode;
  if (typeof settingsIncognito === "boolean") return settingsIncognito;
  return false;
}

function acquireMemoryStore(deps: MemoryWorkflowRoutesDeps): {
  store: DesktopMemoryStore;
  owned: boolean;
} {
  const shared = deps.memoryStore ?? deps.session?.getMemoryStore?.();
  if (shared) {
    if (typeof deps.incognito === "boolean") {
      shared.setIncognito(deps.incognito);
    }
    return { store: shared, owned: false };
  }

  const persistPath = resolvePersistPath(deps);
  const opts: DesktopMemoryOptions = {
    ...(deps.memoryDbPath !== undefined ? { dbPath: deps.memoryDbPath } : {}),
    ...(persistPath !== undefined ? { persistPath } : {}),
    ...(deps.env ? { env: deps.env } : {}),
    ...(deps.forceJsonlMemory ? { forceJsonl: true } : {}),
    incognito: resolveIncognitoFlag(deps)
  };
  return { store: new DesktopMemoryStore(opts), owned: true };
}

function acquireWorkflowEngine(deps: MemoryWorkflowRoutesDeps): WorkflowEngine {
  const shared = deps.workflowEngine ?? deps.session?.getWorkflowEngine?.();
  if (shared) return shared;

  const persistPath = resolvePersistPath(deps);
  const opts: WorkflowEngineOptions = {
    ...(deps.workflowsPath !== undefined ? { workflowsPath: deps.workflowsPath } : {}),
    ...(persistPath !== undefined ? { persistPath } : {}),
    ...(deps.env ? { env: deps.env } : {}),
    ...(deps.workflowExecutors ? { executors: deps.workflowExecutors } : {})
  };
  return new WorkflowEngine(opts);
}

function parseMemoryCategory(raw: unknown): DesktopMemoryCategory | undefined {
  return normalizeMemoryCategoryInput(raw);
}

function normalizeUiWorkflowStep(raw: unknown): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const obj = raw as Record<string, unknown>;
  const rawKind = typeof obj.kind === "string" ? obj.kind.trim().toLowerCase() : "";
  const labelText =
    typeof obj.label === "string" && obj.label.trim()
      ? obj.label.trim()
      : typeof obj.name === "string" && obj.name.trim()
        ? obj.name.trim()
        : "";
  const promptText =
    typeof obj.prompt === "string" && obj.prompt.trim()
      ? obj.prompt.trim()
      : typeof obj.instruction === "string" && obj.instruction.trim()
        ? obj.instruction.trim()
        : "";

  const name = typeof obj.name === "string" && obj.name.trim() ? obj.name.trim() : labelText || undefined;

  switch (rawKind) {
    case "browser":
      return {
        ...obj,
        ...(name ? { name } : {}),
        kind: "browser_cdp",
        action: obj.action ?? (promptText && /^https?:\/\//i.test(promptText) ? "open" : "read"),
        ...(!obj.url && promptText && /^https?:\/\//i.test(promptText) ? { url: promptText } : {}),
        ...(!obj.target && promptText && !/^https?:\/\//i.test(promptText) ? { target: promptText } : {})
      };
    case "ask":
      return {
        ...obj,
        ...(name ? { name } : {}),
        kind: "ask_screen",
        question:
          (typeof obj.question === "string" && obj.question.trim()) ||
          promptText ||
          labelText ||
          "Summarize the current screen"
      };
    case "confirm":
      return {
        ...obj,
        ...(name ? { name } : {}),
        kind: "confirm_gate",
        message:
          (typeof obj.message === "string" && obj.message.trim()) ||
          promptText ||
          labelText ||
          "Confirm continuing workflow execution?"
      };
    case "notify":
      return {
        ...obj,
        ...(name ? { name } : {}),
        kind: "notify",
        message:
          (typeof obj.message === "string" && obj.message.trim()) ||
          promptText ||
          labelText ||
          "Workflow notification"
      };
    case "desktop":
      return {
        ...obj,
        ...(name ? { name } : {}),
        kind: "desktop_prompt",
        prompt: promptText || labelText || "Inspect current desktop"
      };
    case "mcp":
      return {
        ...obj,
        ...(name ? { name } : {}),
        kind: "mcp_tool"
      };
    default:
      return obj;
  }
}

function parsePositiveInt(raw: string | null): number | undefined {
  if (!raw) return undefined;
  const n = Number(raw.trim());
  if (Number.isInteger(n) && n > 0) return n;
  return undefined;
}

function sendMemoryError(
  res: http.ServerResponse,
  sendJson: SendJsonFn,
  err: unknown
): void {
  if (err instanceof DesktopMemoryError) {
    const status =
      err.code === "INCOGNITO_BLOCKED"
        ? 403
        : err.code === "NOT_FOUND"
          ? 404
          : 400;
    sendJson(res, status, { error: err.message, code: err.code });
    return;
  }
  sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
}

export async function handleMemoryWorkflowRoutesRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  deps: MemoryWorkflowRoutesDeps = {}
): Promise<boolean> {
  const method = (req.method ?? "GET").toUpperCase();
  const urlObj =
    deps.urlObj ?? new URL(req.url ?? "/", "http://127.0.0.1");
  const pathname = urlObj.pathname;
  const readJsonBody = deps.readJsonBody ?? readLimitedJsonBody;
  const sendJson = deps.sendJson ?? defaultSendJson;

  // --- Desktop Memory Routes ---

  if (pathname === "/api/memory" && method === "GET") {
    const { store, owned } = acquireMemoryStore(deps);
    try {
      const rawCategory = urlObj.searchParams.get("category");
      const category = rawCategory ? parseMemoryCategory(rawCategory) : undefined;
      if (rawCategory && !category) {
        sendJson(res, 400, { error: `Invalid memory category: ${rawCategory}` });
        return true;
      }

      const instruction = urlObj.searchParams.get("instruction");
      if (instruction !== null) {
        const foregroundApp = urlObj.searchParams.get("app") ?? undefined;
        const langParam = urlObj.searchParams.get("lang");
        const language: OpenDiveLanguage | undefined =
          langParam === "zh-CN" || langParam === "en-US" ? langParam : undefined;
        const resolution = store.resolveMemoryContextForPrompt(
          instruction,
          foregroundApp,
          {
            ...(language ? { language } : {}),
            ...(parsePositiveInt(urlObj.searchParams.get("limit"))
              ? { maxItems: parsePositiveInt(urlObj.searchParams.get("limit")) }
              : {})
          }
        );
        sendJson(res, 200, {
          ok: true,
          memories: resolution.memories,
          count: resolution.memories.length,
          promptText: resolution.promptText,
          blockedByIncognito: resolution.blockedByIncognito,
          incognito: store.isIncognito(),
          backend: store.backend
        });
        return true;
      }

      const memories = store.listMemories({
        ...(category ? { category } : {}),
        ...(urlObj.searchParams.get("q") ? { q: urlObj.searchParams.get("q")! } : {}),
        ...(urlObj.searchParams.get("app") ? { app: urlObj.searchParams.get("app")! } : {}),
        ...(parsePositiveInt(urlObj.searchParams.get("limit"))
          ? { limit: parsePositiveInt(urlObj.searchParams.get("limit")) }
          : {})
      });
      sendJson(res, 200, {
        ok: true,
        memories,
        count: memories.length,
        incognito: store.isIncognito(),
        backend: store.backend
      });
      return true;
    } finally {
      if (owned) store.close();
    }
  }

  if (pathname === "/api/memory" && method === "POST") {
    const body = await safeReadBody(req, res, readJsonBody, sendJson);
    if (!body) return true;

    const { store, owned } = acquireMemoryStore(deps);
    try {
      const id = typeof body.id === "string" && body.id.trim() ? body.id.trim() : undefined;
      const resolvedCategory = parseMemoryCategory(body.category) ?? (body.category as DesktopMemoryCategory);
      const resolvedLabel =
        typeof body.label === "string"
          ? body.label
          : typeof body.key === "string"
            ? body.key
            : "";
      if (id && !store.isIncognito() && store.getMemory(id)) {
        const memory = store.updateMemory(id, {
          ...(body.category !== undefined ? { category: resolvedCategory } : {}),
          ...(typeof body.label === "string" || typeof body.key === "string"
            ? { label: resolvedLabel }
            : {}),
          ...(typeof body.value === "string" ? { value: body.value } : {}),
          ...(body.app === null || typeof body.app === "string"
            ? { app: body.app }
            : {}),
          ...(body.tags !== undefined
            ? { tags: body.tags as string[] | string }
            : {}),
          ...(body.notes === null || typeof body.notes === "string"
            ? { notes: body.notes }
            : {})
        });
        const memories = store.listMemories();
        sendJson(res, 200, { ok: true, memory, memories });
        return true;
      }

      const memory = store.addMemory({
        ...(id ? { id } : {}),
        category: resolvedCategory,
        label: resolvedLabel,
        value: typeof body.value === "string" ? body.value : "",
        ...(body.app === null || typeof body.app === "string" ? { app: body.app } : {}),
        ...(body.tags !== undefined ? { tags: body.tags as string[] | string } : {}),
        ...(body.notes === null || typeof body.notes === "string"
          ? { notes: body.notes }
          : {})
      });
      const memories = store.listMemories();
      sendJson(res, 200, { ok: true, memory, memories });
      return true;
    } catch (err) {
      sendMemoryError(res, sendJson, err);
      return true;
    } finally {
      if (owned) store.close();
    }
  }

  if (pathname === "/api/memory/clear" && method === "POST") {
    const body = await safeReadBody(req, res, readJsonBody, sendJson, true);
    if (!body) return true;

    const rawCategory = body.category;
    const category =
      rawCategory !== undefined ? parseMemoryCategory(rawCategory) : undefined;
    if (rawCategory !== undefined && !category) {
      sendJson(res, 400, { error: `Invalid memory category: ${String(rawCategory)}` });
      return true;
    }

    const { store, owned } = acquireMemoryStore(deps);
    try {
      const deletedCount = store.clearMemories(category);
      sendJson(res, 200, {
        ok: true,
        deletedCount,
        memories: store.listMemories()
      });
      return true;
    } catch (err) {
      sendMemoryError(res, sendJson, err);
      return true;
    } finally {
      if (owned) store.close();
    }
  }

  if (pathname === "/api/memory" && method === "DELETE") {
    const id = (urlObj.searchParams.get("id") ?? "").trim();
    const rawCategory = urlObj.searchParams.get("category");
    const { store, owned } = acquireMemoryStore(deps);
    try {
      if (id) {
        const deleted = store.deleteMemory(id);
        if (!deleted) {
          sendJson(res, 404, { error: `Memory not found: ${id}` });
          return true;
        }
        sendJson(res, 200, { ok: true, id, memories: store.listMemories() });
        return true;
      }
      if (rawCategory) {
        const category = parseMemoryCategory(rawCategory);
        if (!category) {
          sendJson(res, 400, { error: `Invalid memory category: ${rawCategory}` });
          return true;
        }
        const deletedCount = store.clearMemories(category);
        sendJson(res, 200, { ok: true, deletedCount, memories: store.listMemories() });
        return true;
      }
      sendJson(res, 400, { error: "Query parameter 'id' or 'category' is required" });
      return true;
    } catch (err) {
      sendMemoryError(res, sendJson, err);
      return true;
    } finally {
      if (owned) store.close();
    }
  }

  const memoryDetailMatch = pathname.match(/^\/api\/memory\/([^/]+)$/);
  if (memoryDetailMatch && method === "DELETE") {
    let id: string;
    try {
      id = decodeURIComponent(memoryDetailMatch[1]);
    } catch {
      sendJson(res, 400, { ok: false, error: "Malformed memory id" });
      return true;
    }
    const { store, owned } = acquireMemoryStore(deps);
    try {
      const deleted = store.deleteMemory(id);
      if (!deleted) {
        sendJson(res, 404, { error: `Memory not found: ${id}` });
        return true;
      }
      sendJson(res, 200, { ok: true, id, memories: store.listMemories() });
      return true;
    } catch (err) {
      sendMemoryError(res, sendJson, err);
      return true;
    } finally {
      if (owned) store.close();
    }
  }

  // --- Workflow Engine Routes ---

  if (pathname === "/api/workflows/runs" && method === "GET") {
    const engine = acquireWorkflowEngine(deps);
    const workflowId = urlObj.searchParams.get("workflowId") ?? undefined;
    const limit = parsePositiveInt(urlObj.searchParams.get("limit"));
    const runs = engine.listRuns({
      ...(workflowId ? { workflowId } : {}),
      ...(limit ? { limit } : {})
    });
    sendJson(res, 200, { ok: true, runs, count: runs.length });
    return true;
  }

  if (pathname === "/api/workflows" && method === "GET") {
    const engine = acquireWorkflowEngine(deps);
    const workflows = engine.listWorkflows();
    sendJson(res, 200, { ok: true, workflows, count: workflows.length });
    return true;
  }

  if (pathname === "/api/workflows" && method === "POST") {
    const body = await safeReadBody(req, res, readJsonBody, sendJson);
    if (!body) return true;

    const engine = acquireWorkflowEngine(deps);
    try {
      const normalizedBody: SaveWorkflowInput = {
        ...(body as unknown as SaveWorkflowInput),
        steps: Array.isArray(body.steps)
          ? body.steps.map(normalizeUiWorkflowStep) as Array<Record<string, unknown>>
          : (body.steps as Array<Record<string, unknown>>)
      };
      const workflow = engine.saveWorkflow(normalizedBody);
      const workflows = engine.listWorkflows();
      sendJson(res, 200, { ok: true, workflow, workflows });
      return true;
    } catch (err) {
      if (err instanceof WorkflowValidationError) {
        sendJson(res, 400, { error: err.message });
        return true;
      }
      sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
      return true;
    }
  }

  const runMatch = pathname.match(/^\/api\/workflows\/([^/]+)\/run$/);
  if (runMatch && method === "POST") {
    let id: string;
    try {
      id = decodeURIComponent(runMatch[1]);
    } catch {
      sendJson(res, 400, { ok: false, error: "Malformed workflow id" });
      return true;
    }
    const body = await safeReadBody(req, res, readJsonBody, sendJson, true);
    if (!body) return true;

    const engine = acquireWorkflowEngine(deps);
    const workflow = engine.getWorkflow(id);
    if (!workflow) {
      sendJson(res, 404, { error: `Workflow not found: ${id}` });
      return true;
    }

    const rawVars = body.vars;
    if (
      rawVars !== undefined &&
      (typeof rawVars !== "object" || rawVars === null || Array.isArray(rawVars))
    ) {
      sendJson(res, 400, { error: "Field 'vars' must be an object" });
      return true;
    }

    const run = await engine.runWorkflow(workflow, {
      ...(rawVars ? { vars: rawVars as Record<string, unknown> } : {}),
      ...(deps.workflowExecutors ? { executors: deps.workflowExecutors } : {})
    });
    sendJson(res, 200, { ok: run.ok, run });
    return true;
  }

  if (pathname === "/api/workflows" && method === "DELETE") {
    const id = (urlObj.searchParams.get("id") ?? "").trim();
    if (!id) {
      sendJson(res, 400, { error: "Query parameter 'id' is required" });
      return true;
    }
    const engine = acquireWorkflowEngine(deps);
    const deleted = engine.deleteWorkflow(id);
    if (!deleted) {
      sendJson(res, 404, { error: `Workflow not found: ${id}` });
      return true;
    }
    sendJson(res, 200, { ok: true, id, workflows: engine.listWorkflows() });
    return true;
  }

  const workflowDetailMatch = pathname.match(/^\/api\/workflows\/([^/]+)$/);
  if (workflowDetailMatch && method === "DELETE") {
    let id: string;
    try {
      id = decodeURIComponent(workflowDetailMatch[1]);
    } catch {
      sendJson(res, 400, { ok: false, error: "Malformed workflow id" });
      return true;
    }
    const engine = acquireWorkflowEngine(deps);
    const deleted = engine.deleteWorkflow(id);
    if (!deleted) {
      sendJson(res, 404, { error: `Workflow not found: ${id}` });
      return true;
    }
    sendJson(res, 200, { ok: true, id, workflows: engine.listWorkflows() });
    return true;
  }

  return false;
}

/**
 * Creates a bound HTTP handler for Desktop Memory & Workflow routes.
 */
export function createMemoryWorkflowRoutesRouter(deps: MemoryWorkflowRoutesDeps = {}) {
  return (req: http.IncomingMessage, res: http.ServerResponse, urlObj?: URL) =>
    handleMemoryWorkflowRoutesRequest(req, res, urlObj ? { ...deps, urlObj } : deps);
}
