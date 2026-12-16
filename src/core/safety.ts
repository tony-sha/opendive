// Safety Gate, Privacy Exclusion Shield & Hardware-Priority Interrupt Engine
// Incorporates exact password-manager bundle IDs and safety invariants recovered from Skydive.app

import { validateHttpUrl } from "../adapters/browser-bridge.js";
import type {
  ApprovalPolicy,
  AxElement,
  DesktopSnapshot,
  ExecutionMode,
  OpenDiveCommand,
  OpenDiveSettings,
  Point,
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
  "click_target",
  "type_target",
  "down",
  "up",
  "drag",
  "scroll",
  "text",
  "press",
  "keydown",
  "keyup",
  "selection",
  "open_app",
  "open_url",
  "mcp"
]);

const RISKY_TEXT_PATTERNS = [
  { regex: /\brm\s+-rf\b|\bsudo\s+rm\b|\bmkfs\b|\bdd\s+if=/i, reason: "Destructive shell command" },
  {
    regex: /(?<![a-z])(pay|checkout|transfer|wire|purchase|confirm\s+payment)(?![a-z])|确认支付|转账|付款/i,
    reason: "Financial or payment action"
  },
  {
    regex: /(?<![a-z])(delete\s+all|drop\s+table|permanently\s+delete)(?![a-z])|永久删除|清空全部/i,
    reason: "Irreversible deletion"
  },
  { regex: /(?<![a-z])(password|passphrase|secret_key|api_key|private_key)(?![a-z])/i, reason: "Sensitive credential entry" }
];

const MESSAGING_OR_MAIL_APP_PATTERNS = [
  /lark/i,
  /feishu/i,
  /飞书/,
  /wechat/i,
  /微信/,
  /slack/i,
  /discord/i,
  /telegram/i,
  /\bmail\b/i,
  /邮件/,
  /\bgmail\b/i,
  /outlook/i,
  /thunderbird/i,
  /\bmessages\b/i,
  /信息/,
  /dingtalk/i,
  /钉钉/,
  /wecom/i,
  /企业微信/,
  /whatsapp/i,
  /\bqq\b/i,
  /\bline\b/i
];

const MESSAGING_OR_MAIL_BUNDLE_IDS = new Set<string>([
  "com.electron.lark",
  "com.bytedance.feishu",
  "com.larksuite.lark",
  "com.tencent.xinwechat",
  "com.tinyspeck.slackmacgap",
  "com.hnc.discord",
  "ru.keepcoder.telegram",
  "com.apple.mail",
  "com.apple.mobilesms",
  "com.alibaba.dingtalkmac",
  "com.tencent.weworkmac",
  "net.whatsapp.whatsapp",
  "com.tencent.qq",
  "jp.naver.line.mac",
  "com.microsoft.outlook"
]);

// Note: CJK characters are \W in JS regexes, so NEVER wrap Chinese keywords with \b!
const RISKY_CLICK_EN_REGEX =
  /(?<![a-z])(permanently\s+delete|delete\s+all|delete|remove\s+(?:message|chat|conversation|contact|member|file|item|thread|account)|^remove$|recall|unsend|clear\s+(?:all|chat|history|messages)|trash|move\s+to\s+trash|send|submit(\s+order)?|post|publish|reply|pay|buy|purchase|checkout|transfer|wire|uninstall|confirm\s+delete)(?![a-z])/i;

const RISKY_CLICK_ZH_REGEX =
  /发送|发出|提交|发布|回复|删除|删掉|移除|撤回|清空|废纸篓|移到废纸篓|确认删除|确认发送|支付|付款|购买|转账|卸载/;

const MODAL_CONFIRM_BUTTON_REGEX =
  /^(?:确定|确认|confirm|ok|yes|是)$/i;

const TASK_SEND_INTENT_REGEX =
  /(?<![a-z])(send|reply|message|dm|email|mail|post|submit|chat)(?![a-z])|发消息|发送|回复|私信|发邮件|发给|告诉/i;

const TASK_DELETE_INTENT_REGEX =
  /(?<![a-z])(delete|remove|recall|unsend|trash|erase|purge)(?![a-z])|删除|删掉|移除|撤回|清空|废纸篓/i;

const ALWAYS_DESTRUCTIVE_CHORDS = new Set<string>([
  "cmd+backspace",
  "cmd+delete",
  "cmd+shift+delete",
  "cmd+shift+backspace",
  "ctrl+delete",
  "shift+delete"
]);

const SEND_CHORDS = new Set<string>([
  "enter",
  "return",
  "cmd+enter",
  "cmd+return",
  "ctrl+enter",
  "ctrl+return"
]);

const DELETE_KEY_CHORDS = new Set<string>([
  "delete",
  "backspace"
]);

