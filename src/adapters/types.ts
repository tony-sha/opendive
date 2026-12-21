import type { AppGuardrailsConfig } from "../core/app-guardrails.js";
import type { ActionSnapshotSummary } from "../core/post-action-verify.js";
import type {
  AxElement,
  CropRegion,
  DesktopSnapshot,
  DisplayTargetMode,
  MouseButton,
  PlatformName,
  Point,
  WindowInfo
} from "../core/types.js";

export interface CaptureSnapshotOptions {
  maxImageEdge?: number;
  jpegQuality?: number;
  somEnabled?: boolean;
  focusWindowCrop?: boolean;
  includeSecondaryDisplays?: boolean;
  displayTarget?: DisplayTargetMode;
  cropRegion?: CropRegion;
  privacyShield?: boolean;
  guardrails?: AppGuardrailsConfig | null;
  maxBase64Chars?: number;
  skipAxElements?: boolean;
  liveFrame?: boolean;
}

export interface AxPressTarget {
  x?: number;
  y?: number;
  role?: string;
  title?: string;
  index?: number;
}

export interface AxSetValueOptions {
  x?: number;
  y?: number;
  role?: string;
  title?: string;
  index?: number;
  focus?: boolean;
  submit?: boolean;
}

export interface AxActionResult {
  ok: boolean;
  fallbackNeeded?: boolean;
  method?: string;
  reason?: string;
  role?: string;
  title?: string;
}

export interface ClickDispatchOptions {
  somId?: number;
  element?: AxElement;
  skipAx?: boolean;
}

export interface TypeDispatchOptions {
  somId?: number;
  element?: AxElement;
  x?: number;
  y?: number;
  submit?: boolean;
  preferAx?: boolean;
  skipAx?: boolean;
}

export interface AdapterGuardrailsPayload {
  blockedBundleIds?: string[];
  blockedAppNames?: string[];
  blockedTitlePatterns?: string[];
}

export interface AdapterPermissionsInfo {
  screenRecording: boolean;
  accessibility: boolean;
  secureEventInput: boolean;
  pid?: number;
  source?: "bridge" | "fallback" | "sandbox";
  error?: string;
}

export type BridgeEngineState =
  | "ready"
  | "compiling"
  | "missing"
  | "fallback"
  | "unavailable"
  | "sandbox";

export interface BridgeStatusInfo {
  state: BridgeEngineState;
  bridgePath: string | null;
  expectedHash: string;
  actualHash: string | null;
  hashMatched: boolean;
  bridgeVersion: string | null;
  capabilities: string[];
  source: "explicit" | "bundle" | "build" | "cache" | "path" | "compiled" | "none";
  compiling: boolean;
  error?: string;
  hint?: string;
}

export interface DesktopAdapter {
  readonly platform: PlatformName;
  getFrontmostWindow?(): Promise<WindowInfo | null>;
  captureSnapshot(drawCursorInVideo: boolean, options?: CaptureSnapshotOptions): Promise<DesktopSnapshot>;
  move(x: number, y: number): Promise<void>;
  click(
    x: number,
    y: number,
    button: MouseButton,
    count: number,
    options?: ClickDispatchOptions
  ): Promise<void>;
  mouseDown(x: number, y: number, button: MouseButton): Promise<void>;
  mouseUp(x: number, y: number, button: MouseButton): Promise<void>;
  drag(from: Point, to: Point): Promise<void>;
  scroll(dy: number, dx: number): Promise<void>;
  typeText(text: string, delayMs: number, options?: TypeDispatchOptions): Promise<void>;
  pressKey(chord: string): Promise<void>;
  keyDown(key: string): Promise<void>;
  keyUp(key: string): Promise<void>;
  releaseAll(): Promise<void>;
  openApp(appName: string): Promise<void>;
  openUrl?(url: string): Promise<void>;
  axPress?(target: AxPressTarget): Promise<AxActionResult>;
  axSetValue?(text: string, options?: AxSetValueOptions): Promise<AxActionResult>;
  focusWindow?(windowId: string): Promise<void>;
  getFocusedState?(options?: { blockedApps?: string[] }): Promise<ActionSnapshotSummary | null>;
  getCustomState?(): Record<string, unknown>;
  setBlockedApps?(guardrails: AdapterGuardrailsPayload): Promise<void> | void;
  getPermissions?(): Promise<AdapterPermissionsInfo>;
  ensureBridge?(): Promise<BridgeStatusInfo>;
  dispose?(): Promise<void> | void;
}
