// macOS Privacy Permissions Aggregation & Whitelisted System Settings Opener
// Tracks the 4 core macOS permissions (Screen Recording, Accessibility, Microphone, Speech Recognition),
// aggregates native reports from OpenDive.app to avoid Node vs .app TCC drift,
// and strictly validates deep-link targets before invoking `open`.

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { PlatformName } from "../core/types.js";

const execFileAsync = promisify(execFile);

export type PermissionKey =
  | "screenRecording"
  | "accessibility"
  | "microphone"
  | "speechRecognition";

export type PermissionStatus = "granted" | "denied" | "not_determined" | "unknown";

export const PERMISSION_KEYS: readonly PermissionKey[] = [
  "screenRecording",
  "accessibility",
  "microphone",
  "speechRecognition"
] as const;

export const PERMISSION_SETTINGS_URLS: Readonly<Record<PermissionKey, string>> = Object.freeze({
  screenRecording: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
  accessibility: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
  microphone: "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone",
  speechRecognition: "x-apple.systempreferences:com.apple.preference.security?Privacy_SpeechRecognition"
});

interface PermissionMeta {
  critical: boolean;
  name: { "zh-CN": string; "en-US": string };
  description: { "zh-CN": string; "en-US": string };
}

export const PERMISSION_METADATA: Readonly<Record<PermissionKey, PermissionMeta>> = Object.freeze({
  screenRecording: {
    critical: true,
    name: {
      "zh-CN": "屏幕录制",
      "en-US": "Screen Recording"
    },
    description: {
      "zh-CN": "用于实时查看桌面画面、识别窗口元素与视觉闭环操作。",
      "en-US": "Required to observe desktop contents and inspect UI elements in real time."
    }
  },
  accessibility: {
    critical: true,
    name: {
      "zh-CN": "辅助功能",
      "en-US": "Accessibility"
    },
    description: {
      "zh-CN": "用于读取应用控件树，并安全模拟鼠标点击与键盘输入。",
      "en-US": "Required to inspect app UI trees and perform mouse/keyboard actions."
    }
  },
  microphone: {
    critical: false,
    name: {
      "zh-CN": "麦克风",
      "en-US": "Microphone"
    },
    description: {
      "zh-CN": "用于原生悬浮条实时语音指令输入与双向语音对话。",
      "en-US": "Used for live voice commands and two-way voice conversation."
    }
  },
  speechRecognition: {
    critical: false,
    name: {
      "zh-CN": "语音识别",
      "en-US": "Speech Recognition"
    },
    description: {
      "zh-CN": "用于在无实时语音网关时通过 macOS 本地听写转写语音指令。",
      "en-US": "Used for local macOS dictation fallback when Realtime Voice is offline."
    }
  }
});

export interface PermissionItem {
  key: PermissionKey;
  status: PermissionStatus;
  critical: boolean;
  name: { "zh-CN": string; "en-US": string };
  description: { "zh-CN": string; "en-US": string };
  settingsUrl: string;
}

export interface PermissionsStateResponse {
  platform: PlatformName;
  osPlatform: string;
  supported: boolean;
  allGranted: boolean;
  criticalGranted: boolean;
  ready: boolean;
  source: "native_app" | "server_probe" | "pending_native" | "non_macos";
  reportedAt: number | null;
  reportedBy: string | null;
  permissions: PermissionItem[];
}

export interface NativePermissionsReport {
  source?: string;
  bundleId?: string;
  reportedAt?: number;
  permissions: Partial<Record<string, unknown>>;
}

export interface OpenPermissionResult {
  ok: boolean;
  supported: boolean;
  permission?: PermissionKey;
  url?: string;
  error?: string;
}

export interface PermissionsManagerOptions {
  platform?: PlatformName;
  osPlatform?: NodeJS.Platform | string;
  openUrl?: (url: string) => Promise<void>;
  probePermissions?: () => Promise<Partial<Record<PermissionKey, PermissionStatus>>> | Partial<Record<PermissionKey, PermissionStatus>>;
  now?: () => number;
  reportTtlMs?: number;
}

export function isValidPermissionKey(value: unknown): value is PermissionKey {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(PERMISSION_SETTINGS_URLS, value);
}

export function normalizePermissionStatus(value: unknown): PermissionStatus {
  if (value === true) return "granted";
  if (value === false) return "denied";
  if (typeof value !== "string") return "unknown";

  const trimmed = value.trim();
  switch (trimmed) {
    case "granted":
    case "authorized":
      return "granted";
    case "denied":
    case "restricted":
      return "denied";
    case "not_determined":
    case "notDetermined":
      return "not_determined";
    case "unknown":
    default:
      return "unknown";
  }
}

async function defaultOpenUrl(url: string): Promise<void> {
  await execFileAsync("open", [url], { timeout: 5000 });
}

export class PermissionsManager {
  private readonly platform: PlatformName;
  private readonly osPlatform: string;
  private readonly openUrl: (url: string) => Promise<void>;
  private readonly probePermissions?: PermissionsManagerOptions["probePermissions"];
  private readonly now: () => number;
  private readonly reportTtlMs: number;

  private nativeReport: {
    statuses: Record<PermissionKey, PermissionStatus>;
    reportedAt: number;
    reportedBy: string;
  } | null = null;

