// REST API Routes for Ask Screen (Multi-Turn & To-Action), Sanitized Clipboard Context,
// Task Steer Control, Voice Refine, and Record-by-Demonstration Macro Recorder
// Endpoints:
//   POST   /api/ask
//   GET    /api/ask/:id
//   DELETE /api/ask/:id
//   POST   /api/ask/:id/to-action
//   GET    /api/context/clipboard
//   POST   /api/session/pause
//   POST   /api/session/resume
//   POST   /api/session/steer
//   GET    /api/session/steer-state
//   POST   /api/voice/refine
//   GET    /api/recorder/status
//   POST   /api/recorder/start
//   POST   /api/recorder/event
//   POST   /api/recorder/stop

import type http from "node:http";
import type { CaptureSnapshotOptions, DesktopAdapter } from "../adapters/types.js";
import {
  evaluateAppGuardrail,
  loadAppGuardrails,
  type AppGuardrailsConfig
} from "../core/app-guardrails.js";
import { checkPrivacyShield } from "../core/safety.js";
import {
  AskConversationStore,
  buildActionPromptFromAsk,
  defaultAskConversationStore,
  detectAskIntent,
  inferDisplayTargetFromQuestion,
  normalizeDisplayTarget,
  runAskScreen,
  type AskConversation
} from "../core/ask-screen.js";
import {
  readClipboardContext,
  type ReadClipboardContextOptions
} from "../core/clipboard-context.js";
import type { HistoryDatabase } from "../core/history-db.js";
import {
  MacroRecorder,
  type RecordedEventKind,
  type RecordedMacroDraft,
  type RecordedStepEvent
} from "../core/macro-recorder.js";
import { TaskSteerController } from "../core/steer-controller.js";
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
  observe(overrideOptions?: Partial<CaptureSnapshotOptions>): Promise<DesktopSnapshot>;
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
  askConversationStore?: AskConversationStore;
  macroRecorder?: MacroRecorder;
  onSubmitAction?: (
    prompt: string,
    context: {
      conversationId: string;
      conversation: AskConversation;
      followUpInstruction?: string;
    }
  ) => Promise<unknown> | unknown;
  onSaveMacro?: (draft: RecordedMacroDraft) => Promise<unknown> | unknown;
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

const sessionAskStores = new WeakMap<object, AskConversationStore>();
const sessionMacroRecorders = new WeakMap<object, MacroRecorder>();
let fallbackMacroRecorder: MacroRecorder | null = null;

const SUPPORTED_RECORDER_EVENT_KINDS = new Set<RecordedEventKind>([
  "move",
  "click",
  "double_click",
  "type",
  "press",
  "open_app",
  "open_url",
  "scroll"
]);

function resolveAskConversationStore(deps: InteractionRouteDeps): AskConversationStore {
  if (deps.askConversationStore) {
    return deps.askConversationStore;
  }
  if (deps.session) {
    let existing = sessionAskStores.get(deps.session);
    if (!existing) {
      existing = new AskConversationStore();
      sessionAskStores.set(deps.session, existing);
    }
    return existing;
  }
  return defaultAskConversationStore;
}

