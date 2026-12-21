// Core Type Definitions for OpenDive
// Modeled directly on reverse-engineered OpenAI Skydive (com.openai.sky.dive 26.1214.1002552)

export type ExecutionMode = "drive" | "guide" | "background" | "dry-run";
export type ApprovalPolicy = "always_ask" | "smart_risk" | "full_access";
export type ModelSpeed = "Default" | "Fast" | "Fastest";
export type CursorSpeed = "Slow" | "Default" | "Fast" | "Instant";
export type OpenDiveLanguage = "zh-CN" | "en-US";
export type OpenDiveTheme = "light" | "dark" | "system";
export type ResolvedOpenDiveTheme = "light" | "dark";

export function normalizeTheme(
  raw: unknown,
  fallback: OpenDiveTheme = "light"
): OpenDiveTheme {
  if (raw === "light" || raw === "dark" || raw === "system") {
    return raw;
  }
  return fallback;
}
export type LauncherState = "closed" | "visible" | "working" | "returning";
export type PlatformName = "macos" | "linux" | "windows" | "sandbox";
export type DisplayTargetMode = "active" | "builtin" | "external" | "all";

export interface Point {
  x: number;
  y: number;
}

export interface ScreenDimensions {
  width: number;
  height: number;
  scaleFactor: number;
}

export interface DisplayInfo {
  displayId: number;
  index: number;
  x: number;
  y: number;
  width: number;
  height: number;
  isPrimary?: boolean;
  isActiveTarget?: boolean;
}

export interface WindowInfo {
  /** Canonical decimal CGWindowID string (e.g. "12345"); falls back to decimal PID only when CGWindowID is 0. */
  id: string;
  cgWindowId?: number;
  pid?: number;
  displayId?: number;
  app: string;
  bundleId?: string;
  title: string;
  x: number;
  y: number;
  width: number;
  height: number;
  focused: boolean;
  isOnScreen?: boolean;
  minimized?: boolean;
  privacyBlocked?: boolean;
  isPrivateOrIncognito?: boolean;
  hasSecureInput?: boolean;
}

export interface CropRegion {
  x: number;
  y: number;
  width: number;
  height: number;
  imageWidth?: number;
  imageHeight?: number;
  zoomFactor?: number;
}

export interface AxElement {
  id: string;
  somId?: number;
  role: string;
  label: string;
  x: number;
  y: number;
  width: number;
  height: number;
  value?: string;
  secure?: boolean;
  windowId?: string;
}

export interface DesktopSnapshot {
  timestamp: number;
  dimensions: ScreenDimensions;
  displayId?: number;
  displays?: DisplayInfo[];
  primaryImageWidth?: number;
  primaryImageHeight?: number;
  secondaryCollageHeight?: number;
  cursor: Point;
  frontmostWindow: WindowInfo | null;
  targetWindow?: WindowInfo | null;
  captureScope?: "screen" | "window";
  windows: WindowInfo[];
  elements: AxElement[];
  frameDataUrl?: string;
  thumbnailDataUrl?: string;
  frameHash?: string;
  frameSeq: number;
  cursorComposited: boolean;
  cropRegion?: CropRegion;
  privacyBlocked?: {
    reason: string;
    app: string;
    bundleId?: string;
  };
}

// --- Settings Schema (mirroring /tmp/opendive-*/settings.sock) ---

export type SettingsControlKind =
  | "toggle"
  | "choice"
  | "slider"
  | "text"
  | "action"
  | "info"
  | "shortcut";

export interface SettingsChoice {
  value: string;
  label: string;
  caption?: string;
}

export interface SettingsControl {
  id: string;
  label: string;
  kind: SettingsControlKind;
  value: string;
  enabled: boolean;
  hint?: string;
  choices?: SettingsChoice[];
  minimum?: number;
  maximum?: number;
  step?: number;
}

export interface SettingsSection {
  title: string;
  controls: SettingsControl[];
}

