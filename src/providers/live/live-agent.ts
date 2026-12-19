// Full-Duplex Live Companion Agent (3 Concurrent Non-Blocking Async Streams)
// Channel 1: Change-gated video frame sampling (frameHash skip + 3s idle keepalive + Privacy Shield/App Guardrail drop)
// Channel 2: Audio chunk forwarding & instant barge-in interrupt
// Channel 3: Live event reception & non-blocking background planner delegation (delegate_desktop_task)
//
// Strictly OFF by default: microphone, video loop, and WebSocket remain idle until explicit start().

import {
  evaluateAppGuardrail,
  type AppGuardrailsConfig
} from "../../core/app-guardrails.js";
import { randomUUID } from "node:crypto";
import { normalizeDisplayTarget } from "../../core/ask-screen.js";
import { checkPrivacyShield } from "../../core/safety.js";
import type { DesktopSnapshot, DisplayTargetMode } from "../../core/types.js";
import { GeminiLiveAdapter } from "./gemini-live.js";
import { OpenAILiveAdapter } from "./openai-live.js";
import { QwenOmniLiveAdapter } from "./qwen-omni-live.js";
import {
  computeLiveFrameHash,
  sanitizeLiveErrorMessage,
  type LiveAudioChunkInput,
  type LiveConnectConfig,
  type LiveConnectionState,
  type LiveEvent,
  type LiveProviderKind,
  type LiveSessionStatus,
  type LiveTransportAdapter,
  type LiveVideoFrameInput,
  type LiveWebSocketFactory
} from "./types.js";

export const DEFAULT_VIDEO_POLL_INTERVAL_MS = 1000;
export const DEFAULT_KEEPALIVE_INTERVAL_MS = 3000;

export interface LiveDelegationContext {
  callId: string;
  signal: AbortSignal;
  display?: DisplayTargetMode;
}

export type LiveDelegateTaskFn = (
  instruction: string,
  context: LiveDelegationContext
) => Promise<string | Record<string, unknown>> | string | Record<string, unknown>;

export type LiveInspectScreenHdFn = (
  question: string,
  context: LiveDelegationContext
) => Promise<string | Record<string, unknown>> | string | Record<string, unknown>;

export type LiveCaptureFrameFn = () =>
  | Promise<LiveVideoFrameInput | DesktopSnapshot | null>
  | LiveVideoFrameInput
  | DesktopSnapshot
  | null;

export class LiveStartError extends Error {
  readonly status: LiveSessionStatus;

  constructor(message: string, status: LiveSessionStatus) {
    super(message);
    this.name = "LiveStartError";
    this.status = status;
  }
}

export interface LiveCompanionAgentOptions {
  /** Optional frame capture callback polled in Channel 1 */
  captureFrame?: LiveCaptureFrameFn;
  /** Optional background desktop planner callback invoked non-blockingly on delegate_desktop_task */
  onDelegateTask?: LiveDelegateTaskFn;
  /** Optional high-resolution screen inspection callback invoked on inspect_screen_hd */
  onInspectScreenHd?: LiveInspectScreenHdFn;
  /** Returns true when Incognito mode is active */
  isIncognitoEnabled?: () => boolean;
  /** Video polling interval in ms (default 1000) */
  videoIntervalMs?: number;
  /** Idle keepalive interval in ms when frameHash is unchanged (default 3000) */
  keepaliveIntervalMs?: number;
  /** Enable Privacy Shield filtering (default true; supports dynamic getter) */
  privacyShieldEnabled?: boolean | (() => boolean);
  /** Optional app guardrails (blockedApps strictly prevent sending frames) */
  appGuardrails?: AppGuardrailsConfig | null;
  /** Optional dynamic getter for app guardrails */
  getAppGuardrails?: () => AppGuardrailsConfig | null | undefined;
  /** Optional default WebSocket factory for testing */
  wsFactory?: LiveWebSocketFactory;
  /** Optional event hook */
  onEvent?: (event: LiveEvent) => void;
  /** Optional time provider for deterministic tests */
  now?: () => number;
}

