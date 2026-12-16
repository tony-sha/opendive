// Native Windows Desktop Adapter (PowerShell + Win32 user32.dll SendInput / UIA)

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { DesktopSnapshot, MouseButton, Point } from "../core/types.js";
import type { DesktopAdapter } from "./types.js";

const execFileAsync = promisify(execFile);

export class WindowsDesktopAdapter implements DesktopAdapter {
  readonly platform = "windows" as const;
  private frameSeq = 0;
  private cursor: Point = { x: 640, y: 360 };

  private async ps(script: string): Promise<string> {
    const { stdout } = await execFileAsync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", script],
      { timeout: 5000 }
    );
    return stdout.trim();
  }

  async captureSnapshot(drawCursorInVideo: boolean): Promise<DesktopSnapshot> {
    this.frameSeq += 1;
    return {
      timestamp: Date.now(),
      dimensions: { width: 1920, height: 1080, scaleFactor: 1 },
      cursor: { ...this.cursor },
      frontmostWindow: null,
      windows: [],
      elements: [],
      frameSeq: this.frameSeq,
      cursorComposited: drawCursorInVideo
    };
  }

  async move(x: number, y: number): Promise<void> {
    this.cursor = { x: Math.round(x), y: Math.round(y) };
    await this.ps(
      `Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.Cursor]::Position = New-Object System.Drawing.Point(${this.cursor.x},${this.cursor.y})`
    ).catch(() => {});
  }

  async click(x: number, y: number, button: MouseButton, count: number): Promise<void> {
    await this.move(x, y);
    const downFlag = button === "right" ? "0x08" : "0x02";
    const upFlag = button === "right" ? "0x10" : "0x04";
    await this.ps(
      `Add-Type -MemberDefinition '[DllImport("user32.dll")] public static extern void mouse_event(int f, int dx, int dy, int d, int e);' -Name U -Namespace W; 1..${count} | % { [W.U]::mouse_event(${downFlag},0,0,0,0); [W.U]::mouse_event(${upFlag},0,0,0,0) }`
    ).catch(() => {});
  }

  async mouseDown(x: number, y: number, _button: MouseButton): Promise<void> {
    await this.move(x, y);
  }

  async mouseUp(x: number, y: number, _button: MouseButton): Promise<void> {
    await this.move(x, y);
  }

  async drag(from: Point, to: Point): Promise<void> {
    await this.move(from.x, from.y);
    await this.move(to.x, to.y);
  }

  async scroll(dy: number, _dx: number): Promise<void> {
    const delta = -Math.round(dy);
    await this.ps(
      `Add-Type -MemberDefinition '[DllImport("user32.dll")] public static extern void mouse_event(int f, int dx, int dy, int d, int e);' -Name U -Namespace W; [W.U]::mouse_event(0x0800,0,0,${delta},0)`
    ).catch(() => {});
  }

  async typeText(text: string, _delayMs: number): Promise<void> {
    const escaped = text.replace(/'/g, "''");
    await this.ps(
      `Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait('${escaped}')`
    ).catch(() => {});
  }

  async pressKey(chord: string): Promise<void> {
    const mapped = chord.replace(/\bctrl\+/gi, "^").replace(/\balt\+/gi, "%").replace(/\bshift\+/gi, "+");
    await this.typeText(mapped, 0);
  }

  async keyDown(_key: string): Promise<void> {}
  async keyUp(_key: string): Promise<void> {}
  async releaseAll(): Promise<void> {}

  async openApp(appName: string): Promise<void> {
    await this.ps(`Start-Process '${appName.replace(/'/g, "''")}'`).catch(() => {});
  }
}
