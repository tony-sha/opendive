// REST API Routes for Ask Screen, Sanitized Clipboard Context, Task Steer Control, and Voice Refine
// Endpoints:
//   POST /api/ask
//   GET  /api/context/clipboard
//   POST /api/session/pause
//   POST /api/session/resume
//   POST /api/session/steer
//   GET  /api/session/steer-state
//   POST /api/voice/refine

import type http from "node:http";
import type { DesktopAdapter } from "../adapters/types.js";
import { loadAppGuardrails, type AppGuardrailsConfig } from "../core/app-guardrails.js";
import { detectAskIntent, runAskScreen } from "../core/ask-screen.js";
import {
  readClipboardContext,
  type ReadClipboardContextOptions
} from "../core/clipboard-context.js";
import { TaskSteerController } from "../core/steer-controller.js";
import type { HistoryDatabase } from "../core/history-db.js";
import { refineVoiceText } from "../core/voice-refine.js";
import {
  DEFAULT_OPENDIVE_SETTINGS,
  type DesktopSnapshot,
  type HistoryEntry,
  type OpenDiveEventType,
  type OpenDiveSettings,
  type WindowInfo
} from "../core/types.js";
import { resolveProvider, sanitizeStatusText } from "../providers/index.js";
import type { PlannerProvider } from "../providers/types.js";
import type { ReadJsonBodyFn, SendJsonFn } from "./macros-routes.js";

export interface InteractionRouteSessionLike {
  observe(): Promise<DesktopSnapshot>;
  getLastSnapshot?(): DesktopSnapshot | null;
  getSettings(): OpenDiveSettings;
  getAdapter?(): DesktopAdapter;
  getSteerController?(): TaskSteerController;
  getAppGuardrails?(): AppGuardrailsConfig;
  getHistory?(limit?: number): HistoryEntry[];
  getHistoryDb?(): Pick<HistoryDatabase, "listTasks">;
  emitEvent?(type: OpenDiveEventType, data: Record<string, unknown>): unknown;
}

export interface InteractionRouteDeps {
  urlObj?: URL;
  session?: InteractionRouteSessionLike;
  steerController?: TaskSteerController;
  adapter?: Pick<DesktopAdapter, "captureSnapshot">;
  snapshot?: DesktopSnapshot;
  frontmostWindow?: WindowInfo | null;
  provider?: PlannerProvider;
  providerResolver?: (spec: string, settings?: OpenDiveSettings) => PlannerProvider;
  getSettings?: () => OpenDiveSettings;
  guardrails?: AppGuardrailsConfig | null;
  clipboardOptions?: ReadClipboardContextOptions;
  readJsonBody?: ReadJsonBodyFn;
  sendJson?: SendJsonFn;
}

const sessionSteerControllers = new WeakMap<object, TaskSteerController>();
let fallbackSteerController: TaskSteerController | null = null;

function resolveSteerController(deps: InteractionRouteDeps): TaskSteerController {
  if (deps.steerController) {
    return deps.steerController;
  }
  const fromSession = deps.session?.getSteerController?.();
  if (fromSession) {
    return fromSession;
  }
  if (deps.session) {
    let existing = sessionSteerControllers.get(deps.session);
    if (!existing) {
      existing = new TaskSteerController({
        maxTurns: deps.session.getSettings().maxTurns
      });
      sessionSteerControllers.set(deps.session, existing);
    }
    return existing;
  }
  if (!fallbackSteerController) {
    fallbackSteerController = new TaskSteerController();
  }
  return fallbackSteerController;
}

export const MAX_INTERACTION_BODY_BYTES = 2 * 1024 * 1024;

export class PayloadTooLargeError extends Error {
  readonly statusCode = 413;
  constructor(message = "Payload Too Large (max 2MB)") {
    super(message);
    this.name = "PayloadTooLargeError";
  }
}