export interface LiveAgentStartOptions {
  provider: LiveProviderKind;
  apiKey?: string;
  model?: string;
  baseUrl?: string;
  language?: string;
  systemInstruction?: string;
  voiceName?: string;
  maxVideoFps?: number;
  micEnabled?: boolean;
  wsFactory?: LiveWebSocketFactory;
  /** Optional pre-built transport adapter (primarily for dependency injection & testing) */
  adapter?: LiveTransportAdapter;
}

export function createLiveAdapter(
  provider: LiveProviderKind,
  config: Partial<LiveConnectConfig> = {}
): LiveTransportAdapter {
  switch (provider) {
    case "gemini-live":
      return new GeminiLiveAdapter(config);
    case "qwen-omni-realtime":
      return new QwenOmniLiveAdapter(config);
    case "openai-realtime":
      return new OpenAILiveAdapter(config);
    default: {
      const exhaustive: never = provider;
      throw new Error(`Unsupported live provider: ${String(exhaustive)}`);
    }
  }
}

function isDesktopSnapshotLike(
  input: LiveVideoFrameInput | DesktopSnapshot
): input is DesktopSnapshot {
  return (
    "frameSeq" in input ||
    "frontmostWindow" in input ||
    "frameDataUrl" in input ||
    "thumbnailDataUrl" in input
  );
}

export function normalizeVideoFrameInput(
  input: LiveVideoFrameInput | DesktopSnapshot | null | undefined
): LiveVideoFrameInput | null {
  if (!input) return null;

  if (isDesktopSnapshotLike(input)) {
    const win = input.frontmostWindow;
    const data = input.frameDataUrl ?? input.thumbnailDataUrl ?? "";
    const fallbackData =
      input.frameDataUrl &&
      input.thumbnailDataUrl &&
      input.thumbnailDataUrl !== input.frameDataUrl
        ? input.thumbnailDataUrl
        : undefined;
    if (!input.privacyBlocked && !data.trim()) {
      return null;
    }
    return {
      data,
      ...(fallbackData ? { fallbackData } : {}),
      mimeType: "image/jpeg",
      frameHash: input.frameHash,
      privacyBlocked: Boolean(input.privacyBlocked),
      privacyReason: input.privacyBlocked?.reason,
      appName: win?.app ?? input.privacyBlocked?.app,
      bundleId: win?.bundleId ?? input.privacyBlocked?.bundleId,
      windowTitle: win?.title,
      isPrivateOrIncognito: win?.isPrivateOrIncognito,
      hasSecureInput: win?.hasSecureInput,
      timestamp: input.timestamp
    };
  }

  if (!input.privacyBlocked && (!input.data || !input.data.trim())) {
    return null;
  }
  return input;
}

export class LiveCompanionAgent {
  private readonly options: LiveCompanionAgentOptions;
  private readonly listeners = new Set<(event: LiveEvent) => void>();
  private readonly delegationControllers = new Set<AbortController>();

  private adapter: LiveTransportAdapter | null = null;
  private unsubscribeAdapter: (() => void) | null = null;
  private videoTimer: ReturnType<typeof setTimeout> | null = null;
  private videoLoopActive = false;
  private videoTickInFlightEpoch: number | null = null;
  private audioQueue: Promise<void> = Promise.resolve();
  private epoch = 0;
  private startAttempt = 0;
  private pendingConnectAbort: { attempt: number; reject: (err: Error) => void } | null =
    null;
  private startOperation: { status?: LiveSessionStatus } | null = null;
  private readonly serverStartedAt = Date.now();
  private readonly serverInstanceId = randomUUID();
  private statusRevision = 0;

  // Strictly OFF by default (zero implicit mic invariant)
  private active = false;
  private micEnabled = false;
  private state: LiveConnectionState = "idle";
  private provider: LiveProviderKind | null = null;
  private model: string | null = null;
  private language = "zh-CN";
  private connectedAt?: number;
  private lastEventAt?: number;
  private framesSent = 0;
  private framesSkipped = 0;
  private framesBlockedByPrivacy = 0;
  private audioChunksSent = 0;
  private bargeInCount = 0;
  private pendingDelegations = 0;
  private completedDelegations = 0;
  private lastTranscript?: string;
  private lastAssistantText?: string;
  private lastError?: string;
  private lastErrorCode?: string;
  private lastErrorProvider?: LiveProviderKind;
  private lastErrorModel?: string;
  private lastErrorAttempt?: number;
  private lastErrorRecoverable?: boolean;
  private lastErrorAt?: number;

