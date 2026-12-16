import type { DesktopSnapshot, MouseButton, PlatformName, Point } from "../core/types.js";

export interface CaptureSnapshotOptions {
  maxImageEdge?: number;
  jpegQuality?: number;
  somEnabled?: boolean;
  focusWindowCrop?: boolean;
}

export interface DesktopAdapter {
  readonly platform: PlatformName;
  captureSnapshot(drawCursorInVideo: boolean, options?: CaptureSnapshotOptions): Promise<DesktopSnapshot>;
  move(x: number, y: number): Promise<void>;
  click(x: number, y: number, button: MouseButton, count: number): Promise<void>;
  mouseDown(x: number, y: number, button: MouseButton): Promise<void>;
  mouseUp(x: number, y: number, button: MouseButton): Promise<void>;
  drag(from: Point, to: Point): Promise<void>;
  scroll(dy: number, dx: number): Promise<void>;
  typeText(text: string, delayMs: number): Promise<void>;
  pressKey(chord: string): Promise<void>;
  keyDown(key: string): Promise<void>;
  keyUp(key: string): Promise<void>;
  releaseAll(): Promise<void>;
  openApp(appName: string): Promise<void>;
  focusWindow?(windowId: string): Promise<void>;
  getCustomState?(): Record<string, unknown>;
}
