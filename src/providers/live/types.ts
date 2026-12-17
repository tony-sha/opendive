// Shared Types, Interfaces, and Utilities for Full-Duplex Live Multimodal Companion Mode
// Supports Gemini Live (BidiGenerateContent), Qwen-Omni-Realtime, and OpenAI Realtime.

import crypto from "node:crypto";
import WebSocket from "ws";
import type { DesktopSnapshot, DisplayTargetMode } from "../../core/types.js";
import { sanitizeStatusText } from "../http.js";

export type LiveProviderKind =
  | "gemini-live"
  | "qwen-omni-realtime"
  | "openai-realtime";

export type LiveConnectionState =
  | "idle"
  | "connecting"
  | "connected"
  | "error"
  | "closed";

export interface LiveWebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  on?(event: string, listener: (...args: unknown[]) => void): unknown;
  once?(event: string, listener: (...args: unknown[]) => void): unknown;
  off?(event: string, listener: (...args: unknown[]) => void): unknown;
  removeListener?(event: string, listener: (...args: unknown[]) => void): unknown;
  addEventListener?(event: string, listener: (ev: unknown) => void): void;
  removeEventListener?(event: string, listener: (ev: unknown) => void): void;
}

export interface LiveWebSocketConnectOptions {
  headers?: Record<string, string>;
  protocols?: string | string[];
  handshakeTimeoutMs?: number;
}

export type LiveWebSocketFactory = (
  url: string,
  options?: LiveWebSocketConnectOptions
) => LiveWebSocketLike;

export type LiveEvent =
  | {
      type: "connected";
      provider: LiveProviderKind;
      model: string;
      timestamp: number;
    }
  | {
      type: "transcript";
      text: string;
      final: boolean;
      role?: "user";
      timestamp: number;
    }
  | {
      type: "assistant_text";
      text: string;
      final: boolean;
      timestamp: number;
    }
  | {
      type: "audio_out";
      audioBase64: string;
      sampleRateHz: number;
      mimeType?: string;
      timestamp: number;
    }
  | {
      type: "tool_call";
      callId: string;
      name: string;
      args: Record<string, unknown>;
      timestamp: number;
    }
  | {
      type: "tool_result";
      callId: string;
      name: string;
      ok: boolean;
      summary: string;
      timestamp: number;
    }
  | {
      type: "barge_in";
      reason?: string;
      timestamp: number;
    }
  | {
      type: "error";
      message: string;
      code?: string;
      recoverable?: boolean;
      timestamp: number;
    }
  | {
      type: "closed";
      code?: number;
      reason?: string;
      timestamp: number;
    };

export interface LiveSessionStatus {
  active: boolean;
  state: LiveConnectionState;
  provider: LiveProviderKind | null;
  model: string | null;
  language: string;
  micEnabled: boolean;
  connectedAt?: number;
  lastEventAt?: number;
  framesSent: number;
  framesSkipped: number;
  framesBlockedByPrivacy: number;
  audioChunksSent: number;
  bargeInCount: number;
  pendingDelegations: number;
  completedDelegations: number;
  lastTranscript?: string;
  lastAssistantText?: string;
  lastError?: string;
}

export interface LiveAudioChunkInput {
  /** Base64-encoded PCM16 mono audio bytes */
  pcm16Base64: string;
  /** Audio sample rate in Hz (e.g. 16000 or 24000) */
  sampleRateHz?: number;
  timestamp?: number;
}

export interface LiveVideoFrameInput {
  /** Base64 image payload or data:image/...;base64,... URL */
  data: string;
  /** Optional smaller fallback payload (e.g. thumbnailDataUrl) when main frame exceeds provider wire limits */
  fallbackData?: string;
  mimeType?: "image/jpeg" | "image/png" | "image/webp";
  width?: number;
  height?: number;
  /** Optional precomputed frame hash for change-gating */
  frameHash?: string;
  /** Explicit privacy block flag (e.g. from DesktopSnapshot.privacyBlocked) */
  privacyBlocked?: boolean;
  privacyReason?: string;
  /** Foreground window context for privacy/guardrail evaluation */
  appName?: string;
  bundleId?: string;
  windowTitle?: string;
  isPrivateOrIncognito?: boolean;
  hasSecureInput?: boolean;
  /** True when sent as an idle keepalive frame */
  keepalive?: boolean;
  timestamp?: number;
}

