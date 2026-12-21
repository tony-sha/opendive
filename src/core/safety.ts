// Safety Gate, Privacy Exclusion Shield & Hardware-Priority Interrupt Engine
// Incorporates exact password-manager bundle IDs and safety invariants recovered from Skydive.app

import { validateHttpUrl } from "../adapters/browser-bridge.js";
import {
  evaluateAppGuardrailDetail,
  expandTargetAppCandidates,
  MCP_DEFAULT_BLOCKED_BUNDLE_IDS,
  MCP_DEFAULT_BLOCKED_EXACT_APP_NAMES,
  normalizeExactAppName,
  PROTECTED_EXACT_APP_NAMES,
  type AppGuardrailsConfig
} from "./app-guardrails.js";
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
 * from Skydive.app 26.1214.1002552, extended with cross-platform & macOS 15+ equivalents.
 * All entries are lowercase because `checkPrivacyShield` normalizes `bundleId.toLowerCase()`.
 */
export const PROTECTED_BUNDLE_IDS = new Set<string>([
  "com.apple.keychainaccess",
  "com.apple.passwords",
  "com.apple.systempreferences",
  "com.lastpass.lastpass",
  "com.bitwarden.desktop",
  "com.dashlane.dashlanephonefinal",
  "com.nordsec.nordpass",
  "me.proton.pass.catalyst",
  "me.proton.pass.electron",
  "com.1password.1password",
  "com.agilebits.onepassword7",
  "org.keepassxc.keepassxc",
  "com.apple.securityagent",
  "com.apple.localauthentication.uiagent",
  "com.apple.coreservicesuiagent",
  "com.apple.usernotificationcenter",
  "com.apple.loginwindow",
  "com.apple.screensaver.engine"
]);

const PROTECTED_EXACT_APP_NAME_SET = new Set<string>(
  PROTECTED_EXACT_APP_NAMES.map((n) => normalizeExactAppName(n))
);

const MCP_TERMINAL_BUNDLE_ID_SET = new Set<string>(
  MCP_DEFAULT_BLOCKED_BUNDLE_IDS.map((id) => id.trim().toLowerCase())
);

const MCP_TERMINAL_EXACT_APP_NAME_SET = new Set<string>(
  MCP_DEFAULT_BLOCKED_EXACT_APP_NAMES.map((n) => normalizeExactAppName(n))
);

export const PROTECTED_APP_PATTERNS = [
  /bitwarden/i,
  /1password/i,
  /lastpass/i,
  /dashlane/i,
  /nordpass/i,
  /proton\s*pass/i,
  /keychain/i,
  /keepass/i,
  /password\s*vault/i
];

export interface McpSecurityProfile {
  enabled: boolean;
  allowTerminal?: boolean;
  allowApps?: string[];
  denyApps?: string[];
}

