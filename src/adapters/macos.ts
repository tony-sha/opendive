// Native macOS Desktop Adapter with Persistent ScreenCaptureKit Daemon
// Maintains a single long-lived `opendive-mac-bridge daemon` process (ScreenCaptureKit 20 FPS
// change-gated frame cache in RAM -> <10ms snapshot latency, zero per-action process spawn).
// Translates image-space coordinates seamlessly across multi-monitor Retina layouts and
// propagates real OS/app-launch errors instead of swallowing them.

import crypto from "node:crypto";
import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { promisify } from "node:util";
import { evaluateAppGuardrailDetail, type AppGuardrailsConfig } from "../core/app-guardrails.js";
import {
  INPUT_AX_ROLES,
  isElectronOrBrowserWindow,
  resolveMacOSAppCandidates,
  shouldUseNativeAxPress,
  shouldUseNativeAxSetValue
} from "../core/hybrid-executor.js";
import type { ActionSnapshotSummary } from "../core/post-action-verify.js";
import { checkPrivacyShield, PROTECTED_APP_PATTERNS, PROTECTED_BUNDLE_IDS } from "../core/safety.js";
import { findSmallestAxElementAtPoint } from "../core/som.js";
import { resolveSafeTmpDir } from "../core/tmpdir.js";
import type {
  AxElement,
  CropRegion,
  DesktopSnapshot,
  DisplayInfo,
  MouseButton,
  Point,
  WindowInfo
} from "../core/types.js";
import { validateHttpUrl } from "./browser-bridge.js";
import {
  ensureMacBridgeBinary,
  getBridgeStatus as getResolverBridgeStatus,
  recordBridgeReady,
  type EnsureMacBridgeOptions
} from "./macos-bridge-resolver.js";
import type {
  AdapterGuardrailsPayload,
  AdapterPermissionsInfo,
  AxActionResult,
  AxPressTarget,
  AxSetValueOptions,
  BridgeStatusInfo,
  BridgeWindowItem,
  CaptureSnapshotOptions,
  ClickDispatchOptions,
  DesktopAdapter,
  ListWindowsOptions,
  PostKeyToPidOptions,
  PostTextToPidOptions,
  PostToPidResult,
  PressKeyDispatchOptions,
  ScrollDispatchOptions,
  TypeDispatchOptions
} from "./types.js";

const execFileAsync = promisify(execFile);

export { resolveMacOSAppCandidates };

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
  thumbnailDataUrl?: string;
  frameHash?: string;
  lastSampleHash?: string | number;
  privacyBlocked?: boolean;
  cursorComposited: boolean;
  cropRegion?: CropRegion;
  captureSource?: string;
  fps?: number;
  framesCaptured?: number;
  framesSkippedChangeGate?: number;
  displays?: DisplayInfo[];
  primaryImageWidth?: number;
  primaryImageHeight?: number;
  secondaryCollageHeight?: number;
}

export type MacExecFileFn = (
  file: string,
  args: readonly string[],
  options?: { timeout?: number; maxBuffer?: number }
) => Promise<{ stdout: string; stderr?: string }>;

export interface MacOSAdapterOptions {
  frontmostProbe?: () => Promise<WindowInfo | null>;
  execFile?: MacExecFileFn;
  disableBridge?: boolean;
  dataDir?: string;
  resolverOptions?: Partial<EnsureMacBridgeOptions>;
}

const UINT32_MAX = 4_294_967_295;

export function parseCanonicalCGWindowId(raw?: string | number | null): number | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === "number") {
    if (!Number.isInteger(raw) || raw <= 0 || raw > UINT32_MAX) return null;
    return raw;
  }
  const trimmed = raw.trim();
  if (!/^[1-9]\d*$/.test(trimmed)) return null;
  const num = Number(trimmed);
  if (!Number.isSafeInteger(num) || num <= 0 || num > UINT32_MAX) return null;
  return num;
}

export class BackgroundControlError extends Error {
  readonly code: string;
  readonly requiresForeground: boolean;
  readonly privacyBlocked: boolean;

  constructor(
    code: string,
    message: string,
    options?: { requiresForeground?: boolean; privacyBlocked?: boolean }
  ) {
    super(message);
    this.name = "BackgroundControlError";
    this.code = code;
    this.requiresForeground = Boolean(options?.requiresForeground);
    this.privacyBlocked = Boolean(options?.privacyBlocked);
  }
}

function isBackgroundOptions(options?: {
  background?: boolean;
  windowId?: string;
  pid?: number;
}): boolean {
  if (!options) return false;
  if (options.background === true) return true;
  if ((options.windowId !== undefined || options.pid !== undefined) && options.background !== false) {
    return true;
  }
  return false;
}

const FALLBACK_PROTECTED_BUNDLE_IDS = new Set<string>([
  ...Array.from(PROTECTED_BUNDLE_IDS).map((id) => id.toLowerCase()),
  "com.apple.keychainaccess",
  "com.apple.passwords",
  "com.apple.systempreferences",
  "com.apple.securityagent",
  "com.apple.localauthentication.uiagent",
  "com.apple.coreservicesuiagent",
  "com.apple.usernotificationcenter",
  "com.apple.loginwindow",
  "com.apple.screensaver.engine",
  "com.lastpass.lastpass"
]);

function normalizeGuardrailsPayload(payload?: AdapterGuardrailsPayload | null): Required<AdapterGuardrailsPayload> {
  const dedupe = (list?: string[]): string[] => {
    if (!Array.isArray(list)) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of list) {
      if (typeof item !== "string") continue;
      const trimmed = item.trim();
      if (!trimmed) continue;
      const lower = trimmed.toLowerCase();
      if (seen.has(lower)) continue;
      seen.add(lower);
      out.push(trimmed);
    }
    return out;
  };
  return {
    blockedBundleIds: dedupe(payload?.blockedBundleIds),
    blockedAppNames: dedupe(payload?.blockedAppNames),
    blockedTitlePatterns: dedupe(payload?.blockedTitlePatterns)
  };
}

const JXA_FRONTMOST_SCRIPT = `
ObjC.import("AppKit");
var app = $.NSWorkspace.sharedWorkspace.frontmostApplication;
if (!app) {
  JSON.stringify(null);
} else {
  var name = app.localizedName ? String(ObjC.unwrap(app.localizedName)) : "";
  var bid = app.bundleIdentifier ? String(ObjC.unwrap(app.bundleIdentifier)) : "";
  JSON.stringify({ app: name, bundleId: bid, pid: Number(app.processIdentifier) });
}
`.trim();

const JXA_KEYBOARD_SCRIPT = `
function run(argv) {
  var mode = String(argv[0] || "press");
  var keyRaw = String(argv[1] || "");
  var mods = [];
  try { mods = JSON.parse(String(argv[2] || "[]")); } catch (_) {}
  var se = Application("System Events");
  var KEY_CODES = {
    "return": 36, "enter": 36, "tab": 48, "space": 49,
    "delete": 51, "backspace": 51, "escape": 53, "esc": 53,
    "left": 123, "right": 124, "down": 125, "up": 126,
    "home": 115, "end": 119, "pageup": 116, "pagedown": 121,
    "forwarddelete": 117
  };
  var MOD_KEYS = {
    "cmd": "command down", "command": "command down",
    "ctrl": "control down", "control": "control down",
    "alt": "option down", "option": "option down",
    "shift": "shift down"
  };
  var lower = keyRaw.toLowerCase();
  if (mode === "type") {
    se.keystroke(keyRaw);
    return "ok";
  }
  if (mode === "keydown" || mode === "keyup") {
    var modNames = {
      "cmd": "command", "command": "command",
      "ctrl": "control", "control": "control",
      "alt": "option", "option": "option",
      "shift": "shift"
    };
    var mName = modNames[lower];
    if (mName) {
      if (mode === "keydown") se.keyDown(mName);
      else se.keyUp(mName);
      return "ok";
    }
    var code = KEY_CODES[lower];
    if (typeof code === "number") {
      if (mode === "keydown") se.keyDown(code);
      else se.keyUp(code);
      return "ok";
    }
    if (keyRaw.length === 1) {
      if (mode === "keydown") se.keyDown(keyRaw);
      else se.keyUp(keyRaw);
      return "ok";
    }
    throw new Error("Unsupported key for " + mode + ": " + keyRaw);
  }
  var usingMods = [];
  for (var i = 0; i < mods.length; i++) {
    var mapped = MOD_KEYS[String(mods[i]).toLowerCase()];
    if (mapped) usingMods.push(mapped);
  }
  var keyCode = KEY_CODES[lower];
  if (typeof keyCode === "number") {
    if (usingMods.length > 0) se.keyCode(keyCode, { using: usingMods });
    else se.keyCode(keyCode);
  } else {
    if (usingMods.length > 0) se.keystroke(keyRaw, { using: usingMods });
    else se.keystroke(keyRaw);
  }
  return "ok";
}
`.trim();