  private lastSentFrameHash: string | null = null;
  private lastFrameSentAt = -Infinity;
  private activeSecrets: string[] = [];

  constructor(options: LiveCompanionAgentOptions = {}) {
    this.options = options;
    if (options.onEvent) {
      this.listeners.add(options.onEvent);
    }
  }

  private now(): number {
    return this.options.now ? this.options.now() : Date.now();
  }

  onEvent(listener: (event: LiveEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(event: LiveEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Isolate subscriber errors
      }
    }
  }

  getStatus(): LiveSessionStatus {
    return {
      serverInstanceId: this.serverInstanceId,
      serverStartedAt: this.serverStartedAt,
      sessionGeneration: this.startAttempt,
      // Order snapshots at creation, so a delayed HTTP response cannot undo newer WS state.
      statusRevision: ++this.statusRevision,
      active: this.active,
      state: this.state,
      provider: this.provider,
      model: this.model,
      language: this.language,
      micEnabled: this.micEnabled,
      ...(this.connectedAt !== undefined ? { connectedAt: this.connectedAt } : {}),
      ...(this.lastEventAt !== undefined ? { lastEventAt: this.lastEventAt } : {}),
      framesSent: this.framesSent,
      framesSkipped: this.framesSkipped,
      framesBlockedByPrivacy: this.framesBlockedByPrivacy,
      audioChunksSent: this.audioChunksSent,
      bargeInCount: this.bargeInCount,
      pendingDelegations: this.pendingDelegations,
      completedDelegations: this.completedDelegations,
      ...(this.lastTranscript !== undefined ? { lastTranscript: this.lastTranscript } : {}),
      ...(this.lastAssistantText !== undefined
        ? { lastAssistantText: this.lastAssistantText }
        : {}),
      ...(this.lastError !== undefined ? { lastError: this.lastError } : {}),
      ...(this.lastErrorCode !== undefined ? { lastErrorCode: this.lastErrorCode } : {}),
      ...(this.lastErrorProvider !== undefined
        ? { lastErrorProvider: this.lastErrorProvider }
        : {}),
      ...(this.lastErrorModel !== undefined ? { lastErrorModel: this.lastErrorModel } : {}),
      ...(this.lastErrorAttempt !== undefined
        ? { lastErrorAttempt: this.lastErrorAttempt }
        : {}),
      ...(this.lastErrorRecoverable !== undefined
        ? { lastErrorRecoverable: this.lastErrorRecoverable }
        : {}),
      ...(this.lastErrorAt !== undefined ? { lastErrorAt: this.lastErrorAt } : {})
    };
  }

  private clearError(): void {
    this.lastError = undefined;
    this.lastErrorCode = undefined;
    this.lastErrorProvider = undefined;
    this.lastErrorModel = undefined;
    this.lastErrorAttempt = undefined;
    this.lastErrorRecoverable = undefined;
    this.lastErrorAt = undefined;
  }

  private hasTerminalError(): boolean {
    return this.lastError !== undefined && this.lastErrorRecoverable === false;
  }

  private recordError(params: {
    message: string;
    code?: string;
    recoverable: boolean;
    timestamp?: number;
    provider?: LiveProviderKind | null;
    model?: string | null;
    attempt?: number;
  }): void {
    const cleanMessage = sanitizeLiveErrorMessage(params.message, this.activeSecrets);
    this.lastError = cleanMessage || "Live companion error";
    this.lastErrorCode = params.code
      ? sanitizeLiveErrorMessage(params.code, this.activeSecrets, 80)
      : undefined;
    this.lastErrorProvider = params.provider ?? this.provider ?? undefined;
    this.lastErrorModel = params.model ?? this.model ?? undefined;
    this.lastErrorAttempt = params.attempt ?? this.startAttempt;
    this.lastErrorRecoverable = params.recoverable;
    this.lastErrorAt = params.timestamp ?? this.now();
  }

