// Core DesktopSession Orchestrator
// Mirrors Skydive/DesktopSession.swift: real-time streaming DSL execution,
// Inkwash overlay management, confirm countdown gate, physical input interrupts,
// 21-event protocol emission, and Six-Clock profiling.

import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import type { DesktopAdapter } from "../adapters/types.js";
import type { PlannerProvider } from "../providers/types.js";
import {
  applyHoldTransition,
  createInitialHoldState,
  normalizeStreamedDslLine,
  parseOpenDiveLine,
  StreamingLineSplitter,
  type InputHoldState
} from "./dsl.js";
import { InstantCommandMatcher } from "./instant-commands.js";
import {
  buildMacroPayloadFromTask,
  sanitizeMacroCommandsFromResults
} from "./macros.js";
import { checkPrivacyShield, evaluateCommandSafety, PhysicalInputGuard } from "./safety.js";
import { resolveSomCommand } from "./som.js";
import { mergeProviderKeys, OpenDiveMemoryStore } from "./store.js";
import { SixClockProfiler } from "./telemetry.js";
import {
  DEFAULT_OPENDIVE_SETTINGS,
  type CommandResult,
  type ConfirmPrompt,
  type DesktopSnapshot,
  type GlassAnnotation,
  type InkStroke,
  type LauncherState,
  type MacroRunResult,
  type OpenDiveCommand,
  type OpenDiveEnvelope,
  type OpenDiveEventType,
  type OpenDiveMacro,
  type OpenDiveSettings
} from "./types.js";

export interface OverlayStateSnapshot {
  strokes: InkStroke[];
  annotations: GlassAnnotation[];
  pendingConfirm: ConfirmPrompt | null;
  canvases: string[];
  label: string;
  launcherState: LauncherState;
  bgHighlightEnabled: boolean;
  bgHighlightColor: string;
}

export class DesktopSession extends EventEmitter {
  readonly sessionId: string;
  private settings: OpenDiveSettings;
  private adapter: DesktopAdapter;
  private providerResolver: (spec: string, settings?: OpenDiveSettings) => PlannerProvider;
  private store: OpenDiveMemoryStore;
  private profiler: SixClockProfiler;
  private instantMatcher: InstantCommandMatcher;
  private inputGuard: PhysicalInputGuard;
  private holdState: InputHoldState;

  private strokes: InkStroke[] = [];
  private annotations: GlassAnnotation[] = [];
  private canvases: string[] = ["desktop"];
  private bgHighlightEnabled = false;
  private bgHighlightColor = "#fde047";
  private currentLabel = "Ready — press Ctrl+Space or speak";
  private launcherState: LauncherState = "visible";

  private activeAbort: AbortController | null = null;
  private pendingConfirm: ConfirmPrompt | null = null;
  private pendingConfirmResolver: ((approved: boolean) => void) | null = null;
  private pendingConfirmTimer: ReturnType<typeof setTimeout> | null = null;
  private sessionStartMs = Date.now();
  private commandBatchSeq = 0;

  constructor(options: {
    adapter: DesktopAdapter;
    providerResolver: (spec: string, settings?: OpenDiveSettings) => PlannerProvider;
    store?: OpenDiveMemoryStore;
    settings?: Partial<OpenDiveSettings>;
  }) {
    super();
    this.sessionId = `od_${crypto.randomBytes(6).toString("hex")}`;
    this.adapter = options.adapter;
    this.providerResolver = options.providerResolver;
    this.store = options.store ?? new OpenDiveMemoryStore();
    const persistedSettings = this.store.getSettings();
    this.settings = {
      ...DEFAULT_OPENDIVE_SETTINGS,
      ...options.settings,
      ...persistedSettings
    };
    this.profiler = new SixClockProfiler();
    this.instantMatcher = new InstantCommandMatcher();
    this.inputGuard = new PhysicalInputGuard();
    this.holdState = createInitialHoldState();
    this.currentLabel = this.readyLabel();
  }

  getSettings(): OpenDiveSettings {
    return {
      ...this.settings,
      ...(this.settings.providerKeys ? { providerKeys: { ...this.settings.providerKeys } } : {})
    };
  }

  getPublicSettings(): OpenDiveSettings {
    const {
      customApiKey: _redacted,
      providerKeys: rawKeys,
      configuredProviderKeys: _ignored,
      ...rest
    } = this.settings;
    return {
      ...rest,
      configuredProviderKeys: {
        openai: Boolean(rawKeys?.openai?.trim()),
        anthropic: Boolean(rawKeys?.anthropic?.trim()),
        gemini: Boolean(rawKeys?.gemini?.trim()),
        deepseek: Boolean(rawKeys?.deepseek?.trim()),
        custom: Boolean((rawKeys?.custom ?? this.settings.customApiKey)?.trim())
      }
    };
  }

  private isEnglish(): boolean {
    return this.settings.language === "en-US";
  }

  private readyLabel(): string {
    return this.isEnglish()
      ? "Ready — press Ctrl+Space or speak"
      : "就绪 — 按 ⌃Space 呼出或开始语音";
  }

  updateSettings(patch: Partial<OpenDiveSettings>): OpenDiveSettings {
    const prevLang = this.settings.language;
    const {
      configuredProviderKeys: _computed,
      providerKeys: incomingKeys,
      customApiKey: incomingCustomKey,
      customBaseUrl: incomingBaseUrl,
      ...restPatch
    } = patch as Partial<OpenDiveSettings> & { customBaseUrl?: string | null };

    const next: OpenDiveSettings = { ...this.settings, ...restPatch };

    if ("providerKeys" in patch) {
      const merged = mergeProviderKeys(this.settings.providerKeys, incomingKeys);
      if (merged) {
        next.providerKeys = merged;
      } else {
        delete next.providerKeys;
      }
    }

    if ("customApiKey" in patch) {
      const trimmed = typeof incomingCustomKey === "string" ? incomingCustomKey.trim() : "";
      if (incomingCustomKey === null || incomingCustomKey === "") {
        delete next.customApiKey;
      } else if (trimmed && trimmed !== "<redacted>" && !/^[•*]+$/.test(trimmed)) {
        next.customApiKey = trimmed;
      }
    }

    if ("customBaseUrl" in patch) {
      const trimmed = typeof incomingBaseUrl === "string" ? incomingBaseUrl.trim() : "";
      if (!trimmed) {
        delete next.customBaseUrl;
      } else {
        next.customBaseUrl = trimmed;
      }
    }

    this.settings = next;
    if (patch.language && patch.language !== prevLang && this.launcherState === "visible") {
      this.currentLabel = this.readyLabel();
    }
    this.store.saveSettings(this.settings);
    const pub = this.getPublicSettings();
    this.emitEvent("settings.updated", { settings: pub });
    return pub;
  }

  getStore(): OpenDiveMemoryStore {
    return this.store;
  }

  getProfiler(): SixClockProfiler {
    return this.profiler;
  }

  getAdapter(): DesktopAdapter {
    return this.adapter;
  }

