// Native macOS Desktop Adapter with Persistent ScreenCaptureKit Daemon
// Maintains a single long-lived `opendive-mac-bridge daemon` process (ScreenCaptureKit 20 FPS
// change-gated frame cache in RAM -> <10ms snapshot latency, zero per-action process spawn).
// Translates image-space coordinates seamlessly across multi-monitor Retina layouts and
// propagates real OS/app-launch errors instead of swallowing them.

import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { promisify } from "node:util";
import { resolveSafeTmpDir } from "../core/tmpdir.js";
import type { AxElement, CropRegion, DesktopSnapshot, MouseButton, Point, WindowInfo } from "../core/types.js";
import type { CaptureSnapshotOptions, DesktopAdapter } from "./types.js";

const execFileAsync = promisify(execFile);

const MACOS_APP_ALIASES: Record<string, string[]> = {
  "飞书": ["Lark", "Feishu"],
  feishu: ["Lark", "Feishu"],
  lark: ["Lark"],
  "微信": ["WeChat"],
  wechat: ["WeChat"],
  "企业微信": ["企业微信", "WeCom"],
  "钉钉": ["DingTalk", "钉钉"],
  "终端": ["Terminal"],
  "谷歌浏览器": ["Google Chrome"],
  "谷歌": ["Google Chrome"],
  chrome: ["Google Chrome"],
  "访达": ["Finder"],
  "备忘录": ["Notes"],
  "系统设置": ["System Settings", "System Preferences"],
  "设置": ["System Settings", "System Preferences"],
  "日历": ["Calendar"],
  "邮件": ["Mail"],
  "提醒事项": ["Reminders"],
  "计算器": ["Calculator"],
  "预览": ["Preview"],
  "活动监视器": ["Activity Monitor"]
};

export function resolveMacOSAppCandidates(appName: string): string[] {
  const trimmed = appName.trim();
  const mapped = MACOS_APP_ALIASES[trimmed.toLowerCase()];
  if (mapped) {
    return Array.from(new Set([...mapped, trimmed]));
  }
  return [trimmed];
}

interface BridgeSnapshotJSON {
  width: number;
  height: number;
  scaleFactor: number;
  displayId?: number;
  displayOriginX?: number;
  displayOriginY?: number;
  cursorX: number;
  cursorY: number;
  frontmost?: {
    id: string;
    app: string;
    bundleId: string;
    title: string;
    pid: number;
    privacyBlocked: boolean;
    hasSecureInput: boolean;
    x?: number;
    y?: number;
    width?: number;
    height?: number;
  };
  elements: AxElement[];
  frameDataUrl?: string;
  cursorComposited: boolean;
  cropRegion?: CropRegion;
  captureSource?: string;
  fps?: number;
  framesCaptured?: number;
  framesSkippedChangeGate?: number;
}

/** Resolve native `opendive-mac-bridge` binary path, preferring bundled app helpers first. */
export function resolveMacBridgePath(
  explicitBridgePath?: string,
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
  existsFn: (p: string) => boolean = fs.existsSync
): string | null {
  const appBundle = env.OPENDIVE_APP_BUNDLE || env.SKYDIVE_APP_BUNDLE;
  const appBundleHelper = appBundle
    ? path.join(appBundle, "Contents/Helpers/opendive-mac-bridge")
    : undefined;
  const candidates = [
    explicitBridgePath,
    env.OPENDIVE_MAC_BRIDGE,
    env.SKYDIVE_MAC_BRIDGE,
    appBundleHelper,
    path.resolve(cwd, "native/macos/build/OpenDive.app/Contents/Helpers/opendive-mac-bridge"),
    "/Applications/OpenDive.app/Contents/Helpers/opendive-mac-bridge",
    path.resolve(cwd, "native/macos/build/opendive-mac-bridge")
  ].filter((p): p is string => Boolean(p));

  return candidates.find((p) => existsFn(p)) ?? null;
}

export class MacOSDesktopAdapter implements DesktopAdapter {
  readonly platform = "macos" as const;
  private frameSeq = 0;
  private cursor: Point = { x: 720, y: 450 };
  private displayOrigin: Point = { x: 0, y: 0 };
  private readonly bridgePath: string | null;