export interface LiveToolResult {
  callId: string;
  name: string;
  ok: boolean;
  output: Record<string, unknown> | string;
}

export interface LiveConnectConfig {
  apiKey: string;
  model?: string;
  baseUrl?: string;
  language?: string;
  systemInstruction?: string;
  voiceName?: string;
  maxVideoFps?: number;
  wsFactory?: LiveWebSocketFactory;
  onEvent?: (event: LiveEvent) => void;
  handshakeTimeoutMs?: number;
}

export interface LiveTransportAdapter {
  readonly kind: LiveProviderKind;
  readonly model: string;
  connect(config?: Partial<LiveConnectConfig>): Promise<void>;
  isConnected(): boolean;
  onEvent(listener: (event: LiveEvent) => void): () => void;
  sendAudioChunk(
    chunk: LiveAudioChunkInput | string,
    sampleRateHz?: number
  ): Promise<void> | void;
  sendVideoFrame(
    frame: LiveVideoFrameInput | string,
    mimeType?: string
  ): Promise<boolean | void> | boolean | void;
  sendText(text: string): Promise<void> | void;
  bargeIn(): Promise<void> | void;
  sendToolResult(result: LiveToolResult): Promise<void> | void;
  close(reason?: string): Promise<void> | void;
}

export const WS_READY_STATE_OPEN = 1;

export const DELEGATE_DESKTOP_TASK_TOOL = {
  name: "delegate_desktop_task",
  description:
    "Immediately delegate any concrete desktop action (opening apps, clicking, typing, sending messages, switching tabs, running commands, editing files, scrolling, or screen annotations) to the background main planner without blocking the voice chat. Never claim an action happened without calling this tool.",
  parameters: {
    type: "object",
    properties: {
      instruction: {
        type: "string",
        description: "The concrete user instruction to execute on the desktop."
      },
      urgency: {
        type: "string",
        enum: ["normal", "high"],
        description: "Optional execution urgency."
      }
    },
    required: ["instruction"]
  }
} as const;

export const INSPECT_SCREEN_HD_TOOL = {
  name: "inspect_screen_hd",
  description:
    "Capture a crisp full-resolution screenshot from the active display or a specific physical monitor ('builtin' for MacBook laptop screen, 'external' for external monitor, 'all' for all connected screens stitched together) and query the main vision engine to accurately read small text, logs, code, or multi-screen details.",
  parameters: {
    type: "object",
    properties: {
      question: {
        type: "string",
        description: "Specific detail, error text, code snippet, or screen question to inspect cleanly."
      },
      display: {
        type: "string",
        enum: ["active", "builtin", "external", "all"],
        description:
          "Target physical display: 'builtin' for built-in MacBook/laptop screen, 'external' for external monitor, 'all' for all screens, or 'active' for the currently focused screen."
      }
    },
    required: ["question"]
  }
} as const;

export const LIVE_COMPANION_TOOLS = [
  DELEGATE_DESKTOP_TASK_TOOL,
  INSPECT_SCREEN_HD_TOOL
] as const;

export function defaultLiveWsFactory(
  url: string,
  options?: LiveWebSocketConnectOptions
): LiveWebSocketLike {
  return new WebSocket(url, options?.protocols, {
    headers: options?.headers,
    handshakeTimeout: options?.handshakeTimeoutMs ?? 8000
  });
}

/**
 * Redacts API keys, Bearer tokens, query keys, emails, and any explicit secret values
 * before logging or emitting error/status strings.
 */
export function sanitizeLiveSecretText(
  raw: string,
  explicitSecrets: Array<string | undefined | null> = []
): string {
  let clean = sanitizeStatusText(raw);
  clean = clean
    .replace(/([?&](?:api_?key|key|access_token|secret|auth|token|sig|code|session|password|pwd|credential)=)[^&\s]+/gi, "$1<redacted>")
    .replace(/(x-goog-api-key\s*[:=]\s*)[^\s,;]+/gi, "$1<redacted>")
    .replace(/(authorization\s*[:=]\s*(?:bearer\s+)?)[^\s,;]+/gi, "$1<redacted>");

  for (const secret of explicitSecrets) {
    if (!secret) continue;
    const trimmed = secret.trim();
    if (trimmed.length >= 4 && clean.includes(trimmed)) {
      clean = clean.split(trimmed).join("<redacted>");
    }
  }
  return clean;
}