  getOverlayState(): OverlayStateSnapshot {
    return {
      strokes: [...this.strokes],
      annotations: [...this.annotations],
      pendingConfirm: this.pendingConfirm ? { ...this.pendingConfirm } : null,
      canvases: [...this.canvases],
      label: this.currentLabel,
      launcherState: this.launcherState,
      bgHighlightEnabled: this.bgHighlightEnabled,
      bgHighlightColor: this.bgHighlightColor
    };
  }

  emitEvent<T extends Record<string, unknown>>(type: OpenDiveEventType, data: T): OpenDiveEnvelope<T> {
    const envelope: OpenDiveEnvelope<T> = {
      id: `evt_${crypto.randomBytes(4).toString("hex")}`,
      session: this.sessionId,
      ts: Date.now(),
      type,
      data
    };
    this.emit("protocol", envelope);
    return envelope;
  }

  async bootstrap(): Promise<OpenDiveEnvelope> {
    const snap = await this.observe();
    const created = this.emitEvent("session.created", {
      sessionId: this.sessionId,
      platform: this.adapter.platform,
      settings: this.getPublicSettings(),
      capabilities: [
        "live_video",
        "cursor_arrow_composite",
        "voice_stream",
        "inkwash_draw",
        "glass_annotations",
        "confirm_gate",
        "privacy_shield",
        "instant_grammar",
        "vfs_memory",
        "mcp"
      ],
      dimensions: snap.dimensions
    });
    this.emitEvent("overlay.state", { ...this.getOverlayState() });
    this.emitEvent("desktop.state", {
      snapshot: snap,
      sandboxState: this.adapter.getCustomState?.() ?? null
    });
    return created;
  }

  async observe(): Promise<DesktopSnapshot> {
    const isFastest = this.settings.modelSpeed === "Fastest";
    const snap = await this.adapter.captureSnapshot(this.settings.drawCursorInVideo, {
      maxImageEdge: isFastest ? 1280 : 1440,
      jpegQuality: isFastest ? 0.55 : 0.68,
      somEnabled: this.settings.somEnabled ?? true,
      focusWindowCrop: this.settings.focusWindowCrop ?? true
    });
    const privacy = checkPrivacyShield(snap.frontmostWindow, this.settings.privacyShield);
    if (privacy.blocked) {
      snap.privacyBlocked = {
        reason: privacy.reason ?? "Privacy Shield active",
        app: privacy.app ?? "Unknown",
        bundleId: privacy.bundleId
      };
      // Redact frame & elements when privacy shield is active
      snap.frameDataUrl = undefined;
      snap.elements = [];
      snap.cropRegion = undefined;
    }
    return snap;
  }

  setLabel(text: string): void {
    this.currentLabel = text;
    this.emitEvent("computer.label.updated", { label: text });
    this.emitEvent("overlay.state", { ...this.getOverlayState() });
  }

  clearAnnotations(source: "user" | "model" | "escape" = "user"): void {
    this.strokes = [];
    this.annotations = [];
    this.emitEvent("annotations.clear", { source });
    this.emitEvent("overlay.state", { ...this.getOverlayState() });
  }

  dismissAnnotation(id: string): boolean {
    const before = this.annotations.length + this.strokes.length;
    this.annotations = this.annotations.filter((a) => a.id !== id);
    this.strokes = this.strokes.filter((s) => s.id !== id);
    const removed = this.annotations.length + this.strokes.length < before;
    if (removed) {
      this.emitEvent("annotation.dismiss", { id });
      this.emitEvent("overlay.state", { ...this.getOverlayState() });
    }
    return removed;
  }

  /**
   * Hardware-priority Escape handler:
   * 1st Escape -> clears active drawings/annotations (or cancels pending confirm)
   * 2nd Escape within 1s -> emergency stop, kills run, releases all held keys/buttons
   */
  async handleEscapePress(now = Date.now()): Promise<"clear_annotations" | "emergency_stop"> {
    if (this.pendingConfirm) {
      this.resolveConfirm(false, "escape");
    }
    const action = this.inputGuard.handleEscape(now);
    if (action === "clear_annotations") {
      this.clearAnnotations("escape");
      this.setLabel(
        this.isEnglish()
          ? "Annotations cleared (press Esc again to emergency stop)"
          : "已清除屏幕标注（连按两次 Esc 可急停）"
      );
      return action;
    }
    await this.emergencyStop(
      "escape",
      this.isEnglish() ? "Stop shortcut pressed (Esc × 2)" : "已触发急停快捷键 (Esc × 2)"
    );
    return "emergency_stop";
  }

  /**
   * Hardware-priority physical mouse override handler
   */
  async handlePhysicalMouseMove(x: number, y: number, now = Date.now()): Promise<boolean> {
    const isWorking = this.launcherState === "working";
    if (!this.inputGuard.checkPhysicalMouseOverride(x, y, isWorking, now)) {
      return false;
    }
    await this.emergencyStop(
      "mouse_override",
      this.isEnglish()
        ? "Yielded control — physical mouse movement detected"
        : "检测到物理鼠标移动，已让出控制权"
    );
    return true;
  }

  async emergencyStop(scope: string, reason: string): Promise<void> {
    if (this.activeAbort) {
      this.activeAbort.abort(new Error(reason));
      this.activeAbort = null;
    }
    if (this.pendingConfirm) {
      this.resolveConfirm(false, scope);
    }
    // Always release held keys & mouse buttons on stop
    this.holdState.heldKeys.clear();
    this.holdState.heldMouseButtons.clear();
    await this.adapter.releaseAll().catch(() => {});

    const activeTask = this.store.getActiveTask();
    if (activeTask) {
      this.store.updateTaskState(activeTask.id, "aborted", reason);
    }

    this.launcherState = "visible";
    this.emitEvent("computer.input.nack", {
      scope,
      reason,
      releasedAllHolds: true
    });
    this.setLabel(reason);
  }

  async resetSession(reason?: string): Promise<void> {
    const msg = reason ?? (this.isEnglish() ? "Session reset by user" : "用户已重置会话");
    if (this.pendingConfirm) {
      this.resolveConfirm(false, "reset");
    }
    await this.emergencyStop("reset", msg);
    this.strokes = [];
    this.annotations = [];
    this.bgHighlightEnabled = false;
    this.store.abortAllActiveTasks(msg);
    this.launcherState = "visible";
    this.currentLabel = this.readyLabel();
    this.emitEvent("annotations.clear", { source: "user" });
    this.emitEvent("overlay.state", { ...this.getOverlayState() });
  }

  resolveConfirm(approved: boolean, reason?: string): void {
    if (!this.pendingConfirm) return;
    if (this.pendingConfirmTimer) {
      clearTimeout(this.pendingConfirmTimer);
      this.pendingConfirmTimer = null;
    }
    const prompt = this.pendingConfirm;
    const resolver = this.pendingConfirmResolver;
    this.pendingConfirm = null;
    this.pendingConfirmResolver = null;
    if (!approved) {
      this.emitEvent("confirm.cancel", { id: prompt.id, reason: reason ?? "user_cancelled" });
    } else {
      this.emitEvent("confirm.approve", { id: prompt.id });
    }
    this.emitEvent("overlay.state", { ...this.getOverlayState() });
    resolver?.(approved);
  }