const INPUT_ELEMENT_ROLES = new Set<string>([
  "textfield",
  "textarea",
  "searchfield",
  "combobox"
]);

const SUBSTANTIVE_INTERACTION_KINDS = new Set<OpenDiveCommand["kind"]>([
  "click",
  "click_target",
  "type_target",
  "down",
  "drag",
  "text",
  "press",
  "keydown",
  "selection",
  "open_app",
  "open_url",
  "mcp"
]);

export function resolveApprovalPolicy(settings: OpenDiveSettings): ApprovalPolicy {
  if (
    settings.approvalPolicy === "always_ask" ||
    settings.approvalPolicy === "smart_risk" ||
    settings.approvalPolicy === "full_access"
  ) {
    return settings.approvalPolicy;
  }
  return settings.autoReview === false ? "full_access" : "smart_risk";
}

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

export interface SafetyEvaluationContext {
  taskInstruction?: string;
  hasTypedInTask?: boolean;
  lastRightClickAt?: number;
  lastCursor?: Point;
  resolvedElement?: AxElement;
  justApprovedExplicitConfirm?: boolean;
}

export function isMessagingOrMailApp(win: WindowInfo | null): boolean {
  if (!win) return false;
  if (win.bundleId && MESSAGING_OR_MAIL_BUNDLE_IDS.has(win.bundleId.toLowerCase())) {
    return true;
  }
  return MESSAGING_OR_MAIL_APP_PATTERNS.some((p) => p.test(win.app) || p.test(win.title));
}

export function isRiskyActionLabel(text: string): boolean {
  const cleaned = text.trim();
  if (!cleaned) return false;
  return RISKY_CLICK_EN_REGEX.test(cleaned) || RISKY_CLICK_ZH_REGEX.test(cleaned);
}

function getElementCenterPoint(el: AxElement): Point {
  return {
    x: Math.round(el.x + el.width / 2),
    y: Math.round(el.y + el.height / 2)
  };
}

function findMatchingElementsAt(
  snapshot: DesktopSnapshot,
  cx: number,
  cy: number,
  somId?: number,
  resolvedElement?: AxElement
): AxElement[] {
  const hits: AxElement[] = [];
  if (resolvedElement) hits.push(resolvedElement);
  if (somId !== undefined) {
    const somEl = snapshot.elements.find((e) => e.somId === somId);
    if (somEl && !hits.includes(somEl)) hits.push(somEl);
  }
  const containing = snapshot.elements
    .filter((el) => cx >= el.x && cx <= el.x + el.width && cy >= el.y && cy <= el.y + el.height)
    .sort((a, b) => a.width * a.height - b.width * b.height);
  for (const el of containing) {
    if (!hits.includes(el)) hits.push(el);
  }
  return hits;
}