export function sanitizeLiveUrlForContext(
  rawUrl: string,
  explicitSecrets: Array<string | undefined | null> = []
): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return "";
  let clean = sanitizeLiveSecretText(trimmed, explicitSecrets);
  // Strip userinfo credentials (https://user:pass@host/...) if present
  clean = clean.replace(/([a-z][a-z0-9+.-]*:\/\/)[^/@\s]+@/i, "$1");
  return clean;
}

export function stripDataUrlPrefix(
  input: string,
  defaultMime = "image/jpeg"
): { mimeType: string; base64: string } {
  const trimmed = input.trim();
  const match = trimmed.match(/^data:([^;]+);base64,([\s\S]+)$/i);
  if (match) {
    return {
      mimeType: match[1].toLowerCase(),
      base64: match[2].trim()
    };
  }
  return {
    mimeType: defaultMime,
    base64: trimmed
  };
}

export function toImageDataUrl(
  frame: LiveVideoFrameInput | string,
  fallbackMime = "image/jpeg"
): string {
  const raw = typeof frame === "string" ? frame : frame.data;
  const trimmed = raw.trim();
  if (/^data:image\/[^;]+;base64,/i.test(trimmed)) {
    return trimmed;
  }
  const mime =
    typeof frame !== "string" && frame.mimeType ? frame.mimeType : fallbackMime;
  return `data:${mime};base64,${trimmed}`;
}

export function computeLiveFrameHash(data: string): string {
  return crypto.createHash("sha256").update(data).digest("hex").slice(0, 24);
}

export function normalizeAudioInput(
  chunk: LiveAudioChunkInput | string,
  sampleRateHz?: number
): { pcm16Base64: string; sampleRateHz: number } {
  if (typeof chunk === "string") {
    return {
      pcm16Base64: chunk.trim(),
      sampleRateHz: sampleRateHz ?? 16000
    };
  }
  return {
    pcm16Base64: chunk.pcm16Base64.trim(),
    sampleRateHz: chunk.sampleRateHz ?? sampleRateHz ?? 16000
  };
}

/**
 * Linearly resamples mono little-endian PCM16 base64 audio from `fromRate` to `toRate`.
 * Returns the original base64 unchanged when rates match or inputs are invalid.
 */
export function resamplePcm16Base64(
  pcm16Base64: string,
  fromRate: number,
  toRate: number
): string {
  const clean = pcm16Base64.trim();
  if (!clean || !Number.isFinite(fromRate) || !Number.isFinite(toRate) || fromRate <= 0 || toRate <= 0) {
    return clean;
  }
  if (Math.round(fromRate) === Math.round(toRate)) {
    return clean;
  }
  const inputBuf = Buffer.from(clean, "base64");
  const inSamples = Math.floor(inputBuf.length / 2);
  if (inSamples < 2) {
    return clean;
  }
  const outSamples = Math.max(1, Math.round((inSamples * toRate) / fromRate));
  const outBuf = Buffer.allocUnsafe(outSamples * 2);
  const ratio = (inSamples - 1) / Math.max(1, outSamples - 1);
  for (let i = 0; i < outSamples; i++) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const s0 = inputBuf.readInt16LE(idx * 2);
    const s1 = idx + 1 < inSamples ? inputBuf.readInt16LE((idx + 1) * 2) : s0;
    const sample = Math.max(-32768, Math.min(32767, Math.round(s0 + (s1 - s0) * frac)));
    outBuf.writeInt16LE(sample, i * 2);
  }
  return outBuf.toString("base64");
}

export function parseToolCallArgs(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return { raw };
    }
  }
  return {};
}

