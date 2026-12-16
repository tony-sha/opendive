// Safety Gate, Privacy Exclusion Shield & Hardware-Priority Interrupt Engine
// Incorporates exact password-manager bundle IDs and safety invariants recovered from Skydive.app

import type {
  DesktopSnapshot,
  ExecutionMode,
  OpenDiveCommand,
  OpenDiveSettings,
  WindowInfo
} from "./types.js";

/**
 * Exact hardcoded password manager & sensitive app bundle identifiers recovered
 * from Skydive.app 26.1214.1002552, extended with cross-platform equivalents.
 */
export const PROTECTED_BUNDLE_IDS = new Set<string>([
  "com.apple.keychainaccess",
  "com.bitwarden.desktop",
  "com.dashlane.dashlanephonefinal",
  "com.nordsec.nordpass",
  "me.proton.pass.catalyst",
  "me.proton.pass.electron",
  "com.1password.1password",
  "com.agilebits.onepassword7",
  "org.keepassxc.keepassxc"
]);

export const PROTECTED_APP_PATTERNS = [
  /bitwarden/i,
  /1password/i,
  /dashlane/i,
  /nordpass/i,
  /proton\s*pass/i,
  /keychain/i,
  /keepass/i,
  /password\s*vault/i
];

export const PRIVATE_WINDOW_TITLE_PATTERNS = [
  /\(incognito\)/i,
  /\(inkognito\)/i,
  /\(private\)/i,
  /\binprivate\b/i,
  /private\s+browsing/i,
  /无痕模式/,
  /隐私窗口/
];

const INPUT_POSTING_KINDS = new Set<OpenDiveCommand["kind"]>([
  "move",
  "click",
  "down",
  "up",
  "drag",
  "scroll",
  "text",
  "press",
  "keydown",
  "keyup",
  "selection",
  "open_app"
]);

const RISKY_TEXT_PATTERNS = [
  { regex: /\brm\s+-rf\b|\bsudo\s+rm\b|\bmkfs\b|\bdd\s+if=/i, reason: "Destructive shell command" },
  { regex: /\b(pay|checkout|transfer|wire|purchase|confirm payment|确认支付|转账|付款)\b/i, reason: "Financial or payment action" },
  { regex: /\b(delete all|drop table|permanently delete|永久删除|清空全部)\b/i, reason: "Irreversible deletion" },
  { regex: /\b(password|passphrase|secret_key|api_key|private_key)\b/i, reason: "Sensitive credential entry" }
];

export interface PrivacyCheckResult {
  blocked: boolean;
  reason?: string;
  app?: string;
  bundleId?: string;
}

export function checkPrivacyShield(
  win: WindowInfo | null,
  enabled: boolean
): PrivacyCheckResult {
  if (!enabled || !win) return { blocked: false };

  if (win.hasSecureInput) {
    return {
      blocked: true,
      reason: "Secure Input active (password field protected — capture & drawing disabled)",
      app: win.app,
      bundleId: win.bundleId
    };
  }

  if (win.bundleId && PROTECTED_BUNDLE_IDS.has(win.bundleId.toLowerCase())) {
    return {
      blocked: true,
      reason: `Protected password manager (${win.bundleId}) excluded by Privacy Shield`,
      app: win.app,
      bundleId: win.bundleId
    };
  }

  if (PROTECTED_APP_PATTERNS.some((p) => p.test(win.app) || p.test(win.title))) {
    return {
      blocked: true,
      reason: `Protected credential vault (${win.app}) excluded by Privacy Shield`,
      app: win.app,
      bundleId: win.bundleId
    };
  }

  if (
    win.isPrivateOrIncognito ||
    PRIVATE_WINDOW_TITLE_PATTERNS.some((p) => p.test(win.title))
  ) {
    return {
      blocked: true,
      reason: `Private / Incognito window ("${win.title}") excluded by Privacy Shield`,
      app: win.app,
      bundleId: win.bundleId
    };
  }

  return { blocked: false };
}

export interface SafetyVerdict {
  decision: "allow" | "dry_run" | "confirm" | "block";
  reason?: string;
  confirmMs?: number;
  target?: { x: number; y: number };
}

