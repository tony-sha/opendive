// REST API Routes for Local Macros / Workflows
// Endpoints:
//   GET    /api/macros
//   POST   /api/macros
//   POST   /api/tasks/:id/save-macro
//   POST   /api/macros/:id/run
//   DELETE /api/macros/:id

import type http from "node:http";
import { sanitizeMacroCommands } from "../core/macros.js";
import type { DesktopSession } from "../core/session.js";

export type ReadJsonBodyFn = (req: http.IncomingMessage) => Promise<Record<string, unknown>>;
export type SendJsonFn = (res: http.ServerResponse, status: number, data: unknown) => void;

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
    sendJson(res, 200, { macros: store.listMacros() });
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

    const triggers = parseStringList(body.triggers);
    const description = typeof body.description === "string" ? body.description : undefined;
    const macro = store.saveMacro({
      id,
      name,
      triggers: triggers.length > 0 ? triggers : [name],
      commands,
      description
    });
    session.emitEvent("macros.updated", { macros: store.listMacros() });
    sendJson(res, 200, { macro, macros: store.listMacros() });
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

    try {
      const macro = session.saveTaskAsMacro(taskId, {
        name,
        triggers: triggers.length > 0 ? triggers : undefined,
        description
      });
      sendJson(res, 200, { macro, macros: store.listMacros() });
    } catch (err) {
      sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }

  const runMatch = pathname.match(/^\/api\/macros\/([^/]+)\/run$/);
  if (runMatch && method === "POST") {
    const macroId = decodeURIComponent(runMatch[1]);
    if (!store.getMacro(macroId)) {
      sendJson(res, 404, { error: `Macro not found: ${macroId}` });
      return true;
    }
    const result = await session.runMacro(macroId);
    sendJson(res, 200, result);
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
    session.emitEvent("macros.updated", { macros: store.listMacros() });
    sendJson(res, 200, { ok: true, id: macroId, macros: store.listMacros() });
    return true;
  }

  return false;
}