  async start(startOpts: LiveAgentStartOptions): Promise<LiveSessionStatus> {
    if (this.active || this.adapter) {
      // stop revokes ownership synchronously; a slow transport close must not
      // let this start resume after a newer start/stop operation.
      void this.stop("restarting");
    }

    const operation: { status?: LiveSessionStatus } = {};
    this.startOperation = operation;
    const operationStatus = () => operation.status ?? this.getStatus();
    this.epoch += 1;
    const myEpoch = this.epoch;
    this.startAttempt += 1;
    const myAttempt = this.startAttempt;
    this.active = true;
    this.micEnabled = startOpts.micEnabled === true;
    this.state = "connecting";
    this.provider = startOpts.provider;
    this.language = startOpts.language?.trim() || "zh-CN";
    this.connectedAt = undefined;
    this.lastEventAt = undefined;
    this.framesSent = 0;
    this.framesSkipped = 0;
    this.framesBlockedByPrivacy = 0;
    this.audioChunksSent = 0;
    this.bargeInCount = 0;
    this.pendingDelegations = 0;
    this.completedDelegations = 0;
    this.lastTranscript = undefined;
    this.lastAssistantText = undefined;
    this.clearError();
    this.audioQueue = Promise.resolve();
    this.videoTickInFlightEpoch = null;
    this.lastSentFrameHash = null;
    this.lastFrameSentAt = -Infinity;
    this.activeSecrets = startOpts.apiKey ? [startOpts.apiKey] : [];

    const connectConfig: Partial<LiveConnectConfig> = {
      ...(startOpts.apiKey !== undefined ? { apiKey: startOpts.apiKey } : {}),
      ...(startOpts.model !== undefined ? { model: startOpts.model } : {}),
      ...(startOpts.baseUrl !== undefined ? { baseUrl: startOpts.baseUrl } : {}),
      language: this.language,
      ...(startOpts.systemInstruction !== undefined
        ? { systemInstruction: startOpts.systemInstruction }
        : {}),
      ...(startOpts.voiceName !== undefined ? { voiceName: startOpts.voiceName } : {}),
      ...(startOpts.maxVideoFps !== undefined
        ? { maxVideoFps: startOpts.maxVideoFps }
        : {}),
      ...(startOpts.wsFactory ?? this.options.wsFactory
        ? { wsFactory: startOpts.wsFactory ?? this.options.wsFactory }
        : {})
    };

    let adapter: LiveTransportAdapter | null = null;
    try {
      adapter = startOpts.adapter ?? createLiveAdapter(startOpts.provider, connectConfig);
      this.adapter = adapter;
      this.model = adapter.model;

      // Channel 3: Attach event listener BEFORE connect
      this.unsubscribeAdapter = adapter.onEvent((event) => {
        if (myEpoch !== this.epoch) return;
        this.handleAdapterEvent(event, myEpoch);
      });

      let rejectConnect!: (err: Error) => void;
      const connectAborted = new Promise<never>((_resolve, reject) => {
        rejectConnect = reject;
      });
      this.pendingConnectAbort = { attempt: myAttempt, reject: rejectConnect };
      try {
        await Promise.race([adapter.connect(connectConfig), connectAborted]);
      } finally {
        if (this.pendingConnectAbort?.attempt === myAttempt) {
          this.pendingConnectAbort = null;
        }
      }
      if (myEpoch !== this.epoch || !this.active) {
        const status = operationStatus();
        if (status.lastError && status.lastErrorRecoverable === false) {
          throw new LiveStartError(status.lastError, status);
        }
        return status;
      }
      if (this.hasTerminalError()) {
        throw new LiveStartError(
          this.lastError ?? "Live connection failed",
          operationStatus()
        );
      }
      this.state = "connected";
      this.model = adapter.model;
      this.connectedAt = this.connectedAt ?? this.now();

      // Channel 1: Start background change-gated video sampling loop if captureFrame is provided
      if (this.options.captureFrame) {
        this.startVideoLoop(myEpoch);
      }
      return this.getStatus();
    } catch (err) {
      if (myEpoch !== this.epoch) {
        const status = operationStatus();
        if (status.lastError && status.lastErrorRecoverable === false) {
          throw new LiveStartError(status.lastError, status);
        }
        return status;
      }
      const fallbackMessage = err instanceof Error ? err.message : String(err);
      if (!this.hasTerminalError()) {
        this.recordError({
          message: fallbackMessage,
          recoverable: false,
          provider: startOpts.provider,
          model: adapter?.model ?? this.model,
          attempt: myAttempt
        });
      }
      const message = this.lastError ?? "Live connection failed";
      this.endSession("error", "connect_failed");
      throw new LiveStartError(message, operationStatus());
    }
  }