export interface ProviderKeys {
  openai?: string;
  anthropic?: string;
  gemini?: string;
  deepseek?: string;
  dashscope?: string;
  custom?: string;
}

export interface ConfiguredProviderKeys {
  openai?: boolean;
  anthropic?: boolean;
  gemini?: boolean;
  deepseek?: boolean;
  dashscope?: boolean;
  custom?: boolean;
}

export interface OpenDiveSettings {
  launcherShortcut: string;
  stopShortcut: string;
  modelSpeed: ModelSpeed;
  cursorSpeed: CursorSpeed;
  mode: ExecutionMode;
  language: OpenDiveLanguage;
  theme?: OpenDiveTheme;
  provider: string; // e.g. "demo:opendive", "openai:gpt-4o", "magpie:codex/gpt-6.1-terra"
  autoEscalate?: boolean;
  fallbackProvider?: string;
  maxFps: number;
  overlayColor: string;
  drawCursorInVideo: boolean;
  privacyShield: boolean;
  autoReview: boolean;
  approvalPolicy?: ApprovalPolicy;
  speakReplies: boolean;
  continuousVoice: boolean;
  voiceAutoSend?: boolean;
  includeSecondaryDisplays?: boolean;
  showCommands: boolean;
  startWithHost: boolean;
  clickQuietPeriodMs: number;
  textEventDelayMs: number;
  maxTurns: number;
  somEnabled?: boolean;
  focusWindowCrop?: boolean;
  crossSessionMemory?: boolean;
  incognitoMode?: boolean;
  autoRefineVoice?: boolean;
  customApiKey?: string;
  customBaseUrl?: string;
  providerKeys?: ProviderKeys;
  configuredProviderKeys?: ConfiguredProviderKeys;
}

export const DEFAULT_OPENDIVE_SETTINGS: OpenDiveSettings = {
  launcherShortcut: "Control+Space",
  stopShortcut: "Escape+Escape",
  modelSpeed: "Fastest",
  cursorSpeed: "Fast",
  mode: "drive",
  language: "zh-CN",
  theme: "light",
  provider: "demo:opendive",
  autoEscalate: true,
  fallbackProvider: "",
  maxFps: 30,
  overlayColor: "#38bdf8",
  drawCursorInVideo: true,
  privacyShield: true,
  autoReview: true,
  approvalPolicy: "smart_risk",
  speakReplies: false,
  continuousVoice: false,
  voiceAutoSend: false,
  includeSecondaryDisplays: false,
  showCommands: false,
  startWithHost: true,
  clickQuietPeriodMs: 35,
  textEventDelayMs: 14,
  maxTurns: 8,
  somEnabled: true,
  focusWindowCrop: true,
  crossSessionMemory: true,
  incognitoMode: false,
  autoRefineVoice: true
};

// --- Line-Oriented OpenDive Command DSL AST ---

export type MouseButton = "left" | "right" | "middle";