  // Persistent ScreenCaptureKit RPC daemon state
  private daemonProc: ChildProcessWithoutNullStreams | null = null;
  private daemonReadyPromise: Promise<boolean> | null = null;
  private rpcSeq = 0;
  private pendingRpc = new Map<
    number,
    { resolve: (val: Record<string, unknown>) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }
  >();

  constructor(explicitBridgePath?: string) {
    this.bridgePath = resolveMacBridgePath(explicitBridgePath);
  }

  hasNativeBridge(): boolean {
    return this.bridgePath !== null;
  }

  private toGlobalPoint(x: number, y: number): Point {
    return {
      x: Math.round(x + this.displayOrigin.x),
      y: Math.round(y + this.displayOrigin.y)
    };
  }

  dispose(): void {
    if (this.daemonProc && !this.daemonProc.killed) {
      this.daemonProc.kill();
    }
    this.daemonProc = null;
    this.daemonReadyPromise = null;
  }

  private ensureDaemon(): Promise<boolean> {
    if (!this.bridgePath) return Promise.resolve(false);
    if (this.daemonProc && !this.daemonProc.killed && this.daemonReadyPromise) {
      return this.daemonReadyPromise;
    }

    this.daemonReadyPromise = new Promise<boolean>((resolve) => {
      try {
        const proc = spawn(this.bridgePath!, ["daemon", "20"], { stdio: ["pipe", "pipe", "pipe"] });
        proc.stderr.resume();
        proc.on("error", () => {
          this.daemonProc = null;
          this.daemonReadyPromise = null;
          if (!settled) {
            settled = true;
            resolve(false);
          }
        });
        proc.stdin.on("error", () => {});
        proc.stdout.on("error", () => {});
        proc.stderr.on("error", () => {});
        this.daemonProc = proc;
        let settled = false;

        const rl = readline.createInterface({ input: proc.stdout });
        rl.on("line", (line) => {
          try {
            const msg = JSON.parse(line) as Record<string, unknown>;
            if (!settled && msg.ready === true) {
              settled = true;
              resolve(true);
              return;
            }
            const id = Number(msg.id);
            const entry = this.pendingRpc.get(id);
            if (entry) {
              clearTimeout(entry.timer);
              this.pendingRpc.delete(id);
              entry.resolve(msg);
            }
          } catch {
            // Ignore non-JSON lines
          }
        });

        proc.once("exit", () => {
          this.daemonProc = null;
          this.daemonReadyPromise = null;
          for (const [, p] of this.pendingRpc) {
            clearTimeout(p.timer);
            p.reject(new Error("macOS bridge daemon exited"));
          }
          this.pendingRpc.clear();
          if (!settled) {
            settled = true;
            resolve(false);
          }
        });

        setTimeout(() => {
          if (!settled) {
            settled = true;
            resolve(true); // Proceed even if ready line was missed
          }
        }, 1200);
      } catch {
        resolve(false);
      }
    });

    return this.daemonReadyPromise;
  }