  /**
   * Primary user entry point: handles voice or text instruction.
   * 1. Tries <1ms Instant Local Command Grammar first.
   * 2. Checks saved Local Macros / Workflows for zero-LLM replay.
   * 3. Otherwise streams DSL commands line-by-line from the configured multimodal planner
   *    with Fast + Smart Dual-Model Auto Escalation on stalls or failures.
   */
  async submitPrompt(
    prompt: string,
    source: "text" | "voice" | "mcp" = "text"
  ): Promise<{
    taskId: number;
    results: CommandResult[];
    usedInstant: boolean;
    usedMacro?: boolean;
    macroId?: string;
    modelsUsed?: string[];
    escalationsUsed?: number;
  }> {
    const trimmed = prompt.trim();
    if (!trimmed) {
      return { taskId: 0, results: [], usedInstant: false, usedMacro: false };
    }

    // Cancel any previous in-flight run cleanly
    if (this.activeAbort) {
      this.activeAbort.abort(new Error("Superseded by new user instruction"));
      this.activeAbort = null;
    }

    const abort = new AbortController();
    this.activeAbort = abort;
    this.launcherState = "working";
    const tObsStart = performance.now();
    const snapshot = await this.observe();
    const observationMs = Math.round((performance.now() - tObsStart) * 10) / 10;

    const task = this.store.createTask(trimmed);
    this.store.appendHistory({
      runId: this.sessionId,
      role: "user",
      text: trimmed,
      taskId: task.id
    });
    this.emitEvent("task.activate", { task });
    this.emitEvent("input.text.append", { text: trimmed, source });
    this.emitEvent("computer.inspect.started", {
      taskId: task.id,
      frontmostApp: snapshot.frontmostWindow?.app ?? null,
      privacyBlocked: Boolean(snapshot.privacyBlocked)
    });

    const results: CommandResult[] = [];
    let usedInstant = false;
    let usedMacro = false;
    let macroId: string | undefined;
    const modelsUsed: string[] = [];
    let escalationsUsed = 0;

    try {
      // 1. Instant local command grammar (<1ms, zero LLM latency)
      const instant = this.instantMatcher.match(trimmed, snapshot.cursor);
      if (instant) {
        usedInstant = true;
        this.setLabel(instant.label);
        this.emitEvent("computer.commands", {
          batchId: ++this.commandBatchSeq,
          source: "instant",
          lines: instant.commands
        });
        for (let i = 0; i < instant.commands.length; i++) {
          if (abort.signal.aborted) break;
          const res = await this.executeRawLine(
            instant.commands[i],
            i,
            observationMs,
            0.2,
            0,
            source === "mcp" ? "mcp" : "instant",
            abort.signal
          );
          results.push(res);
        }
        this.store.appendHistory({
          runId: this.sessionId,
          role: "assistant",
          text: instant.label,
          commands: instant.commands,
          taskId: task.id,
          model: "instant:grammar",
          escalated: false
        });
      } else {
        // 2. Saved local macros / workflows (<1ms replay, full safety gate)
        const matchedMacro = this.store.findMacroByPrompt(trimmed);
        if (matchedMacro) {
          usedMacro = true;
          macroId = matchedMacro.id;
          const macroResults = await this.executeMacroSequence(
            matchedMacro,
            task.id,
            observationMs,
            source,
            abort.signal
          );
          results.push(...macroResults);
        } else {
          // 3. Closed-loop multi-turn streaming planner with Fast + Smart Dual-Model Auto Escalation
          const primarySpec = this.settings.provider;
          const fallbackSpec = this.settings.fallbackProvider?.trim();
          const canUseFallback = Boolean(
            this.settings.autoEscalate &&
              fallbackSpec &&
              fallbackSpec !== primarySpec
          );
          const maxEscalations = 2;
          const maxTurns = Math.max(1, Math.min(20, this.settings.maxTurns ?? 8));

          let lineIdx = 0;
          let turnSnapshot = snapshot;
          let turnObsMs = observationMs;

          let escalateNextTurn = false;
          let pendingReasonEn = "";
          let pendingReasonZh = "";
          let consecutiveFailureTurns = 0;
          let consecutiveStagnantScreenTurns = 0;
          let lastActionSignature: string | null = null;
          let sameActionStreak = 0;
          let prevScreenHash = computeSnapshotFingerprint(snapshot);
          let lastTurnSignature = "";
          let consecutiveRepeatCount = 0;
          let repeatWarning = "";
          const turnLogs: Array<{
            turn: number;
            commands: Array<{ raw: string; ok: boolean; reason?: string }>;
          }> = [];

          for (let turn = 1; turn <= maxTurns; turn++) {
            if (abort.signal.aborted) break;

            const useFallbackThisTurn =
              escalateNextTurn && canUseFallback && escalationsUsed < maxEscalations;
            const activeSpec = useFallbackThisTurn ? fallbackSpec! : primarySpec;
            let isEscalatedTurn = useFallbackThisTurn;
            escalateNextTurn = false;

            if (useFallbackThisTurn) {
              escalationsUsed += 1;
              this.emitEscalationNotice(
                trimmed,
                task.id,
                turn,
                primarySpec,
                activeSpec,
                pendingReasonEn,
                pendingReasonZh,
                escalationsUsed
              );
            }

            const recentFeedback = turnLogs
              .slice(-3)
              .map(
                (log) =>
                  `Turn ${log.turn}:\n` +
                  log.commands
                    .map((c) => `  ${c.ok ? "✓" : "✗"} ${c.raw}${c.reason ? ` (${c.reason})` : ""}`)
                    .join("\n")
              )
              .join("\n");

            const frontmostDesc = turnSnapshot.frontmostWindow
              ? `${turnSnapshot.frontmostWindow.app}${turnSnapshot.frontmostWindow.bundleId ? ` (${turnSnapshot.frontmostWindow.bundleId})` : ""} — "${turnSnapshot.frontmostWindow.title}"`
              : "None";

            const turnPrompt =
              turn === 1
                ? trimmed
                : [
                    `Continue task: "${trimmed}".`,
                    `Current frontmost window: ${frontmostDesc}.`,
                    recentFeedback ? `Execution results from previous turns:\n${recentFeedback}` : "",
                    repeatWarning,
                    `Fresh desktop frame captured. Batch deterministic next actions on this screen into one turn (short sleeps 150-350ms, no sleep-only turns). End with ONE "continue" if another frame is needed, or "done [summary]" immediately if the goal is already achieved.`
                  ]
                    .filter(Boolean)
                    .join("\n\n");

            let outcome = await this.runPlannerTurn({
              providerSpec: activeSpec,
              escalated: isEscalatedTurn,
              turn,
              maxTurns,
              turnPrompt,
              turnSnapshot,
              turnObsMs,
              source,
              startLineIdx: lineIdx,
              signal: abort.signal,
              showThinkingLabel: !isEscalatedTurn
            });
            lineIdx = outcome.nextLineIdx;
            results.push(...outcome.results);
            if (!modelsUsed.includes(outcome.providerSpec)) {
              modelsUsed.push(outcome.providerSpec);
            }

            // Condition 2: Primary model threw HTTP/timeout error or returned empty/unparseable DSL -> immediate fallback
            const primaryFailedHard =
              !isEscalatedTurn &&
              !abort.signal.aborted &&
              (Boolean(outcome.error) || outcome.validParsedCount === 0);

            if (primaryFailedHard) {
              if (canUseFallback && escalationsUsed < maxEscalations && fallbackSpec) {
                const reasonEn = outcome.error
                  ? `model error: ${outcome.error.message}`
                  : outcome.streamedLines.length === 0
                    ? "empty model output"
                    : "no valid DSL output";
                const reasonZh = outcome.error
                  ? `模型请求异常: ${outcome.error.message}`
                  : outcome.streamedLines.length === 0
                    ? "主模型返回空输出"
                    : "主模型未输出有效指令";

                this.store.appendHistory({
                  runId: this.sessionId,
                  role: "assistant",
                  text: `Primary model stalled (${reasonEn})`,
                  commands: outcome.streamedLines,
                  taskId: task.id,
                  model: primarySpec,
                  escalated: false
                });

                escalationsUsed += 1;
                isEscalatedTurn = true;
                this.emitEscalationNotice(
                  trimmed,
                  task.id,
                  turn,
                  primarySpec,
                  fallbackSpec,
                  reasonEn,
                  reasonZh,
                  escalationsUsed
                );

                outcome = await this.runPlannerTurn({
                  providerSpec: fallbackSpec,
                  escalated: true,
                  turn,
                  maxTurns,
                  turnPrompt,
                  turnSnapshot,
                  turnObsMs,
                  source,
                  startLineIdx: lineIdx,
                  signal: abort.signal,
                  showThinkingLabel: false
                });
                lineIdx = outcome.nextLineIdx;
                results.push(...outcome.results);
                if (!modelsUsed.includes(outcome.providerSpec)) {
                  modelsUsed.push(outcome.providerSpec);
                }
                if (outcome.error && !abort.signal.aborted) {
                  throw outcome.error;
                }
              } else if (outcome.error) {
                throw outcome.error;
              }
            } else if (outcome.error && !abort.signal.aborted) {
              throw outcome.error;
            }

            this.store.appendHistory({
              runId: this.sessionId,
              role: "assistant",
              text: this.currentLabel,
              commands: outcome.streamedLines,
              taskId: task.id,
              model: outcome.providerSpec,
              escalated: outcome.escalated
            });
            turnLogs.push({
              turn,
              commands: outcome.results.map((r) => ({
                raw: r.raw,
                ok: r.ok,
                reason: r.reason
              }))
            });

            if (!outcome.requestedContinue || outcome.reachedDone || abort.signal.aborted) {
              break;
            }

            // Capture fresh visual frame + AX tree for next closed-loop turn
            const prevFrontmostKey = `${turnSnapshot.frontmostWindow?.bundleId ?? turnSnapshot.frontmostWindow?.app ?? ""}|${turnSnapshot.frontmostWindow?.title ?? ""}`;
            const tNextObs = performance.now();
            turnSnapshot = await this.observe();
            turnObsMs = Math.round((performance.now() - tNextObs) * 10) / 10;
            const nextFrontmostKey = `${turnSnapshot.frontmostWindow?.bundleId ?? turnSnapshot.frontmostWindow?.app ?? ""}|${turnSnapshot.frontmostWindow?.title ?? ""}`;

            // Condition 1: Consecutive 2 turns of failure, repeated identical actions, or stagnant screen/window
            const nextScreenHash = computeSnapshotFingerprint(turnSnapshot);
            const screenUnchanged = nextScreenHash === prevScreenHash;
            prevScreenHash = nextScreenHash;

            const turnFailed = outcome.results.some((r) => !r.ok);
            const turnSig = outcome.results
              .map((r) => r.raw.trim())
              .filter((l) => l && !/^(?:sleep|continue|wait)\b/i.test(l))
              .join(" | ");
            const windowUnchanged = prevFrontmostKey === nextFrontmostKey;
            if (turnSig && turnSig === lastTurnSignature && (turnFailed || windowUnchanged)) {
              consecutiveRepeatCount += 1;
            } else {
              lastTurnSignature = turnSig;
              consecutiveRepeatCount = 0;
            }

            if (consecutiveRepeatCount >= 2 && (outcome.escalated || !canUseFallback || escalationsUsed >= maxEscalations)) {
              const firstErr = outcome.results.find((r) => !r.ok && r.reason)?.reason;
              this.setLabel(
                firstErr
                  ? this.isEnglish()
                    ? `Stopped retrying after failure: ${firstErr}`
                    : `操作未成功，已停止重复重试：${firstErr}`
                  : this.isEnglish()
                    ? "Stopped retrying after repeated turns with no screen change"
                    : "连续多轮未产生界面变化，已自动停止重试"
              );
              break;
            }

            repeatWarning =
              consecutiveRepeatCount === 1
                ? "WARNING: Your previous turn repeated the exact same commands without changing the screen or failed. Do NOT repeat the same command again. Try clicking a specific coordinate/AX element, using a shortcut, or finish with 'done <reason>'."
                : "";

            if (outcome.escalated) {
              // Reset stall streaks after escalation so next turn cleanly switches back to primary
              consecutiveFailureTurns = 0;
              consecutiveStagnantScreenTurns = 0;
              sameActionStreak = 0;
              lastActionSignature = null;
            } else {
              consecutiveFailureTurns = turnFailed ? consecutiveFailureTurns + 1 : 0;
              consecutiveStagnantScreenTurns = screenUnchanged
                ? consecutiveStagnantScreenTurns + 1
                : 0;

              const actionSig = computeActionSignature(outcome.actionLines);
              if (lastActionSignature !== null && actionSig === lastActionSignature) {
                sameActionStreak += 1;
              } else {
                sameActionStreak = 1;
                lastActionSignature = actionSig;
              }

              if (canUseFallback && escalationsUsed < maxEscalations) {
                if (consecutiveFailureTurns >= 2) {
                  escalateNextTurn = true;
                  pendingReasonEn = "2 consecutive turns with command failures";
                  pendingReasonZh = "连续 2 轮命令执行失败";
                } else if (sameActionStreak >= 2) {
                  escalateNextTurn = true;
                  pendingReasonEn = "2 consecutive turns repeating identical actions";
                  pendingReasonZh = "连续 2 轮动作重复停滞";
                } else if (consecutiveStagnantScreenTurns >= 2) {
                  escalateNextTurn = true;
                  pendingReasonEn = "screen and frontmost window unchanged for 2 turns";
                  pendingReasonZh = "连续 2 轮画面与前台窗口无变化";
                }
              }
            }
          }
        }
      }

      const cleanCommands = sanitizeMacroCommandsFromResults(results);
      if (cleanCommands.length > 0) {
        this.store.setTaskCommands(task.id, cleanCommands);
      }

      if (!abort.signal.aborted) {
        this.store.updateTaskState(task.id, "completed");
        this.emitEvent("task.finish", {
          taskId: task.id,
          commandCount: results.length,
          okCount: results.filter((r) => r.ok).length,
          modelsUsed,
          escalationsUsed,
          usedMacro
        });
      }
    } catch (err) {
      if (!abort.signal.aborted) {
        const msg = err instanceof Error ? err.message : String(err);
        this.store.updateTaskState(task.id, "aborted", msg);
        this.setLabel(`Error: ${msg}`);
      }
    } finally {
      if (this.activeAbort === abort) {
        this.activeAbort = null;
        this.launcherState = "visible";
      }
      this.emitEvent("computer.command.results", {
        taskId: task.id,
        results
      });
      this.emitEvent("telemetry.report", {
        summary: this.profiler.getSummary(),
        modelsUsed,
        escalationsUsed
      });
      const finalSnap = await this.observe();
      this.emitEvent("desktop.state", {
        snapshot: finalSnap,
        sandboxState: this.adapter.getCustomState?.() ?? null,
        tasks: this.store.listTasks(),
        notes: this.store.listNotes()
      });
      this.emitEvent("overlay.state", { ...this.getOverlayState() });
    }

    return {
      taskId: task.id,
      results,
      usedInstant,
      usedMacro,
      macroId,
      modelsUsed,
      escalationsUsed
    };
  }