export function buildLiveSystemInstruction(
  language = "zh-CN",
  override?: string
): string {
  if (override && override.trim()) {
    return override.trim();
  }
  if (language.toLowerCase().startsWith("en")) {
    return (
      "You are OpenDive Live Companion, a fast real-time desktop voice and vision assistant. " +
      "Keep spoken replies natural, conversational, and concise (1-2 sentences, no filler). " +
      "Strict rules: (1) Live video frames show the active display and are compressed—never guess unreadable small text, error logs, or code details, and if the user asks about their laptop/built-in screen, secondary/other display, external monitor, or all screens, ALWAYS call inspect_screen_hd with the matching `display` ('builtin', 'external', or 'all') to view that exact monitor in full clarity. " +
      "(2) For any concrete desktop action (opening apps, clicking, typing, sending messages, switching tabs, running commands, editing files, or screen annotations), immediately call delegate_desktop_task so the main planner executes it—never pretend an action ran without calling it. " +
      "(3) After a tool returns its result, briefly speak the conclusion or outcome in 1 natural sentence."
    );
  }
  return (
    "你是 OpenDive Live 高速语音伴侣，能够结合实时屏幕画面与用户自然对话。" +
    "请保持口语简短直接（每次 1–2 句，少说废话）。" +
    "严格规则：(1) 实时视频流只展示当前主屏且经过压缩，绝不编造看不清的小字、报错或代码——需要看清细节，或当用户让你看「笔记本屏幕 / 内置屏 / 副屏 / 外接屏 / 另一块屏 / 所有屏幕」时，必须立刻调用 inspect_screen_hd 并传入对应 display 参数（如 \"builtin\"、\"external\" 或 \"all\"）；" +
    "(2) 只要涉及打开应用、点击、输入、发消息、切换标签、执行命令、修改文件或屏幕标注等任何桌面操作，必须立刻调用 delegate_desktop_task 交给后台主力引擎精确执行，严禁口头敷衍或假装已执行；" +
    "(3) 工具执行返回后，用 1 句简洁自然的中文口语播报结果。"
  );
}

export type { DesktopSnapshot, DisplayTargetMode };

export interface AttachedWsBindings {
  detach(): void;
}

/**
 * Attaches open/message/error/close listeners to either a Node `ws` WebSocket
 * or a browser-style EventTarget WebSocket mock.
 */
export function attachLiveWebSocketListeners(
  ws: LiveWebSocketLike,
  handlers: {
    onOpen: () => void;
    onMessage: (rawText: string) => void;
    onError: (err: unknown) => void;
    onClose: (code?: number, reason?: string) => void;
  }
): AttachedWsBindings {
  if (typeof ws.on === "function") {
    const onOpen = () => handlers.onOpen();
    const onMessage = (raw: unknown) => {
      const text =
        typeof raw === "string"
          ? raw
          : Buffer.isBuffer(raw)
            ? raw.toString("utf8")
            : Array.isArray(raw)
              ? Buffer.concat(raw as Buffer[]).toString("utf8")
              : String(raw ?? "");
      handlers.onMessage(text);
    };
    const onError = (err: unknown) => handlers.onError(err);
    const onClose = (code?: unknown, reason?: unknown) => {
      const numCode = typeof code === "number" ? code : undefined;
      const reasonStr =
        typeof reason === "string"
          ? reason
          : Buffer.isBuffer(reason)
            ? reason.toString("utf8")
            : undefined;
      handlers.onClose(numCode, reasonStr);
    };

    ws.on("open", onOpen);
    ws.on("message", onMessage);
    ws.on("error", onError);
    ws.on("close", onClose);

    return {
      detach: () => {
        const remove = ws.off?.bind(ws) ?? ws.removeListener?.bind(ws);
        if (remove) {
          remove("open", onOpen);
          remove("message", onMessage);
          remove("error", onError);
          remove("close", onClose);
        }
      }
    };
  }

  if (typeof ws.addEventListener === "function") {
    const onOpen = () => handlers.onOpen();
    const onMessage = (ev: unknown) => {
      const data = (ev as { data?: unknown })?.data;
      const text =
        typeof data === "string"
          ? data
          : Buffer.isBuffer(data)
            ? data.toString("utf8")
            : String(data ?? "");
      handlers.onMessage(text);
    };
    const onError = (ev: unknown) => handlers.onError(ev);
    const onClose = (ev: unknown) => {
      const closeEv = ev as { code?: number; reason?: string };
      handlers.onClose(closeEv?.code, closeEv?.reason);
    };

    ws.addEventListener("open", onOpen);
    ws.addEventListener("message", onMessage);
    ws.addEventListener("error", onError);
    ws.addEventListener("close", onClose);

    return {
      detach: () => {
        if (typeof ws.removeEventListener === "function") {
          ws.removeEventListener("open", onOpen);
          ws.removeEventListener("message", onMessage);
          ws.removeEventListener("error", onError);
          ws.removeEventListener("close", onClose);
        }
      }
    };
  }

  throw new Error("WebSocket instance does not support .on() or .addEventListener()");
}

