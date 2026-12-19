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
  serverInstanceId?: string;
  serverStartedAt?: number;
  sessionGeneration?: number;
  statusRevision?: number;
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
  lastErrorCode?: string;
  lastErrorProvider?: LiveProviderKind;
  lastErrorModel?: string;
  lastErrorAttempt?: number;
  lastErrorRecoverable?: boolean;
  lastErrorAt?: number;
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
  /** Total time allowed for the provider protocol to confirm the session is ready */
  initTimeoutMs?: number;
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
  let clean = sanitizeStatusText(String(raw ?? ""));
  clean = clean
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/([?&](?:api_?key|key|access_token|secret|auth|token|sig|code|session|password|pwd|credential)=)[^&\s]+/gi, "$1<redacted>")
    .replace(/((?:x-goog-api-key|x-api-key|api_?key|authorization|access_token|refresh_token|client_secret|secret|password|pwd|credential)\s*[:=]\s*(?:bearer\s+)?)[^\s,;]+/gi, "$1<redacted>")
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1<redacted>")
    .replace(/\b(AKIA[0-9A-Z]{16})\b/g, "<redacted>")
    .replace(/\b(xox[baprs]-[A-Za-z0-9-]{8,})\b/g, "<redacted>")
    .replace(/\b(eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g, "<redacted>");

  for (const secret of explicitSecrets) {
    if (!secret) continue;
    const trimmed = secret.trim();
    if (trimmed.length < 4) continue;
    if (clean.includes(trimmed)) {
      clean = clean.split(trimmed).join("<redacted>");
    }
    try {
      const encoded = encodeURIComponent(trimmed);
      if (encoded !== trimmed && clean.includes(encoded)) {
        clean = clean.split(encoded).join("<redacted>");
      }
    } catch {
      // Ignore malformed encodings
    }
  }
  return clean;
}

export const LIVE_ERROR_MESSAGE_MAX_LENGTH = 480;

/**
 * Projects an upstream error message into bounded plain text: strips control
 * characters, removes URL credentials/query values, and redacts known secrets.
 */