  /**
   * Replays a saved local macro by ID through the full Safety Gate & Confirm Review flow
   * with zero LLM latency.
   */
  async runMacro(macroId: string): Promise<MacroRunResult> {
    const macro = this.store.getMacro(macroId);
    if (!macro) {
      throw new Error(`Macro not found: ${macroId}`);
    }

    if (this.activeAbort) {
      this.activeAbort.abort(new Error("Superseded by macro execution"));
      this.activeAbort = null;
    }

    const tStart = performance.now();
    const abort = new AbortController();
    this.activeAbort = abort;
    this.launcherState = "working";

    const tObsStart = performance.now();
    const snapshot = await this.observe();
    const observationMs = Math.round((performance.now() - tObsStart) * 10) / 10;

    const task = this.store.createTask(`Macro: ${macro.name}`);
    this.store.appendHistory({
      runId: this.sessionId,
      role: "user",
      text: `[Macro] ${macro.name}`,
      taskId: task.id
    });
    this.emitEvent("task.activate", { task });
    this.emitEvent("computer.inspect.started", {
      taskId: task.id,
      frontmostApp: snapshot.frontmostWindow?.app ?? null,
      privacyBlocked: Boolean(snapshot.privacyBlocked),
      macroId: macro.id
    });

    const results: CommandResult[] = [];
    try {
      const executed = await this.executeMacroSequence(
        macro,
        task.id,
        observationMs,
        "instant",
        abort.signal
      );
      results.push(...executed);
      const cleanCommands = sanitizeMacroCommandsFromResults(results);
      if (cleanCommands.length > 0) {
        this.store.setTaskCommands(task.id, cleanCommands);
      }
      if (!abort.signal.aborted) {
        this.store.updateTaskState(task.id, "completed");
        this.emitEvent("task.finish", {
          taskId: task.id,
          commandCount: results.length,
          okCount: results.filter((r) => r.ok).length,
          usedMacro: true,
          macroId: macro.id
        });
      }
    } catch (err) {
      if (!abort.signal.aborted) {
        const msg = err instanceof Error ? err.message : String(err);
        this.store.updateTaskState(task.id, "aborted", msg);
        this.setLabel(`Error: ${msg}`);
      }
    } finally {
      if (this.activeAbort === abort) {
        this.activeAbort = null;
        this.launcherState = "visible";
      }
      this.emitEvent("computer.command.results", {
        taskId: task.id,
        results
      });
      this.emitEvent("telemetry.report", {
        summary: this.profiler.getSummary(),
        usedMacro: true,
        macroId: macro.id
      });
      const finalSnap = await this.observe();
      this.emitEvent("desktop.state", {
        snapshot: finalSnap,
        sandboxState: this.adapter.getCustomState?.() ?? null,
        tasks: this.store.listTasks(),
        notes: this.store.listNotes()
      });
      this.emitEvent("overlay.state", { ...this.getOverlayState() });
    }

    const updatedMacro = this.store.getMacro(macro.id) ?? macro;
    return {
      macro: updatedMacro,
      taskId: task.id,
      results,
      okCount: results.filter((r) => r.ok).length,
      totalDurationMs: Math.round((performance.now() - tStart) * 10) / 10
    };
  }