  async stop(reason = "stopped_by_user"): Promise<LiveSessionStatus> {
    this.epoch += 1;
    this.abortPendingConnect("Live connection stopped");
    this.active = false;
    this.micEnabled = false;
    this.state = "idle";
    this.stopVideoLoop();
    this.videoTickInFlightEpoch = null;
    this.audioQueue = Promise.resolve();

    for (const ac of this.delegationControllers) {
      ac.abort();
    }
    this.delegationControllers.clear();
    this.pendingDelegations = 0;
    this.clearError();

    const adapter = this.adapter;
    this.cleanupSessionResources();
    const stopStatus = this.getStatus();
    if (this.startOperation) this.startOperation.status = stopStatus;
    if (adapter) {
      try {
        await adapter.close(reason);
      } catch {
        // Ignore close errors
      }
    }

    return stopStatus;
  }

  /**
   * Channel 1 (Push or Poll): Evaluates Privacy Shield / App Guardrails and change-gating
   * before forwarding video frames to the active transport adapter.
   */
  async pushVideoFrame(
    rawFrame: LiveVideoFrameInput | DesktopSnapshot | null | undefined
  ): Promise<boolean> {
    const myEpoch = this.epoch;
    const adapter = this.adapter;
    if (!this.active || !adapter || !adapter.isConnected()) {
      return false;
    }

    const frame = normalizeVideoFrameInput(rawFrame);
    if (!frame) return false;

    if (this.isFramePrivacyBlocked(frame)) {
      if (myEpoch === this.epoch) {
        this.framesBlockedByPrivacy += 1;
      }
      return false;
    }

    const now = frame.timestamp ?? this.now();
    const frameHash = frame.frameHash || computeLiveFrameHash(frame.data);
    const keepaliveIntervalMs =
      this.options.keepaliveIntervalMs ?? DEFAULT_KEEPALIVE_INTERVAL_MS;
    const isUnchanged = this.lastSentFrameHash === frameHash;
    const keepaliveDue =
      this.lastFrameSentAt === -Infinity ||
      now - this.lastFrameSentAt >= keepaliveIntervalMs;

    if (isUnchanged && !keepaliveDue) {
      this.framesSkipped += 1;
      return false;
    }

    const result = await adapter.sendVideoFrame({
      ...frame,
      frameHash,
      keepalive: isUnchanged && keepaliveDue,
      timestamp: now
    });

    if (myEpoch !== this.epoch || this.adapter !== adapter || !this.active) {
      return false;
    }

    if (result === false) {
      this.framesSkipped += 1;
      return false;
    }

    this.lastSentFrameHash = frameHash;
    this.lastFrameSentAt = now;
    this.framesSent += 1;
    return true;
  }

  setMicEnabled(enabled: boolean): LiveSessionStatus {
    this.micEnabled = this.active ? Boolean(enabled) : false;
    return this.getStatus();
  }

