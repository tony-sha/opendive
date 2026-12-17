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
}