  /**
   * Converts a completed (or recorded) task's sanitized DSL sequence into a persistent macro.
   */
  saveTaskAsMacro(
    taskId: number,
    options?: {
      name?: string;
      triggers?: string[];
      description?: string;
    }
  ): OpenDiveMacro {
    const task = this.store.getTask(taskId);
    if (!task) {
      throw new Error(`Task #${taskId} not found`);
    }
    const rawCommands = this.store.getTaskCommands(taskId);
    const payload = buildMacroPayloadFromTask(task, rawCommands, options);
    if (payload.commands.length === 0) {
      throw new Error(`Task #${taskId} has no replayable DSL commands`);
    }
    const macro = this.store.saveMacro(payload);
    this.emitEvent("macros.updated", { macros: this.store.listMacros() });
    return macro;
  }

  private async executeMacroSequence(
    macro: OpenDiveMacro,
    taskId: number,
    observationMs: number,
    source: "text" | "voice" | "mcp" | "instant",
    signal: AbortSignal
  ): Promise<CommandResult[]> {
    const results: CommandResult[] = [];
    this.setLabel(`Running macro: ${macro.name}`);
    this.emitEvent("computer.commands", {
      batchId: ++this.commandBatchSeq,
      source: "instant",
      macroId: macro.id,
      macroName: macro.name,
      lines: macro.commands
    });
    const profilerSource = source === "mcp" ? "mcp" : "instant";
    for (let i = 0; i < macro.commands.length; i++) {
      if (signal.aborted) break;
      const res = await this.executeRawLine(
        macro.commands[i],
        i,
        observationMs,
        0.2,
        0,
        profilerSource,
        signal
      );
      results.push(res);
    }
    const updatedMacro = this.store.recordMacroRun(macro.id) ?? macro;
    this.store.appendHistory({
      runId: this.sessionId,
      role: "assistant",
      text: `Macro "${macro.name}" (${results.filter((r) => r.ok).length}/${results.length} ok)`,
      commands: macro.commands,
      taskId,
      model: `macro:${macro.id}`,
      escalated: false
    });
    this.emitEvent("macro.executed", {
      macroId: macro.id,
      name: macro.name,
      taskId,
      runCount: updatedMacro.runCount,
      lastRunAt: updatedMacro.lastRunAt,
      okCount: results.filter((r) => r.ok).length
    });
    this.emitEvent("macros.updated", { macros: this.store.listMacros() });
    return results;
  }