/**
 * Shared parser for OpenAI Realtime & Qwen-Omni-Realtime compatible server events.
 */
export function parseRealtimeStyleServerEvents(
  ev: Record<string, unknown>,
  explicitSecrets: string[],
  now = Date.now()
): LiveEvent[] {
  const type = String(ev.type ?? "");
  const events: LiveEvent[] = [];

  if (type === "input_audio_buffer.speech_started") {
    events.push({
      type: "barge_in",
      reason: "vad_speech_started",
      timestamp: now
    });
    return events;
  }

  if (
    (type === "response.audio.delta" || type === "response.output_audio.delta") &&
    typeof ev.delta === "string" &&
    ev.delta.length > 0
  ) {
    events.push({
      type: "audio_out",
      audioBase64: ev.delta,
      sampleRateHz: 24000,
      mimeType: "audio/pcm;rate=24000",
      timestamp: now
    });
    return events;
  }

  if (
    type === "conversation.item.input_audio_transcription.completed" &&
    typeof ev.transcript === "string"
  ) {
    const text = ev.transcript.trim();
    if (text) {
      events.push({
        type: "transcript",
        text,
        final: true,
        role: "user",
        timestamp: now
      });
    }
    return events;
  }

  if (
    type === "conversation.item.input_audio_transcription.delta" &&
    typeof ev.delta === "string"
  ) {
    if (ev.delta) {
      events.push({
        type: "transcript",
        text: ev.delta,
        final: false,
        role: "user",
        timestamp: now
      });
    }
    return events;
  }

  if (
    (type === "response.audio_transcript.delta" ||
      type === "response.output_audio_transcript.delta" ||
      type === "response.text.delta") &&
    typeof ev.delta === "string"
  ) {
    if (ev.delta) {
      events.push({
        type: "assistant_text",
        text: ev.delta,
        final: false,
        timestamp: now
      });
    }
    return events;
  }

  if (
    type === "response.audio_transcript.done" ||
    type === "response.output_audio_transcript.done" ||
    type === "response.text.done"
  ) {
    const text =
      typeof ev.transcript === "string"
        ? ev.transcript
        : typeof ev.text === "string"
          ? ev.text
          : "";
    if (text.trim()) {
      events.push({
        type: "assistant_text",
        text: text.trim(),
        final: true,
        timestamp: now
      });
    }
    return events;
  }

  if (type === "response.function_call_arguments.done") {
    const callId = String(ev.call_id ?? ev.item_id ?? `call_${now}`);
    const name = String(ev.name ?? "delegate_desktop_task");
    const args = parseToolCallArgs(ev.arguments);
    events.push({
      type: "tool_call",
      callId,
      name,
      args,
      timestamp: now
    });
    return events;
  }

  if (type === "response.output_item.done") {
    const item = ev.item as Record<string, unknown> | undefined;
    if (item && item.type === "function_call") {
      const callId = String(item.call_id ?? item.id ?? `call_${now}`);
      const name = String(item.name ?? "delegate_desktop_task");
      const args = parseToolCallArgs(item.arguments);
      events.push({
        type: "tool_call",
        callId,
        name,
        args,
        timestamp: now
      });
    }
    return events;
  }

  if (type === "error") {
    const errObj = (ev.error as Record<string, unknown> | undefined) ?? ev;
    const rawMsg =
      typeof errObj.message === "string"
        ? errObj.message
        : typeof ev.message === "string"
          ? ev.message
          : "Live realtime protocol error";
    const code = typeof errObj.code === "string" ? errObj.code : undefined;
    events.push({
      type: "error",
      message: sanitizeLiveSecretText(rawMsg, explicitSecrets),
      code,
      recoverable: true,
      timestamp: now
    });
  }

  return events;
}