export function readLimitedJsonBody(
  req: http.IncomingMessage,
  maxBytes = MAX_INTERACTION_BODY_BYTES
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const maxDrainBytes = maxBytes * 4;
    let totalBytes = 0;
    const chunks: Buffer[] = [];
    let exceeded = false;
    let settled = false;

    const failTooLarge = (destroyStream: boolean) => {
      if (settled) return;
      settled = true;
      if (destroyStream) {
        req.destroy();
      }
      reject(new PayloadTooLargeError());
    };

    const contentLen = Number(req.headers["content-length"]);
    if (Number.isFinite(contentLen) && contentLen > maxBytes) {
      exceeded = true;
      if (contentLen > maxDrainBytes) {
        failTooLarge(true);
        return;
      }
      req.resume();
    }

    req.on("data", (chunk: Buffer | string) => {
      if (settled) return;
      const bufChunk = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += bufChunk.length;
      if (exceeded || totalBytes > maxBytes) {
        exceeded = true;
        chunks.length = 0;
        if (totalBytes > maxDrainBytes) {
          failTooLarge(true);
        }
        return;
      }
      chunks.push(bufChunk);
    });
    req.on("end", () => {
      if (settled) return;
      if (exceeded) {
        failTooLarge(false);
        return;
      }
      settled = true;
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      try {
        resolve(raw ? (JSON.parse(raw) as Record<string, unknown>) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on("close", () => {
      if (settled) return;
      if (exceeded) {
        failTooLarge(false);
      }
    });
    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function defaultReadJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return readLimitedJsonBody(req, MAX_INTERACTION_BODY_BYTES);
}

function defaultSendJson(res: http.ServerResponse, status: number, data: unknown): void {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8"
  });
  res.end(JSON.stringify(data));
}

async function safeReadJsonBody(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  readJsonBody: ReadJsonBodyFn,
  sendJson: SendJsonFn
): Promise<Record<string, unknown> | null> {
  try {
    return await readJsonBody(req);
  } catch (err) {
    if ((err as { statusCode?: number })?.statusCode === 413) {
      res.setHeader("Connection", "close");
      sendJson(res, 413, { error: "Payload Too Large" });
      return null;
    }
    sendJson(res, 400, { error: "Invalid JSON request body" });
    return null;
  }
}

/**
 * Handles Ask Screen, Clipboard Context, and Mid-Run Steer/Pause REST routes.
 * Returns `true` if the request matched a route and a response was sent; otherwise `false`.
 */
export async function handleInteractionRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  deps: InteractionRouteDeps = {}
): Promise<boolean> {
  const urlObj = deps.urlObj ?? new URL(req.url ?? "/", "http://127.0.0.1");
  const pathname = urlObj.pathname;
  const method = (req.method ?? "GET").toUpperCase();
  const readJsonBody = deps.readJsonBody ?? defaultReadJsonBody;
  const sendJson = deps.sendJson ?? defaultSendJson;

  if (pathname === "/api/ask" && method === "POST") {
    const body = await safeReadJsonBody(req, res, readJsonBody, sendJson);
    if (!body) return true;

    const rawQuestion =
      typeof body.question === "string"
        ? body.question
        : typeof body.prompt === "string"
          ? body.prompt
          : "";
    const intent = detectAskIntent(rawQuestion);
    const cleanQuestion = intent.isAsk ? intent.question : rawQuestion.trim();
    if (!cleanQuestion) {
      sendJson(res, 400, { error: "Question is required" });
      return true;
    }

    const baseSettings =
      deps.getSettings?.() ?? deps.session?.getSettings() ?? DEFAULT_OPENDIVE_SETTINGS;
    const language =
      body.language === "en-US" || body.language === "zh-CN"
        ? body.language
        : baseSettings.language;
    const providerSpec =
      typeof body.provider === "string" && body.provider.trim()
        ? body.provider.trim()
        : baseSettings.provider;
    const effectiveSettings: OpenDiveSettings = {
      ...baseSettings,
      language,
      provider: providerSpec
    };

    const provider =
      deps.provider ??
      (deps.providerResolver ?? ((spec, st) => resolveProvider(spec, process.env, st)))(
        providerSpec,
        effectiveSettings
      );

    const abortController = new AbortController();
    const onResClose = () => {
      if (!res.writableEnded) {
        abortController.abort(new Error("Client disconnected"));
      }
    };
    res.on("close", onResClose);

    try {
      const snapshot =
        deps.snapshot ??
        (deps.session
          ? await deps.session.observe()
          : deps.adapter
            ? await deps.adapter.captureSnapshot(false, {
                maxImageEdge: 1440,
                jpegQuality: 0.72,
                somEnabled: false,
                focusWindowCrop: effectiveSettings.focusWindowCrop ?? true
              })
            : undefined);

      if (!snapshot) {
        sendJson(res, 500, { error: "No desktop snapshot or adapter configured for Ask Screen" });
        return true;
      }

      const guardrails =
        deps.guardrails !== undefined
          ? deps.guardrails
          : deps.session?.getAppGuardrails?.() ?? loadAppGuardrails();

      const result = await runAskScreen({
        question: cleanQuestion,
        snapshot,
        provider,
        settings: effectiveSettings,
        guardrails,
        includeClipboard: body.includeClipboard !== false,
        clipboardOptions: deps.clipboardOptions,
        selectionText: typeof body.selectionText === "string" ? body.selectionText : undefined,
        history: deps.session?.getHistory?.(12),
        signal: abortController.signal
      });

      if (!res.writableEnded) {
        sendJson(res, 200, result);
      }
    } catch (err) {
      if (!res.writableEnded) {
        sendJson(res, 500, {
          error: sanitizeStatusText(err instanceof Error ? err.message : String(err))
        });
      }
    } finally {
      res.off("close", onResClose);
    }
    return true;
  }

  if (pathname === "/api/context/clipboard" && method === "GET") {
    const baseSettings =
      deps.getSettings?.() ?? deps.session?.getSettings() ?? DEFAULT_OPENDIVE_SETTINGS;
    const frontmostWindow =
      deps.frontmostWindow ??
      deps.snapshot?.frontmostWindow ??
      deps.session?.getLastSnapshot?.()?.frontmostWindow ??
      null;
    const guardrails =
      deps.guardrails !== undefined
        ? deps.guardrails
        : deps.session?.getAppGuardrails?.() ?? loadAppGuardrails();

    const context = await readClipboardContext({
      ...deps.clipboardOptions,
      frontmostWindow,
      privacyShield: baseSettings.privacyShield,
      guardrails
    });
    sendJson(res, 200, context);
    return true;
  }

  if (pathname === "/api/session/pause" && method === "POST") {
    const controller = resolveSteerController(deps);
    const state = controller.pause();
    deps.session?.emitEvent?.("session.paused", {
      paused: state.paused,
      step: state.currentTurn,
      maxSteps: state.maxTurns,
      stepLabel: state.stepLabel
    });
    sendJson(res, 200, { ok: true, paused: state.paused, state });
    return true;
  }

  if (pathname === "/api/session/resume" && method === "POST") {
    const controller = resolveSteerController(deps);
    const state = controller.resume();
    deps.session?.emitEvent?.("session.resumed", {
      paused: state.paused,
      step: state.currentTurn,
      maxSteps: state.maxTurns,
      stepLabel: state.stepLabel
    });
    sendJson(res, 200, { ok: true, paused: state.paused, state });
    return true;
  }

  if (pathname === "/api/session/steer" && method === "POST") {
    const body = await safeReadJsonBody(req, res, readJsonBody, sendJson);
    if (!body) return true;

    const rawInstruction =
      typeof body.instruction === "string"
        ? body.instruction
        : typeof body.prompt === "string"
          ? body.prompt
          : typeof body.text === "string"
            ? body.text
            : "";
    const instruction = rawInstruction.trim();
    if (!instruction) {
      sendJson(res, 400, { error: "Steer instruction is required" });
      return true;
    }

    const controller = resolveSteerController(deps);
    const state = controller.steer(instruction);
    deps.session?.emitEvent?.("task.step", {
      paused: state.paused,
      step: state.currentTurn,
      maxSteps: state.maxTurns,
      stepLabel: instruction,
      action: instruction
    });
    sendJson(res, 200, { ok: true, paused: state.paused, instruction, state });
    return true;
  }

  if (pathname === "/api/session/steer-state" && method === "GET") {
    const controller = resolveSteerController(deps);
    const state = controller.getState();
    sendJson(res, 200, { ...state });
    return true;
  }

  if (pathname === "/api/voice/refine" && method === "POST") {
    const body = await safeReadJsonBody(req, res, readJsonBody, sendJson);
    if (!body) return true;

    const rawText = typeof body.text === "string" ? body.text : "";
    if (!rawText.trim()) {
      sendJson(res, 400, { error: "Text is required for voice refinement" });
      return true;
    }

    const baseSettings =
      deps.getSettings?.() ?? deps.session?.getSettings() ?? DEFAULT_OPENDIVE_SETTINGS;
    const language =
      body.language === "en-US" || body.language === "zh-CN"
        ? body.language
        : baseSettings.language;
    const foregroundApp =
      typeof body.foregroundApp === "string" && body.foregroundApp.trim()
        ? body.foregroundApp.trim()
        : deps.frontmostWindow?.app ??
          deps.snapshot?.frontmostWindow?.app ??
          deps.session?.getLastSnapshot?.()?.frontmostWindow?.app ??
          null;

    const pinnedTerms = Array.isArray(body.pinnedTerms)
      ? body.pinnedTerms.map((item) => String(item).trim()).filter(Boolean)
      : undefined;

    const result = await refineVoiceText({
      text: rawText,
      foregroundApp,
      language,
      userEdited: body.userEdited === true,
      pinnedTerms,
      settings: baseSettings,
      historyDb: deps.session?.getHistoryDb?.(),
      provider: deps.provider,
      providerResolver: deps.providerResolver
    });
    sendJson(res, 200, result);
    return true;
  }

  return false;
}

/**
 * Creates a bound HTTP handler function for interaction routes.
 */
export function createInteractionRouter(deps: InteractionRouteDeps = {}) {
  return (req: http.IncomingMessage, res: http.ServerResponse, urlObj?: URL) =>
    handleInteractionRequest(req, res, urlObj ? { ...deps, urlObj } : deps);
}