  private emitEscalationNotice(
    prompt: string,
    taskId: number,
    turn: number,
    fromModel: string,
    toModel: string,
    reasonEn: string,
    reasonZh: string,
    escalationCount: number
  ): void {
    const isZh = /[\u4e00-\u9fa5]/.test(prompt);
    const label = isZh
      ? `检测到卡顿，临时升级强模型破局 (${toModel} · ${reasonZh})`
      : `Stall detected, escalating to ${toModel} (${reasonEn})`;
    this.setLabel(label);
    this.emitEvent("model.escalated", {
      taskId,
      turn,
      fromModel,
      toModel,
      reason: isZh ? reasonZh : reasonEn,
      escalationCount,
      label
    });
  }

  private async runPlannerTurn(params: {
    providerSpec: string;
    escalated: boolean;
    turn: number;
    maxTurns: number;
    turnPrompt: string;
    turnSnapshot: DesktopSnapshot;
    turnObsMs: number;
    source: "text" | "voice" | "mcp";
    startLineIdx: number;
    signal: AbortSignal;
    showThinkingLabel: boolean;
  }): Promise<{
    providerSpec: string;
    escalated: boolean;
    streamedLines: string[];
    actionLines: string[];
    results: CommandResult[];
    validParsedCount: number;
    requestedContinue: boolean;
    reachedDone: boolean;
    nextLineIdx: number;
    error?: Error;
  }> {
    const turnSettings: OpenDiveSettings = { ...this.settings, provider: params.providerSpec };
    const provider = this.providerResolver(params.providerSpec, turnSettings);
    if (params.showThinkingLabel) {
      this.setLabel(
        params.turn === 1
          ? this.isEnglish()
            ? `Thinking (${provider.name} · ${this.settings.modelSpeed})...`
            : `正在思考 (${provider.name} · ${this.settings.modelSpeed})...`
          : this.isEnglish()
            ? `Turn ${params.turn}/${params.maxTurns} (${provider.name})...`
            : `第 ${params.turn}/${params.maxTurns} 轮 (${provider.name})...`
      );
    }

    const splitter = new StreamingLineSplitter();
    const tInferStart = performance.now();
    let firstLineLatencyMs: number | null = null;
    let requestedContinue = false;
    let reachedDone = false;
    let validParsedCount = 0;
    let lineIdx = params.startLineIdx;
    const streamedLines: string[] = [];
    const actionLines: string[] = [];
    const results: CommandResult[] = [];

    const runLine = async (rawLine: string, inferMs: number) => {
      streamedLines.push(rawLine);
      const parsedCheck = parseOpenDiveLine(rawLine);
      if (!parsedCheck.ignored && !parsedCheck.error && parsedCheck.command) {
        validParsedCount += 1;
        const kind = parsedCheck.command.kind;
        if (kind !== "continue" && kind !== "done" && kind !== "label" && kind !== "speak") {
          actionLines.push(rawLine.trim().replace(/\s+/g, " "));
        }
      }
      if (/^continue(\s+.*)?$/i.test(rawLine.trim())) requestedContinue = true;
      if (/^done(\s+.*)?$/i.test(rawLine.trim())) reachedDone = true;

      this.emitEvent("computer.commands", {
        batchId: ++this.commandBatchSeq,
        source: "model",
        model: params.providerSpec,
        escalated: params.escalated,
        turn: params.turn,
        lines: [rawLine]
      });
      const res = await this.executeRawLine(
        rawLine,
        lineIdx++,
        params.turnObsMs,
        1.4,
        inferMs,
        params.source === "mcp" ? "mcp" : "model",
        params.signal
      );
      results.push(res);
    };

    const processRawLines = async (rawLines: string[]): Promise<boolean> => {
      for (const rawLine of rawLines) {
        if (params.signal.aborted) return true;
        const normalizedLines = normalizeStreamedDslLine(rawLine);
        for (const line of normalizedLines) {
          if (params.signal.aborted) return true;
          const inferMs: number =
            firstLineLatencyMs === null
              ? Math.round((performance.now() - tInferStart) * 10) / 10
              : 0;
          if (firstLineLatencyMs === null) firstLineLatencyMs = inferMs;
          await runLine(line, inferMs);
          if (requestedContinue || reachedDone) {
            return true;
          }
        }
      }
      return false;
    };

    const turnAbort = new AbortController();
    const onParentAbort = () => turnAbort.abort(params.signal.reason);
    params.signal.addEventListener("abort", onParentAbort, { once: true });
    let turnTerminal = false;

    try {
      for await (const chunk of provider.streamPlan({
        prompt: params.turnPrompt,
        snapshot: params.turnSnapshot,
        settings: turnSettings,
        history: this.store.getHistoryPage(0, 12).entries,
        signal: turnAbort.signal
      })) {
        if (params.signal.aborted || turnTerminal) break;
        const lines = splitter.push(chunk);
        if (await processRawLines(lines)) {
          turnTerminal = true;
          break;
        }
      }

      if (!params.signal.aborted && !turnTerminal) {
        const rem = splitter.flush();
        if (rem.length > 0 && (await processRawLines(rem))) {
          turnTerminal = true;
        }
      }

      return {
        providerSpec: params.providerSpec,
        escalated: params.escalated,
        streamedLines,
        actionLines,
        results,
        validParsedCount,
        requestedContinue,
        reachedDone,
        nextLineIdx: lineIdx
      };
    } catch (err) {
      return {
        providerSpec: params.providerSpec,
        escalated: params.escalated,
        streamedLines,
        actionLines,
        results,
        validParsedCount,
        requestedContinue,
        reachedDone,
        nextLineIdx: lineIdx,
        error: err instanceof Error ? err : new Error(String(err))
      };
    } finally {
      params.signal.removeEventListener("abort", onParentAbort);
      if (!turnAbort.signal.aborted) {
        turnAbort.abort();
      }
    }
  }

  /**
   * Executes a raw batch of DSL lines directly (used by MCP server, CLI, or manual DSL console).
   */
  async executeDslBatch(
    lines: string[],
    source: "instant" | "model" | "mcp" = "mcp"
  ): Promise<CommandResult[]> {
    const abort = new AbortController();
    this.activeAbort = abort;
    this.launcherState = "working";
    const results: CommandResult[] = [];
    this.emitEvent("computer.commands", {
      batchId: ++this.commandBatchSeq,
      source,
      lines
    });
    try {
      for (let i = 0; i < lines.length; i++) {
        if (abort.signal.aborted) break;
        const res = await this.executeRawLine(lines[i], i, 1.0, 0.5, 0, source, abort.signal);
        results.push(res);
      }
    } finally {
      if (this.activeAbort === abort) {
        this.activeAbort = null;
        this.launcherState = "visible";
      }
      this.emitEvent("computer.command.results", { results });
      this.emitEvent("overlay.state", { ...this.getOverlayState() });
      this.emitEvent("desktop.state", {
        snapshot: await this.observe(),
        sandboxState: this.adapter.getCustomState?.() ?? null
      });
    }
    return results;
  }

