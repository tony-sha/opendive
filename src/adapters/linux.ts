// Native Linux X11 / Wayland Desktop Adapter
// Uses xdotool / xprop / scrot (or grim on Wayland) without requiring binary compilation.

import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { resolveSafeTmpDir } from "../core/tmpdir.js";
import type { DesktopSnapshot, MouseButton, Point, WindowInfo } from "../core/types.js";
import type { DesktopAdapter } from "./types.js";

const execFileAsync = promisify(execFile);

export class LinuxDesktopAdapter implements DesktopAdapter {
  readonly platform = "linux" as const;
  private frameSeq = 0;
  private cursor: Point = { x: 640, y: 360 };

  private async run(cmd: string, args: string[]): Promise<string> {
    const { stdout } = await execFileAsync(cmd, args, { timeout: 4000 });
    return stdout.trim();
  }

  async captureSnapshot(drawCursorInVideo: boolean): Promise<DesktopSnapshot> {
    this.frameSeq += 1;
    let width = 1920;
    let height = 1080;
    let frontmostWindow: WindowInfo | null = null;

    try {
      const geo = await this.run("xdotool", ["getdisplaygeometry"]);
      const [w, h] = geo.split(/\s+/).map(Number);
      if (w > 0 && h > 0) {
        width = w;
        height = h;
      }
      const loc = await this.run("xdotool", ["getmouselocation", "--shell"]);
      const mx = Number(loc.match(/X=(\d+)/)?.[1] ?? this.cursor.x);
      const my = Number(loc.match(/Y=(\d+)/)?.[1] ?? this.cursor.y);
      this.cursor = { x: mx, y: my };

      const winId = await this.run("xdotool", ["getactivewindow"]);
      const title = await this.run("xdotool", ["getwindowname", winId]).catch(() => "Linux Window");
      frontmostWindow = {
        id: winId,
        app: title.split("—").pop()?.trim() || "X11App",
        title,
        x: 0,
        y: 0,
        width,
        height,
        focused: true
      };
    } catch {
      // Fallback when running headless without X11 display
    }

    let frameDataUrl: string | undefined;
    try {
      const tmp = path.join(resolveSafeTmpDir(), `opendive_frame_${process.pid}.png`);
      const args = drawCursorInVideo ? ["-o", "-p", tmp] : ["-o", tmp];
      await this.run("scrot", args);
      if (fs.existsSync(tmp)) {
        frameDataUrl = `data:image/png;base64,${fs.readFileSync(tmp).toString("base64")}`;
        fs.unlinkSync(tmp);
      }
    } catch {
      // Headless / no scrot available
    }

    return {
      timestamp: Date.now(),
      dimensions: { width, height, scaleFactor: 1 },
      cursor: { ...this.cursor },
      frontmostWindow,
      windows: frontmostWindow ? [frontmostWindow] : [],
      elements: [],
      frameDataUrl,
      frameSeq: this.frameSeq,
      cursorComposited: drawCursorInVideo
    };
  }

  async move(x: number, y: number): Promise<void> {
    this.cursor = { x: Math.round(x), y: Math.round(y) };
    await this.run("xdotool", ["mousemove", String(this.cursor.x), String(this.cursor.y)]).catch(() => {});
  }

  async click(x: number, y: number, button: MouseButton, count: number): Promise<void> {
    await this.move(x, y);
    const btn = button === "right" ? "3" : button === "middle" ? "2" : "1";
    await this.run("xdotool", ["click", "--repeat", String(count), btn]).catch(() => {});
  }

  async mouseDown(x: number, y: number, button: MouseButton): Promise<void> {
    await this.move(x, y);
    const btn = button === "right" ? "3" : button === "middle" ? "2" : "1";
    await this.run("xdotool", ["mousedown", btn]).catch(() => {});
  }

  async mouseUp(x: number, y: number, button: MouseButton): Promise<void> {
    await this.move(x, y);
    const btn = button === "right" ? "3" : button === "middle" ? "2" : "1";
    await this.run("xdotool", ["mouseup", btn]).catch(() => {});
  }

  async drag(from: Point, to: Point): Promise<void> {
    await this.mouseDown(from.x, from.y, "left");
    await this.mouseUp(to.x, to.y, "left");
  }

  async scroll(dy: number, _dx: number): Promise<void> {
    const btn = dy >= 0 ? "5" : "4";
    const steps = Math.max(1, Math.min(12, Math.round(Math.abs(dy) / 60)));
    await this.run("xdotool", ["click", "--repeat", String(steps), btn]).catch(() => {});
  }

  async typeText(text: string, delayMs: number): Promise<void> {
    await this.run("xdotool", ["type", "--delay", String(delayMs), "--", text]).catch(() => {});
  }

  async pressKey(chord: string): Promise<void> {
    const xKey = chord
      .replace(/\bcmd\b/gi, "super")
      .replace(/\benter\b/gi, "Return")
      .replace(/\besc\b/gi, "Escape");
    await this.run("xdotool", ["key", xKey]).catch(() => {});
  }

  async keyDown(key: string): Promise<void> {
    await this.run("xdotool", ["keydown", key]).catch(() => {});
  }

  async keyUp(key: string): Promise<void> {
    await this.run("xdotool", ["keyup", key]).catch(() => {});
  }

  async releaseAll(): Promise<void> {
    for (const k of ["Shift_L", "Control_L", "Alt_L", "Super_L"]) {
      await this.run("xdotool", ["keyup", k]).catch(() => {});
    }
    await this.run("xdotool", ["mouseup", "1"]).catch(() => {});
  }

  async openApp(appName: string): Promise<void> {
    await this.run("xdg-open", [appName]).catch(() => {});
  }
}