  constructor(options: PermissionsManagerOptions = {}) {
    this.platform = options.platform ?? "sandbox";
    this.osPlatform = options.osPlatform ?? process.platform;
    this.openUrl = options.openUrl ?? defaultOpenUrl;
    this.probePermissions = options.probePermissions;
    this.now = options.now ?? (() => Date.now());
    this.reportTtlMs = options.reportTtlMs ?? 120_000;
  }

  private buildItems(statuses: Record<PermissionKey, PermissionStatus>): PermissionItem[] {
    return PERMISSION_KEYS.map((key) => {
      const meta = PERMISSION_METADATA[key];
      return {
        key,
        status: statuses[key],
        critical: meta.critical,
        name: { ...meta.name },
        description: { ...meta.description },
        settingsUrl: PERMISSION_SETTINGS_URLS[key]
      };
    });
  }

  private buildResponse(
    statuses: Record<PermissionKey, PermissionStatus>,
    source: PermissionsStateResponse["source"],
    reportedAt: number | null,
    reportedBy: string | null
  ): PermissionsStateResponse {
    const supported = this.osPlatform === "darwin";
    const items = this.buildItems(statuses);
    const allGranted = supported && items.every((item) => item.status === "granted");
    const criticalGranted =
      supported && items.filter((item) => item.critical).every((item) => item.status === "granted");

    return {
      platform: this.platform,
      osPlatform: this.osPlatform,
      supported,
      allGranted,
      criticalGranted,
      ready: supported ? allGranted : true,
      source,
      reportedAt,
      reportedBy,
      permissions: items
    };
  }

  reportNative(report: NativePermissionsReport): PermissionsStateResponse {
    const statuses: Record<PermissionKey, PermissionStatus> = {
      screenRecording: "unknown",
      accessibility: "unknown",
      microphone: "unknown",
      speechRecognition: "unknown"
    };

    for (const key of PERMISSION_KEYS) {
      if (report.permissions && Object.prototype.hasOwnProperty.call(report.permissions, key)) {
        statuses[key] = normalizePermissionStatus(report.permissions[key]);
      }
    }

    const reportedAt = typeof report.reportedAt === "number" && Number.isFinite(report.reportedAt)
      ? report.reportedAt
      : this.now();
    const reportedBy =
      (typeof report.source === "string" && report.source.trim()) ||
      (typeof report.bundleId === "string" && report.bundleId.trim()) ||
      "OpenDive.app";

    this.nativeReport = {
      statuses,
      reportedAt,
      reportedBy
    };

    if (this.osPlatform !== "darwin") {
      return this.buildResponse(
        {
          screenRecording: "unknown",
          accessibility: "unknown",
          microphone: "unknown",
          speechRecognition: "unknown"
        },
        "non_macos",
        null,
        null
      );
    }

    return this.buildResponse(statuses, "native_app", reportedAt, reportedBy);
  }

  async getState(): Promise<PermissionsStateResponse> {
    if (this.osPlatform !== "darwin") {
      return this.buildResponse(
        {
          screenRecording: "unknown",
          accessibility: "unknown",
          microphone: "unknown",
          speechRecognition: "unknown"
        },
        "non_macos",
        null,
        null
      );
    }

    if (this.nativeReport && this.now() - this.nativeReport.reportedAt <= this.reportTtlMs) {
      return this.buildResponse(
        this.nativeReport.statuses,
        "native_app",
        this.nativeReport.reportedAt,
        this.nativeReport.reportedBy
      );
    }

    if (this.probePermissions) {
      const probed = await this.probePermissions();
      const statuses: Record<PermissionKey, PermissionStatus> = {
        screenRecording: normalizePermissionStatus(probed.screenRecording),
        accessibility: normalizePermissionStatus(probed.accessibility),
        microphone: normalizePermissionStatus(probed.microphone),
        speechRecognition: normalizePermissionStatus(probed.speechRecognition)
      };
      return this.buildResponse(statuses, "server_probe", this.now(), "server-probe");
    }

    return this.buildResponse(
      {
        screenRecording: "unknown",
        accessibility: "unknown",
        microphone: "unknown",
        speechRecognition: "unknown"
      },
      "pending_native",
      null,
      null
    );
  }

  async openPermissionSettings(rawPermission: unknown): Promise<{
    statusCode: number;
    body: OpenPermissionResult;
  }> {
    const supported = this.osPlatform === "darwin";

    if (!isValidPermissionKey(rawPermission)) {
      return {
        statusCode: 400,
        body: {
          ok: false,
          supported,
          error:
            "Invalid permission key. Allowed values: screenRecording, accessibility, microphone, speechRecognition."
        }
      };
    }

    const url = PERMISSION_SETTINGS_URLS[rawPermission];

    if (!supported) {
      return {
        statusCode: 200,
        body: {
          ok: false,
          supported: false,
          permission: rawPermission,
          url,
          error: "Opening macOS System Settings is only supported on macOS."
        }
      };
    }

    await this.openUrl(url);
    return {
      statusCode: 200,
      body: {
        ok: true,
        supported: true,
        permission: rawPermission,
        url
      }
    };
  }
}