export type OpenDiveCommand =
  | {
      kind: "move";
      raw: string;
      x: number;
      y: number;
      relativeX: boolean;
      relativeY: boolean;
      speed?: number;
      somId?: number;
    }
  | {
      kind: "click";
      raw: string;
      button: MouseButton;
      count: number;
      x?: number;
      y?: number;
      somId?: number;
    }
  | {
      kind: "click_target";
      raw: string;
      target: string;
    }
  | {
      kind: "type_target";
      raw: string;
      target: string;
      text: string;
    }
  | {
      kind: "down";
      raw: string;
      button: MouseButton;
      x?: number;
      y?: number;
    }
  | {
      kind: "up";
      raw: string;
      button: MouseButton;
      x?: number;
      y?: number;
    }
  | {
      kind: "drag";
      raw: string;
      from: Point;
      to: Point;
      speed?: number;
      fromSomId?: number;
      toSomId?: number;
    }
  | {
      kind: "scroll";
      raw: string;
      dy: number;
      dx: number;
    }
  | {
      kind: "text";
      raw: string;
      content: string;
      somId?: number;
      x?: number;
      y?: number;
      submit?: boolean;
    }
  | {
      kind: "press";
      raw: string;
      chord: string;
    }
  | {
      kind: "keydown";
      raw: string;
      key: string;
    }
  | {
      kind: "keyup";
      raw: string;
      key: string;
    }
  | {
      kind: "release";
      raw: string;
    }
  | {
      kind: "sleep";
      raw: string;
      ms: number;
    }
  | {
      kind: "wait";
      raw: string;
      timestampSec: number;
    }
  | {
      kind: "confirm";
      raw: string;
      ms: number;
      x: number;
      y: number;
      reason?: string;
    }
  | {
      kind: "confirm_cancel";
      raw: string;
    }
  | {
      kind: "pen";
      raw: string;
      penId: string;
      speed?: number;
      color?: string;
      width?: number;
      points: Point[];
      drawingId?: string;
    }
  | {
      kind: "bg_move";
      raw: string;
      x: number;
      y: number;
      speed?: number;
    }
  | {
      kind: "bg_down";
      raw: string;
      color?: string;
      width?: number;
    }
  | {
      kind: "bg_up";
      raw: string;
    }
  | {
      kind: "bg_toggle";
      raw: string;
      on: boolean;
      color?: string;
    }
  | {
      kind: "text_annotation";
      raw: string;
      id: string;
      color?: string;
      size?: number;
      x: number;
      y: number;
      text: string;
    }
  | {
      kind: "erase";
      raw: string;
      target: string; // "all" or specific drawingId
      speed?: number;
    }
  | {
      kind: "selection";
      raw: string;
      op: "copy" | "cut" | "paste";
      x?: number;
      y?: number;
    }
  | {
      kind: "label";
      raw: string;
      text: string;
    }
  | {
      kind: "speak";
      raw: string;
      text: string;
    }
  | {
      kind: "open_app";
      raw: string;
      app: string;
    }
  | {
      kind: "open_url";
      raw: string;
      url: string;
    }
  | {
      kind: "note_write";
      raw: string;
      path: string;
      content: string;
    }
  | {
      kind: "mcp";
      raw: string;
      serverId: string;
      toolName: string;
      args: Record<string, unknown>;
    }
  | {
      kind: "continue";
      raw: string;
      reason?: string;
    }
  | {
      kind: "done";
      raw: string;
      summary?: string;
    };

// --- Visual Overlays & Annotations ---

export interface InkStroke {
  id: string;
  tool: "pen" | "highlighter";
  color: string;
  width: number;
  points: Point[];
  speed: number;
  createdAt: number;
  canvasId: string;
}

export interface GlassAnnotation {
  id: string;
  x: number;
  y: number;
  text: string;
  color: string;
  size: number;
  createdAt: number;
  canvasId: string;
}

export interface ConfirmPrompt {
  id: string;
  x: number;
  y: number;
  durationMs: number;
  timeoutMs?: number;
  startedAt: number;
  reason: string;
  commandRaw: string;
}

export interface AccelHits {
  instant: number;
  axDirect: number;
  visionFallback: number;
}

export type HistoryTaskStatus = "running" | "completed" | "failed" | "cancelled";
export type HistoryStepChannel = "instant" | "ax_direct" | "browser" | "vision" | "macro";

export interface HistoryTaskRecord {
  id: string;
  instruction: string;
  mode: ExecutionMode;
  provider: string;
  status: HistoryTaskStatus;
  startedAt: number;
  finishedAt: number | null;
  durationMs: number | null;
  turns: number;
  accelInstant: number;
  accelAx: number;
  accelVision: number;
  summary: string | null;
  error: string | null;
  dslCommands: string[];
}

export interface HistoryTaskStepRecord {
  id: number;
  taskId: string;
  stepIndex: number;
  command: string;
  channel: HistoryStepChannel;
  latencyMs: number;
  ok: boolean;
  detail: string | null;
  createdAt: number;
}