export function evaluateCommandSafety(
  cmd: OpenDiveCommand,
  mode: ExecutionMode,
  settings: OpenDiveSettings,
  snapshot: DesktopSnapshot
): SafetyVerdict {
  // 1. Privacy Shield: never inspect, click, type, or draw over password managers or secure inputs
  const privacy = checkPrivacyShield(snapshot.frontmostWindow, settings.privacyShield);
  if (privacy.blocked && cmd.kind !== "release" && cmd.kind !== "erase" && cmd.kind !== "label" && cmd.kind !== "speak") {
    return {
      decision: "block",
      reason: privacy.reason ?? "Blocked by Privacy Shield"
    };
  }

  // 2. Guide mode: strictly refuses every input-posting command (only allows annotations, ink, label, speak, sleep, wait)
  if (mode === "guide" && INPUT_POSTING_KINDS.has(cmd.kind)) {
    return {
      decision: "block",
      reason: "Guide mode never posts mouse or keyboard input — annotations and guidance only."
    };
  }

  // 3. Dry-run mode: visualize everything, post zero OS input
  if (mode === "dry-run" && INPUT_POSTING_KINDS.has(cmd.kind)) {
    return {
      decision: "dry_run",
      reason: "Dry-run mode: planned visually without dispatching input."
    };
  }

  // 4. Explicit confirm command always triggers review ring
  if (cmd.kind === "confirm") {
    return {
      decision: "confirm",
      reason: cmd.reason ?? "Action requires confirmation",
      confirmMs: cmd.ms,
      target: { x: cmd.x, y: cmd.y }
    };
  }

  // 5. Auto-review risk classifier for destructive / financial / send / delete clicks & text
  if (settings.autoReview) {
    if (cmd.kind === "text") {
      for (const rule of RISKY_TEXT_PATTERNS) {
        if (rule.regex.test(cmd.content)) {
          return {
            decision: "confirm",
            reason: `Auto-review: ${rule.reason}`,
            confirmMs: 6000,
            target: snapshot.cursor
          };
        }
      }
    }

    if (cmd.kind === "click") {
      const cx = cmd.x ?? snapshot.cursor.x;
      const cy = cmd.y ?? snapshot.cursor.y;
      const hit = snapshot.elements.find(
        (el) => cx >= el.x && cx <= el.x + el.width && cy >= el.y && cy <= el.y + el.height
      );
      if (hit) {
        if (hit.secure) {
          return {
            decision: "block",
            reason: "Action blocked by auto-review: password/secure input field."
          };
        }
        if (/\b(permanently delete|delete|send|pay|buy|purchase|submit order|checkout|transfer|删除|发送|支付|购买)\b/i.test(hit.label)) {
          return {
            decision: "confirm",
            reason: `Auto-review: Confirm clicking "${hit.label}"`,
            confirmMs: 5000,
            target: { x: cx, y: cy }
          };
        }
      }
    }
  }

  return { decision: "allow" };
}

/**
 * Tracks double-Escape emergency stop (< 1000ms) and physical mouse override detection
 * matching PhysicalInputMonitor.swift in Skydive.app.
 */
export class PhysicalInputGuard {
  private lastEscAt: number | null = null;
  private lastSyntheticCursor: { x: number; y: number; at: number } | null = null;
  private readonly doubleEscWindowMs: number;
  private readonly overrideThresholdPx: number;

  constructor(doubleEscWindowMs = 1000, overrideThresholdPx = 18) {
    this.doubleEscWindowMs = doubleEscWindowMs;
    this.overrideThresholdPx = overrideThresholdPx;
  }

  recordSyntheticMove(x: number, y: number, now = Date.now()): void {
    this.lastSyntheticCursor = { x, y, at: now };
  }

  /**
   * Returns:
   * - "clear_annotations" on first Escape press
   * - "emergency_stop" on second Escape press within 1 second
   */
  handleEscape(now = Date.now()): "clear_annotations" | "emergency_stop" {
    if (this.lastEscAt !== null && now - this.lastEscAt <= this.doubleEscWindowMs) {
      this.lastEscAt = null;
      return "emergency_stop";
    }
    this.lastEscAt = now;
    return "clear_annotations";
  }

  /**
   * Returns true if a physical user mouse move diverges significantly from the agent's
   * synthetic cursor, indicating the user wants to reclaim control immediately.
   */
  checkPhysicalMouseOverride(x: number, y: number, isAgentWorking: boolean, now = Date.now()): boolean {
    if (!isAgentWorking) return false;
    if (!this.lastSyntheticCursor) return true;
    // Ignore tiny jitter right after synthetic move
    const dx = x - this.lastSyntheticCursor.x;
    const dy = y - this.lastSyntheticCursor.y;
    const dist = Math.hypot(dx, dy);
    if (now - this.lastSyntheticCursor.at < 80 && dist < this.overrideThresholdPx) {
      return false;
    }
    return dist >= this.overrideThresholdPx;
  }
}