  /**
   * Channel 2: Non-blocking audio chunk forwarding (strictly gated by active && micEnabled).
   */
  pushAudioChunk(
    chunk: LiveAudioChunkInput | string,
    sampleRateHz?: number
  ): boolean {
    if (
      !this.active ||
      !this.micEnabled ||
      !this.adapter ||
      !this.adapter.isConnected()
    ) {
      return false;
    }

    const currentEpoch = this.epoch;
    const adapter = this.adapter;
    this.audioQueue = this.audioQueue
      .then(async () => {
        if (
          currentEpoch !== this.epoch ||
          !this.active ||
          !this.micEnabled ||
          this.adapter !== adapter
        ) {
          return;
        }
        await adapter.sendAudioChunk(chunk, sampleRateHz);
        if (currentEpoch !== this.epoch || this.adapter !== adapter) {
          return;
        }
        this.audioChunksSent += 1;
      })
      .catch((err) => {
        if (currentEpoch !== this.epoch || this.adapter !== adapter) {
          return;
        }
        if (this.hasTerminalError()) {
          return;
        }
        const cleanMsg = sanitizeLiveErrorMessage(
          err instanceof Error ? err.message : String(err),
          this.activeSecrets
        );
        this.recordError({
          message: cleanMsg,
          recoverable: true,
          timestamp: this.now()
        });
      });
    return true;
  }

  /**
   * Channel 2: Instant barge-in interrupt without waiting for video capture or planner tasks.
   */
  async bargeIn(): Promise<void> {
    const myEpoch = this.epoch;
    const adapter = this.adapter;
    if (!this.active || !adapter) {
      throw new Error("Live companion session is not active");
    }
    await adapter.bargeIn();
    if (myEpoch === this.epoch && this.adapter === adapter) {
      this.bargeInCount += 1;
    }
  }

  async sendText(text: string): Promise<void> {
    const adapter = this.adapter;
    if (!this.active || !adapter || !adapter.isConnected()) {
      throw new Error("Live companion session is not connected");
    }
    const trimmed = text.trim();
    if (!trimmed) {
      throw new Error("Text message cannot be empty");
    }
    await adapter.sendText(trimmed);
  }

  private isFramePrivacyBlocked(frame: LiveVideoFrameInput): boolean {
    if (frame.privacyBlocked) {
      return true;
    }

    const privacyShieldEnabled =
      typeof this.options.privacyShieldEnabled === "function"
        ? this.options.privacyShieldEnabled() !== false
        : this.options.privacyShieldEnabled !== false;
    const hasWindowMeta = Boolean(
      frame.appName ||
        frame.bundleId ||
        frame.windowTitle ||
        frame.hasSecureInput ||
        frame.isPrivateOrIncognito
    );

    if (privacyShieldEnabled && hasWindowMeta) {
      const shield = checkPrivacyShield(
        {
          id: "live-frontmost",
          app: frame.appName ?? "",
          bundleId: frame.bundleId,
          title: frame.windowTitle ?? "",
          x: 0,
          y: 0,
          width: frame.width ?? 0,
          height: frame.height ?? 0,
          focused: true,
          isPrivateOrIncognito: frame.isPrivateOrIncognito,
          hasSecureInput: frame.hasSecureInput
        },
        true
      );
      if (shield.blocked) {
        return true;
      }
    }

    const guardrails =
      this.options.getAppGuardrails?.() ?? this.options.appGuardrails ?? null;
    if (guardrails && hasWindowMeta) {
      const decision = evaluateAppGuardrail(
        {
          appName: frame.appName,
          bundleId: frame.bundleId,
          windowTitle: frame.windowTitle
        },
        guardrails
      );
      if (decision === "block") {
        return true;
      }
    }

    return false;
  }

  private startVideoLoop(myEpoch: number): void {
    this.stopVideoLoop();
    this.videoLoopActive = true;
    const intervalMs =
      this.options.videoIntervalMs ?? DEFAULT_VIDEO_POLL_INTERVAL_MS;

    const tick = async () => {
      if (!this.videoLoopActive || myEpoch !== this.epoch || !this.active) {
        return;
      }
      if (this.videoTickInFlightEpoch !== myEpoch && this.options.captureFrame) {
        this.videoTickInFlightEpoch = myEpoch;
        try {
          const captured = await this.options.captureFrame();
          if (myEpoch === this.epoch && this.active && captured) {
            await this.pushVideoFrame(captured);
          }
        } catch {
          // Keep video loop resilient without interrupting audio/events
        } finally {
          if (this.videoTickInFlightEpoch === myEpoch) {
            this.videoTickInFlightEpoch = null;
          }
        }
      }
      if (this.videoLoopActive && myEpoch === this.epoch && this.active) {
        this.videoTimer = setTimeout(() => {
          void tick();
        }, intervalMs);
      }
    };

    this.videoTimer = setTimeout(() => {
      void tick();
    }, 0);
  }