export const PRIVATE_WINDOW_TITLE_PATTERNS = [
  /\(incognito\)/i,
  /\(inkognito\)/i,
  /\(private\)/i,
  /\binprivate\b/i,
  /private\s+browsing/i,
  /无痕模式/,
  /隐私窗口/,
  /隐私浏览/,
  /私密浏览/,
  /访客模式/,
  /\bguest\b/i,
  /(?:^|\s)[-(]\s*private\s*$/i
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
    regex: /\b(?:curl|wget)\b[^|\n]*\|\s*(?:\/(?:usr\/)?bin\/)?(?:sh|bash|zsh)\b/i,
    reason: "Piped remote script execution"
  },
  { regex: /\bosascript\s+-e\b/i, reason: "Inline AppleScript execution" },
  { regex: /\b(?:bash|sh|zsh)\s+-c\b/i, reason: "Inline shell command execution" },
  { regex: /\bcat\s+~\/\.ssh\//i, reason: "SSH directory access" },
  {
    regex: /\bsecurity\s+find-(?:generic|internet)-password\b/i,
    reason: "macOS Keychain password lookup"
  },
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
      reason: `Protected password manager / system app (${win.bundleId}) excluded by Privacy Shield`,
      app: win.app,
      bundleId: win.bundleId
    };
  }

  // Exact app name match (never matched against windowTitle substrings to avoid false positives)
  const exactApp = win.app ? normalizeExactAppName(win.app) : "";
  if (exactApp && PROTECTED_EXACT_APP_NAME_SET.has(exactApp)) {
    return {
      blocked: true,
      reason: `Protected app (${win.app}) excluded by Privacy Shield`,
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

/**
 * Normalizes a shortcut chord into canonical sorted modifiers + key form
 * (e.g. "Command+Space" -> "cmd+space", "Control+`" -> "ctrl+backtick").
 */
export function normalizeShortcutChord(rawChord: string): string {
  const parts = rawChord
    .trim()
    .toLowerCase()
    .split("+")
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) return "";

  const modOrder = ["ctrl", "alt", "shift", "cmd"];
  const mods = new Set<string>();
  let key = "";

  for (const part of parts) {
    if (part === "cmd" || part === "command" || part === "meta" || part === "super" || part === "⌘") {
      mods.add("cmd");
    } else if (part === "ctrl" || part === "control" || part === "⌃") {
      mods.add("ctrl");
    } else if (part === "alt" || part === "option" || part === "opt" || part === "⌥") {
      mods.add("alt");
    } else if (part === "shift" || part === "⇧") {
      mods.add("shift");
    } else if (part === "`" || part === "backtick" || part === "grave" || part === "backquote") {
      key = "backtick";
    } else if (part === " " || part === "spacebar") {
      key = "space";
    } else {
      key = part;
    }
  }

  const orderedMods = modOrder.filter((m) => mods.has(m));
  return key ? [...orderedMods, key].join("+") : orderedMods.join("+");
}

function isTerminalBundleOrExactName(appName?: string | null, bundleId?: string | null): boolean {
  const b = typeof bundleId === "string" ? bundleId.trim().toLowerCase() : "";
  if (b && MCP_TERMINAL_BUNDLE_ID_SET.has(b)) {
    return true;
  }
  const a = typeof appName === "string" ? normalizeExactAppName(appName) : "";
  if (a && MCP_TERMINAL_EXACT_APP_NAME_SET.has(a)) {
    return true;
  }
  return false;
}

function matchesAppRuleEntry(entry: string, appName?: string | null, bundleId?: string | null): boolean {
  const rule = entry.trim().toLowerCase();
  if (!rule) return false;
  const b = typeof bundleId === "string" ? bundleId.trim().toLowerCase() : "";
  if (b && (b === rule || (rule.includes(".") && b.includes(rule)))) {
    return true;
  }
  const exactRule = normalizeExactAppName(entry);
  const a = typeof appName === "string" ? normalizeExactAppName(appName) : "";
  if (a && (a === exactRule || a === rule)) {
    return true;
  }
  if (exactRule && expandTargetAppCandidates(entry).some((cand) => {
    const cLower = cand.toLowerCase();
    return (b && b === cLower) || (a && a === normalizeExactAppName(cand));
  })) {
    return true;
  }
  return false;
}

export interface SafetyEvaluationContext {
  taskInstruction?: string;
  hasTypedInTask?: boolean;
  lastRightClickAt?: number;
  lastCursor?: Point;
  resolvedElement?: AxElement;
  justApprovedExplicitConfirm?: boolean;
  mcpSecurityProfile?: McpSecurityProfile;
  guardrails?: AppGuardrailsConfig | null;
  targetAppCandidates?: string[];
  targetWindow?: WindowInfo | null;
  background?: boolean;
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

function filterElementsForWindow(
  elements: AxElement[],
  targetWindowId?: string,
  strictWindowMatch = false
): AxElement[] {
  if (!targetWindowId || !strictWindowMatch) return elements;
  return elements.filter((el) => el.windowId === targetWindowId);
}

function findMatchingElementsAt(
  snapshot: DesktopSnapshot,
  cx: number,
  cy: number,
  somId?: number,
  resolvedElement?: AxElement,
  targetWindowId?: string,
  strictWindowMatch = false
): AxElement[] {
  const scopedElements = filterElementsForWindow(
    snapshot.elements,
    targetWindowId,
    strictWindowMatch
  );
  const hits: AxElement[] = [];
  if (
    resolvedElement &&
    (!strictWindowMatch || !targetWindowId || resolvedElement.windowId === targetWindowId)
  ) {
    hits.push(resolvedElement);
  }
  if (somId !== undefined) {
    const somEl = scopedElements.find((e) => e.somId === somId);
    if (somEl && !hits.includes(somEl)) hits.push(somEl);
  }
  const containing = scopedElements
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
  preferSendOrInput = false,
  targetWindow?: WindowInfo | null
): Point {
  if (cmd.kind === "click" && cmd.x !== undefined && cmd.y !== undefined) {
    return { x: Math.round(cmd.x), y: Math.round(cmd.y) };
  }
  if (preferredElement && preferredElement.width > 0 && preferredElement.height > 0) {
    return getElementCenterPoint(preferredElement);
  }
  const scopedElements = filterElementsForWindow(
    snapshot.elements,
    targetWindow?.id,
    Boolean(context?.background) || snapshot.captureScope === "window" || Boolean(context?.targetWindow)
  );
  if (preferSendOrInput) {
    const sendBtn = scopedElements.find(
      (el) =>
        !el.secure &&
        el.width > 0 &&
        el.height > 0 &&
        isRiskyActionLabel(`${el.label} ${el.value ?? ""}`)
    );
    if (sendBtn) {
      return getElementCenterPoint(sendBtn);
    }
    const inputEl = scopedElements.find(
      (el) => !el.secure && el.width > 0 && el.height > 0 && INPUT_ELEMENT_ROLES.has(el.role.toLowerCase())
    );
    if (inputEl) {
      return getElementCenterPoint(inputEl);
    }
  }
  if (!context?.background) {
    if (context?.lastCursor && context.lastCursor.x > 0 && context.lastCursor.y > 0) {
      return { x: Math.round(context.lastCursor.x), y: Math.round(context.lastCursor.y) };
    }
    if (snapshot.cursor && snapshot.cursor.x > 0 && snapshot.cursor.y > 0) {
      return { x: Math.round(snapshot.cursor.x), y: Math.round(snapshot.cursor.y) };
    }
  }
  const anyInput = scopedElements.find(
    (el) => !el.secure && el.width > 0 && el.height > 0 && INPUT_ELEMENT_ROLES.has(el.role.toLowerCase())
  );
  if (anyInput) {
    return getElementCenterPoint(anyInput);
  }
  if (targetWindow && targetWindow.width > 0 && targetWindow.height > 0) {
    return {
      x: Math.round(targetWindow.x + targetWindow.width / 2),
      y: Math.round(targetWindow.y + targetWindow.height / 2)
    };
  }
  return {
    x: Math.round((snapshot.dimensions?.width ?? 1440) / 2),
    y: Math.round((snapshot.dimensions?.height ?? 900) / 2)
  };
}

export interface SafetyVerdict {
  decision: "allow" | "dry_run" | "confirm" | "block";
  code?: string;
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
  const isExemptFromWindowBlock =
    cmd.kind === "release" ||
    cmd.kind === "erase" ||
    cmd.kind === "label" ||
    cmd.kind === "speak";

  const effectiveTargetWindow =
    context?.targetWindow ?? snapshot.targetWindow ?? snapshot.frontmostWindow;
  const targetWindowId = effectiveTargetWindow?.id;
  const strictWindowMatch =
    Boolean(context?.background) ||
    snapshot.captureScope === "window" ||
    Boolean(context?.targetWindow);

  // 1. Privacy Shield: never inspect, click, type, or draw over password managers or secure inputs
  const privacy = checkPrivacyShield(effectiveTargetWindow, settings.privacyShield);
  if (privacy.blocked && !isExemptFromWindowBlock) {
    return {
      decision: "block",
      code: "PRIVACY_BLOCKED",
      reason: privacy.reason ?? "Blocked by Privacy Shield"
    };
  }

  // 1b. MCP Security Profile on target window (terminals, denyApps, allowApps)
  const mcpProfile = context?.mcpSecurityProfile;
  if (mcpProfile?.enabled && !isExemptFromWindowBlock && effectiveTargetWindow) {
    const fw = effectiveTargetWindow;
    if (!mcpProfile.allowTerminal && isTerminalBundleOrExactName(fw.app, fw.bundleId)) {
      return {
        decision: "block",
        code: "TERMINAL_BLOCKED",
        reason: `MCP mode blocks terminal/script app "${fw.app}" (${fw.bundleId ?? "exact match"}). Pass --allow-terminal to opt in.`
      };
    }
    if (
      mcpProfile.denyApps &&
      mcpProfile.denyApps.length > 0 &&
      mcpProfile.denyApps.some((rule) => matchesAppRuleEntry(rule, fw.app, fw.bundleId))
    ) {
      return {
        decision: "block",
        code: "PRIVACY_BLOCKED",
        reason: `MCP deny list blocks app "${fw.app}".`
      };
    }
    if (
      cmd.kind !== "open_app" &&
      mcpProfile.allowApps &&
      mcpProfile.allowApps.length > 0 &&
      !mcpProfile.allowApps.some((rule) => matchesAppRuleEntry(rule, fw.app, fw.bundleId))
    ) {
      return {
        decision: "block",
        code: "PRIVACY_BLOCKED",
        reason: `MCP allow list does not permit interacting with "${fw.app}".`
      };
    }
  }

  // 1b-2. App guardrails evaluation on effective target window
  let targetAlwaysConfirmReason: string | null = null;
  if (context?.guardrails && !isExemptFromWindowBlock && effectiveTargetWindow) {
    const winGuardrail = evaluateAppGuardrailDetail(
      {
        appName: effectiveTargetWindow.app,
        bundleId: effectiveTargetWindow.bundleId,
        windowTitle: effectiveTargetWindow.title
      },
      context.guardrails
    );
    if (winGuardrail.decision === "block") {
      return {
        decision: "block",
        code: isTerminalBundleOrExactName(effectiveTargetWindow.app, effectiveTargetWindow.bundleId)
          ? "TERMINAL_BLOCKED"
          : "PRIVACY_BLOCKED",
        reason: winGuardrail.reason ?? "Blocked by app guardrail"
      };
    }
    if (winGuardrail.decision === "always_confirm") {
      targetAlwaysConfirmReason = winGuardrail.reason ?? "App guardrail requires confirmation";
    }
  }

  // 1c. Target-app safety check for open_app (blocks launching protected/terminal/denied apps)
  if (cmd.kind === "open_app") {
    const candidateSet = new Set<string>();
    const candidates: string[] = [];
    for (const c of [
      ...expandTargetAppCandidates(cmd.app),
      ...(context?.targetAppCandidates ?? [])
    ]) {
      const clean = c.trim();
      if (!clean) continue;
      const lower = clean.toLowerCase();
      if (candidateSet.has(lower)) continue;
      candidateSet.add(lower);
      candidates.push(clean);
    }

    for (const cand of candidates) {
      const isBundleId = cand.includes(".") && !/\s/.test(cand) && !cand.toLowerCase().endsWith(".app");
      const targetWin: WindowInfo = {
        id: "target_app",
        app: isBundleId ? "" : cand,
        bundleId: isBundleId ? cand : undefined,
        title: "",
        x: 0,
        y: 0,
        width: 0,
        height: 0,
        focused: true
      };
      const targetPrivacy = checkPrivacyShield(targetWin, settings.privacyShield);
      if (targetPrivacy.blocked) {
        return {
          decision: "block",
          code: "PRIVACY_BLOCKED",
          reason: targetPrivacy.reason ?? `Blocked launching protected app "${cmd.app}"`
        };
      }

      if (mcpProfile?.enabled) {
        if (
          mcpProfile.denyApps &&
          mcpProfile.denyApps.length > 0 &&
          mcpProfile.denyApps.some((rule) =>
            matchesAppRuleEntry(rule, targetWin.app, targetWin.bundleId)
          )
        ) {
          return {
            decision: "block",
            code: "PRIVACY_BLOCKED",
            reason: `MCP deny list blocks launching "${cmd.app}".`
          };
        }
        if (
          !mcpProfile.allowTerminal &&
          isTerminalBundleOrExactName(targetWin.app, targetWin.bundleId)
        ) {
          return {
            decision: "block",
            code: "TERMINAL_BLOCKED",
            reason: `MCP mode blocks launching terminal/script app "${cmd.app}". Pass --allow-terminal to opt in.`
          };
        }
      }

      if (context?.guardrails) {
        const gEval = evaluateAppGuardrailDetail(
          { appName: targetWin.app || cmd.app, bundleId: targetWin.bundleId, windowTitle: "" },
          context.guardrails
        );
        if (gEval.decision === "block") {
          const isTermRule = isTerminalBundleOrExactName(targetWin.app, targetWin.bundleId);
          return {
            decision: "block",
            code: isTermRule ? "TERMINAL_BLOCKED" : "PRIVACY_BLOCKED",
            reason: gEval.reason ?? `Blocked launching "${cmd.app}" by app guardrail`
          };
        }
        if (gEval.decision === "always_confirm" && !targetAlwaysConfirmReason) {
          targetAlwaysConfirmReason = gEval.reason;
        }
      }
    }

    if (
      mcpProfile?.enabled &&
      mcpProfile.allowApps &&
      mcpProfile.allowApps.length > 0 &&
      !candidates.some((cand) => {
        const isBundleId = cand.includes(".") && !/\s/.test(cand) && !cand.toLowerCase().endsWith(".app");
        return mcpProfile.allowApps!.some((rule) =>
          matchesAppRuleEntry(rule, isBundleId ? "" : cand, isBundleId ? cand : undefined)
        );
      })
    ) {
      return {
        decision: "block",
        code: "PRIVACY_BLOCKED",
        reason: `MCP allow list does not permit launching "${cmd.app}".`
      };
    }
  }

  // 1d. MCP shortcut guardrails: block Spotlight (cmd+space) & IDE terminal (ctrl+backtick) unless allowTerminal.
  // Explicitly KEEP cmd+backtick allowed (native macOS window switcher within the same app).
  if (
    mcpProfile?.enabled &&
    !mcpProfile.allowTerminal &&
    (cmd.kind === "press" || cmd.kind === "keydown")
  ) {
    const normalizedChord = normalizeShortcutChord(cmd.kind === "press" ? cmd.chord : cmd.key);
    if (normalizedChord === "cmd+space") {
      return {
        decision: "block",
        code: "PRIVACY_BLOCKED",
        reason: "MCP mode blocks Spotlight shortcut (cmd+space) to prevent bypassing app guardrails."
      };
    }
    if (normalizedChord === "ctrl+backtick") {
      return {
        decision: "block",
        code: "TERMINAL_BLOCKED",
        reason: "MCP mode blocks IDE terminal shortcut (ctrl+backtick). Pass --allow-terminal to opt in."
      };
    }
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
        code: "PRIVACY_BLOCKED",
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

  // Target app always_confirm rule (when not full_access)
  if (targetAlwaysConfirmReason && policy !== "full_access") {
    return {
      decision: "confirm",
      code: "CONFIRMATION_REQUIRED",
      reason: targetAlwaysConfirmReason,
      confirmMs: 6000,
      target: snapshot.cursor
    };
  }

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
        context?.resolvedElement,
        targetWindowId,
        strictWindowMatch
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
          ? findMatchingElementsAt(
              snapshot,
              cx,
              cy,
              cmd.somId,
              context?.resolvedElement,
              targetWindowId,
              strictWindowMatch
            )
          : [];
      const target = resolveConfirmTarget(
        cmd,
        snapshot,
        context,
        hits[0] ?? context?.resolvedElement,
        cmd.kind === "press" || cmd.kind === "text",
        effectiveTargetWindow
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
    const inMessagingApp = isMessagingOrMailApp(effectiveTargetWindow);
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
            target: resolveConfirmTarget(cmd, snapshot, context, context?.resolvedElement, false, effectiveTargetWindow)
          };
        }
      }
      const hasNewlineSubmit = cmd.kind === "text" && /[\r\n]/.test(content);
      if (cmd.kind === "text" && (cmd.submit || hasNewlineSubmit) && (inMessagingApp || hasSendTaskIntent)) {
        return {
          decision: "confirm",
          reason:
            hasNewlineSubmit && !cmd.submit
              ? "Auto-review: Confirm multiline text (newline may submit message)"
              : "Auto-review: Confirm submitting message",
          confirmMs: 6000,
          target: resolveConfirmTarget(cmd, snapshot, context, context?.resolvedElement, true, effectiveTargetWindow)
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
          target: resolveConfirmTarget(cmd, snapshot, context, context?.resolvedElement, false, effectiveTargetWindow)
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
          target: resolveConfirmTarget(cmd, snapshot, context, context?.resolvedElement, false, effectiveTargetWindow)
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
          target: resolveConfirmTarget(cmd, snapshot, context, context?.resolvedElement, false, effectiveTargetWindow)
        };
      }
      if (SEND_CHORDS.has(chord) && (inMessagingApp || (hasSendTaskIntent && context?.hasTypedInTask))) {
        return {
          decision: "confirm",
          reason: `Auto-review: Confirm sending message (${chord})`,
          confirmMs: 6000,
          target: resolveConfirmTarget(cmd, snapshot, context, context?.resolvedElement, true, effectiveTargetWindow)
        };
      }
      if (DELETE_KEY_CHORDS.has(chord) && (inMessagingApp || hasDeleteTaskIntent)) {
        return {
          decision: "confirm",
          reason: `Auto-review: Confirm deleting item (${chord})`,
          confirmMs: 6000,
          target: resolveConfirmTarget(cmd, snapshot, context, context?.resolvedElement, false, effectiveTargetWindow)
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
        context?.resolvedElement,
        targetWindowId,
        strictWindowMatch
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