function cropRegionsMatch(a?: CropRegion | null, b?: CropRegion | null): boolean {
  if (!a || !b) return false;
  return (
    Math.abs(a.x - b.x) <= 2 &&
    Math.abs(a.y - b.y) <= 2 &&
    Math.abs(a.width - b.width) <= 2 &&
    Math.abs(a.height - b.height) <= 2
  );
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
  private windowOrigins = new Map<string, Point>();
  private lastElements: AxElement[] = [];
  private lastFrontmost: WindowInfo | null = null;
  private bridgePath: string | null;
  private readonly explicitBridgePath?: string;
  private readonly disableBridge: boolean;
  private readonly dataDir?: string;
  private readonly resolverOptions?: Partial<EnsureMacBridgeOptions>;
  private readonly frontmostProbe?: () => Promise<WindowInfo | null>;
  private readonly execFileFn: MacExecFileFn;
  private lastGuardrails: Required<AdapterGuardrailsPayload> | null = null;

  // Persistent ScreenCaptureKit RPC daemon state
  private daemonProc: ChildProcessWithoutNullStreams | null = null;
  private daemonReadyPromise: Promise<boolean> | null = null;
  private rpcSeq = 0;
  private pendingRpc = new Map<
    number,
    { resolve: (val: Record<string, unknown>) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }
  >();

  constructor(explicitBridgePath?: string, options?: MacOSAdapterOptions) {
    this.explicitBridgePath = explicitBridgePath;
    this.disableBridge = Boolean(options?.disableBridge);
    this.dataDir = options?.dataDir;
    this.resolverOptions = options?.resolverOptions;
    this.bridgePath = this.disableBridge ? null : resolveMacBridgePath(explicitBridgePath);
    if (this.bridgePath) {
      recordBridgeReady(this.bridgePath, {
        source: this.explicitBridgePath ? "explicit" : "bundle"
      });
    }
    this.frontmostProbe = options?.frontmostProbe;
    this.execFileFn = options?.execFile ?? execFileAsync;
  }

  getBridgeStatus(): BridgeStatusInfo {
    const resolverStatus = getResolverBridgeStatus();
    if (this.disableBridge) {
      return resolverStatus.compiling
        ? resolverStatus
        : {
            ...resolverStatus,
            state: "fallback",
            bridgePath: null,
            source: "none",
            compiling: false
          };
    }
    if (this.bridgePath && resolverStatus.state !== "compiling" && resolverStatus.state !== "ready") {
      return recordBridgeReady(this.bridgePath, {
        source: this.explicitBridgePath ? "explicit" : "bundle"
      });
    }
    return resolverStatus;
  }

  private isScriptMockBridge(): boolean {
    if (!this.bridgePath) return false;
    return /\.(?:m?js|cjs|sh)$/i.test(this.bridgePath);
  }

  private evaluatePreCaptureBlock(
    frontmostWindow: WindowInfo | null,
    options?: CaptureSnapshotOptions
  ): DesktopSnapshot["privacyBlocked"] | null {
    const privacy = checkPrivacyShield(frontmostWindow, options?.privacyShield ?? true);
    if (privacy.blocked) {
      return {
        reason: privacy.reason ?? "Privacy Shield active",
        app: privacy.app ?? frontmostWindow?.app ?? "Unknown",
        bundleId: privacy.bundleId ?? frontmostWindow?.bundleId
      };
    }
    if (options?.guardrails) {
      const guardrail = evaluateAppGuardrailDetail(
        {
          appName: frontmostWindow?.app,
          bundleId: frontmostWindow?.bundleId,
          windowTitle: frontmostWindow?.title
        },
        options.guardrails
      );
      if (guardrail.decision === "block") {
        return {
          reason: guardrail.reason ?? "Blocked by app guardrail",
          app: frontmostWindow?.app ?? "Unknown",
          bundleId: frontmostWindow?.bundleId
        };
      }
    }
    return null;
  }

  private buildPrivacyBlockedSnapshot(
    frontmostWindow: WindowInfo | null,
    privacyBlocked: NonNullable<DesktopSnapshot["privacyBlocked"]>
  ): DesktopSnapshot {
    this.lastFrontmost = frontmostWindow;
    this.lastElements = [];
    return {
      timestamp: Date.now(),
      dimensions: {
        width: frontmostWindow?.width ?? 1440,
        height: frontmostWindow?.height ?? 900,
        scaleFactor: 2
      },
      cursor: { ...this.cursor },
      frontmostWindow,
      windows: frontmostWindow ? [frontmostWindow] : [],
      elements: [],
      frameDataUrl: undefined,
      frameSeq: this.frameSeq,
      cursorComposited: false,
      privacyBlocked
    };
  }

  async getFrontmostWindow(): Promise<WindowInfo | null> {
    if (this.frontmostProbe) {
      return await this.frontmostProbe();
    }
    if (this.bridgePath && !this.isScriptMockBridge()) {
      try {
        const raw = await this.run(this.bridgePath, ["frontmost"], undefined, 1500);
        const parsed = JSON.parse(raw) as {
          app?: string;
          bundleId?: string;
          title?: string;
          id?: string;
          x?: number;
          y?: number;
          width?: number;
          height?: number;
          hasSecureInput?: boolean;
        };
        if (parsed && (parsed.app || parsed.bundleId)) {
          return {
            id: parsed.id ?? (parsed.bundleId || parsed.app || "frontmost"),
            ...(typeof (parsed as { pid?: unknown }).pid === "number"
              ? { pid: (parsed as { pid: number }).pid }
              : {}),
            app: parsed.app || parsed.bundleId || "macOS",
            bundleId: parsed.bundleId || undefined,
            title: parsed.title ?? parsed.app ?? "",
            x: parsed.x ?? 0,
            y: parsed.y ?? 0,
            width: parsed.width ?? 1440,
            height: parsed.height ?? 900,
            focused: true,
            hasSecureInput: Boolean(parsed.hasSecureInput)
          };
        }
      } catch {
        // Fall through to lightweight JXA query
      }
    }
    if (process.platform !== "darwin") return null;
    try {
      const raw = await this.run("osascript", ["-l", "JavaScript", "-e", JXA_FRONTMOST_SCRIPT], undefined, 1500);
      const parsed = JSON.parse(raw) as { app?: string; bundleId?: string } | null;
      if (!parsed || (!parsed.app && !parsed.bundleId)) return null;
      return {
        id: parsed.bundleId || parsed.app || "frontmost",
        app: parsed.app || "macOS",
        bundleId: parsed.bundleId || undefined,
        title: parsed.app || "macOS",
        x: 0,
        y: 0,
        width: 1440,
        height: 900,
        focused: true
      };
    } catch {
      return null;
    }
  }

  hasNativeBridge(): boolean {
    return this.bridgePath !== null;
  }

  private setWindowOrigin(windowId: string, origin: Point): void {
    if (this.windowOrigins.has(windowId)) {
      this.windowOrigins.delete(windowId);
    }
    this.windowOrigins.set(windowId, origin);
    if (this.windowOrigins.size > 32) {
      const oldest = this.windowOrigins.keys().next().value;
      if (oldest !== undefined) {
        this.windowOrigins.delete(oldest);
      }
    }
  }

  private toWindowGlobalPoint(windowId: string | undefined, x: number, y: number): Point {
    const origin = (windowId ? this.windowOrigins.get(windowId) : undefined) ?? { x: 0, y: 0 };
    return {
      x: Math.round(x + origin.x),
      y: Math.round(y + origin.y)
    };
  }

  async listWindows(options?: ListWindowsOptions): Promise<WindowInfo[]> {
    if (!this.bridgePath) {
      return [];
    }
    const params: Record<string, unknown> = {};
    if (options?.app) params.app = options.app;
    if (typeof options?.includeMinimized === "boolean") {
      params.includeMinimized = options.includeMinimized;
    }
    if (typeof options?.includePrivacyBlocked === "boolean") {
      params.includePrivacyBlocked = options.includePrivacyBlocked;
    }

    const resp = await this.rpcRaw("list-windows", params);
    if (resp.ok === false) {
      throw new BackgroundControlError(
        typeof resp.code === "string" ? resp.code : "WINDOW_NOT_FOUND",
        String(resp.error ?? "list-windows failed")
      );
    }
    const data = (resp.data ?? {}) as { windows?: BridgeWindowItem[] };
    const rawList = Array.isArray(data.windows) ? data.windows : [];
    const includePrivacyBlocked = options?.includePrivacyBlocked !== false;
    const includeMinimized = options?.includeMinimized !== false;
    const appFilter = options?.app?.trim().toLowerCase() ?? "";

    const out: WindowInfo[] = [];
    for (const item of rawList) {
      const parsedWid = parseCanonicalCGWindowId(item.cgWindowId ?? item.windowId);
      const canonicalId = parsedWid !== null ? String(parsedWid) : String(item.windowId ?? "");
      if (!canonicalId) continue;

      const candidate: WindowInfo = {
        id: canonicalId,
        ...(parsedWid !== null ? { cgWindowId: parsedWid } : {}),
        ...(typeof item.pid === "number" ? { pid: item.pid } : {}),
        ...(typeof item.displayId === "number" ? { displayId: item.displayId } : {}),
        app: item.app || item.bundleId || "macOS",
        bundleId: item.bundleId || undefined,
        title: item.privacyBlocked ? "" : (item.title ?? ""),
        x: item.privacyBlocked ? 0 : (item.bounds?.x ?? 0),
        y: item.privacyBlocked ? 0 : (item.bounds?.y ?? 0),
        width: item.privacyBlocked ? 0 : (item.bounds?.width ?? 0),
        height: item.privacyBlocked ? 0 : (item.bounds?.height ?? 0),
        focused: Boolean(item.isFrontmost),
        isOnScreen: Boolean(item.isOnScreen),
        minimized: Boolean(item.minimized),
        privacyBlocked: Boolean(item.privacyBlocked),
        isPrivateOrIncognito: Boolean(item.isPrivateOrIncognito),
        hasSecureInput: Boolean(item.hasSecureInput)
      };

      // Secondary Node-side privacy & guardrail filtering (fail-closed)
      const bidLower = (candidate.bundleId ?? "").trim().toLowerCase();
      const nodeBlocked =
        Boolean(item.privacyBlocked) ||
        (bidLower !== "" && FALLBACK_PROTECTED_BUNDLE_IDS.has(bidLower)) ||
        checkPrivacyShield({ ...candidate, hasSecureInput: false }, true).blocked ||
        this.matchesDaemonGuardrails(candidate) !== null;

      if (candidate.minimized && !includeMinimized) continue;
      if (nodeBlocked && !includePrivacyBlocked) continue;

      const finalized: WindowInfo = nodeBlocked
        ? {
            ...candidate,
            title: "",
            x: 0,
            y: 0,
            width: 0,
            height: 0,
            privacyBlocked: true
          }
        : candidate;

      if (appFilter) {
        const hay = `${finalized.app} ${finalized.bundleId ?? ""} ${finalized.privacyBlocked ? "" : finalized.title}`.toLowerCase();
        if (!hay.includes(appFilter)) continue;
      }

      out.push(finalized);
    }
    return out;
  }

  private toGlobalPoint(x: number, y: number): Point {
    return {
      x: Math.round(x + this.displayOrigin.x),
      y: Math.round(y + this.displayOrigin.y)
    };
  }

  dispose(): void {
    for (const [, pending] of this.pendingRpc) {
      clearTimeout(pending.timer);
      pending.reject(new Error("macOS adapter disposed"));
    }
    this.pendingRpc.clear();
    if (this.daemonProc && !this.daemonProc.killed) {
      this.daemonProc.kill();
    }
    this.daemonProc = null;
    this.daemonReadyPromise = null;
  }

  async ensureBridge(): Promise<BridgeStatusInfo> {
    if (this.disableBridge) {
      return {
        state: "fallback",
        bridgePath: null,
        expectedHash: "",
        actualHash: null,
        hashMatched: false,
        bridgeVersion: null,
        capabilities: [],
        source: "none",
        compiling: false
      };
    }
    const status = await ensureMacBridgeBinary({
      ...this.resolverOptions,
      explicitBridgePath: this.explicitBridgePath ?? this.resolverOptions?.explicitBridgePath,
      dataDir: this.dataDir ?? this.resolverOptions?.dataDir
    });
    if (status.bridgePath && status.bridgePath !== this.bridgePath) {
      if (this.daemonProc) {
        this.dispose();
      }
      this.bridgePath = status.bridgePath;
    }
    return status;
  }

  async setBlockedApps(guardrails: AdapterGuardrailsPayload): Promise<void> {
    const normalized = normalizeGuardrailsPayload(guardrails);
    this.lastGuardrails = normalized;
    if (this.bridgePath && this.daemonProc && !this.daemonProc.killed) {
      try {
        await this.rpcRaw("set-guardrails", {
          blockedBundleIds: normalized.blockedBundleIds,
          blockedAppNames: normalized.blockedAppNames,
          blockedTitlePatterns: normalized.blockedTitlePatterns
        });
      } catch {
        // Guardrails remain cached and will be re-sent on next daemon start/respawn
      }
    }
  }

  async getPermissions(): Promise<AdapterPermissionsInfo> {
    if (this.bridgePath) {
      try {
        const resp = await this.rpcRaw("permissions");
        if (resp.ok === true) {
          recordBridgeReady(this.bridgePath, {
            source: this.explicitBridgePath ? "explicit" : "bundle"
          });
          return {
            screenRecording: Boolean(resp.screenRecording),
            accessibility: Boolean(resp.accessibility),
            secureEventInput: Boolean(resp.secureEventInput),
            pid: typeof resp.pid === "number" ? resp.pid : undefined,
            source: "bridge"
          };
        }
        return {
          screenRecording: false,
          accessibility: false,
          secureEventInput: false,
          source: "fallback",
          error: String(resp.error ?? "permissions RPC failed")
        };
      } catch (err) {
        return {
          screenRecording: false,
          accessibility: false,
          secureEventInput: false,
          source: "fallback",
          error: err instanceof Error ? err.message : String(err)
        };
      }
    }
    return {
      screenRecording: false,
      accessibility: false,
      secureEventInput: false,
      source: "fallback",
      error: "macOS native bridge binary is not available"
    };
  }

  private matchesDaemonGuardrails(win: WindowInfo | null): string | null {
    if (!win || !this.lastGuardrails) return null;
    const bid = (win.bundleId ?? "").trim().toLowerCase();
    if (bid && this.lastGuardrails.blockedBundleIds.some((r) => r.toLowerCase() === bid)) {
      return `Blocked by app guardrail bundleId "${win.bundleId}"`;
    }
    const appName = (win.app ?? "").trim().toLowerCase();
    if (appName && this.lastGuardrails.blockedAppNames.some((r) => r.toLowerCase() === appName)) {
      return `Blocked by app guardrail application "${win.app}"`;
    }
    const title = (win.title ?? "").trim().toLowerCase();
    if (title) {
      const matched = this.lastGuardrails.blockedTitlePatterns.find((p) =>
        title.includes(p.toLowerCase())
      );
      if (matched) {
        return `Blocked by app guardrail title pattern "${matched}"`;
      }
    }
    return null;
  }

  private async assertFallbackPrivacyAllowed(targetApp?: string): Promise<void> {
    if (targetApp) {
      const candidates = resolveMacOSAppCandidates(targetApp);
      const allTerms = [targetApp, ...candidates]
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
      for (const term of allTerms) {
        if (FALLBACK_PROTECTED_BUNDLE_IDS.has(term)) {
          throw new Error(`Blocked by Privacy Shield: protected application "${targetApp}"`);
        }
        if (PROTECTED_APP_PATTERNS.some((re) => re.test(term))) {
          throw new Error(`Blocked by Privacy Shield: protected application "${targetApp}"`);
        }
        if (this.lastGuardrails) {
          if (this.lastGuardrails.blockedBundleIds.some((r) => r.toLowerCase() === term)) {
            throw new Error(`Blocked by app guardrail: "${targetApp}"`);
          }
          if (this.lastGuardrails.blockedAppNames.some((r) => r.toLowerCase() === term)) {
            throw new Error(`Blocked by app guardrail: "${targetApp}"`);
          }
        }
      }
    }

    const liveFrontmost = await this.getFrontmostWindow().catch(() => null);
    const win = liveFrontmost ?? this.lastFrontmost;
    if (!win) return;

    if (win.bundleId && FALLBACK_PROTECTED_BUNDLE_IDS.has(win.bundleId.trim().toLowerCase())) {
      throw new Error(`Blocked by Privacy Shield: protected app "${win.bundleId}"`);
    }
    const privacy = checkPrivacyShield(win, true);
    if (privacy.blocked) {
      throw new Error(privacy.reason ?? "Blocked by Privacy Shield");
    }
    const guardrailReason = this.matchesDaemonGuardrails(win);
    if (guardrailReason) {
      throw new Error(guardrailReason);
    }
  }

  private writeRawRpcToProc(
    proc: ChildProcessWithoutNullStreams,
    op: string,
    params: Record<string, unknown> = {},
    timeoutMs = 8000
  ): Promise<Record<string, unknown>> {
    const id = ++this.rpcSeq;
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpc.delete(id);
        reject(new Error(`macOS daemon RPC timeout: ${op}`));
      }, timeoutMs);
      this.pendingRpc.set(id, { resolve, reject, timer });
      if (!proc.stdin.writable) {
        clearTimeout(timer);
        this.pendingRpc.delete(id);
        reject(new Error(`macOS daemon stdin closed: ${op}`));
        return;
      }
      proc.stdin.write(JSON.stringify({ id, op, ...params }) + "\n", (err) => {
        if (err) {
          clearTimeout(timer);
          this.pendingRpc.delete(id);
          reject(err);
        }
      });
    });
  }

  private ensureDaemon(): Promise<boolean> {
    if (!this.bridgePath) return Promise.resolve(false);
    if (this.daemonProc && !this.daemonProc.killed && this.daemonReadyPromise) {
      return this.daemonReadyPromise;
    }

    this.daemonReadyPromise = new Promise<boolean>((resolve) => {
      let settled = false;
      const finishReady = (proc: ChildProcessWithoutNullStreams, ok: boolean): void => {
        if (settled) return;
        settled = true;
        if (!ok || !this.lastGuardrails) {
          resolve(ok);
          return;
        }
        const g = this.lastGuardrails;
        this.writeRawRpcToProc(
          proc,
          "set-guardrails",
          {
            blockedBundleIds: g.blockedBundleIds,
            blockedAppNames: g.blockedAppNames,
            blockedTitlePatterns: g.blockedTitlePatterns
          },
          2000
        )
          .then((resp) => resolve(resp.ok === true))
          .catch(() => resolve(false));
      };

      try {
        const proc = spawn(this.bridgePath!, ["daemon", "20"], { stdio: ["pipe", "pipe", "pipe"] });
        proc.stderr.resume();
        proc.on("error", () => {
          this.daemonProc = null;
          this.daemonReadyPromise = null;
          finishReady(proc, false);
        });
        proc.stdin.on("error", () => {});
        proc.stdout.on("error", () => {});
        proc.stderr.on("error", () => {});
        this.daemonProc = proc;

        const rl = readline.createInterface({ input: proc.stdout });
        rl.on("line", (line) => {
          try {
            const msg = JSON.parse(line) as Record<string, unknown>;
            if (!settled && msg.ready === true) {
              finishReady(proc, true);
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
          finishReady(proc, false);
        });

        setTimeout(() => {
          if (!settled) {
            finishReady(proc, true); // Proceed even if ready line was missed
          }
        }, 1200);
      } catch {
        resolve(false);
      }
    });

    return this.daemonReadyPromise;
  }

  private async rpcRaw(op: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const ready = await this.ensureDaemon();
    if (!ready || !this.daemonProc || this.daemonProc.killed) {
      throw new Error(`macOS native bridge daemon unavailable for op "${op}"`);
    }
    return await this.writeRawRpcToProc(this.daemonProc, op, params, 8000);
  }

  private async rpc(op: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const resp = await this.rpcRaw(op, params);
    if (resp.ok === false) {
      throw new Error(String(resp.error ?? `macOS bridge op "${op}" failed`));
    }
    return resp;
  }

  private async run(
    cmd: string,
    args: string[],
    maxBuffer = 16 * 1024 * 1024,
    timeout = 8000
  ): Promise<string> {
    const { stdout } = await this.execFileFn(cmd, args, { timeout, maxBuffer });
    return stdout.trim();
  }

  private async cropFrameDataUrl(
    frameDataUrl: string,
    logicalWidth: number,
    logicalHeight: number,
    region: CropRegion
  ): Promise<string> {
    if (process.platform !== "darwin" || !frameDataUrl.startsWith("data:image/")) {
      return frameDataUrl;
    }
    const match = frameDataUrl.match(/^data:image\/([a-zA-Z0-9+.-]+);base64,(.+)$/);
    if (!match || logicalWidth <= 0 || logicalHeight <= 0) {
      return frameDataUrl;
    }
    const ext = match[1].toLowerCase() === "png" ? "png" : "jpg";
    const tmpDir = resolveSafeTmpDir();
    const stamp = `${process.pid}_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
    const inPath = path.join(tmpDir, `opendive_crop_in_${stamp}.${ext}`);
    const cropPath = path.join(tmpDir, `opendive_crop_mid_${stamp}.${ext}`);
    const outPath = path.join(tmpDir, `opendive_crop_out_${stamp}.jpg`);

    try {
      fs.writeFileSync(inPath, Buffer.from(match[2], "base64"), { mode: 0o600 });
      const dimsOut = await this.run("sips", ["-g", "pixelWidth", "-g", "pixelHeight", inPath]);
      const wMatch = dimsOut.match(/pixelWidth:\s*(\d+)/);
      const hMatch = dimsOut.match(/pixelHeight:\s*(\d+)/);
      const srcW = wMatch ? Number(wMatch[1]) : 0;
      const srcH = hMatch ? Number(hMatch[1]) : 0;
      if (srcW <= 0 || srcH <= 0) return frameDataUrl;

      const scaleX = srcW / logicalWidth;
      const scaleY = srcH / logicalHeight;
      const pxX = Math.max(0, Math.min(srcW - 1, Math.round(region.x * scaleX)));
      const pxY = Math.max(0, Math.min(srcH - 1, Math.round(region.y * scaleY)));
      const pxW = Math.max(1, Math.min(srcW - pxX, Math.round(region.width * scaleX)));
      const pxH = Math.max(1, Math.min(srcH - pxY, Math.round(region.height * scaleY)));
      const targetW = Math.max(1, Math.round(region.imageWidth ?? region.width * (region.zoomFactor ?? 2)));
      const targetH = Math.max(1, Math.round(region.imageHeight ?? region.height * (region.zoomFactor ?? 2)));

      await this.run("sips", [
        "--cropToHeightWidth",
        String(pxH),
        String(pxW),
        "--cropOffset",
        String(pxY),
        String(pxX),
        inPath,
        "--out",
        cropPath
      ]);
      await this.run("sips", [
        "-z",
        String(targetH),
        String(targetW),
        "-s",
        "format",
        "jpeg",
        "-s",
        "formatOptions",
        "78",
        cropPath,
        "--out",
        outPath
      ]);
      if (fs.existsSync(outPath)) {
        return `data:image/jpeg;base64,${fs.readFileSync(outPath).toString("base64")}`;
      }
      return frameDataUrl;
    } catch {
      return frameDataUrl;
    } finally {
      for (const f of [inPath, cropPath, outPath]) {
        try {
          if (fs.existsSync(f)) fs.unlinkSync(f);
        } catch {}
      }
    }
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
    const isBg = isBackgroundOptions(options);
    if (isBg) {
      let targetCgWid: number | null = null;
      if (options?.windowId !== undefined) {
        targetCgWid = parseCanonicalCGWindowId(options.windowId);
        if (targetCgWid === null) {
          throw new BackgroundControlError(
            "WINDOW_NOT_FOUND",
            `Invalid windowId "${options.windowId}": expected positive decimal CGWindowID`
          );
        }
      }
      if (options?.pid !== undefined && (!Number.isInteger(options.pid) || options.pid <= 1)) {
        throw new BackgroundControlError(
          "INVALID_TARGET_PID",
          `Invalid target pid "${options.pid}"`
        );
      }
      if (!this.bridgePath) {
        throw new BackgroundControlError(
          "REQUIRES_FOREGROUND",
          "macOS native bridge required for background window snapshot",
          { requiresForeground: true }
        );
      }
      const params: Record<string, unknown> = {
        maxEdge: options?.maxImageEdge ?? 1280,
        quality: options?.jpegQuality ?? 0.6,
        somEnabled: options?.somEnabled ?? true,
        includeThumbnail: false,
        skipAxElements: Boolean(options?.skipAxElements),
        includeMenuBar: Boolean(options?.includeMenuBar)
      };
      if (targetCgWid !== null) {
        params.windowId = String(targetCgWid);
        params.targetWindowId = targetCgWid;
      }
      if (typeof options?.pid === "number") {
        params.pid = options.pid;
        params.targetPid = options.pid;
      }
      if (typeof options?.maxBase64Chars === "number" && options.maxBase64Chars > 0) {
        params.maxBase64Chars = options.maxBase64Chars;
      }

      const resp = await this.rpcRaw("window-snapshot", params);
      if (resp.ok === false) {
        throw new BackgroundControlError(
          typeof resp.code === "string" ? resp.code : "WINDOW_CAPTURE_FAILED",
          String(resp.error ?? "Background window snapshot failed"),
          {
            requiresForeground: Boolean(resp.requiresForeground),
            privacyBlocked: resp.code === "PRIVACY_BLOCKED"
          }
        );
      }
      const parsed = (resp.data ?? null) as (BridgeSnapshotJSON & {
        windowId?: string;
        captureScope?: "window" | "screen";
        targetWindow?: BridgeSnapshotJSON["frontmost"] & { cgWindowId?: number; isPrivateOrIncognito?: boolean };
      }) | null;
      if (!parsed) {
        throw new BackgroundControlError("WINDOW_CAPTURE_FAILED", "Empty window-snapshot response");
      }

      const rawTarget = parsed.targetWindow ?? parsed.frontmost;
      const canonicalWid =
        (parsed.windowId && parseCanonicalCGWindowId(parsed.windowId) !== null
          ? String(parseCanonicalCGWindowId(parsed.windowId))
          : null) ??
        (rawTarget?.id && parseCanonicalCGWindowId(rawTarget.id) !== null
          ? String(parseCanonicalCGWindowId(rawTarget.id))
          : null) ??
        (targetCgWid !== null ? String(targetCgWid) : undefined);

      const targetWindow: WindowInfo | null = rawTarget
        ? {
            id: canonicalWid ?? rawTarget.id,
            ...(canonicalWid ? { cgWindowId: Number(canonicalWid) } : {}),
            ...(typeof rawTarget.pid === "number" ? { pid: rawTarget.pid } : {}),
            app: rawTarget.app,
            bundleId: rawTarget.bundleId || undefined,
            title: rawTarget.privacyBlocked ? "" : rawTarget.title,
            x: rawTarget.privacyBlocked ? 0 : (rawTarget.x ?? parsed.displayOriginX ?? 0),
            y: rawTarget.privacyBlocked ? 0 : (rawTarget.y ?? parsed.displayOriginY ?? 0),
            width: rawTarget.privacyBlocked ? 0 : (rawTarget.width ?? parsed.width),
            height: rawTarget.privacyBlocked ? 0 : (rawTarget.height ?? parsed.height),
            focused: false,
            privacyBlocked: Boolean(rawTarget.privacyBlocked),
            hasSecureInput: false,
            isPrivateOrIncognito: Boolean(
              (rawTarget as { isPrivateOrIncognito?: boolean }).isPrivateOrIncognito
            )
          }
        : null;

      if (canonicalWid && !parsed.privacyBlocked) {
        this.setWindowOrigin(canonicalWid, {
          x: parsed.displayOriginX ?? targetWindow?.x ?? 0,
          y: parsed.displayOriginY ?? targetWindow?.y ?? 0
        });
      }

      // Secondary Node-side privacy/guardrail check (exempt global secureEventInput flag per layered policy)
      const nodePrivacy =
        parsed.privacyBlocked || rawTarget?.privacyBlocked
          ? {
              reason: typeof resp.error === "string" ? resp.error : "Privacy Shield active",
              app: targetWindow?.app ?? "Unknown",
              bundleId: targetWindow?.bundleId
            }
          : this.evaluatePreCaptureBlock(
              targetWindow ? { ...targetWindow, hasSecureInput: false } : null,
              options
            );

      if (nodePrivacy) {
        return {
          timestamp: Date.now(),
          dimensions: { width: 0, height: 0, scaleFactor: 1 },
          cursor: { ...this.cursor },
          frontmostWindow: null,
          targetWindow: targetWindow
            ? { ...targetWindow, title: "", x: 0, y: 0, width: 0, height: 0, privacyBlocked: true }
            : null,
          captureScope: "window",
          windows: [],
          elements: [],
          frameDataUrl: undefined,
          frameSeq: this.frameSeq,
          cursorComposited: false,
          privacyBlocked: nodePrivacy
        };
      }

      const elements: AxElement[] = (Array.isArray(parsed.elements) ? parsed.elements : []).map((el) => ({
        ...el,
        ...(canonicalWid ? { windowId: canonicalWid } : {})
      }));

      return {
        timestamp: Date.now(),
        dimensions: {
          width: parsed.width,
          height: parsed.height,
          scaleFactor: parsed.scaleFactor
        },
        ...(typeof parsed.displayId === "number" ? { displayId: parsed.displayId } : {}),
        cursor: { ...this.cursor },
        frontmostWindow: null,
        targetWindow,
        captureScope: "window",
        windows: targetWindow ? [targetWindow] : [],
        elements,
        frameDataUrl: parsed.frameDataUrl,
        ...(parsed.thumbnailDataUrl ? { thumbnailDataUrl: parsed.thumbnailDataUrl } : {}),
        ...(parsed.frameHash ? { frameHash: parsed.frameHash } : {}),
        frameSeq: this.frameSeq,
        cursorComposited: false
      };
    }

    const somEnabled = options?.somEnabled ?? true;
    const requestedCrop = options?.cropRegion;
    const focusWindowCrop = requestedCrop ? (options?.focusWindowCrop ?? false) : (options?.focusWindowCrop ?? true);

    // Pre-capture Privacy Shield & blockedApps check BEFORE triggering any screen capture or /tmp write
    const shouldPrecheckBridge =
      Boolean(this.frontmostProbe) ||
      (Boolean(this.bridgePath) &&
        !this.isScriptMockBridge() &&
        (Boolean(options?.guardrails?.blockedApps?.length) || options?.privacyShield !== false));

    if (this.bridgePath) {
      if (shouldPrecheckBridge) {
        const preFrontmost = await this.getFrontmostWindow().catch(() => null);
        if (preFrontmost) {
          const blocked = this.evaluatePreCaptureBlock(preFrontmost, options);
          if (blocked) {
            return this.buildPrivacyBlockedSnapshot(preFrontmost, blocked);
          }
        }
      }
      try {
        const maxEdge = options?.maxImageEdge ?? (options?.liveFrame ? 1024 : 1280);
        const quality = options?.jpegQuality ?? (options?.liveFrame ? 0.58 : 0.55);
        const rpcParams: Record<string, unknown> = {
          cursor: drawCursorInVideo,
          maxEdge,
          maxWidth: maxEdge,
          quality,
          somEnabled,
          focusWindowCrop,
          includeSecondaryDisplays:
            Boolean(options?.includeSecondaryDisplays) || options?.displayTarget === "all"
        };
        if (options?.displayTarget) {
          rpcParams.displayTarget = options.displayTarget;
        }
        if (typeof options?.maxBase64Chars === "number" && options.maxBase64Chars > 0) {
          rpcParams.maxBase64Chars = options.maxBase64Chars;
        }
        if (options?.skipAxElements) {
          rpcParams.skipAxElements = true;
        }
        if (requestedCrop) {
          rpcParams.cropRegion = requestedCrop;
        }
        if (options?.guardrails?.blockedApps?.length) {
          rpcParams.blockedApps = options.guardrails.blockedApps;
        }
        let resp: Record<string, unknown> | null = null;
        if (options?.liveFrame && !requestedCrop) {
          try {
            resp = await this.rpc("live-frame", rpcParams);
          } catch {
            resp = null;
          }
        }
        if (!resp) {
          resp = await this.rpc("snapshot", rpcParams);
        }
        const parsed = (resp?.data ?? null) as BridgeSnapshotJSON | null;
        if (parsed) {
          this.displayOrigin = {
            x: parsed.displayOriginX ?? 0,
            y: parsed.displayOriginY ?? 0
          };
          this.cursor = { x: parsed.cursorX, y: parsed.cursorY };
          this.lastElements = Array.isArray(parsed.elements) ? parsed.elements : [];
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
          this.lastFrontmost = frontmostWindow;

          const postBlocked =
            parsed.privacyBlocked || parsed.frontmost?.privacyBlocked
              ? {
                  reason: "Privacy Shield active",
                  app: parsed.frontmost?.app ?? "Unknown",
                  bundleId: parsed.frontmost?.bundleId || undefined
                }
              : this.evaluatePreCaptureBlock(frontmostWindow, options);
          if (postBlocked) {
            return this.buildPrivacyBlockedSnapshot(frontmostWindow, postBlocked);
          }

          let finalFrameUrl = parsed.frameDataUrl;
          let finalCropRegion = parsed.cropRegion;
          if (requestedCrop) {
            if (parsed.cropRegion && cropRegionsMatch(parsed.cropRegion, requestedCrop)) {
              finalCropRegion = { ...requestedCrop, ...parsed.cropRegion };
            } else if (parsed.cropRegion) {
              finalCropRegion = {
                ...(typeof requestedCrop.zoomFactor === "number"
                  ? { zoomFactor: requestedCrop.zoomFactor }
                  : {}),
                ...parsed.cropRegion
              };
            } else {
              if (finalFrameUrl) {
                finalFrameUrl = await this.cropFrameDataUrl(
                  finalFrameUrl,
                  parsed.width,
                  parsed.height,
                  requestedCrop
                );
              }
              finalCropRegion = requestedCrop;
            }
          }

          const frameHash =
            typeof parsed.frameHash === "string" && parsed.frameHash.length > 0
              ? parsed.frameHash
              : parsed.lastSampleHash !== undefined
                ? String(parsed.lastSampleHash)
                : parsed.captureSource === "ScreenCaptureKit" &&
                    typeof parsed.framesCaptured === "number" &&
                    parsed.framesCaptured > 0
                  ? `sck:${parsed.displayId ?? 0}:${parsed.framesCaptured}`
                  : undefined;

          return {
            timestamp: Date.now(),
            dimensions: {
              width: parsed.width,
              height: parsed.height,
              scaleFactor: parsed.scaleFactor
            },
            ...(typeof parsed.displayId === "number" ? { displayId: parsed.displayId } : {}),
            ...(Array.isArray(parsed.displays) ? { displays: parsed.displays } : {}),
            ...(typeof parsed.primaryImageWidth === "number"
              ? { primaryImageWidth: parsed.primaryImageWidth }
              : {}),
            ...(typeof parsed.primaryImageHeight === "number"
              ? { primaryImageHeight: parsed.primaryImageHeight }
              : {}),
            ...(typeof parsed.secondaryCollageHeight === "number"
              ? { secondaryCollageHeight: parsed.secondaryCollageHeight }
              : {}),
            cursor: { ...this.cursor },
            frontmostWindow,
            windows: frontmostWindow ? [frontmostWindow] : [],
            elements: parsed.elements ?? [],
            frameDataUrl: finalFrameUrl,
            ...(parsed.thumbnailDataUrl ? { thumbnailDataUrl: parsed.thumbnailDataUrl } : {}),
            ...(frameHash ? { frameHash } : {}),
            frameSeq: this.frameSeq,
            cursorComposited: parsed.cursorComposited,
            cropRegion: finalCropRegion
          };
        }
      } catch {
        // Fallback below if daemon snapshot temporarily failed
      }
    }

    let frontmostWindow: WindowInfo | null = null;
    if (this.frontmostProbe) {
      frontmostWindow = await this.frontmostProbe().catch(() => null);
    }
    if (!frontmostWindow) {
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
    }

    const fallbackBlocked = this.evaluatePreCaptureBlock(frontmostWindow, options);
    if (fallbackBlocked) {
      return this.buildPrivacyBlockedSnapshot(frontmostWindow, fallbackBlocked);
    }

    let frameDataUrl: string | undefined;
    try {
      const tmp = path.join(resolveSafeTmpDir(), `opendive_mac_${process.pid}.jpg`);
      const flags = drawCursorInVideo ? ["-x", "-C", "-t", "jpg", tmp] : ["-x", "-t", "jpg", tmp];
      await this.run("screencapture", flags);
      if (fs.existsSync(tmp)) {
        await this.run("sips", ["--resampleHeightWidthMax", "1440", tmp]).catch(() => "");
        frameDataUrl = `data:image/jpeg;base64,${fs.readFileSync(tmp).toString("base64")}`;
        fs.unlinkSync(tmp);
      }
    } catch {
      // Fallback
    }

    if (requestedCrop && frameDataUrl) {
      frameDataUrl = await this.cropFrameDataUrl(frameDataUrl, 1440, 900, requestedCrop);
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
      cursorComposited: drawCursorInVideo,
      ...(requestedCrop ? { cropRegion: requestedCrop } : {})
    };
  }

  async move(x: number, y: number): Promise<void> {
    this.cursor = { x: Math.round(x), y: Math.round(y) };
    const global = this.toGlobalPoint(x, y);
    if (this.bridgePath) {
      await this.rpc("move", { x: global.x, y: global.y });
      return;
    }
    await this.assertFallbackPrivacyAllowed();
    await this.run("cliclick", [`m:${global.x},${global.y}`]);
  }

  private findElementAt(x: number, y: number): AxElement | undefined {
    return findSmallestAxElementAtPoint(this.lastElements, x, y);
  }

  async axPress(target: AxPressTarget): Promise<AxActionResult> {
    const isBg = isBackgroundOptions(target);
    let parsedWid: number | null = null;
    if (target.windowId !== undefined) {
      parsedWid = parseCanonicalCGWindowId(target.windowId);
      if (parsedWid === null) {
        return {
          ok: false,
          fallbackNeeded: false,
          code: "WINDOW_NOT_FOUND",
          reason: `Invalid windowId "${target.windowId}": expected positive decimal CGWindowID`
        };
      }
    }
    if (target.pid !== undefined && (!Number.isInteger(target.pid) || target.pid <= 1)) {
      return {
        ok: false,
        fallbackNeeded: false,
        code: "INVALID_TARGET_PID",
        reason: `Invalid target pid "${target.pid}"`
      };
    }
    if (!this.bridgePath) {
      return isBg
        ? {
            ok: false,
            fallbackNeeded: false,
            code: "REQUIRES_FOREGROUND",
            requiresForeground: true,
            reason: "macOS native bridge required for background ax-press"
          }
        : { ok: false, fallbackNeeded: true, reason: "macOS native bridge unavailable" };
    }
    const params: Record<string, unknown> = {};
    if (typeof target.x === "number" && typeof target.y === "number") {
      const g = isBg
        ? this.toWindowGlobalPoint(parsedWid !== null ? String(parsedWid) : undefined, target.x, target.y)
        : this.toGlobalPoint(target.x, target.y);
      params.x = g.x;
      params.y = g.y;
    }
    if (target.role) params.role = target.role;
    if (target.title) params.title = target.title;
    if (typeof target.index === "number") params.index = target.index;
    if (parsedWid !== null) {
      params.windowId = String(parsedWid);
      params.targetWindowId = parsedWid;
    }
    if (typeof target.pid === "number") {
      params.pid = target.pid;
      params.targetPid = target.pid;
    }
    if (isBg) params.background = true;
    if (target.includeMenuBar) params.includeMenuBar = true;

    try {
      const resp = await this.rpcRaw("ax-press", params);
      if (resp.ok === true) {
        const data = (resp.data ?? {}) as Record<string, unknown>;
        return {
          ok: true,
          fallbackNeeded: false,
          method: typeof data.method === "string" ? data.method : "ax-press",
          role: typeof data.role === "string" ? data.role : target.role,
          title: typeof data.title === "string" ? data.title : target.title
        };
      }
      const code = typeof resp.code === "string" && resp.code.length > 0 ? resp.code : undefined;
      return {
        ok: false,
        fallbackNeeded: isBg ? false : resp.fallbackNeeded !== false,
        ...(code ? { code } : {}),
        ...(resp.requiresForeground === true || code === "REQUIRES_FOREGROUND"
          ? { requiresForeground: true }
          : {}),
        ...(code === "PRIVACY_BLOCKED" ? { privacyBlocked: true } : {}),
        reason: String(resp.error ?? "ax-press failed")
      };
    } catch (err) {
      return {
        ok: false,
        fallbackNeeded: !isBg,
        ...(isBg ? { code: "REQUIRES_FOREGROUND", requiresForeground: true } : {}),
        reason: err instanceof Error ? err.message : String(err)
      };
    }
  }

  async axSetValue(text: string, options?: AxSetValueOptions): Promise<AxActionResult> {
    const isBg = isBackgroundOptions(options);
    let parsedWid: number | null = null;
    if (options?.windowId !== undefined) {
      parsedWid = parseCanonicalCGWindowId(options.windowId);
      if (parsedWid === null) {
        return {
          ok: false,
          fallbackNeeded: false,
          code: "WINDOW_NOT_FOUND",
          reason: `Invalid windowId "${options.windowId}": expected positive decimal CGWindowID`
        };
      }
    }
    if (options?.pid !== undefined && (!Number.isInteger(options.pid) || options.pid <= 1)) {
      return {
        ok: false,
        fallbackNeeded: false,
        code: "INVALID_TARGET_PID",
        reason: `Invalid target pid "${options.pid}"`
      };
    }
    if (!this.bridgePath) {
      return isBg
        ? {
            ok: false,
            fallbackNeeded: false,
            code: "REQUIRES_FOREGROUND",
            requiresForeground: true,
            reason: "macOS native bridge required for background ax-set-value"
          }
        : { ok: false, fallbackNeeded: true, reason: "macOS native bridge unavailable" };
    }
    const params: Record<string, unknown> = {
      text,
      focus: isBg ? false : (options?.focus ?? true),
      submit: options?.submit ?? false
    };
    if (typeof options?.x === "number" && typeof options?.y === "number") {
      const g = isBg
        ? this.toWindowGlobalPoint(parsedWid !== null ? String(parsedWid) : undefined, options.x, options.y)
        : this.toGlobalPoint(options.x, options.y);
      params.x = g.x;
      params.y = g.y;
    }
    if (options?.role) params.role = options.role;
    if (options?.title) params.title = options.title;
    if (typeof options?.index === "number") params.index = options.index;
    if (parsedWid !== null) {
      params.windowId = String(parsedWid);
      params.targetWindowId = parsedWid;
    }
    if (typeof options?.pid === "number") {
      params.pid = options.pid;
      params.targetPid = options.pid;
    }
    if (isBg) params.background = true;

    try {
      const resp = await this.rpcRaw("ax-set-value", params);
      if (resp.ok === true) {
        const data = (resp.data ?? {}) as Record<string, unknown>;
        return {
          ok: true,
          fallbackNeeded: false,
          method: typeof data.method === "string" ? data.method : "ax-set-value",
          role: typeof data.role === "string" ? data.role : options?.role,
          title: typeof data.title === "string" ? data.title : options?.title
        };
      }
      const code = typeof resp.code === "string" && resp.code.length > 0 ? resp.code : undefined;
      return {
        ok: false,
        fallbackNeeded: isBg ? false : resp.fallbackNeeded !== false,
        ...(code ? { code } : {}),
        ...(resp.requiresForeground === true || code === "REQUIRES_FOREGROUND"
          ? { requiresForeground: true }
          : {}),
        ...(code === "PRIVACY_BLOCKED" ? { privacyBlocked: true } : {}),
        reason: String(resp.error ?? "ax-set-value failed")
      };
    } catch (err) {
      return {
        ok: false,
        fallbackNeeded: !isBg,
        ...(isBg ? { code: "REQUIRES_FOREGROUND", requiresForeground: true } : {}),
        reason: err instanceof Error ? err.message : String(err)
      };
    }
  }

  async postKeyToPid(options: PostKeyToPidOptions): Promise<PostToPidResult> {
    if (!Number.isInteger(options.pid) || options.pid <= 1) {
      return {
        ok: false,
        code: "INVALID_TARGET_PID",
        error: `Invalid target pid "${options.pid}"`
      };
    }
    let parsedWid: number | null = null;
    if (options.windowId !== undefined) {
      parsedWid = parseCanonicalCGWindowId(options.windowId);
      if (parsedWid === null) {
        return {
          ok: false,
          code: "WINDOW_NOT_FOUND",
          error: `Invalid windowId "${options.windowId}": expected positive decimal CGWindowID`
        };
      }
    }
    if (!this.bridgePath) {
      return {
        ok: false,
        code: "REQUIRES_FOREGROUND",
        requiresForeground: true,
        error: "macOS native bridge required for post-key-to-pid"
      };
    }
    const params: Record<string, unknown> = {
      pid: options.pid,
      targetPid: options.pid,
      key: options.key,
      modifiers: Array.isArray(options.modifiers) ? options.modifiers : []
    };
    if (parsedWid !== null) {
      params.windowId = String(parsedWid);
      params.targetWindowId = parsedWid;
    }
    const resp = await this.rpcRaw("post-key-to-pid", params);
    if (resp.ok === true) {
      return { ok: true, method: "post_to_pid" };
    }
    const code = typeof resp.code === "string" && resp.code.length > 0 ? resp.code : undefined;
    return {
      ok: false,
      ...(code ? { code } : {}),
      ...(resp.requiresForeground === true || code === "REQUIRES_FOREGROUND"
        ? { requiresForeground: true }
        : {}),
      ...(resp.privacyBlocked === true || code === "PRIVACY_BLOCKED"
        ? { privacyBlocked: true }
        : {}),
      error: String(resp.error ?? "post-key-to-pid failed")
    };
  }

  async postTextToPid(options: PostTextToPidOptions): Promise<PostToPidResult> {
    if (!Number.isInteger(options.pid) || options.pid <= 1) {
      return {
        ok: false,
        code: "INVALID_TARGET_PID",
        error: `Invalid target pid "${options.pid}"`
      };
    }
    let parsedWid: number | null = null;
    if (options.windowId !== undefined) {
      parsedWid = parseCanonicalCGWindowId(options.windowId);
      if (parsedWid === null) {
        return {
          ok: false,
          code: "WINDOW_NOT_FOUND",
          error: `Invalid windowId "${options.windowId}": expected positive decimal CGWindowID`
        };
      }
    }
    if (!this.bridgePath) {
      return {
        ok: false,
        code: "REQUIRES_FOREGROUND",
        requiresForeground: true,
        error: "macOS native bridge required for post-text-to-pid"
      };
    }
    const params: Record<string, unknown> = {
      pid: options.pid,
      targetPid: options.pid,
      text: options.text
    };
    if (parsedWid !== null) {
      params.windowId = String(parsedWid);
      params.targetWindowId = parsedWid;
    }
    const resp = await this.rpcRaw("post-text-to-pid", params);
    if (resp.ok === true) {
      return { ok: true, method: "post_to_pid" };
    }
    const code = typeof resp.code === "string" && resp.code.length > 0 ? resp.code : undefined;
    return {
      ok: false,
      ...(code ? { code } : {}),
      ...(resp.requiresForeground === true || code === "REQUIRES_FOREGROUND"
        ? { requiresForeground: true }
        : {}),
      ...(resp.privacyBlocked === true || code === "PRIVACY_BLOCKED"
        ? { privacyBlocked: true }
        : {}),
      error: String(resp.error ?? "post-text-to-pid failed")
    };
  }

  async openUrl(url: string): Promise<void> {
    const validated = validateHttpUrl(url);
    if (!validated.ok) {
      throw new Error(`Blocked unsafe URL in openUrl: ${validated.error}`);
    }
    if (this.bridgePath) {
      await this.rpc("open-url", { url: validated.url });
      return;
    }
    await this.assertFallbackPrivacyAllowed();
    await this.run("open", [validated.url]);
  }

  async click(
    x: number,
    y: number,
    button: MouseButton,
    count: number,
    options?: ClickDispatchOptions
  ): Promise<void> {
    const isBg = isBackgroundOptions(options);
    if (isBg) {
      if (button !== "left" || count !== 1) {
        throw new BackgroundControlError(
          "REQUIRES_FOREGROUND",
          "Background click only supports single left AX press",
          { requiresForeground: true }
        );
      }
      if (!this.bridgePath) {
        throw new BackgroundControlError(
          "REQUIRES_FOREGROUND",
          "macOS native bridge required for background click",
          { requiresForeground: true }
        );
      }
      const axRes = await this.axPress({
        x,
        y,
        role: options?.element?.role,
        title: options?.element?.label,
        index: options?.somId ?? options?.element?.somId,
        windowId: options?.windowId,
        pid: options?.pid,
        background: true,
        allowGlobalFallback: false
      });
      if (axRes.ok) {
        return;
      }
      throw new BackgroundControlError(
        typeof axRes.code === "string" ? axRes.code : "REQUIRES_FOREGROUND",
        axRes.reason ?? "Background click requires foreground interaction",
        {
          requiresForeground: Boolean(axRes.requiresForeground || !axRes.code),
          privacyBlocked: Boolean(axRes.privacyBlocked || axRes.code === "PRIVACY_BLOCKED")
        }
      );
    }

    this.cursor = { x: Math.round(x), y: Math.round(y) };

    if (this.bridgePath && !options?.skipAx && button === "left" && count === 1) {
      const hit = options?.element ?? this.findElementAt(x, y);
      if (shouldUseNativeAxPress(hit, this.lastFrontmost)) {
        const axRes = await this.axPress({
          x,
          y,
          role: hit?.role,
          title: hit?.label,
          index: options?.somId ?? hit?.somId
        });
        if (axRes.ok) {
          return;
        }
        if (axRes.fallbackNeeded === false) {
          throw new Error(axRes.reason ?? "Action blocked by Privacy Shield");
        }
      }
    }

    const global = this.toGlobalPoint(x, y);
    if (this.bridgePath) {
      await this.rpc("click", { x: global.x, y: global.y, button, count });
      return;
    }
    await this.assertFallbackPrivacyAllowed();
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
    await this.assertFallbackPrivacyAllowed();
    await this.run("cliclick", [`dd:${global.x},${global.y}`]);
  }

  async mouseUp(x: number, y: number, button: MouseButton): Promise<void> {
    this.cursor = { x: Math.round(x), y: Math.round(y) };
    const global = this.toGlobalPoint(x, y);
    if (this.bridgePath) {
      await this.rpc("up", { x: global.x, y: global.y, button });
      return;
    }
    await this.assertFallbackPrivacyAllowed();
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
    await this.assertFallbackPrivacyAllowed();
    await this.mouseDown(from.x, from.y, "left");
    await this.mouseUp(to.x, to.y, "left");
  }

  async scroll(dy: number, dx: number, options?: ScrollDispatchOptions): Promise<void> {
    if (isBackgroundOptions(options)) {
      throw new BackgroundControlError(
        "REQUIRES_FOREGROUND",
        "Background scroll on native window requires CDP or foreground focus",
        { requiresForeground: true }
      );
    }
    if (this.bridgePath) {
      await this.rpc("scroll", { dy: Math.round(dy), dx: Math.round(dx) });
      return;
    }
    await this.assertFallbackPrivacyAllowed();
    const dir = dy >= 0 ? "down" : "up";
    await this.run("osascript", [
      "-e",
      `tell application "System Events" to key code ${dir === "down" ? 125 : 126}`
    ]);
  }

  async typeText(text: string, delayMs: number, options?: TypeDispatchOptions): Promise<void> {
    if (isBackgroundOptions(options)) {
      if (!this.bridgePath) {
        throw new BackgroundControlError(
          "REQUIRES_FOREGROUND",
          "macOS native bridge required for background text input",
          { requiresForeground: true }
        );
      }
      if (options?.skipAx) {
        throw new BackgroundControlError(
          "REQUIRES_FOREGROUND",
          "Background text input without AX must use postTextToPid or CDP",
          { requiresForeground: true }
        );
      }
      const hit = options?.element;
      const axRes = await this.axSetValue(text, {
        x: options?.x ?? (hit ? Math.round(hit.x + hit.width / 2) : undefined),
        y: options?.y ?? (hit ? Math.round(hit.y + hit.height / 2) : undefined),
        role: hit?.role,
        title: hit?.label,
        index: options?.somId ?? hit?.somId,
        focus: false,
        submit: options?.submit ?? false,
        windowId: options?.windowId,
        pid: options?.pid,
        background: true,
        allowGlobalFallback: false
      });
      if (axRes.ok) {
        return;
      }
      throw new BackgroundControlError(
        typeof axRes.code === "string" ? axRes.code : "REQUIRES_FOREGROUND",
        axRes.reason ?? "Background text input requires foreground interaction",
        {
          requiresForeground: Boolean(axRes.requiresForeground || !axRes.code),
          privacyBlocked: Boolean(axRes.privacyBlocked || axRes.code === "PRIVACY_BLOCKED")
        }
      );
    }

    if (this.bridgePath && !options?.skipAx && !isElectronOrBrowserWindow(this.lastFrontmost)) {
      const hit =
        options?.element ??
        (typeof options?.x === "number" && typeof options?.y === "number"
          ? this.findElementAt(options.x, options.y)
          : undefined);
      const axAllowed = hit
        ? shouldUseNativeAxSetValue(hit, this.lastFrontmost)
        : options?.preferAx === true || options?.somId !== undefined;
      const shouldTryAx =
        axAllowed &&
        (options?.preferAx === true ||
          options?.somId !== undefined ||
          (hit !== undefined && INPUT_AX_ROLES.has(hit.role.toLowerCase())));
      if (shouldTryAx) {
        const axRes = await this.axSetValue(text, {
          x: options?.x ?? (hit ? Math.round(hit.x + hit.width / 2) : undefined),
          y: options?.y ?? (hit ? Math.round(hit.y + hit.height / 2) : undefined),
          role: hit?.role,
          title: hit?.label,
          index: options?.somId ?? hit?.somId,
          focus: true,
          submit: options?.submit ?? false
        });
        if (axRes.ok) {
          return;
        }
        if (axRes.fallbackNeeded === false) {
          throw new Error(axRes.reason ?? "Action blocked by Privacy Shield");
        }
      }
    }

    if (this.bridgePath) {
      await this.rpc("type", { text, delayMs });
      return;
    }
    await this.assertFallbackPrivacyAllowed();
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
    await this.run("osascript", [
      "-l",
      "JavaScript",
      "-e",
      JXA_KEYBOARD_SCRIPT,
      "--",
      "type",
      text,
      "[]"
    ]);
  }

  async pressKey(chord: string, options?: PressKeyDispatchOptions): Promise<void> {
    if (isBackgroundOptions(options)) {
      throw new BackgroundControlError(
        "REQUIRES_FOREGROUND",
        "Background key press must use postKeyToPid or CDP",
        { requiresForeground: true }
      );
    }
    if (this.bridgePath) {
      await this.rpc("press", { chord });
      return;
    }
    await this.assertFallbackPrivacyAllowed();
    const parts = chord.split("+").map((p) => p.trim()).filter(Boolean);
    const key = parts.pop() ?? "";
    if (!key) {
      throw new Error(`Invalid key chord: "${chord}"`);
    }
    await this.run("osascript", [
      "-l",
      "JavaScript",
      "-e",
      JXA_KEYBOARD_SCRIPT,
      "--",
      "press",
      key,
      JSON.stringify(parts)
    ]);
  }

  async keyDown(key: string): Promise<void> {
    const cleanKey = key.trim();
    if (!cleanKey) throw new Error("keyDown requires a key name");
    if (this.bridgePath) {
      try {
        await this.rpc("keydown", { key: cleanKey });
        return;
      } catch (err) {
        if (err instanceof Error && !/unknown op/i.test(err.message)) {
          throw err;
        }
      }
    }
    await this.assertFallbackPrivacyAllowed();
    await this.run("osascript", [
      "-l",
      "JavaScript",
      "-e",
      JXA_KEYBOARD_SCRIPT,
      "--",
      "keydown",
      cleanKey,
      "[]"
    ]);
  }

  async keyUp(key: string): Promise<void> {
    const cleanKey = key.trim();
    if (!cleanKey) throw new Error("keyUp requires a key name");
    if (this.bridgePath) {
      try {
        await this.rpc("keyup", { key: cleanKey });
        return;
      } catch (err) {
        if (err instanceof Error && !/unknown op/i.test(err.message)) {
          throw err;
        }
      }
    }
    await this.assertFallbackPrivacyAllowed();
    await this.run("osascript", [
      "-l",
      "JavaScript",
      "-e",
      JXA_KEYBOARD_SCRIPT,
      "--",
      "keyup",
      cleanKey,
      "[]"
    ]);
  }

  async releaseAll(): Promise<void> {
    if (this.bridgePath) {
      await this.rpc("release").catch(() => {});
    }
  }

  async getFocusedState(options?: { blockedApps?: string[] }): Promise<ActionSnapshotSummary | null> {
    if (!this.bridgePath) return null;
    try {
      const resp = await this.rpcRaw("focused-state", {
        ...(options?.blockedApps?.length ? { blockedApps: options.blockedApps } : {})
      });
      if (resp.ok !== true || !resp.data || typeof resp.data !== "object") {
        return null;
      }
      const d = resp.data as {
        app?: string;
        bundleId?: string;
        windowTitle?: string | null;
        privacyBlocked?: boolean;
        redacted?: boolean;
        role?: string | null;
        title?: string | null;
        value?: string | null;
        focusedElement?: {
          role?: string;
          title?: string | null;
          value?: string | null;
          redacted?: boolean;
        } | null;
      };
      if (d.privacyBlocked) {
        return {
          appName: d.app ?? "",
          bundleId: d.bundleId ?? "",
          windowTitle: null,
          inputValue: undefined,
          focusedElement: null,
          timestamp: Date.now()
        };
      }
      const fe = d.focusedElement;
      const role = fe?.role ?? d.role ?? undefined;
      const label = (fe?.title ?? d.title ?? undefined) || undefined;
      const isRedacted = Boolean(d.redacted || fe?.redacted);
      const rawVal = isRedacted ? undefined : (fe?.value ?? d.value ?? undefined);
      const inputValue = typeof rawVal === "string" ? rawVal : undefined;
      return {
        appName: d.app ?? "",
        bundleId: d.bundleId ?? "",
        windowTitle: d.windowTitle ?? undefined,
        ...(inputValue !== undefined ? { inputValue } : {}),
        focusedElement: role
          ? {
              role,
              label,
              ...(inputValue !== undefined ? { value: inputValue } : {}),
              focused: true
            }
          : null,
        timestamp: Date.now()
      };
    } catch {
      return null;
    }
  }

  async openApp(appName: string): Promise<void> {
    const candidates = resolveMacOSAppCandidates(appName);
    let lastError: Error | null = null;
    if (this.bridgePath) {
      for (const candidate of candidates) {
        try {
          await this.rpc("open", { app: candidate });
          return;
        } catch (err) {
          lastError = err instanceof Error ? err : new Error(String(err));
          if (/privacy|blocked\b|guardrail/i.test(lastError.message)) {
            throw lastError;
          }
        }
      }
      throw lastError ?? new Error(`Failed to open application "${appName}"`);
    }
    await this.assertFallbackPrivacyAllowed(appName);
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