  private stopVideoLoop(): void {
    this.videoLoopActive = false;
    if (this.videoTimer) {
      clearTimeout(this.videoTimer);
      this.videoTimer = null;
    }
  }

  private handleAdapterEvent(event: LiveEvent, myEpoch: number): void {
    if (myEpoch !== this.epoch) return;
    this.lastEventAt = event.timestamp;

    switch (event.type) {
      case "connected":
        this.state = "connected";
        this.connectedAt = event.timestamp;
        if (this.lastErrorRecoverable === true) {
          this.clearError();
        }
        break;
      case "transcript":
        this.lastTranscript = event.text;
        break;
      case "assistant_text":
        this.lastAssistantText = event.text;
        if (this.lastErrorRecoverable === true) {
          this.clearError();
        }
        break;
      case "audio_out":
        if (this.lastErrorRecoverable === true) {
          this.clearError();
        }
        break;
      case "error": {
        const cleanMsg = sanitizeLiveErrorMessage(event.message, this.activeSecrets);
        const cleanCode = event.code
          ? sanitizeLiveErrorMessage(event.code, this.activeSecrets, 80)
          : undefined;
        const incomingRecoverable = event.recoverable === true;
        if (this.hasTerminalError()) {
          return;
        }
        const recoverable = incomingRecoverable;
        this.recordError({
          message: cleanMsg,
          ...(cleanCode ? { code: cleanCode } : {}),
          recoverable,
          timestamp: event.timestamp
        });
        if (!recoverable) {
          this.endSession("error", "terminal_error");
        }
        this.emit({
          ...event,
          message: this.lastError ?? cleanMsg,
          ...(cleanCode ? { code: cleanCode } : {}),
          recoverable
        });
        return;
      }
      case "closed":
        this.endSession(this.hasTerminalError() ? "error" : "closed", "transport_closed");
        break;
      case "tool_call":
        if (event.name === "delegate_desktop_task") {
          const instruction =
            typeof event.args.instruction === "string"
              ? event.args.instruction.trim()
              : JSON.stringify(event.args ?? {});
          // Channel 3 non-blocking async delegation: never awaits inside the event loop
          void this.runAsyncLiveTool({
            callId: event.callId,
            toolName: event.name,
            input: instruction,
            emptyError: "Empty instruction",
            handler: this.options.onDelegateTask,
            fallbackOutput: { summary: `Delegated task accepted: ${instruction}` },
            myEpoch
          });
        } else if (event.name === "inspect_screen_hd") {
          const question =
            typeof event.args.question === "string"
              ? event.args.question.trim()
              : typeof event.args.prompt === "string"
                ? event.args.prompt.trim()
                : JSON.stringify(event.args ?? {});
          const display = normalizeDisplayTarget(event.args.display);
          void this.runAsyncLiveTool({
            callId: event.callId,
            toolName: event.name,
            input: question,
            emptyError: "Empty screen inspection question",
            display,
            handler: this.options.onInspectScreenHd,
            fallbackOutput: { answer: `HD screen inspection unavailable for: ${question}` },
            myEpoch
          });
        }
        break;
      default:
        break;
    }

    this.emit(event);
  }