/**
 * Shared WebSocket lifecycle, listener registry, secret-sanitized error handling,
 * and FPS rate-limiting base class for Live transport adapters.
 */
export abstract class BaseLiveWsAdapter implements LiveTransportAdapter {
  abstract readonly kind: LiveProviderKind;
  protected _model: string;
  protected apiKey: string;
  protected baseUrl: string;
  protected language: string;
  protected systemInstruction?: string;
  protected voiceName?: string;
  protected maxVideoFps: number;
  protected handshakeTimeoutMs: number;
  protected wsFactory: LiveWebSocketFactory;

  protected ws: LiveWebSocketLike | null = null;
  protected wsBindings: AttachedWsBindings | null = null;
  protected connected = false;
  protected closing = false;
  protected lastVideoFrameSentAt = -Infinity;
  private pendingConnectReject: ((err: Error) => void) | null = null;
  private readonly listeners = new Set<(event: LiveEvent) => void>();

  constructor(
    config: Partial<LiveConnectConfig> & {
      defaultModel: string;
      defaultBaseUrl: string;
      defaultMaxVideoFps: number;
    }
  ) {
    this._model = config.model?.trim() || config.defaultModel;
    this.apiKey = config.apiKey?.trim() || "";
    this.baseUrl = (config.baseUrl?.trim() || config.defaultBaseUrl).replace(/\/+$/, "");
    this.language = config.language?.trim() || "zh-CN";
    this.systemInstruction = config.systemInstruction;
    this.voiceName = config.voiceName;
    this.maxVideoFps =
      typeof config.maxVideoFps === "number" && config.maxVideoFps > 0
        ? config.maxVideoFps
        : config.defaultMaxVideoFps;
    this.handshakeTimeoutMs = config.handshakeTimeoutMs ?? 8000;
    this.wsFactory = config.wsFactory ?? defaultLiveWsFactory;
    if (config.onEvent) {
      this.listeners.add(config.onEvent);
    }
  }

  get model(): string {
    return this._model;
  }

  isConnected(): boolean {
    return (
      this.connected &&
      this.ws !== null &&
      this.ws.readyState === WS_READY_STATE_OPEN
    );
  }

  onEvent(listener: (event: LiveEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  protected emit(event: LiveEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Isolate subscriber errors so live streams never stall
      }
    }
  }

  protected applyConnectOverrides(config?: Partial<LiveConnectConfig>): void {
    if (!config) return;
    if (config.apiKey !== undefined) this.apiKey = config.apiKey.trim();
    if (config.model?.trim()) this._model = config.model.trim();
    if (config.baseUrl?.trim()) this.baseUrl = config.baseUrl.trim().replace(/\/+$/, "");
    if (config.language?.trim()) this.language = config.language.trim();
    if (config.systemInstruction !== undefined) this.systemInstruction = config.systemInstruction;
    if (config.voiceName !== undefined) this.voiceName = config.voiceName;
    if (typeof config.maxVideoFps === "number" && config.maxVideoFps > 0) {
      this.maxVideoFps = config.maxVideoFps;
    }
    if (config.wsFactory) this.wsFactory = config.wsFactory;
    if (config.handshakeTimeoutMs) this.handshakeTimeoutMs = config.handshakeTimeoutMs;
    if (config.onEvent) this.listeners.add(config.onEvent);
  }

  protected sendJson(payload: unknown): boolean {
    if (!this.ws || this.ws.readyState !== WS_READY_STATE_OPEN) {
      return false;
    }
    this.ws.send(JSON.stringify(payload));
    return true;
  }

  protected checkVideoRateLimit(
    maxFps: number,
    now = Date.now()
  ): boolean {
    if (maxFps <= 0) return false;
    const minIntervalMs = 1000 / maxFps;
    if (now - this.lastVideoFrameSentAt < minIntervalMs) {
      return false;
    }
    this.lastVideoFrameSentAt = now;
    return true;
  }