export interface HistorySummaryStats {
  totalTasks: number;
  completedTasks: number;
  accelInstant: number;
  accelAx: number;
  accelVision: number;
}

// --- Six-Clock Telemetry ---

export interface SixClockSample {
  commandId: string;
  commandRaw: string;
  observationMs: number;
  transportMs: number;
  inferenceMs: number;
  dispatchMs: number;
  appResponseMs: number;
  feedbackMs: number;
  totalMs: number;
  timestamp: number;
  mode: ExecutionMode;
  source: "instant" | "model" | "mcp";
}

// --- Persistent Tasks & VFS Memory ---

export type TaskState = "active" | "paused" | "completed" | "dismissed" | "aborted";

export interface OpenDiveTask {
  id: number;
  title: string;
  state: TaskState;
  reason?: string;
  createdAt: number;
  updatedAt: number;
  commandCount: number;
  lastCommands?: string[];
}

export type MacroParamEntry =
  | string
  | {
      name?: string;
      key?: string;
      label?: string;
      defaultValue?: string;
      default?: string;
      kind?: "text" | "url" | "query";
    };

export interface OpenDiveMacro {
  id: string;
  name: string;
  triggers: string[];
  commands: string[];
  templateCommands?: string[];
  params?: MacroParamEntry[] | Record<string, string | { label?: string; default?: string; defaultValue?: string }>;
  description?: string;
  createdAt: number;
  updatedAt: number;
  runCount: number;
  lastRunAt?: number;
}

export interface MacroRunResult {
  macro: OpenDiveMacro;
  taskId: number;
  results: CommandResult[];
  okCount: number;
  totalDurationMs: number;
}

export interface VfsNote {
  taskId: number;
  path: string;
  contents: string;
  touchedAt: number;
}

export interface HistoryEntry {
  cursor: number;
  runId: string;
  timestamp: number;
  role: "user" | "assistant" | "system";
  text: string;
  commands?: string[];
  taskId?: number;
  model?: string;
  escalated?: boolean;
}

// --- 21+ OpenDive Wire Protocol Events (/realtime/od & /realtime/sd) ---

export type OpenDiveEventType =
  | "session.create"
  | "session.created"
  | "client.hello"
  | "settings.update"
  | "settings.updated"
  | "input.text.append"
  | "input.voice.partial"
  | "input.audio.start"
  | "input.audio.append"
  | "input.audio.stop"
  | "output.audio.delta"
  | "voice.state"
  | "input.frame.push"
  | "computer.commands"
  | "computer.command.results"
  | "computer.input.nack"
  | "computer.inspect.started"
  | "computer.label.updated"
  | "computer.safety.started"
  | "computer.safety.finished"
  | "confirm"
  | "confirm.approve"
  | "confirm.cancel"
  | "annotations.clear"
  | "annotations.remove"
  | "annotation.dismiss"
  | "canvas.list"
  | "task.activate"
  | "task.dismiss"
  | "task.finish"
  | "task.step"
  | "session.step"
  | "session.paused"
  | "session.resumed"
  | "memory.history.request"
  | "memory.history.page"
  | "memory.attachment.request"
  | "memory.attachment.chunk"
  | "memory.attachment.unavailable"
  | "tool.result.submit"
  | "telemetry.report"
  | "model.escalated"
  | "macro.executed"
  | "macros.updated"
  | "recorder.state"
  | "live.state"
  | "live.stopped"
  | "live.transcript"
  | "live.assistant_text"
  | "live.delegated"
  | "live.tool_completed"
  | "overlay.state"
  | "desktop.state";

export interface OpenDiveEnvelope<T = Record<string, unknown>> {
  id: string;
  session: string;
  ts: number;
  type: OpenDiveEventType;
  data: T;
}

export interface CommandResult {
  index: number;
  raw: string;
  ok: boolean;
  skipped?: boolean;
  confirmCancelled?: boolean;
  reason?: string;
  durationMs: number;
}