  private async runAsyncLiveTool(opts: {
    callId: string;
    toolName: string;
    input: string;
    emptyError: string;
    display?: DisplayTargetMode;
    handler?: (
      input: string,
      context: LiveDelegationContext
    ) => Promise<string | Record<string, unknown>> | string | Record<string, unknown>;
    fallbackOutput: Record<string, unknown>;
    myEpoch: number;
  }): Promise<void> {
    const { callId, toolName, input, emptyError, display, handler, fallbackOutput, myEpoch } = opts;
    const adapter = this.adapter;
    const stillOwned = () =>
      myEpoch === this.epoch && this.adapter === adapter && this.active;
    if (!stillOwned()) return;
    this.pendingDelegations += 1;
    const ac = new AbortController();
    this.delegationControllers.add(ac);

    try {
      let output: Record<string, unknown> | string;
      let toolOk = true;
      if (!input) {
        toolOk = false;
        output = { error: emptyError };
      } else if (handler) {
        const res = await handler(input, {
          callId,
          signal: ac.signal,
          ...(display ? { display } : {})
        });
        output =
          typeof res === "string"
            ? toolName === "inspect_screen_hd"
              ? { answer: res }
              : { summary: res }
            : res;
        if (typeof res === "object" && res !== null && res.ok === false) {
          toolOk = false;
        }
      } else {
        output = fallbackOutput;
      }

      if (ac.signal.aborted || !stillOwned()) {
        return;
      }
      this.completedDelegations += 1;
      const summaryText =
        typeof output === "string"
          ? output
          : String(output.answer ?? output.summary ?? output.error ?? "Done");
      if (adapter?.isConnected()) {
        await adapter.sendToolResult({ callId, name: toolName, ok: toolOk, output });
      }
      if (!stillOwned()) return;
      this.emit({
        type: "tool_result",
        callId,
        name: toolName,
        ok: toolOk,
        summary: summaryText,
        timestamp: this.now()
      });
    } catch (err) {
      if (ac.signal.aborted || !stillOwned()) {
        return;
      }
      const cleanErr = sanitizeLiveErrorMessage(
        err instanceof Error ? err.message : String(err),
        this.activeSecrets
      );
      if (!this.hasTerminalError()) {
        this.recordError({
          message: cleanErr,
          recoverable: true,
          timestamp: this.now()
        });
      }
      if (adapter?.isConnected()) {
        await adapter.sendToolResult({
          callId,
          name: toolName,
          ok: false,
          output: { error: cleanErr }
        });
      }
      if (!stillOwned()) return;
      this.emit({
        type: "tool_result",
        callId,
        name: toolName,
        ok: false,
        summary: cleanErr,
        timestamp: this.now()
      });
    } finally {
      if (myEpoch === this.epoch) {
        this.pendingDelegations = Math.max(0, this.pendingDelegations - 1);
        this.delegationControllers.delete(ac);
      }
    }
  }

  private endSession(state: LiveConnectionState, reason: string): void {
    // Revoke first: detach, abort and close may synchronously re-enter old callbacks.
    this.epoch += 1;
    this.active = false;
    this.micEnabled = false;
    this.state = state;
    const adapter = this.adapter;
    this.cleanupSessionResources();
    this.stopVideoLoop();
    this.videoTickInFlightEpoch = null;
    this.audioQueue = Promise.resolve();
    this.lastSentFrameHash = null;
    this.lastFrameSentAt = -Infinity;
    for (const ac of this.delegationControllers) ac.abort();
    this.delegationControllers.clear();
    this.pendingDelegations = 0;
    this.abortPendingConnect(this.lastError ?? "Live session ended");
    if (this.startOperation) this.startOperation.status = this.getStatus();
    if (adapter) {
      try {
        void Promise.resolve(adapter.close(reason)).catch(() => {});
      } catch {
        // Teardown must not replace the first provider error.
      }
    }
  }

  private abortPendingConnect(message: string): void {
    const pending = this.pendingConnectAbort;
    if (!pending) return;
    this.pendingConnectAbort = null;
    pending.reject(new Error(message));
  }

  private cleanupSessionResources(
    expectedEpoch?: number,
    expectedAdapter?: LiveTransportAdapter | null
  ): void {
    if (expectedEpoch !== undefined && expectedEpoch !== this.epoch) return;
    if (
      expectedAdapter !== undefined &&
      expectedAdapter !== null &&
      this.adapter !== expectedAdapter
    ) {
      return;
    }
    this.stopVideoLoop();
    if (this.unsubscribeAdapter) {
      this.unsubscribeAdapter();
      this.unsubscribeAdapter = null;
    }
    this.adapter = null;
  }
}