export function sanitizeLiveErrorMessage(
  raw: unknown,
  explicitSecrets: Array<string | undefined | null> = [],
  maxLength = LIVE_ERROR_MESSAGE_MAX_LENGTH
): string {
  let clean = typeof raw === "string" ? raw : String(raw ?? "");
  clean = clean.replace(/[\u0000-\u001F\u007F-\u009F]+/g, " ").replace(/\s+/g, " ").trim();
  clean = sanitizeLiveSecretText(clean, explicitSecrets);
  clean = clean.replace(/\b((?:https?|wss?):\/\/)([^\s"'<>]+)/gi, (_match, scheme: string, rest: string) => {
    const cut = rest.search(/[?#]/);
    const base = cut === -1 ? rest : rest.slice(0, cut);
    const at = base.lastIndexOf("@");
    return `${scheme}${at >= 0 ? base.slice(at + 1) : base}`;
  });
  clean = clean.replace(/([?&][A-Za-z0-9_.\-[\]]+=)[^&\s"'<>]+/g, "$1<redacted>");
  clean = sanitizeLiveSecretText(clean, explicitSecrets);
  if (clean.length > maxLength) {
    clean = `${clean.slice(0, Math.max(0, maxLength - 1)).trimEnd()}…`;
  }
  return clean;
}

/**
 * Only evidence-backed transient warnings are recoverable. Parameter, model,
 * auth, and content-policy failures stay terminal until a new start/cleanup.
 */
export function isRecoverableLiveError(code?: string, message?: string): boolean {
  const combined = `${code ?? ""} ${message ?? ""}`.toLowerCase();
  if (
    /(invalidparameter|invalid_request|invalid_api_key|authentication|unauthorized|permission|forbidden|model_not_found|not_found|datainspection|data_inspection|content_filter|content_policy|policy_violation|moderation)/.test(combined) ||
    /(model not exist|does not exist|not found|inappropriate content|invalid api key|not supported|unsupported model|permission denied|content policy|data inspection)/.test(combined)
  ) {
    return false;
  }
  return /(rate_limit|rate limit|too many requests|throttl|overload|server_error|service_unavailable|temporar|transient|timeout|timed out|retry|reconnect|try again|warning|econnreset|econnrefused|enotfound|etimedout|socket hang up|connection reset)/.test(combined);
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

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function pickNonEmptyString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) {
      return value.trim();
    }
  }
  return undefined;
}

function parseRealtimeErrorPayload(
  ev: Record<string, unknown>,
  explicitSecrets: string[],
  now: number
): Extract<LiveEvent, { type: "error" }> | null {
  const type = typeof ev.type === "string" ? ev.type.trim() : "";
  const lowerType = type.toLowerCase();
  const nested = isPlainRecord(ev.error) ? ev.error : undefined;
  const header = isPlainRecord(ev.header) ? ev.header : undefined;

  if (lowerType === "error") {
    const rawCode = pickNonEmptyString(
      nested?.code,
      nested?.status,
      header?.code,
      ev.code,
      ev.status
    );
    const rawMessage =
      pickNonEmptyString(
        nested?.message,
        header?.message,
        typeof ev.error === "string" ? ev.error : undefined,
        ev.message
      ) ??
      "Live realtime protocol error";
    const message = sanitizeLiveErrorMessage(rawMessage, explicitSecrets);
    const code = rawCode
      ? sanitizeLiveErrorMessage(rawCode, explicitSecrets, 80)
      : undefined;
    return {
      type: "error",
      message,
      ...(code ? { code } : {}),
      recoverable: isRecoverableLiveError(code, message),
      timestamp: now
    };
  }

  // Normal typed protocol events use dotted names (response.delta, session.updated, ...).
  if (type.includes(".")) {
    return null;
  }

  // DashScope can send a bare error envelope without `type` but with a proven code + message.
  const rawCode = pickNonEmptyString(
    ev.code,
    nested?.code,
    header?.code,
    ev.status,
    nested?.status
  );
  const rawMessage = pickNonEmptyString(ev.message, nested?.message, header?.message);
  if (!rawCode || !rawMessage) {
    return null;
  }
  const message = sanitizeLiveErrorMessage(rawMessage, explicitSecrets);
  const code = sanitizeLiveErrorMessage(rawCode, explicitSecrets, 80);
  return {
    type: "error",
    message,
    ...(code ? { code } : {}),
    recoverable: isRecoverableLiveError(code, message),
    timestamp: now
  };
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

  const errorEvent = parseRealtimeErrorPayload(ev, explicitSecrets, now);
  if (errorEvent) {
    events.push(errorEvent);
    return events;
  }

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
  protected initTimeoutMs: number;
  protected wsFactory: LiveWebSocketFactory;

  protected ws: LiveWebSocketLike | null = null;
  protected wsBindings: AttachedWsBindings | null = null;
  protected connected = false;
  protected protocolReady = false;
  protected awaitingProtocolReady = false;
  protected closing = false;
  protected lastVideoFrameSentAt = -Infinity;
  private socketGeneration = 0;
  private initTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingConnect: {
    generation: number;
    settled: boolean;
    resolve: () => void;
    reject: (err: Error) => void;
  } | null = null;
  private lastTerminalError: { message: string; code?: string } | null = null;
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
    this.initTimeoutMs =
      typeof config.initTimeoutMs === "number" && config.initTimeoutMs > 0
        ? config.initTimeoutMs
        : this.handshakeTimeoutMs;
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
      this.protocolReady &&
      this.ws !== null &&
      this.ws.readyState === WS_READY_STATE_OPEN
    );
  }

  /** Providers that require a protocol handshake confirmation override this. */
  protected requiresProtocolConfirmation(): boolean {
    return false;
  }

  onEvent(listener: (event: LiveEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  protected emit(event: LiveEvent): void {
    if (event.type === "error" && event.recoverable === false) {
      this.lastTerminalError = {
        message: event.message,
        ...(event.code ? { code: event.code } : {})
      };
      const pending = this.pendingConnect;
      if (!this.protocolReady && pending && !pending.settled) {
        const message = event.code
          ? `${event.code}: ${event.message}`
          : event.message;
        this.settlePendingReject(
          pending.generation,
          new Error(sanitizeLiveSecretText(message, [this.apiKey]))
        );
      }
    }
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
    if (typeof config.initTimeoutMs === "number" && config.initTimeoutMs > 0) {
      this.initTimeoutMs = config.initTimeoutMs;
    }
    if (config.onEvent) this.listeners.add(config.onEvent);
  }

  protected sendJson(payload: unknown): boolean {
    if (this.closing || !this.ws || this.ws.readyState !== WS_READY_STATE_OPEN) {
      return false;
    }
    this.ws.send(JSON.stringify(payload));
    return true;
  }

  private clearInitTimer(): void {
    if (this.initTimer) {
      clearTimeout(this.initTimer);
      this.initTimer = null;
    }
  }

  private settlePendingResolve(generation: number): void {
    const pending = this.pendingConnect;
    if (!pending || pending.settled || pending.generation !== generation) return;
    pending.settled = true;
    this.pendingConnect = null;
    this.clearInitTimer();
    pending.resolve();
  }

  private settlePendingReject(generation: number, err: Error): void {
    const pending = this.pendingConnect;
    if (!pending || pending.settled || pending.generation !== generation) return;
    pending.settled = true;
    this.pendingConnect = null;
    this.clearInitTimer();
    pending.reject(err);
  }

  /**
   * Marks the current socket protocol-ready after a provider confirmation
   * (for Qwen: `session.updated` on this exact socket).
   */
  protected markProtocolReady(): void {
    if (
      this.closing ||
      !this.connected ||
      this.protocolReady ||
      !this.awaitingProtocolReady ||
      this.lastTerminalError ||
      !this.pendingConnect ||
      this.pendingConnect.settled
    ) {
      return;
    }
    this.protocolReady = true;
    this.awaitingProtocolReady = false;
    this.clearInitTimer();
    this.emit({
      type: "connected",
      provider: this.kind,
      model: this._model,
      timestamp: Date.now()
    });
    this.settlePendingResolve(this.socketGeneration);
  }

  private startInitTimer(generation: number): void {
    this.clearInitTimer();
    const timeoutMs = this.initTimeoutMs;
    const timer = setTimeout(() => {
      if (generation !== this.socketGeneration) return;
      if (!this.awaitingProtocolReady || this.protocolReady) return;
      this.initTimer = null;
      this.closing = true;
      this.awaitingProtocolReady = false;
      const message = `Live session initialization timed out after ${timeoutMs}ms`;
      const ws = this.ws;
      const bindingsToDetach = this.wsBindings;
      this.ws = null;
      this.wsBindings = null;
      try {
        bindingsToDetach?.detach();
      } catch {
        // Ignore listener removal errors
      }
      this.connected = false;
      this.protocolReady = false;
      this.emit({
        type: "error",
        message,
        code: "init_timeout",
        recoverable: false,
        timestamp: Date.now()
      });
      this.settlePendingReject(generation, new Error(message));
      try {
        ws?.close(1001, "initialization timeout");
      } catch {
        // Ignore close errors
      }
      this.emit({
        type: "closed",
        code: 1001,
        reason: message,
        timestamp: Date.now()
      });
      this.lastTerminalError = null;
    }, timeoutMs);
    const maybeUnref = timer as unknown as { unref?: () => void };
    if (typeof maybeUnref.unref === "function") maybeUnref.unref();
    this.initTimer = timer;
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
    this.socketGeneration += 1;
    const generation = this.socketGeneration;
    this.clearInitTimer();

    const previousWs = this.ws;
    const previousBindings = this.wsBindings;
    const previousPending = this.pendingConnect;
    this.ws = null;
    this.wsBindings = null;
    this.pendingConnect = null;
    this.connected = false;
    this.protocolReady = false;
    this.awaitingProtocolReady = false;
    this.lastTerminalError = null;

    if (previousBindings) {
      try {
        previousBindings.detach();
      } catch {
        // Ignore listener removal errors
      }
    }
    if (previousWs) {
      try {
        previousWs.close(1000, "replaced");
      } catch {
        // Ignore close errors
      }
    }
    if (previousPending && !previousPending.settled) {
      previousPending.settled = true;
      previousPending.reject(new Error("Live connection replaced"));
    }

    return new Promise<void>((resolve, reject) => {
      this.pendingConnect = { generation, settled: false, resolve, reject };

      let ws: LiveWebSocketLike;
      try {
        ws = this.wsFactory(url, {
          ...wsOptions,
          handshakeTimeoutMs: this.handshakeTimeoutMs
        });
      } catch (err) {
        const message = sanitizeLiveSecretText(
          err instanceof Error ? err.message : String(err),
          [this.apiKey]
        );
        this.settlePendingReject(generation, new Error(message));
        return;
      }
      this.ws = ws;

      const bindings = attachLiveWebSocketListeners(ws, {
        onOpen: () => {
          if (generation !== this.socketGeneration) return;
          if (this.closing) {
            try {
              ws.close(1000, "closed before open");
            } catch {
              // Ignore close errors
            }
            this.settlePendingReject(
              generation,
              new Error(sanitizeLiveSecretText("Live WebSocket closed during handshake", [this.apiKey]))
            );
            return;
          }
          this.connected = true;
          this.protocolReady = !this.requiresProtocolConfirmation();
          this.awaitingProtocolReady = !this.protocolReady;
          try {
            onOpen();
          } catch (err) {
            const msg = sanitizeLiveErrorMessage(
              err instanceof Error ? err.message : String(err),
              [this.apiKey]
            );
            this.connected = false;
            this.protocolReady = false;
            this.emit({
              type: "error",
              message: msg,
              recoverable: false,
              timestamp: Date.now()
            });
            this.settlePendingReject(generation, new Error(msg));
            try {
              ws.close(1011, "session init failed");
            } catch {
              // Ignore close errors
            }
            return;
          }
          if (generation !== this.socketGeneration || this.closing) return;
          if (this.protocolReady) {
            if (this.pendingConnect && !this.pendingConnect.settled) {
              this.emit({
                type: "connected",
                provider: this.kind,
                model: this._model,
                timestamp: Date.now()
              });
              this.settlePendingResolve(generation);
            }
            return;
          }
          this.startInitTimer(generation);
        },
        onMessage: (rawText) => {
          if (generation !== this.socketGeneration) return;
          onMessage(rawText);
        },
        onError: (err) => {
          if (generation !== this.socketGeneration) return;
          const rawMsg =
            err instanceof Error
              ? err.message
              : typeof err === "object" && err !== null && "message" in err
                ? String((err as { message?: unknown }).message)
                : String(err ?? "WebSocket error");
          const cleanMsg = sanitizeLiveErrorMessage(rawMsg, [this.apiKey]);
          this.emit({
            type: "error",
            message: cleanMsg,
            recoverable: isRecoverableLiveError(undefined, cleanMsg),
            timestamp: Date.now()
          });
          if (!this.protocolReady) {
            this.connected = false;
            this.awaitingProtocolReady = false;
            this.clearInitTimer();
            this.settlePendingReject(generation, new Error(cleanMsg));
          }
        },
        onClose: (code, reason) => {
          if (generation !== this.socketGeneration) return;
          this.clearInitTimer();
          const cleanReason = reason
            ? sanitizeLiveSecretText(reason, [this.apiKey])
            : undefined;
          const wasConnected = this.connected;
          const hadTerminalError = this.lastTerminalError !== null;
          this.connected = false;
          this.protocolReady = false;
          this.awaitingProtocolReady = false;
          this.ws = null;
          const bindingsToDetach = this.wsBindings;
          this.wsBindings = null;
          try {
            bindingsToDetach?.detach();
          } catch {
            // Ignore listener removal errors
          }
          if (
            !this.closing &&
            wasConnected &&
            code !== undefined &&
            code !== 1000 &&
            code !== 1005 &&
            !hadTerminalError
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
          this.lastTerminalError = null;
          const pending = this.pendingConnect;
          if (pending && !pending.settled && pending.generation === generation) {
            pending.settled = true;
            this.pendingConnect = null;
            pending.reject(
              new Error(
                sanitizeLiveSecretText(
                  cleanReason || `WebSocket closed (${code ?? 1006})`,
                  [this.apiKey]
                )
              )
            );
          }
        }
      });

      if (generation === this.socketGeneration && this.ws === ws) {
        this.wsBindings = bindings;
      } else {
        bindings.detach();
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
    this.socketGeneration += 1;
    this.clearInitTimer();
    const pending = this.pendingConnect;
    this.pendingConnect = null;
    const ws = this.ws;
    const bindings = this.wsBindings;
    this.ws = null;
    this.wsBindings = null;
    const wasConnected = this.connected;
    this.connected = false;
    this.protocolReady = false;
    this.awaitingProtocolReady = false;
    this.lastTerminalError = null;

    try {
      bindings?.detach();
    } catch {
      // Ignore listener removal errors
    }
    if (ws) {
      try {
        ws.close(1000, reason);
      } catch {
        // Ignore close errors
      }
    }
    if (pending && !pending.settled) {
      pending.settled = true;
      pending.reject(new Error(`Live connection aborted: ${reason}`));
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