  private async executeRawLine(
    rawLine: string,
    index: number,
    observationMs: number,
    transportMs: number,
    inferenceMs: number,
    source: "instant" | "model" | "mcp",
    signal: AbortSignal
  ): Promise<CommandResult> {
    const tStart = performance.now();
    const snapshot = await this.observe();
    const parsed = parseOpenDiveLine(rawLine, this.holdState, snapshot.dimensions);

    if (parsed.ignored) {
      return { index, raw: rawLine, ok: true, skipped: true, durationMs: 0 };
    }
    if (parsed.error || !parsed.command) {
      return {
        index,
        raw: rawLine,
        ok: false,
        reason: parsed.error ?? "Invalid OpenDive command.",
        durationMs: Math.round((performance.now() - tStart) * 10) / 10
      };
    }

    const somResolved = resolveSomCommand(parsed.command, snapshot);
    if (somResolved.error || !somResolved.command) {
      return {
        index,
        raw: rawLine,
        ok: false,
        reason: somResolved.error ?? "Failed to resolve SoM element reference.",
        durationMs: Math.round((performance.now() - tStart) * 10) / 10
      };
    }

    const cmd = somResolved.command;

    // Safety evaluation
    this.emitEvent("computer.safety.started", { command: cmd.raw, mode: this.settings.mode });
    const verdict = evaluateCommandSafety(cmd, this.settings.mode, this.settings, snapshot);
    this.emitEvent("computer.safety.finished", {
      command: cmd.raw,
      decision: verdict.decision,
      reason: verdict.reason
    });

    if (verdict.decision === "block") {
      this.setLabel(verdict.reason ?? "Action blocked by safety gate");
      return {
        index,
        raw: rawLine,
        ok: false,
        skipped: true,
        reason: verdict.reason,
        durationMs: Math.round((performance.now() - tStart) * 10) / 10
      };
    }

    if (verdict.decision === "dry_run") {
      // Visually animate cursor / highlight without sending OS input
      if (cmd.kind === "move" || (cmd.kind === "click" && cmd.x !== undefined && cmd.y !== undefined)) {
        const tx = cmd.kind === "move" ? (cmd.relativeX ? snapshot.cursor.x + cmd.x : cmd.x) : cmd.x!;
        const ty = cmd.kind === "move" ? (cmd.relativeY ? snapshot.cursor.y + cmd.y : cmd.y) : cmd.y!;
        this.annotations.push({
          id: `dry_${Date.now().toString(36)}_${index}`,
          x: tx,
          y: ty,
          text: `[Dry-run] ${cmd.raw}`,
          color: "#a855f7",
          size: 13,
          createdAt: Date.now(),
          canvasId: "desktop"
        });
        this.emitEvent("overlay.state", { ...this.getOverlayState() });
      }
      return {
        index,
        raw: rawLine,
        ok: true,
        skipped: true,
        reason: verdict.reason,
        durationMs: Math.round((performance.now() - tStart) * 10) / 10
      };
    }

    if (verdict.decision === "confirm") {
      const target = verdict.target ?? snapshot.cursor;
      const ms = verdict.confirmMs ?? 5000;
      const approved = await this.awaitConfirmation({
        id: `cfm_${crypto.randomBytes(4).toString("hex")}`,
        x: target.x,
        y: target.y,
        durationMs: ms,
        startedAt: Date.now(),
        reason: verdict.reason ?? "Confirm sensitive action",
        commandRaw: cmd.raw
      }, signal);

      if (!approved) {
        return {
          index,
          raw: rawLine,
          ok: false,
          skipped: true,
          reason: "Action cancelled during confirmation review",
          durationMs: Math.round((performance.now() - tStart) * 10) / 10
        };
      }
      // If the command itself was `confirm MILLISECONDS X,Y`, confirmation is now complete
      if (cmd.kind === "confirm") {
        return {
          index,
          raw: rawLine,
          ok: true,
          durationMs: Math.round((performance.now() - tStart) * 10) / 10
        };
      }
    }

    // Dispatch execution (catch OS/adapter errors cleanly so the planner receives real failure feedback)
    const tDispatchStart = performance.now();
    try {
      await this.dispatchCommand(cmd, snapshot, signal);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      this.setLabel(`Failed: ${reason}`);
      return {
        index,
        raw: rawLine,
        ok: false,
        reason,
        durationMs: Math.round((performance.now() - tStart) * 10) / 10
      };
    }
    const dispatchMs = Math.round((performance.now() - tDispatchStart) * 10) / 10;

    applyHoldTransition(this.holdState, cmd);
    const activeTask = this.store.getActiveTask();
    if (activeTask) {
      this.store.incrementTaskCommands(activeTask.id);
    }

    const tFeedbackStart = performance.now();
    const afterSnap = await this.observe();
    const feedbackMs = Math.round((performance.now() - tFeedbackStart) * 10) / 10;

    this.emitEvent("desktop.state", {
      snapshot: afterSnap,
      sandboxState: this.adapter.getCustomState?.() ?? null
    });
    this.emitEvent("overlay.state", { ...this.getOverlayState() });

    const sample = this.profiler.createSample({
      commandId: `cmd_${index}_${Date.now().toString(36)}`,
      commandRaw: cmd.raw,
      observationMs,
      transportMs,
      inferenceMs,
      dispatchMs,
      appResponseMs: Math.max(1.2, Math.round(dispatchMs * 0.35 * 10) / 10),
      feedbackMs,
      mode: this.settings.mode,
      source
    });

    return {
      index,
      raw: rawLine,
      ok: true,
      durationMs: sample.totalMs
    };
  }

  private awaitConfirmation(prompt: ConfirmPrompt, signal: AbortSignal): Promise<boolean> {
    this.pendingConfirm = prompt;
    this.setLabel(
      this.isEnglish() ? `Review required: ${prompt.reason}` : `安全确认：${prompt.reason}`
    );
    this.emitEvent("overlay.state", { ...this.getOverlayState() });

    return new Promise<boolean>((resolve) => {
      this.pendingConfirmResolver = resolve;

      const onAbort = () => this.resolveConfirm(false, "aborted");
      signal.addEventListener("abort", onAbort, { once: true });

      this.pendingConfirmTimer = setTimeout(() => {
        signal.removeEventListener("abort", onAbort);
        // Auto-cancel on timeout for safety (fail-closed)
        this.resolveConfirm(false, "timeout");
      }, prompt.durationMs);
    });
  }

  private getCursorPacingMs(distancePx: number, explicitSpeed?: number): number {
    const presetSpeed: Record<OpenDiveSettings["cursorSpeed"], number> = {
      Slow: 900,
      Default: 1800,
      Fast: 3400,
      Instant: 25000
    };
    const speedMultiplier =
      this.settings.modelSpeed === "Fastest" ? 1.45 : this.settings.modelSpeed === "Fast" ? 1.15 : 1.0;
    const ptsPerSec = explicitSpeed ?? presetSpeed[this.settings.cursorSpeed] * speedMultiplier;
    const ms = Math.round((distancePx / Math.max(1, ptsPerSec)) * 1000);
    return Math.min(420, Math.max(12, ms));
  }