  private async rpc(op: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const ready = await this.ensureDaemon();
    if (!ready || !this.daemonProc || this.daemonProc.killed) {
      throw new Error(`macOS native bridge daemon unavailable for op "${op}"`);
    }

    const id = ++this.rpcSeq;
    const resp = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpc.delete(id);
        reject(new Error(`macOS daemon RPC timeout: ${op}`));
      }, 8000);
      this.pendingRpc.set(id, { resolve, reject, timer });
      if (!this.daemonProc!.stdin.writable) {
        clearTimeout(timer);
        this.pendingRpc.delete(id);
        reject(new Error(`macOS daemon stdin closed: ${op}`));
        return;
      }
      this.daemonProc!.stdin.write(JSON.stringify({ id, op, ...params }) + "\n", (err) => {
        if (err) {
          clearTimeout(timer);
          this.pendingRpc.delete(id);
          reject(err);
        }
      });
    });

    if (resp.ok === false) {
      throw new Error(String(resp.error ?? `macOS bridge op "${op}" failed`));
    }
    return resp;
  }

  private async run(cmd: string, args: string[], maxBuffer = 16 * 1024 * 1024): Promise<string> {
    const { stdout } = await execFileAsync(cmd, args, { timeout: 8000, maxBuffer });
    return stdout.trim();
  }

  private async writeClipboard(text: string): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const proc = spawn("pbcopy", [], { stdio: ["pipe", "ignore", "pipe"] });
      let errText = "";
      proc.stderr.on("data", (chunk) => (errText += String(chunk)));
      proc.stdin.on("error", () => {});
      proc.once("error", reject);
      proc.once("exit", (code) => {
        if (code === 0) resolve();
        else reject(new Error(errText.trim() || `pbcopy exited with ${code}`));
      });
      proc.stdin.end(text, "utf8");
    });
  }

  async captureSnapshot(
    drawCursorInVideo: boolean,
    options?: CaptureSnapshotOptions
  ): Promise<DesktopSnapshot> {
    this.frameSeq += 1;
    const somEnabled = options?.somEnabled ?? true;
    const focusWindowCrop = options?.focusWindowCrop ?? true;

    if (this.bridgePath) {
      try {
        const maxEdge = options?.maxImageEdge ?? 1280;
        const quality = options?.jpegQuality ?? 0.55;
        const resp = await this.rpc("snapshot", {
          cursor: drawCursorInVideo,
          maxEdge,
          quality,
          somEnabled,
          focusWindowCrop
        });
        const parsed = (resp?.data ?? null) as BridgeSnapshotJSON | null;
        if (parsed) {
          this.displayOrigin = {
            x: parsed.displayOriginX ?? 0,
            y: parsed.displayOriginY ?? 0
          };
          this.cursor = { x: parsed.cursorX, y: parsed.cursorY };
          const frontmostWindow: WindowInfo | null = parsed.frontmost
            ? {
                id: parsed.frontmost.id,
                app: parsed.frontmost.app,
                bundleId: parsed.frontmost.bundleId || undefined,
                title: parsed.frontmost.title,
                x: parsed.frontmost.x ?? 0,
                y: parsed.frontmost.y ?? 0,
                width: parsed.frontmost.width ?? parsed.width,
                height: parsed.frontmost.height ?? parsed.height,
                focused: true,
                hasSecureInput: parsed.frontmost.hasSecureInput
              }
            : null;

          return {
            timestamp: Date.now(),
            dimensions: {
              width: parsed.width,
              height: parsed.height,
              scaleFactor: parsed.scaleFactor
            },
            cursor: { ...this.cursor },
            frontmostWindow,
            windows: frontmostWindow ? [frontmostWindow] : [],
            elements: parsed.elements ?? [],
            frameDataUrl: parsed.frameDataUrl,
            frameSeq: this.frameSeq,
            cursorComposited: parsed.cursorComposited,
            cropRegion: parsed.cropRegion
          };
        }
      } catch {
        // Fallback below if daemon snapshot temporarily failed
      }
    }

    let frontmostWindow: WindowInfo | null = null;
    try {
      const appInfo = await this.run("osascript", [
        "-e",
        'tell application "System Events" to set p to first application process whose frontmost is true',
        "-e",
        'return (name of p) & "|" & (bundle identifier of p)'
      ]);
      const [app, bundleId] = appInfo.split("|");
      frontmostWindow = {
        id: bundleId || app,
        app: app || "macOS",
        bundleId: bundleId || undefined,
        title: app || "macOS",
        x: 0,
        y: 0,
        width: 1440,
        height: 900,
        focused: true
      };
    } catch {
      // Non-macOS or missing permission
    }

    let frameDataUrl: string | undefined;
    try {
      const tmp = path.join(resolveSafeTmpDir(), `opendive_mac_${process.pid}.jpg`);
      const flags = drawCursorInVideo ? ["-x", "-C", "-t", "jpg", tmp] : ["-x", "-t", "jpg", tmp];
      await this.run("screencapture", flags);
      if (fs.existsSync(tmp)) {
        frameDataUrl = `data:image/jpeg;base64,${fs.readFileSync(tmp).toString("base64")}`;
        fs.unlinkSync(tmp);
      }
    } catch {
      // Fallback
    }

    return {
      timestamp: Date.now(),
      dimensions: { width: 1440, height: 900, scaleFactor: 2 },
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
    const global = this.toGlobalPoint(x, y);
    if (this.bridgePath) {
      await this.rpc("move", { x: global.x, y: global.y });
      return;
    }
    await this.run("cliclick", [`m:${global.x},${global.y}`]);
  }

  async click(x: number, y: number, button: MouseButton, count: number): Promise<void> {
    this.cursor = { x: Math.round(x), y: Math.round(y) };
    const global = this.toGlobalPoint(x, y);
    if (this.bridgePath) {
      await this.rpc("click", { x: global.x, y: global.y, button, count });
      return;
    }
    const verb = button === "right" ? "rc" : count >= 2 ? "dc" : "c";
    await this.run("cliclick", [`${verb}:${global.x},${global.y}`]);
  }

  async mouseDown(x: number, y: number, button: MouseButton): Promise<void> {
    this.cursor = { x: Math.round(x), y: Math.round(y) };
    const global = this.toGlobalPoint(x, y);
    if (this.bridgePath) {
      await this.rpc("down", { x: global.x, y: global.y, button });
      return;
    }
    await this.run("cliclick", [`dd:${global.x},${global.y}`]);
  }

  async mouseUp(x: number, y: number, button: MouseButton): Promise<void> {
    this.cursor = { x: Math.round(x), y: Math.round(y) };
    const global = this.toGlobalPoint(x, y);
    if (this.bridgePath) {
      await this.rpc("up", { x: global.x, y: global.y, button });
      return;
    }
    await this.run("cliclick", [`du:${global.x},${global.y}`]);
  }

  async drag(from: Point, to: Point): Promise<void> {
    this.cursor = { x: Math.round(to.x), y: Math.round(to.y) };
    const gFrom = this.toGlobalPoint(from.x, from.y);
    const gTo = this.toGlobalPoint(to.x, to.y);
    if (this.bridgePath) {
      await this.rpc("drag", {
        x1: gFrom.x,
        y1: gFrom.y,
        x2: gTo.x,
        y2: gTo.y
      });
      return;
    }
    await this.mouseDown(from.x, from.y, "left");
    await this.mouseUp(to.x, to.y, "left");
  }

  async scroll(dy: number, dx: number): Promise<void> {
    if (this.bridgePath) {
      await this.rpc("scroll", { dy: Math.round(dy), dx: Math.round(dx) });
      return;
    }
    const dir = dy >= 0 ? "down" : "up";
    await this.run("osascript", [
      "-e",
      `tell application "System Events" to key code ${dir === "down" ? 125 : 126}`
    ]);
  }

  async typeText(text: string, delayMs: number): Promise<void> {
    if (this.bridgePath) {
      await this.rpc("type", { text, delayMs });
      return;
    }
    const hasNonAsciiOrMultiline = /[^\x20-\x7e]/.test(text);
    if (hasNonAsciiOrMultiline) {
      const prev = await this.run("pbpaste", []).catch(() => "");
      await this.writeClipboard(text);
      try {
        await this.run("osascript", [
          "-e",
          'tell application "System Events" to keystroke "v" using {command down}'
        ]);
        await new Promise((r) => setTimeout(r, 150));
      } finally {
        await this.writeClipboard(prev).catch(() => {});
      }
      return;
    }
    const escaped = text.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    await this.run("osascript", [
      "-e",
      `tell application "System Events" to keystroke "${escaped}"`
    ]);
  }

  async pressKey(chord: string): Promise<void> {
    if (this.bridgePath) {
      await this.rpc("press", { chord });
      return;
    }
    const parts = chord.toLowerCase().split("+");
    const key = parts.pop() ?? "";
    const mods = parts
      .map((m) =>
        m === "cmd" ? "command down" : m === "ctrl" ? "control down" : m === "alt" ? "option down" : "shift down"
      )
      .join(", ");
    const clause = mods ? ` using {${mods}}` : "";
    await this.run("osascript", [
      "-e",
      `tell application "System Events" to keystroke "${key}"${clause}`
    ]);
  }

  async keyDown(_key: string): Promise<void> {}
  async keyUp(_key: string): Promise<void> {}

  async releaseAll(): Promise<void> {
    if (this.bridgePath) {
      await this.rpc("release").catch(() => {});
    }
  }

  async openApp(appName: string): Promise<void> {
    if (this.bridgePath) {
      await this.rpc("open", { app: appName });
      return;
    }
    const candidates = resolveMacOSAppCandidates(appName);
    let lastError: Error | null = null;
    for (const candidate of candidates) {
      try {
        await this.run("open", ["-a", candidate]);
        return;
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err));
      }
    }
    throw lastError ?? new Error(`Failed to open application "${appName}"`);
  }
}