function resolveMacroRecorder(deps: InteractionRouteDeps): MacroRecorder {
  if (deps.macroRecorder) {
    return deps.macroRecorder;
  }
  if (deps.session) {
    let existing = sessionMacroRecorders.get(deps.session);
    if (!existing) {
      existing = new MacroRecorder();
      sessionMacroRecorders.set(deps.session, existing);
    }
    return existing;
  }
  if (!fallbackMacroRecorder) {
    fallbackMacroRecorder = new MacroRecorder();
  }
  return fallbackMacroRecorder;
}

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
      const requestedDisplayTarget =
        normalizeDisplayTarget(body.displayTarget) ?? inferDisplayTargetFromQuestion(cleanQuestion);
      const observeOverrides: Partial<CaptureSnapshotOptions> | undefined = requestedDisplayTarget
        ? {
            displayTarget: requestedDisplayTarget,
            ...(requestedDisplayTarget === "all" ? { includeSecondaryDisplays: true } : {}),
            ...(requestedDisplayTarget !== "active" ? { focusWindowCrop: false } : {})
          }
        : undefined;

      const snapshot =
        deps.snapshot ??
        (deps.session
          ? await deps.session.observe(observeOverrides)
          : deps.adapter
            ? await deps.adapter.captureSnapshot(false, {
                maxImageEdge: 1440,
                jpegQuality: 0.72,
                somEnabled: false,
                focusWindowCrop: effectiveSettings.focusWindowCrop ?? true,
                ...observeOverrides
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

      const conversationStore = resolveAskConversationStore(deps);
      const conversationId =
        typeof body.conversationId === "string" && body.conversationId.trim()
          ? body.conversationId.trim()
          : undefined;

      const result = await runAskScreen({
        question: cleanQuestion,
        snapshot,
        provider,
        settings: effectiveSettings,
        guardrails,
        displayTarget: requestedDisplayTarget,
        includeClipboard: body.includeClipboard !== false,
        clipboardOptions: deps.clipboardOptions,
        selectionText: typeof body.selectionText === "string" ? body.selectionText : undefined,
        history: deps.session?.getHistory?.(12),
        conversationId,
        conversationStore,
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

  const askToActionMatch = pathname.match(/^\/api\/ask\/([^/]+)\/to-action$/);
  if (askToActionMatch && method === "POST") {
    let askId = "";
    try {
      askId = decodeURIComponent(askToActionMatch[1]).trim();
    } catch {
      sendJson(res, 400, { error: "Invalid conversation ID" });
      return true;
    }
    if (!askId) {
      sendJson(res, 400, { error: "Invalid conversation ID" });
      return true;
    }

    const body = await safeReadJsonBody(req, res, readJsonBody, sendJson);
    if (!body) return true;

    const store = resolveAskConversationStore(deps);
    const bodyConvId =
      typeof body.conversationId === "string" && body.conversationId.trim()
        ? body.conversationId.trim()
        : "";
    let conversation =
      store.get(askId) ??
      (bodyConvId ? store.get(bodyConvId) : undefined) ??
      (askId === "latest" ? store.list()[0] : undefined);

    const baseSettings =
      deps.getSettings?.() ?? deps.session?.getSettings() ?? DEFAULT_OPENDIVE_SETTINGS;
    const guardrails =
      deps.guardrails ?? deps.session?.getAppGuardrails?.() ?? loadAppGuardrails();
    const lastSnap = deps.snapshot ?? deps.session?.getLastSnapshot?.() ?? null;
    const activeWin = deps.frontmostWindow ?? lastSnap?.frontmostWindow ?? null;

    if (!conversation) {
      const fallbackQ = typeof body.question === "string" ? body.question.trim() : "";
      const fallbackA = typeof body.answer === "string" ? body.answer.trim() : "";
      if (fallbackQ || fallbackA) {
        const privacy = checkPrivacyShield(activeWin, baseSettings.privacyShield);
        const appGuard = evaluateAppGuardrail(activeWin, guardrails);
        const isBlocked = Boolean(lastSnap?.privacyBlocked || privacy.blocked || appGuard === "block");
        conversation = {
          id: bodyConvId || askId,
          createdAt: Date.now(),
          updatedAt: Date.now(),
          foregroundApp: activeWin?.app ?? null,
          foregroundTitle: activeWin?.title ?? null,
          turns: [
            {
              turnIndex: 1,
              question: fallbackQ || "Desktop task",
              answer: fallbackA,
              timestamp: Date.now(),
              foregroundApp: activeWin?.app ?? null,
              foregroundTitle: activeWin?.title ?? null,
              provider: "ask-screen",
              ...(isBlocked ? { privacyBlocked: true } : {})
            }
          ]
        };
      } else {
        sendJson(res, 404, { error: "Ask conversation not found" });
        return true;
      }
    }

    const latestTurn = conversation.turns[conversation.turns.length - 1];
    const currentPrivacy = checkPrivacyShield(activeWin, baseSettings.privacyShield);
    const currentGuard = evaluateAppGuardrail(activeWin, guardrails);
    if (
      latestTurn?.privacyBlocked ||
      lastSnap?.privacyBlocked ||
      currentPrivacy.blocked ||
      currentGuard === "block"
    ) {
      sendJson(res, 403, {
        error: "Privacy Shield blocked the latest Ask turn; cannot convert to desktop action",
        privacyBlocked: true
      });
      return true;
    }

    const language =
      body.language === "en-US" || body.language === "zh-CN"
        ? body.language
        : baseSettings.language;
    const followUpInstruction =
      typeof body.instruction === "string"
        ? body.instruction
        : typeof body.followUpInstruction === "string"
          ? body.followUpInstruction
          : typeof body.prompt === "string"
            ? body.prompt
            : undefined;

    let prompt: string;
    try {
      prompt = buildActionPromptFromAsk(conversation, followUpInstruction, language);
    } catch (err) {
      sendJson(res, 400, {
        error: sanitizeStatusText(err instanceof Error ? err.message : String(err))
      });
      return true;
    }

    const shouldExecute = Boolean(deps.onSubmitAction && body.execute !== false);
    try {
      const actionResult = shouldExecute
        ? await deps.onSubmitAction!(prompt, {
            conversationId: askId,
            conversation,
            followUpInstruction: followUpInstruction?.trim() || undefined
          })
        : undefined;
      sendJson(res, 200, {
        ok: true,
        conversationId: askId,
        prompt,
        submitted: shouldExecute,
        ...(actionResult !== undefined ? { result: actionResult } : {})
      });
    } catch (err) {
      sendJson(res, 500, {
        error: sanitizeStatusText(err instanceof Error ? err.message : String(err))
      });
    }
    return true;
  }

  const askItemMatch = pathname.match(/^\/api\/ask\/([^/]+)$/);
  if (askItemMatch && (method === "GET" || method === "DELETE")) {
    let askId = "";
    try {
      askId = decodeURIComponent(askItemMatch[1]).trim();
    } catch {
      sendJson(res, 400, { error: "Invalid conversation ID" });
      return true;
    }
    if (!askId) {
      sendJson(res, 400, { error: "Invalid conversation ID" });
      return true;
    }

    const store = resolveAskConversationStore(deps);
    if (method === "GET") {
      const conversation = store.get(askId);
      if (!conversation) {
        sendJson(res, 404, { error: "Ask conversation not found" });
        return true;
      }
      sendJson(res, 200, {
        ...conversation,
        conversationId: conversation.id,
        turnCount: conversation.turns.length
      });
      return true;
    }

    const deleted = store.delete(askId);
    if (!deleted) {
      sendJson(res, 404, { error: "Ask conversation not found" });
      return true;
    }
    sendJson(res, 200, { ok: true, deleted: true, conversationId: askId });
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

  if (pathname === "/api/recorder/status" && method === "GET") {
    const recorder = resolveMacroRecorder(deps);
    const status = recorder.getStatus();
    sendJson(res, 200, {
      ok: true,
      ...status,
      recording: status.state === "recording",
      active: status.state === "recording",
      stepCount: status.eventCount
    });
    return true;
  }

  if (pathname === "/api/recorder/start" && method === "POST") {
    const body = await safeReadJsonBody(req, res, readJsonBody, sendJson);
    if (!body) return true;

    const recorder = resolveMacroRecorder(deps);
    if (recorder.getStatus().state === "recording") {
      sendJson(res, 409, { error: "MacroRecorder is already recording" });
      return true;
    }

    const triggers = Array.isArray(body.triggers)
      ? body.triggers.map((t) => String(t).trim()).filter(Boolean)
      : undefined;
    const status = recorder.startRecording({
      name: typeof body.name === "string" ? body.name : undefined,
      description: typeof body.description === "string" ? body.description : undefined,
      slashAlias: typeof body.slashAlias === "string" ? body.slashAlias : undefined,
      triggers
    });
    deps.session?.emitEvent?.("recorder.state", {
      recording: true,
      stepCount: status.eventCount,
      name: status.name
    });
    sendJson(res, 200, { ok: true, recording: true, status });
    return true;
  }

  if (pathname === "/api/recorder/event" && method === "POST") {
    const body = await safeReadJsonBody(req, res, readJsonBody, sendJson);
    if (!body) return true;

    const kind = typeof body.kind === "string" ? (body.kind.trim() as RecordedEventKind) : undefined;
    if (!kind || !SUPPORTED_RECORDER_EVENT_KINDS.has(kind)) {
      sendJson(res, 400, { error: "Invalid or missing recorder event kind" });
      return true;
    }

    const recorder = resolveMacroRecorder(deps);
    if (recorder.getStatus().state !== "recording") {
      sendJson(res, 409, { error: "MacroRecorder is not recording" });
      return true;
    }

    const ev: RecordedStepEvent = {
      kind,
      timestamp: typeof body.timestamp === "number" ? body.timestamp : undefined,
      x: typeof body.x === "number" ? body.x : undefined,
      y: typeof body.y === "number" ? body.y : undefined,
      button:
        body.button === "left" || body.button === "right" || body.button === "middle"
          ? body.button
          : undefined,
      somId: typeof body.somId === "number" ? body.somId : undefined,
      text: typeof body.text === "string" ? body.text : undefined,
      chord: typeof body.chord === "string" ? body.chord : undefined,
      app: typeof body.app === "string" ? body.app : undefined,
      url: typeof body.url === "string" ? body.url : undefined,
      dx: typeof body.dx === "number" ? body.dx : undefined,
      dy: typeof body.dy === "number" ? body.dy : undefined,
      targetLabel: typeof body.targetLabel === "string" ? body.targetLabel : undefined,
      targetRole: typeof body.targetRole === "string" ? body.targetRole : undefined,
      secure: body.secure === true,
      privacyBlocked: body.privacyBlocked === true,
      window:
        body.window && typeof body.window === "object" && !Array.isArray(body.window)
          ? (body.window as WindowInfo)
          : undefined
    };

    const result = recorder.recordEvent(ev);
    if (result.accepted) {
      const statusNow = recorder.getStatus();
      deps.session?.emitEvent?.("recorder.state", {
        recording: true,
        stepCount: result.stepCount,
        name: statusNow.name
      });
    }
    sendJson(res, 200, { ok: true, ...result, status: recorder.getStatus() });
    return true;
  }

  if (pathname === "/api/recorder/stop" && method === "POST") {
    const body = await safeReadJsonBody(req, res, readJsonBody, sendJson);
    if (!body) return true;

    const recorder = resolveMacroRecorder(deps);
    if (recorder.getStatus().state !== "recording") {
      sendJson(res, 409, { error: "MacroRecorder is not recording" });
      return true;
    }

    const triggers = Array.isArray(body.triggers)
      ? body.triggers.map((t) => String(t).trim()).filter(Boolean)
      : undefined;
    const baseLang =
      body.language === "en-US" || body.language === "zh-CN"
        ? body.language
        : deps.getSettings?.().language ?? deps.session?.getSettings().language ?? "zh-CN";
    const draft = recorder.stopRecording({
      name: typeof body.name === "string" ? body.name : undefined,
      description: typeof body.description === "string" ? body.description : undefined,
      slashAlias: typeof body.slashAlias === "string" ? body.slashAlias : undefined,
      triggers,
      language: baseLang
    });

    if (draft.commands.length === 0 || draft.stepCount === 0) {
      deps.session?.emitEvent?.("recorder.state", {
        recording: false,
        stepCount: 0
      });
      const emptyMsg =
        baseLang === "en-US"
          ? "No desktop steps recorded. Please click or type on the desktop before stopping to save."
          : "未录到任何操作步骤，请先在桌面点击或输入后再停止保存";
      sendJson(res, 400, {
        ok: false,
        empty: true,
        saved: false,
        error: emptyMsg,
        message: emptyMsg,
        name: draft.name,
        draft,
        params: [],
        commands: [],
        templateCommands: []
      });
      return true;
    }

    const shouldSave = Boolean(deps.onSaveMacro && body.save !== false);
    try {
      const saved = shouldSave ? await deps.onSaveMacro!(draft) : undefined;
      const savedName =
        saved && typeof saved === "object" && typeof (saved as { name?: unknown }).name === "string"
          ? (saved as { name: string }).name
          : draft.name;
      deps.session?.emitEvent?.("recorder.state", {
        recording: false,
        stepCount: draft.stepCount
      });
      sendJson(res, 200, {
        ok: true,
        name: savedName,
        draft,
        params: draft.params,
        commands: draft.commands,
        templateCommands: draft.templateCommands,
        saved: shouldSave ? (saved ?? true) : false,
        ...(saved && typeof saved === "object" ? { macro: saved } : {})
      });
    } catch (err) {
      sendJson(res, 500, {
        error: sanitizeStatusText(err instanceof Error ? err.message : String(err))
      });
    }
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