  protected openSocket(
    url: string,
    wsOptions: LiveWebSocketConnectOptions,
    onOpen: () => void,
    onMessage: (rawText: string) => void
  ): Promise<void> {
    this.closing = false;
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const ws = this.wsFactory(url, {
        ...wsOptions,
        handshakeTimeoutMs: this.handshakeTimeoutMs
      });
      this.ws = ws;

      const finishReject = (msg: string) => {
        if (settled) return;
        settled = true;
        this.pendingConnectReject = null;
        reject(new Error(sanitizeLiveSecretText(msg, [this.apiKey])));
      };
      this.pendingConnectReject = (err: Error) => {
        if (settled) return;
        settled = true;
        this.pendingConnectReject = null;
        reject(err);
      };

      const bindings = attachLiveWebSocketListeners(ws, {
        onOpen: () => {
          if (this.closing) {
            ws.close(1000, "closed before open");
            finishReject("Live WebSocket closed during handshake");
            return;
          }
          this.connected = true;
          try {
            onOpen();
          } catch (err) {
            const msg = sanitizeLiveSecretText(
              err instanceof Error ? err.message : String(err),
              [this.apiKey]
            );
            this.emit({
              type: "error",
              message: msg,
              recoverable: false,
              timestamp: Date.now()
            });
            finishReject(msg);
            return;
          }
          this.emit({
            type: "connected",
            provider: this.kind,
            model: this._model,
            timestamp: Date.now()
          });
          if (!settled) {
            settled = true;
            this.pendingConnectReject = null;
            resolve();
          }
        },
        onMessage,
        onError: (err) => {
          const rawMsg =
            err instanceof Error
              ? err.message
              : typeof err === "object" && err !== null && "message" in err
                ? String((err as { message?: unknown }).message)
                : String(err ?? "WebSocket error");
          const cleanMsg = sanitizeLiveSecretText(rawMsg, [this.apiKey]);
          this.connected = false;
          this.emit({
            type: "error",
            message: cleanMsg,
            recoverable: true,
            timestamp: Date.now()
          });
          finishReject(cleanMsg);
        },
        onClose: (code, reason) => {
          const cleanReason = reason
            ? sanitizeLiveSecretText(reason, [this.apiKey])
            : undefined;
          const wasConnected = this.connected;
          this.connected = false;
          this.ws = null;
          this.wsBindings?.detach();
          this.wsBindings = null;
          if (
            !this.closing &&
            code !== undefined &&
            code !== 1000 &&
            code !== 1005
          ) {
            this.emit({
              type: "error",
              message: cleanReason || `WebSocket closed (${code})`,
              code: String(code),
              recoverable: false,
              timestamp: Date.now()
            });
          }
          this.emit({
            type: "closed",
            code,
            reason: cleanReason,
            timestamp: Date.now()
          });
          if (!wasConnected) {
            finishReject(cleanReason || `WebSocket closed (${code ?? 1006})`);
          }
        }
      });

      this.wsBindings = bindings;

      // Support mocks that start already in OPEN state synchronously
      if (ws.readyState === WS_READY_STATE_OPEN && !settled && !this.connected) {
        // Let microtask allow synchronous event listeners if mock fires 'open' in nextTick,
        // otherwise callers fire 'open' event explicitly.
      }
    });
  }

  abstract connect(config?: Partial<LiveConnectConfig>): Promise<void>;
  abstract sendAudioChunk(
    chunk: LiveAudioChunkInput | string,
    sampleRateHz?: number
  ): Promise<void> | void;
  abstract sendVideoFrame(
    frame: LiveVideoFrameInput | string,
    mimeType?: string
  ): Promise<boolean | void> | boolean | void;
  abstract sendText(text: string): Promise<void> | void;
  abstract bargeIn(): Promise<void> | void;
  abstract sendToolResult(result: LiveToolResult): Promise<void> | void;

  async close(reason = "session_closed"): Promise<void> {
    this.closing = true;
    const rejectPending = this.pendingConnectReject;
    this.pendingConnectReject = null;
    const ws = this.ws;
    const bindings = this.wsBindings;
    this.ws = null;
    this.wsBindings = null;
    const wasConnected = this.connected;
    this.connected = false;

    bindings?.detach();
    if (ws) {
      try {
        ws.close(1000, reason);
      } catch {
        // Ignore close errors
      }
    }
    if (rejectPending) {
      rejectPending(new Error(`Live connection aborted: ${reason}`));
    }
    if (wasConnected) {
      this.emit({
        type: "closed",
        code: 1000,
        reason,
        timestamp: Date.now()
      });
    }
  }
}