function resolveConfirmTarget(
  cmd: OpenDiveCommand,
  snapshot: DesktopSnapshot,
  context?: SafetyEvaluationContext,
  preferredElement?: AxElement,
  preferSendOrInput = false
): Point {
  if (cmd.kind === "click" && cmd.x !== undefined && cmd.y !== undefined) {
    return { x: Math.round(cmd.x), y: Math.round(cmd.y) };
  }
  if (preferredElement && preferredElement.width > 0 && preferredElement.height > 0) {
    return getElementCenterPoint(preferredElement);
  }
  if (preferSendOrInput) {
    const sendBtn = snapshot.elements.find(
      (el) =>
        !el.secure &&
        el.width > 0 &&
        el.height > 0 &&
        isRiskyActionLabel(`${el.label} ${el.value ?? ""}`)
    );
    if (sendBtn) {
      return getElementCenterPoint(sendBtn);
    }
    const inputEl = snapshot.elements.find(
      (el) => !el.secure && el.width > 0 && el.height > 0 && INPUT_ELEMENT_ROLES.has(el.role.toLowerCase())
    );
    if (inputEl) {
      return getElementCenterPoint(inputEl);
    }
  }
  if (context?.lastCursor && context.lastCursor.x > 0 && context.lastCursor.y > 0) {
    return { x: Math.round(context.lastCursor.x), y: Math.round(context.lastCursor.y) };
  }
  if (snapshot.cursor && snapshot.cursor.x > 0 && snapshot.cursor.y > 0) {
    return { x: Math.round(snapshot.cursor.x), y: Math.round(snapshot.cursor.y) };
  }
  const anyInput = snapshot.elements.find(
    (el) => !el.secure && el.width > 0 && el.height > 0 && INPUT_ELEMENT_ROLES.has(el.role.toLowerCase())
  );
  if (anyInput) {
    return getElementCenterPoint(anyInput);
  }
  return {
    x: Math.round((snapshot.dimensions?.width ?? 1440) / 2),
    y: Math.round((snapshot.dimensions?.height ?? 900) / 2)
  };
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
  snapshot: DesktopSnapshot,
  context?: SafetyEvaluationContext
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

  // 2b. Strict http:/https: protocol whitelist on open_url (block file://, smb://, afp://, javascript:, etc.)
  if (cmd.kind === "open_url") {
    const validated = validateHttpUrl(cmd.url);
    if (!validated.ok) {
      return {
        decision: "block",
        reason: `Blocked unsafe URL scheme in open_url: ${validated.error}`
      };
    }
  }

  // 3. Dry-run mode: visualize everything, post zero OS input
  if (mode === "dry-run" && INPUT_POSTING_KINDS.has(cmd.kind)) {
    return {
      decision: "dry_run",
      reason: "Dry-run mode: planned visually without dispatching input."
    };
  }

  const policy = resolveApprovalPolicy(settings);

  // 4. Explicit confirm command triggers review ring unless policy is full_access
  if (cmd.kind === "confirm") {
    if (policy === "full_access") {
      return { decision: "allow" };
    }
    return {
      decision: "confirm",
      reason: cmd.reason ?? "Action requires confirmation",
      confirmMs: cmd.ms,
      target: { x: cmd.x, y: cmd.y }
    };
  }

  // Always block clicking password/secure input fields regardless of approval policy
  if (cmd.kind === "click" || cmd.kind === "click_target" || cmd.kind === "type_target") {
    if (context?.resolvedElement?.secure) {
      return {
        decision: "block",
        reason: "Action blocked by auto-review: password/secure input field."
      };
    }
    if (cmd.kind === "click") {
      const cx = cmd.x ?? snapshot.cursor.x;
      const cy = cmd.y ?? snapshot.cursor.y;
      const hits = findMatchingElementsAt(
        snapshot,
        cx,
        cy,
        cmd.somId,
        context?.resolvedElement
      );
      for (const hit of hits) {
        if (hit.secure) {
          return {
            decision: "block",
            reason: "Action blocked by auto-review: password/secure input field."
          };
        }
      }
    }
  }

  // Full access: skip confirmation ring (Privacy Shield, Guide, Dry-Run, secure fields & Esc×2 still active)
  if (policy === "full_access") {
    return { decision: "allow" };
  }

  // Always ask: require confirmation on every substantive desktop interaction
  // (allow only read-only annotations, sleep, wait, move, release, scroll)
  if (policy === "always_ask") {
    if (SUBSTANTIVE_INTERACTION_KINDS.has(cmd.kind)) {
      const cx = cmd.kind === "click" ? (cmd.x ?? snapshot.cursor.x) : undefined;
      const cy = cmd.kind === "click" ? (cmd.y ?? snapshot.cursor.y) : undefined;
      const hits =
        cmd.kind === "click" && cx !== undefined && cy !== undefined
          ? findMatchingElementsAt(snapshot, cx, cy, cmd.somId, context?.resolvedElement)
          : [];
      const target = resolveConfirmTarget(
        cmd,
        snapshot,
        context,
        hits[0] ?? context?.resolvedElement,
        cmd.kind === "press" || cmd.kind === "text"
      );
      const label =
        hits[0]?.label?.trim() ||
        (cmd.kind === "open_url"
          ? cmd.url
          : cmd.kind === "open_app"
            ? cmd.app
            : cmd.raw);
      return {
        decision: "confirm",
        reason: `Approval required: ${label}`,
        confirmMs: 8000,
        target
      };
    }
    return { decision: "allow" };
  }

  // 5. Smart-risk classifier for destructive / financial / send / delete clicks, shortcuts & text
  if (policy === "smart_risk") {
    // If the planner just emitted an explicit `confirm` in this turn and the user approved it,
    // do not pop a redundant second confirm ring on the immediately following submit/click step.
    if (context?.justApprovedExplicitConfirm) {
      return { decision: "allow" };
    }
    const inMessagingApp = isMessagingOrMailApp(snapshot.frontmostWindow);
    const taskInstr = (context?.taskInstruction ?? "").trim();
    const hasSendTaskIntent = TASK_SEND_INTENT_REGEX.test(taskInstr);
    const hasDeleteTaskIntent = TASK_DELETE_INTENT_REGEX.test(taskInstr);

    if (cmd.kind === "text" || cmd.kind === "type_target") {
      const content = cmd.kind === "text" ? cmd.content : cmd.text;
      for (const rule of RISKY_TEXT_PATTERNS) {
        if (rule.regex.test(content)) {
          return {
            decision: "confirm",
            reason: `Auto-review: ${rule.reason}`,
            confirmMs: 6000,
            target: resolveConfirmTarget(cmd, snapshot, context, context?.resolvedElement)
          };
        }
      }
      if (cmd.kind === "text" && cmd.submit && (inMessagingApp || hasSendTaskIntent)) {
        return {
          decision: "confirm",
          reason: "Auto-review: Confirm submitting message",
          confirmMs: 6000,
          target: resolveConfirmTarget(cmd, snapshot, context, context?.resolvedElement, true)
        };
      }
    }

    if (cmd.kind === "mcp") {
      const argsJson = JSON.stringify(cmd.args ?? {});
      if (
        isRiskyActionLabel(cmd.toolName) ||
        RISKY_TEXT_PATTERNS.some((rule) => rule.regex.test(argsJson) || rule.regex.test(cmd.toolName))
      ) {
        return {
          decision: "confirm",
          reason: `Auto-review: Confirm external MCP tool "${cmd.serverId}:${cmd.toolName}"`,
          confirmMs: 6000,
          target: resolveConfirmTarget(cmd, snapshot, context, context?.resolvedElement)
        };
      }
    }

    if (cmd.kind === "click_target") {
      const labelText = [cmd.target, context?.resolvedElement?.label, context?.resolvedElement?.value]
        .filter(Boolean)
        .join(" ");
      if (isRiskyActionLabel(labelText)) {
        return {
          decision: "confirm",
          reason: `Auto-review: Confirm clicking "${cmd.target}"`,
          confirmMs: 6000,
          target: resolveConfirmTarget(cmd, snapshot, context, context?.resolvedElement)
        };
      }
    }

    if (cmd.kind === "press" || cmd.kind === "keydown") {
      const chord = (cmd.kind === "press" ? cmd.chord : cmd.key).trim().toLowerCase();
      if (ALWAYS_DESTRUCTIVE_CHORDS.has(chord)) {
        return {
          decision: "confirm",
          reason: `Auto-review: Confirm destructive shortcut (${chord})`,
          confirmMs: 6000,
          target: resolveConfirmTarget(cmd, snapshot, context, context?.resolvedElement, false)
        };
      }
      if (SEND_CHORDS.has(chord) && (inMessagingApp || (hasSendTaskIntent && context?.hasTypedInTask))) {
        return {
          decision: "confirm",
          reason: `Auto-review: Confirm sending message (${chord})`,
          confirmMs: 6000,
          target: resolveConfirmTarget(cmd, snapshot, context, context?.resolvedElement, true)
        };
      }
      if (DELETE_KEY_CHORDS.has(chord) && (inMessagingApp || hasDeleteTaskIntent)) {
        return {
          decision: "confirm",
          reason: `Auto-review: Confirm deleting item (${chord})`,
          confirmMs: 6000,
          target: resolveConfirmTarget(cmd, snapshot, context, context?.resolvedElement)
        };
      }
    }

    if (cmd.kind === "click") {
      const cx = cmd.x ?? snapshot.cursor.x;
      const cy = cmd.y ?? snapshot.cursor.y;
      const hits = findMatchingElementsAt(
        snapshot,
        cx,
        cy,
        cmd.somId,
        context?.resolvedElement
      );

      for (const hit of hits) {
        if (hit.secure) {
          return {
            decision: "block",
            reason: "Action blocked by auto-review: password/secure input field."
          };
        }
      }

      const riskyHit = hits.find((h) => isRiskyActionLabel(`${h.label} ${h.value ?? ""}`));
      if (riskyHit) {
        const displayLabel = riskyHit.label.trim() || riskyHit.value?.trim() || "action";
        return {
          decision: "confirm",
          reason: `Auto-review: Confirm clicking "${displayLabel}"`,
          confirmMs: 6000,
          target: { x: Math.round(cx), y: Math.round(cy) }
        };
      }

      // Context-menu / modal confirmation button fallback when task intent is delete/recall/send
      if (hasDeleteTaskIntent || hasSendTaskIntent) {
        const modalConfirmHit = hits.find((h) => MODAL_CONFIRM_BUTTON_REGEX.test(h.label.trim()));
        if (modalConfirmHit) {
          return {
            decision: "confirm",
            reason: `Auto-review: Confirm "${modalConfirmHit.label.trim()}"`,
            confirmMs: 6000,
            target: { x: Math.round(cx), y: Math.round(cy) }
          };
        }
        const recentRightClick =
          typeof context?.lastRightClickAt === "number" &&
          Date.now() - context.lastRightClickAt <= 15_000;
        const primaryHit = hits[0];
        const isInputTarget =
          primaryHit && INPUT_ELEMENT_ROLES.has(primaryHit.role.toLowerCase());
        if (recentRightClick && cmd.button === "left" && !isInputTarget) {
          return {
            decision: "confirm",
            reason: hasDeleteTaskIntent
              ? "Auto-review: Confirm context-menu deletion/recall"
              : "Auto-review: Confirm context-menu action",
            confirmMs: 6000,
            target: { x: Math.round(cx), y: Math.round(cy) }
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