  private async sleepInterruptible(ms: number, signal: AbortSignal): Promise<void> {
    if (ms <= 0 || signal.aborted) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      signal.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true }
      );
    });
  }

  private async dispatchCommand(
    cmd: OpenDiveCommand,
    snapshot: DesktopSnapshot,
    signal: AbortSignal
  ): Promise<void> {
    switch (cmd.kind) {
      case "move": {
        const tx = cmd.relativeX ? snapshot.cursor.x + cmd.x : cmd.x;
        const ty = cmd.relativeY ? snapshot.cursor.y + cmd.y : cmd.y;
        const dist = Math.hypot(tx - snapshot.cursor.x, ty - snapshot.cursor.y);
        this.inputGuard.recordSyntheticMove(tx, ty);
        await this.adapter.move(tx, ty);
        await this.sleepInterruptible(this.getCursorPacingMs(dist, cmd.speed), signal);
        break;
      }
      case "click": {
        const tx = cmd.x ?? snapshot.cursor.x;
        const ty = cmd.y ?? snapshot.cursor.y;
        this.inputGuard.recordSyntheticMove(tx, ty);
        await this.adapter.click(tx, ty, cmd.button, cmd.count);
        await this.sleepInterruptible(this.settings.clickQuietPeriodMs, signal);
        break;
      }
      case "down": {
        const tx = cmd.x ?? snapshot.cursor.x;
        const ty = cmd.y ?? snapshot.cursor.y;
        this.inputGuard.recordSyntheticMove(tx, ty);
        await this.adapter.mouseDown(tx, ty, cmd.button);
        break;
      }
      case "up": {
        const tx = cmd.x ?? snapshot.cursor.x;
        const ty = cmd.y ?? snapshot.cursor.y;
        this.inputGuard.recordSyntheticMove(tx, ty);
        await this.adapter.mouseUp(tx, ty, cmd.button);
        break;
      }
      case "drag": {
        this.inputGuard.recordSyntheticMove(cmd.to.x, cmd.to.y);
        await this.adapter.drag(cmd.from, cmd.to);
        await this.sleepInterruptible(80, signal);
        break;
      }
      case "scroll": {
        await this.adapter.scroll(cmd.dy, cmd.dx);
        break;
      }
      case "text": {
        await this.adapter.typeText(cmd.content, this.settings.textEventDelayMs);
        break;
      }
      case "press": {
        await this.adapter.pressKey(cmd.chord);
        break;
      }
      case "keydown": {
        await this.adapter.keyDown(cmd.key);
        break;
      }
      case "keyup": {
        await this.adapter.keyUp(cmd.key);
        break;
      }
      case "release": {
        await this.adapter.releaseAll();
        break;
      }
      case "sleep": {
        await this.sleepInterruptible(Math.min(cmd.ms, 5000), signal);
        break;
      }
      case "wait": {
        const elapsedSec = (Date.now() - this.sessionStartMs) / 1000;
        const waitMs = Math.max(0, Math.min(3000, (cmd.timestampSec - elapsedSec) * 1000));
        await this.sleepInterruptible(waitMs, signal);
        break;
      }
      case "confirm_cancel": {
        this.resolveConfirm(false, "model_cancel");
        break;
      }
      case "pen": {
        this.strokes.push({
          id: cmd.drawingId ?? `ink_${Date.now().toString(36)}`,
          tool: "pen",
          color: cmd.color ?? this.settings.overlayColor,
          width: cmd.width ?? 4,
          points: cmd.points,
          speed: cmd.speed ?? 4,
          createdAt: Date.now(),
          canvasId: "desktop"
        });
        break;
      }
      case "bg_move": {
        if (this.holdState.bgMarkerDown && this.holdState.bgMarkerPos) {
          const last = this.strokes[this.strokes.length - 1];
          if (last && last.tool === "highlighter") {
            last.points.push({ x: cmd.x, y: cmd.y });
          }
        }
        break;
      }
      case "bg_down": {
        const startPt = this.holdState.bgMarkerPos ?? snapshot.cursor;
        this.strokes.push({
          id: `bg_${Date.now().toString(36)}_${this.strokes.length}`,
          tool: "highlighter",
          color: cmd.color ?? this.bgHighlightColor,
          width: cmd.width ?? 22,
          points: [{ ...startPt }],
          speed: 4,
          createdAt: Date.now(),
          canvasId: "desktop"
        });
        break;
      }
      case "bg_up": {
        break;
      }
      case "bg_toggle": {
        this.bgHighlightEnabled = cmd.on;
        if (cmd.color) this.bgHighlightColor = cmd.color;
        break;
      }
      case "text_annotation": {
        this.annotations.push({
          id: cmd.id,
          x: cmd.x,
          y: cmd.y,
          text: cmd.text,
          color: cmd.color ?? this.settings.overlayColor,
          size: cmd.size ?? 15,
          createdAt: Date.now(),
          canvasId: "desktop"
        });
        break;
      }
      case "erase": {
        if (cmd.target === "all") {
          this.clearAnnotations("model");
        } else {
          this.dismissAnnotation(cmd.target);
        }
        break;
      }
      case "selection": {
        if (cmd.op === "copy") await this.adapter.pressKey("cmd+c");
        else if (cmd.op === "cut") await this.adapter.pressKey("cmd+x");
        else if (cmd.op === "paste") {
          if (cmd.x !== undefined && cmd.y !== undefined) {
            await this.adapter.click(cmd.x, cmd.y, "left", 1);
          }
          await this.adapter.pressKey("cmd+v");
        }
        break;
      }
      case "label": {
        this.setLabel(cmd.text);
        break;
      }
      case "speak": {
        this.setLabel(cmd.text);
        this.emitEvent("tool.result.submit", { kind: "speech_reply", text: cmd.text });
        break;
      }
      case "open_app": {
        await this.adapter.openApp(cmd.app);
        break;
      }
      case "note_write": {
        this.store.writeNote(cmd.path, cmd.content);
        break;
      }
      case "continue": {
        if (cmd.reason) this.setLabel(cmd.reason);
        break;
      }
      case "done": {
        if (cmd.summary) this.setLabel(cmd.summary);
        break;
      }
      case "confirm": {
        break;
      }
    }
  }
}

function computeSnapshotFingerprint(snap: DesktopSnapshot): string {
  const hash = crypto.createHash("sha1");
  if (snap.frameDataUrl) {
    hash.update(snap.frameDataUrl);
  }
  const win = snap.frontmostWindow;
  hash.update(
    win ? `|win:${win.id}:${win.app}:${win.title}:${win.x},${win.y},${win.width},${win.height}` : "|win:none"
  );
  if (snap.privacyBlocked) {
    hash.update(`|priv:${snap.privacyBlocked.app}:${snap.privacyBlocked.reason}`);
  }
  const els = snap.elements
    .slice(0, 40)
    .map((e) => `${e.id}:${e.role}:${e.label}:${e.value ?? ""}:${e.x},${e.y},${e.width},${e.height}`)
    .join(";");
  hash.update(`|els:${snap.elements.length}:${els}`);
  return hash.digest("hex");
}

function computeActionSignature(actionLines: string[]): string {
  if (actionLines.length === 0) return "__noop__";
  return actionLines.join(" | ");
}
