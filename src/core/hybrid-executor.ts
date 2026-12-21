// Hybrid Acceleration Executor
// 1. Bilingual (EN/ZH) Zero-Screenshot Fast-Path for deterministic intents (URLs, Apps, Shortcuts)
// 2. Native AX Semantic Direct Control (axPress / axSetValue) with seamless CGEvent/paste fallback
// 3. Per-task acceleration telemetry (accelHits: { instant, axDirect, visionFallback })

import {
  closeMatchingTab,
  getActiveBrowserTab,
  listBrowserTabs,
  normalizeBrowserName,
  openBrowserUrl,
  reloadActiveTab,
  SUPPORTED_BROWSERS,
  switchBrowserTab,
  validateHttpUrl,
  type BrowserBridgeOptions,
  type BrowserTabInfo,
  type SupportedBrowser
} from "../adapters/browser-bridge.js";
import {
  cdpClickSelector,
  cdpNavigate,
  cdpTypeSelector,
  listCdpPages,
  probeCdpStatus,
  resolveCdpPageIdStrict,
  type CdpActionResult,
  type CdpBridgeOptions
} from "../adapters/cdp-bridge.js";
import type { DesktopAdapter } from "../adapters/types.js";
import { evaluateAppGuardrailDetail, type AppGuardrailsConfig } from "./app-guardrails.js";
import {
  BACKGROUND_CONTROL_ERROR_CODES,
  type BackgroundControlErrorCode
} from "./background-errors.js";
import { InstantCommandMatcher, type InstantMatch } from "./instant-commands.js";
import { checkPrivacyShield } from "./safety.js";
import { findSmallestAxElementAtPoint } from "./som.js";
import type {
  AccelHits,
  AxElement,
  DesktopSnapshot,
  HistoryStepChannel,
  OpenDiveCommand,
  Point,
  WindowInfo
} from "./types.js";

export type FastPathCategory =
  | "url"
  | "app"
  | "browser"
  | "shortcut"
  | "scroll"
  | "annotation"
  | "input"
  | "repeat";

export type BrowserFastPathAction =
  | { action: "list"; browser?: SupportedBrowser }
  | { action: "active"; browser?: SupportedBrowser }
  | { action: "switch"; queryOrIndex: string | number; browser?: SupportedBrowser }
  | { action: "open"; url: string; browser?: SupportedBrowser }
  | { action: "reload"; browser?: SupportedBrowser }
  | { action: "close"; query: string; browser?: SupportedBrowser }
  | { action: "click_dom"; selector: string; pageId?: string; browser?: SupportedBrowser }
  | {
      action: "type_dom";
      selector: string;
      text: string;
      pressEnter?: boolean;
      pageId?: string;
      browser?: SupportedBrowser;
    };

export interface BrowserGuardrailResult {
  allowed: boolean;
  decision: "allow" | "always_confirm" | "block";
  reason?: string;
  blockedBrowsers?: SupportedBrowser[];
  allowedBrowsers?: SupportedBrowser[];
}

export interface HybridFastPathMatch extends InstantMatch {
  zeroScreenshot: boolean;
  category: FastPathCategory;
  browserAction?: BrowserFastPathAction;
}

export interface HybridDispatchResult {
  channel: HistoryStepChannel;
  method: "requires_foreground" | "post_to_pid" | (string & {});
  usedAxDirect: boolean;
  usedVisionFallback: boolean;
  ok?: boolean;
  requiresForeground?: boolean;
  code?: BackgroundControlErrorCode | string;
  error?: string;
}

export interface BrowserActionExecutionOptions {
  cdpOptions?: CdpBridgeOptions;
  cdpProbeTimeoutMs?: number;
  browserBridgeOptions?: BrowserBridgeOptions;
  allowedBrowsers?: SupportedBrowser[];
  blockedBrowsers?: SupportedBrowser[];
  background?: boolean;
  targetWindow?: WindowInfo | null;
  pageId?: string;
  isTabAllowed?: (tab: { browser?: string; title?: string; url?: string }) => {
    allowed: boolean;
    reason?: string;
  };
  onFallbackOpenUrl?: (url: string) => Promise<void>;
}

export interface BrowserActionExecutionResult {
  ok: boolean;
  channel: "cdp" | "applescript" | "os_open";
  code?: BackgroundControlErrorCode | string;
  summaryText: string;
  data?: Record<string, unknown>;
  error?: string;
}

export interface HybridDispatchClickOptions {
  forceCgEvent?: boolean;
  signal?: AbortSignal;
  isCurrent?: () => boolean;
  windowId?: string;
  pid?: number;
  background?: boolean;
  allowGlobalFallback?: boolean;
  targetWindow?: WindowInfo | null;
  pageId?: string;
}

export interface HybridDispatchTextOptions {
  forceCgEvent?: boolean;
  focusByClick?: boolean;
  signal?: AbortSignal;
  isCurrent?: () => boolean;
  windowId?: string;
  pid?: number;
  background?: boolean;
  allowGlobalFallback?: boolean;
  targetWindow?: WindowInfo | null;
  pageId?: string;
}

export const PRESSABLE_AX_ROLES = new Set<string>([
  "button",
  "link",
  "menuitem",
  "tab",
  "radiobutton",
  "checkbox",
  "popupbutton",
  "menubutton",
  "toolbarbutton",
  "disclosuretriangle"
]);

export const INPUT_AX_ROLES = new Set<string>([
  "textfield",
  "textarea",
  "searchfield",
  "combobox"
]);

const KNOWN_SITE_URLS: Record<string, string> = {
  github: "https://github.com",
  google: "https://www.google.com",
  "谷歌": "https://www.google.com",
  baidu: "https://www.baidu.com",
  "百度": "https://www.baidu.com",
  bing: "https://www.bing.com",
  "必应": "https://www.bing.com",
  youtube: "https://www.youtube.com",
  bilibili: "https://www.bilibili.com",
  "b站": "https://www.bilibili.com",
  zhihu: "https://www.zhihu.com",
  "知乎": "https://www.zhihu.com",
  wikipedia: "https://www.wikipedia.org",
  chatgpt: "https://chatgpt.com"
};

const LOCK_OR_DESTRUCTIVE_PATTERN =
  /^(?:锁屏|锁定屏幕|锁定电脑|lock\s+screen|lock\s+mac|sleep\s+display|关机|重启|注销|shut\s*down|restart|log\s*out)$/i;

export const NON_AX_PRESS_ROLES = new Set<string>([
  "textfield",
  "textarea",
  "searchfield",
  "combobox",
  "webarea",
  "statictext",
  "group",
  "genericelement"
]);

const ELECTRON_OR_BROWSER_APP_RE =
  /(?:electron|chromium|chrome|arc|edge|brave|firefox|webkit|safari|lark|feishu|飞书|slack|discord|vscode|visual studio code|cursor|wechat|weixin|xinwechat|微信|wework|wecom|企业微信|dingtalk|钉钉|obsidian|notion|figma|spotify|whatsapp|telegram)/i;

const MULTI_STEP_INTENT_PATTERN =
  /[,，、；;。！!？?\n]|\.\s+|\b(?:and|then|to|for|with|in|on|at|search|find|login|sign\s*in|check|review|price|email|delete|duplicate|send|buy|pay|create|new|make|write|edit|compose|reply|read|run|test|build|start|install|download|upload|summarize|annotate)\b|帮我|请帮|给我|然后|并且|接着|之后|再去|顺便|查看|搜索|查找|检查|登录|删除|删掉|移除|购买|支付|发送|发给|发消息|新建|创建|建立|运行|跑一下|执行|总结|标注|圈出|整理|回复|一个|一份|一下|一篇/;

const PURE_OPEN_TRAILING_VERB_RE =
  /(?:打开|关闭|写|发|给|找|搜|查|看|问|删|改|做|跑|去|到|把|让|并)/;

const CJK_CHAR_RE = /[\u4e00-\u9fa5]/;

export function isPureAppLaunchTarget(target: string): boolean {
  const clean = target.trim();
  if (!clean || clean.length > 36) return false;
  if (MULTI_STEP_INTENT_PATTERN.test(clean.toLowerCase())) return false;
  if (PURE_OPEN_TRAILING_VERB_RE.test(clean)) return false;
  const words = clean.split(/\s+/).filter(Boolean);
  if (words.length > 3) return false;
  if (words.length <= 1 && CJK_CHAR_RE.test(clean) && !/\.app$/i.test(clean) && clean.length > 8) {
    return false;
  }
  return true;
}

export const MACOS_APP_ALIASES: Record<string, string[]> = {
  "飞书": ["Lark", "Feishu"],
  feishu: ["Lark", "Feishu"],
  lark: ["Lark"],
  "微信": ["WeChat"],
  wechat: ["WeChat"],
  "企业微信": ["企业微信", "WeCom"],
  wecom: ["WeCom", "企业微信"],
  "钉钉": ["DingTalk", "钉钉"],
  dingtalk: ["DingTalk", "钉钉"],
  "终端": ["Terminal"],
  terminal: ["Terminal"],
  iterm: ["iTerm", "iTerm2"],
  iterm2: ["iTerm", "iTerm2"],
  "谷歌浏览器": ["Google Chrome"],
  "谷歌": ["Google Chrome"],
  "浏览器": ["Google Chrome", "Safari"],
  chrome: ["Google Chrome"],
  "google chrome": ["Google Chrome"],
  safari: ["Safari"],
  "访达": ["Finder"],
  finder: ["Finder"],
  "备忘录": ["Notes"],
  notes: ["Notes"],
  "系统设置": ["System Settings", "System Preferences"],
  "系统偏好设置": ["System Settings", "System Preferences"],
  "设置": ["System Settings", "System Preferences"],
  "日历": ["Calendar"],
  calendar: ["Calendar"],
  "邮件": ["Mail"],
  mail: ["Mail"],
  "提醒事项": ["Reminders"],
  reminders: ["Reminders"],
  "计算器": ["Calculator"],
  calculator: ["Calculator"],
  "预览": ["Preview"],
  preview: ["Preview"],
  "活动监视器": ["Activity Monitor"],
  "activity monitor": ["Activity Monitor"],
  arc: ["Arc"],
  edge: ["Microsoft Edge"],
  "microsoft edge": ["Microsoft Edge"],
  slack: ["Slack"],
  discord: ["Discord"],
  vscode: ["Visual Studio Code"],
  "vs code": ["Visual Studio Code"],
  "visual studio code": ["Visual Studio Code"],
  cursor: ["Cursor"],
  notion: ["Notion"],
  obsidian: ["Obsidian"],
  figma: ["Figma"]
};

const APP_SUFFIX_CN_RE = /(?:应用|软件|客户端|程序|桌面版|窗口)$/;
const APP_SUFFIX_EN_RE = /(?:^|\s|[^a-z0-9])(\.app|application|client|desktop|app)$/i;

/**
 * Strips generic Chinese/English trailing suffixes (`应用`, `软件`, `客户端`, `app`, `client`, etc.)
 * repeatedly so `"飞书应用"` normalizes to `"飞书"` and `"Chrome app"` normalizes to `"Chrome"`.
 */
export function stripMacOSAppSuffixes(appName: string): string {
  let clean = appName
    .trim()
    .replace(/^["'“”‘’「」『』]+|["'“”‘’「」『』。，,!！？?]+$/g, "")
    .trim();

  while (clean.length > 0) {
    let stripped = false;
    const cnMatch = clean.match(APP_SUFFIX_CN_RE);
    if (cnMatch && clean.length > cnMatch[0].length) {
      clean = clean.slice(0, -cnMatch[0].length).trim();
      stripped = true;
    } else if (/\.app$/i.test(clean) && clean.length > 4) {
      clean = clean.slice(0, -4).trim();
      stripped = true;
    } else {
      const enMatch = clean.match(APP_SUFFIX_EN_RE);
      if (enMatch && enMatch[1]) {
        const suffixLen = enMatch[1].length;
        const candidate = clean.slice(0, clean.length - suffixLen).trim();
        if (candidate.length > 0) {
          clean = candidate;
          stripped = true;
        }
      }
    }
    if (!stripped) break;
  }
  return clean || appName.trim();
}

export function resolveMacOSAppCandidates(appName: string): string[] {
  const trimmed = appName.trim();
  const stripped = stripMacOSAppSuffixes(trimmed);
  const keys = Array.from(new Set([stripped.toLowerCase(), trimmed.toLowerCase()].filter(Boolean)));
  const out: string[] = [];
  for (const key of keys) {
    const mapped = MACOS_APP_ALIASES[key];
    if (mapped) {
      out.push(...mapped);
    }
  }
  if (stripped) out.push(stripped);
  if (trimmed && trimmed !== stripped && out.length === 0) {
    out.push(trimmed);
  }
  return Array.from(new Set(out));
}

const SORTED_KNOWN_APP_KEYS = Object.keys(MACOS_APP_ALIASES).sort((a, b) => b.length - a.length);

/**
 * Extracts a leading application target from compound prompts such as
 * `"打开飞书，给Alice发消息"` or `"open Safari and search docs"` so `DesktopSession`
 * can bring that app to the foreground BEFORE Turn 1 vision observation runs.
 */
export function extractLeadingAppLaunchTarget(input: string): string | null {
  const raw = input.trim();
  if (!raw) return null;

  const prefixMatch = raw.match(/^(?:(?:open|launch|switch\s+to|focus)\s+|(?:打开|启动|切换到|切到)\s*)(.+)$/i);
  if (!prefixMatch) return null;
  const rest = prefixMatch[1].trim();
  if (!rest) return null;

  // Never treat URLs as app targets
  if (/^(?:https?:\/\/|localhost\b|[a-z0-9-]+\.(?:com|org|net|io|dev|ai|app|cn|edu|gov)\b)/i.test(rest)) {
    return null;
  }

  const restLower = rest.toLowerCase();
  for (const key of SORTED_KNOWN_APP_KEYS) {
    if (restLower.startsWith(key)) {
      const nextChar = rest.slice(key.length, key.length + 1);
      // Avoid partial prefix hits on ASCII identifiers (e.g. "mail" inside "mailbox.com")
      if (/^[a-z0-9]$/i.test(key.slice(-1)) && /^[a-z0-9._-]$/i.test(nextChar)) {
        continue;
      }
      return rest.slice(0, key.length);
    }
  }

  // Fallback for unknown pure app names followed by clause punctuation ("打开 Notion，新建...")
  const sepMatch = rest.match(/^([a-zA-Z0-9\u4e00-\u9fa5 ._-]{1,28}?)(?:[,，、；;。.!！?？\n]|\s+(?:and|then|to|for|with|并|然后|并且|去|在|里|给|帮我))/i);
  if (sepMatch) {
    const candidate = stripMacOSAppSuffixes(sepMatch[1].trim());
    if (candidate && !normalizeUrlTarget(candidate) && isPureAppLaunchTarget(candidate)) {
      return candidate;
    }
  }

  return null;
}

export function doesFrontmostMatchApp(
  frontmostApp: string | undefined,
  frontmostBundleId: string | undefined,
  requestedApp: string
): boolean {
  const app = (frontmostApp ?? "").trim().toLowerCase();
  const bundle = (frontmostBundleId ?? "").trim().toLowerCase();
  if (!app && !bundle) return false;
  const candidates = resolveMacOSAppCandidates(requestedApp).map((c) => c.toLowerCase());
  return candidates.some(
    (c) => app === c || app.includes(c) || (c.length >= 3 && bundle.includes(c.replace(/\s+/g, "")))
  );
}

export function isElectronOrBrowserWindow(
  frontmost?: { app?: string; bundleId?: string } | null
): boolean {
  if (!frontmost) return false;
  const app = frontmost.app ?? "";
  const bundleId = frontmost.bundleId ?? "";
  return ELECTRON_OR_BROWSER_APP_RE.test(app) || ELECTRON_OR_BROWSER_APP_RE.test(bundleId);
}

const NATIVE_AX_INPUT_ROLES = new Set(["textfield", "textarea", "searchfield", "combobox"]);

/**
 * Only genuine macOS AppKit text fields outside Electron/Chromium/WebArea should
 * use `axSetValue`. Electron/browser rich-text editors (e.g. Feishu/ProseMirror)
 * frequently accept AX writes partially while failing AX read-back verification,
 * causing fallback paste to write the same text/emoji a second time (`😊😊`).
 */
export function shouldUseNativeAxSetValue(
  element?: AxElement | null,
  frontmost?: { app?: string; bundleId?: string } | null
): boolean {
  if (isElectronOrBrowserWindow(frontmost)) return false;
  if (!element) return true;
  if (element.secure) return false;
  const role = element.role.toLowerCase();
  return NATIVE_AX_INPUT_ROLES.has(role);
}

/**
 * Only native macOS AppKit controls outside Electron/Chromium/WebArea and outside text-input roles
 * should use `axPress`. Text inputs and Electron/browser controls must go directly through `CGEvent`
 * coordinate clicks so keyboard focus lands reliably in `<50ms` instead of multi-second AX IPC.
 */
export function shouldUseNativeAxPress(
  element?: AxElement | null,
  frontmost?: { app?: string; bundleId?: string } | null
): boolean {
  if (!element || element.secure) return false;
  const role = element.role.toLowerCase();
  if (NON_AX_PRESS_ROLES.has(role)) return false;
  if (!PRESSABLE_AX_ROLES.has(role)) return false;
  if (isElectronOrBrowserWindow(frontmost)) return false;
  return true;
}

const DOMAIN_OR_URL_REGEX =
  /^(?:https?:\/\/[^\s"'<>]+|(?:localhost|(?:\d{1,3}\.){3}\d{1,3}|[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+)(?::\d{1,5})?(?:\/[^\s"'<>]*)?)$/i;

const KNOWN_TLDS = new Set([
  "com",
  "org",
  "net",
  "io",
  "dev",
  "ai",
  "app",
  "cn",
  "edu",
  "gov",
  "co",
  "me",
  "tv",
  "cc",
  "xyz",
  "info",
  "tech",
  "cloud"
]);

export function createEmptyAccelHits(): AccelHits {
  return { instant: 0, axDirect: 0, visionFallback: 0 };
}

export function isPressableAxElement(el?: AxElement | null): boolean {
  if (!el || el.secure) return false;
  return PRESSABLE_AX_ROLES.has(el.role.toLowerCase());
}

export function isInputAxElement(el?: AxElement | null): boolean {
  if (!el || el.secure) return false;
  return INPUT_AX_ROLES.has(el.role.toLowerCase());
}

function normalizeUrlTarget(rawTarget: string): string | null {
  const cleaned = rawTarget.trim().replace(/^["'《「]|["'》」]$/g, "").replace(/[。！!？?]+$/, "");
  if (!cleaned || /\s/.test(cleaned)) return null;

  const lower = cleaned.toLowerCase();
  if (KNOWN_SITE_URLS[lower]) {
    return KNOWN_SITE_URLS[lower];
  }

  if (/^https?:\/\//i.test(cleaned)) {
    try {
      const parsed = new URL(cleaned);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        return parsed.toString();
      }
      return null;
    } catch {
      return null;
    }
  }

  if (!DOMAIN_OR_URL_REGEX.test(cleaned)) {
    return null;
  }

  const hostPart = cleaned.split("/")[0]?.split(":")[0]?.toLowerCase() ?? "";
  const isLocalOrIp = hostPart === "localhost" || /^(\d{1,3}\.){3}\d{1,3}$/.test(hostPart);
  if (!isLocalOrIp) {
    const tld = hostPart.split(".").pop() ?? "";
    if (!KNOWN_TLDS.has(tld)) {
      return null;
    }
  }

  const scheme = isLocalOrIp ? "http://" : "https://";
  try {
    return new URL(`${scheme}${cleaned}`).toString();
  } catch {
    return null;
  }
}

const BROWSER_BUNDLE_IDS: Record<SupportedBrowser, string> = {
  "Google Chrome": "com.google.Chrome",
  Arc: "company.thebrowser.Browser",
  Safari: "com.apple.Safari",
  "Microsoft Edge": "com.microsoft.edgemac"
};

/**
 * Evaluates Privacy Shield and App Guardrails (`blockedApps` / `alwaysConfirmApps`)
 * before any Focus-Free browser-bridge read or mutation runs.
 */
export function evaluateBrowserBridgeGuardrail(params: {
  browser?: string | null;
  targetTitle?: string | null;
  targetUrl?: string | null;
  frontmostWindow?: WindowInfo | null;
  privacyShield?: boolean;
  guardrails?: AppGuardrailsConfig | null;
}): BrowserGuardrailResult {
  const privacyEnabled = params.privacyShield !== false;

  if (privacyEnabled && params.frontmostWindow) {
    const shield = checkPrivacyShield(params.frontmostWindow, true);
    if (shield.blocked) {
      return {
        allowed: false,
        decision: "block",
        reason: shield.reason ?? "Privacy Shield active"
      };
    }
  }

  if (privacyEnabled && (params.targetTitle || params.targetUrl)) {
    const syntheticWin: WindowInfo = {
      id: "browser-target",
      app: params.browser ?? "Browser",
      bundleId: params.browser
        ? BROWSER_BUNDLE_IDS[normalizeBrowserName(params.browser) ?? "Google Chrome"]
        : undefined,
      title: `${params.targetTitle ?? ""} ${params.targetUrl ?? ""}`.trim(),
      x: 0,
      y: 0,
      width: 1280,
      height: 800,
      focused: false
    };
    const targetShield = checkPrivacyShield(syntheticWin, true);
    if (targetShield.blocked) {
      return {
        allowed: false,
        decision: "block",
        reason: targetShield.reason ?? "Protected or incognito browser tab blocked by Privacy Shield"
      };
    }
  }

  const guardrails = params.guardrails;
  if (!guardrails) {
    return { allowed: true, decision: "allow" };
  }

  if (params.frontmostWindow) {
    const fmEval = evaluateAppGuardrailDetail(
      {
        appName: params.frontmostWindow.app,
        bundleId: params.frontmostWindow.bundleId,
        windowTitle: params.frontmostWindow.title
      },
      guardrails
    );
    if (fmEval.decision === "block") {
      return {
        allowed: false,
        decision: "block",
        reason: fmEval.reason ?? "Blocked by app guardrail"
      };
    }
  }

  const explicitBrowser = params.browser ? normalizeBrowserName(params.browser) : null;
  if (explicitBrowser) {
    const evalRes = evaluateAppGuardrailDetail(
      {
        appName: explicitBrowser,
        bundleId: BROWSER_BUNDLE_IDS[explicitBrowser],
        windowTitle: [params.targetTitle, params.targetUrl].filter(Boolean).join(" ")
      },
      guardrails
    );
    if (evalRes.decision === "block") {
      return {
        allowed: false,
        decision: "block",
        reason: evalRes.reason ?? `Blocked by app guardrail (${explicitBrowser})`,
        blockedBrowsers: [explicitBrowser],
        allowedBrowsers: []
      };
    }
    if (evalRes.decision === "always_confirm") {
      return {
        allowed: true,
        decision: "always_confirm",
        reason: evalRes.reason ?? `Confirmation required for ${explicitBrowser}`,
        allowedBrowsers: [explicitBrowser]
      };
    }
    return { allowed: true, decision: "allow", allowedBrowsers: [explicitBrowser] };
  }

  const blockedBrowsers: SupportedBrowser[] = [];
  const allowedBrowsers: SupportedBrowser[] = [];
  let confirmReason: string | undefined;

  for (const cand of SUPPORTED_BROWSERS) {
    const evalRes = evaluateAppGuardrailDetail(
      {
        appName: cand,
        bundleId: BROWSER_BUNDLE_IDS[cand],
        windowTitle: [params.targetTitle, params.targetUrl].filter(Boolean).join(" ")
      },
      guardrails
    );
    if (evalRes.decision === "block") {
      blockedBrowsers.push(cand);
    } else {
      allowedBrowsers.push(cand);
      if (evalRes.decision === "always_confirm" && !confirmReason) {
        confirmReason = evalRes.reason ?? undefined;
      }
    }
  }

  if (allowedBrowsers.length === 0) {
    return {
      allowed: false,
      decision: "block",
      reason: `Blocked by app guardrail (${blockedBrowsers.join(", ")})`,
      blockedBrowsers,
      allowedBrowsers: []
    };
  }

  if (confirmReason) {
    return {
      allowed: true,
      decision: "always_confirm",
      reason: confirmReason,
      blockedBrowsers,
      allowedBrowsers
    };
  }

  return {
    allowed: true,
    decision: "allow",
    blockedBrowsers,
    allowedBrowsers
  };
}

function parseBrowserFromText(raw?: string): SupportedBrowser | undefined {
  if (!raw) return undefined;
  const cleaned = raw.trim().replace(/浏览器$/u, "").trim();
  return normalizeBrowserName(raw.trim()) ?? normalizeBrowserName(cleaned) ?? undefined;
}

export class HybridExecutor {
  private readonly instantMatcher = new InstantCommandMatcher();
  private lastZeroScreenshotMatch: HybridFastPathMatch | null = null;

  /**
   * Matches high-frequency deterministic intents in EN/ZH.
   * Zero-screenshot matches (`zeroScreenshot: true`) execute with 0 vision turns and 0 captureSnapshot calls.
   */
  matchFastPath(
    input: string,
    cursor: Point = { x: 640, y: 360 }
  ): HybridFastPathMatch | null {
    const raw = input.trim();
    if (!raw) return null;
    const lower = raw.toLowerCase();

    // Never fast-path lock screen, shutdown, or system power actions
    if (LOCK_OR_DESTRUCTIVE_PATTERN.test(lower)) {
      return null;
    }

    // Repeat command ("again", "再来一次")
    if (
      /^(again|more|a little more|one more|repeat|再来一次|继续|再多一点|再滚一点)$/.test(lower) &&
      this.lastZeroScreenshotMatch?.repeatable
    ) {
      return this.lastZeroScreenshotMatch;
    }

    // 1. Direct Browser Bridge intents (0-screenshot, focus-free)
    const browserIntent = this.matchBrowserBridgeIntent(raw);
    if (browserIntent) {
      return browserIntent;
    }

    // 2. Direct URL / Website opening (0-screenshot)
    const urlPrefixMatch = raw.match(
      /^(?:(?:open|go\s+to|visit|browse)\s+|(?:打开|访问|去|跳转到|前往)\s*)(.+)$/i
    );
    if (urlPrefixMatch) {
      const candidate = urlPrefixMatch[1].trim();
      if (!MULTI_STEP_INTENT_PATTERN.test(candidate.toLowerCase())) {
        const normalizedUrl = normalizeUrlTarget(candidate);
        if (normalizedUrl) {
          return {
            commands: [`open_url ${normalizedUrl}`],
            label: `Opening ${normalizedUrl}`,
            zeroScreenshot: true,
            category: "url"
          };
        }
      }
    }

    // Bare URL input like "https://github.com" or "github.com"
    if (!/\s/.test(raw) && /^https?:\/\//i.test(raw)) {
      const normalizedUrl = normalizeUrlTarget(raw);
      if (normalizedUrl) {
        return {
          commands: [`open_url ${normalizedUrl}`],
          label: `Opening ${normalizedUrl}`,
          zeroScreenshot: true,
          category: "url"
        };
      }
    }

    // 2. High-frequency Browser / System safe shortcuts (0-screenshot)
    const shortcut = this.matchSafeShortcut(raw, lower);
    if (shortcut) {
      if (shortcut.repeatable) {
        this.lastZeroScreenshotMatch = shortcut;
      }
      return shortcut;
    }

    // 3. Open App (0-screenshot, strictly single pure app name — never capture compound instructions)
    const zhOpenMatch = raw.match(/^(?:打开|启动|切换到|切到)\s*([a-zA-Z0-9\u4e00-\u9fa5 ._-]{1,36})$/);
    if (zhOpenMatch) {
      const target = zhOpenMatch[1].trim();
      const normalizedTarget = stripMacOSAppSuffixes(target);
      if (
        isPureAppLaunchTarget(normalizedTarget) &&
        normalizedTarget.split(/\s+/).length <= 2
      ) {
        return {
          commands: [`open ${normalizedTarget}`],
          label: `Opening ${normalizedTarget}`,
          zeroScreenshot: true,
          category: "app"
        };
      }
    }

    const enOpenMatch = raw.match(/^(?:open|launch|switch\s+to|focus)\s+([a-zA-Z0-9 ._-]{1,36})$/i);
    if (enOpenMatch) {
      const target = enOpenMatch[1].trim();
      const normalizedTarget = stripMacOSAppSuffixes(target);
      if (
        isPureAppLaunchTarget(normalizedTarget) &&
        normalizedTarget.split(/\s+/).length <= 3
      ) {
        return {
          commands: [`open ${normalizedTarget}`],
          label: `Opening ${normalizedTarget}`,
          zeroScreenshot: true,
          category: "app"
        };
      }
    }

    // 4. Delegate remaining bilingual instant grammar (scroll, clear annotations, label, type, click)
    const baseMatch = this.instantMatcher.match(raw, cursor);
    if (!baseMatch) return null;

    const firstCmd = baseMatch.commands[0] ?? "";
    const isScroll = firstCmd.startsWith("scroll ");
    const isClear = firstCmd === "annotations.clear";
    const isPress = firstCmd.startsWith("press ") || firstCmd.startsWith("selection ");
    const isOpen = firstCmd.startsWith("open ");

    // Guard against lock screen chord in `press ctrl+cmd+q`
    if (firstCmd === "press ctrl+cmd+q" || firstCmd === "press cmd+ctrl+q") {
      return null;
    }

    // Never skip snapshot observation for potentially risky submit/delete shortcuts
    // so Safety Gate always sees the real frontmostWindow and AX elements.
    const RISKY_FASTPATH_CHORDS = new Set([
      "press enter",
      "press return",
      "press cmd+enter",
      "press cmd+return",
      "press ctrl+enter",
      "press ctrl+return",
      "press delete",
      "press backspace",
      "press cmd+backspace",
      "press cmd+delete",
      "press cmd+shift+delete",
      "press cmd+shift+backspace"
    ]);
    const isRiskyPress = RISKY_FASTPATH_CHORDS.has(firstCmd.toLowerCase());

    const result: HybridFastPathMatch = {
      ...baseMatch,
      zeroScreenshot: (isScroll || isClear || isPress || isOpen) && !isRiskyPress,
      category: isScroll
        ? "scroll"
        : isClear || firstCmd.startsWith("text1 ")
          ? "annotation"
          : isPress
            ? "shortcut"
            : isOpen
              ? "app"
              : "input"
    };
    if (result.repeatable) {
      this.lastZeroScreenshotMatch = result;
    }
    return result;
  }

  private matchBrowserBridgeIntent(raw: string): HybridFastPathMatch | null {
    // List tabs: "列出当前浏览器标签", "列出 Chrome 标签页", "list browser tabs", "list safari tabs"
    const listZh = raw.match(
      /^(?:列出|查看|显示|获取)(?:当前|所有|全部)?\s*(Google\s+Chrome|Chrome|谷歌浏览器|Safari|Arc|Microsoft\s+Edge|Edge)?\s*(?:的)?(?:浏览器)?(?:打开的)?标签(?:页)?$/i
    );
    if (listZh) {
      const browser = parseBrowserFromText(listZh[1]);
      return {
        commands: [],
        label: browser ? `Listing ${browser} tabs` : "Listing browser tabs",
        zeroScreenshot: true,
        category: "browser",
        browserAction: { action: "list", ...(browser ? { browser } : {}) }
      };
    }

    const listEn = raw.match(
      /^(?:list|show|get)\s+(?:all\s+|current\s+|open\s+)?(?:(Google\s+Chrome|Chrome|Safari|Arc|Microsoft\s+Edge|Edge)\s+)?(?:browser\s+)?tabs$/i
    );
    if (listEn) {
      const browser = parseBrowserFromText(listEn[1]);
      return {
        commands: [],
        label: browser ? `Listing ${browser} tabs` : "Listing browser tabs",
        zeroScreenshot: true,
        category: "browser",
        browserAction: { action: "list", ...(browser ? { browser } : {}) }
      };
    }

    // Active tab: "当前网页", "查看当前标签页", "active browser tab"
    const activeMatch = raw.match(
      /^(?:(?:获取|查看)?当前(?:(Google\s+Chrome|Chrome|Safari|Arc|Microsoft\s+Edge|Edge))?\s*(?:网页|标签页|网址)|(?:get\s+)?active\s+(?:(Google\s+Chrome|Chrome|Safari|Arc|Microsoft\s+Edge|Edge)\s+)?(?:browser\s+)?tab)$/i
    );
    if (activeMatch) {
      const browser = parseBrowserFromText(activeMatch[1] ?? activeMatch[2]);
      return {
        commands: [],
        label: browser ? `Reading active ${browser} tab` : "Reading active browser tab",
        zeroScreenshot: true,
        category: "browser",
        browserAction: { action: "active", ...(browser ? { browser } : {}) }
      };
    }

    // Reload current tab (preserving "刷新页面"/"refresh page" as press cmd+r for existing tests):
    const reloadMatch = raw.match(
      /^(?:刷新(?:当前)?(?:(Google\s+Chrome|Chrome|谷歌浏览器|Safari|Arc|Microsoft\s+Edge|Edge))?\s*(?:当前)?(?:网页|标签页)|(?:reload|refresh)\s+(?:current|active)(?:\s+(Google\s+Chrome|Chrome|Safari|Arc|Microsoft\s+Edge|Edge))?\s*(?:browser\s+)?tab|(?:reload|refresh)\s+(Google\s+Chrome|Chrome|Safari|Arc|Microsoft\s+Edge|Edge)\s+tab)$/i
    );
    if (reloadMatch) {
      const browser = parseBrowserFromText(reloadMatch[1] ?? reloadMatch[2] ?? reloadMatch[3]);
      return {
        commands: [],
        label: browser ? `Reloading ${browser} tab` : "Reloading current browser tab",
        zeroScreenshot: true,
        category: "browser",
        browserAction: { action: "reload", ...(browser ? { browser } : {}) }
      };
    }

    // Switch tab by query/index: "切换到 GitHub 标签页", "切到第 2 个标签页", "switch to GitHub tab"
    const switchZh = raw.match(
      /^(?:切换到|切到|切换至)\s*(?:(Google\s+Chrome|Chrome|谷歌浏览器|Safari|Arc|Microsoft\s+Edge|Edge)\s*(?:的|里|中)?)?\s*(?:第\s*(\d+)\s*个|(.+?))\s*标签(?:页)?$/i
    );
    if (switchZh) {
      const browser = parseBrowserFromText(switchZh[1]);
      const idxStr = switchZh[2];
      const rawQuery = (switchZh[3] ?? "").trim();
      const queryOrIndex: string | number = idxStr ? Number(idxStr) : rawQuery;
      if (
        (typeof queryOrIndex === "number" && queryOrIndex >= 1) ||
        (typeof queryOrIndex === "string" && queryOrIndex.length > 0 && !/^(?:下一个|上一个|当前)$/.test(queryOrIndex))
      ) {
        return {
          commands: [],
          label: `Switching browser tab (${queryOrIndex})`,
          zeroScreenshot: true,
          category: "browser",
          browserAction: { action: "switch", queryOrIndex, ...(browser ? { browser } : {}) }
        };
      }
    }

    const switchEn = raw.match(
      /^switch\s+(?:(Google\s+Chrome|Chrome|Safari|Arc|Microsoft\s+Edge|Edge)\s+)?(?:tab\s+to|to\s+tab|to)\s+(.+?)(?:\s+tab)?$/i
    );
    if (switchEn) {
      const browser = parseBrowserFromText(switchEn[1]);
      const rawTarget = switchEn[2].trim().replace(/\s+tab$/i, "").trim();
      if (rawTarget && !/^(?:next|prev|previous|app)$/i.test(rawTarget)) {
        const queryOrIndex: string | number = /^\d+$/.test(rawTarget) ? Number(rawTarget) : rawTarget;
        return {
          commands: [],
          label: `Switching browser tab (${queryOrIndex})`,
          zeroScreenshot: true,
          category: "browser",
          browserAction: { action: "switch", queryOrIndex, ...(browser ? { browser } : {}) }
        };
      }
    }

    // Close specific tab: "关闭 GitHub 标签页", "close GitHub tab"
    const closeZh = raw.match(
      /^(?:关闭|关掉)\s*(?:(Google\s+Chrome|Chrome|谷歌浏览器|Safari|Arc|Microsoft\s+Edge|Edge)\s*(?:的|里|中)?)?\s*(.+?)\s*标签(?:页)?$/i
    );
    if (closeZh) {
      const browser = parseBrowserFromText(closeZh[1]);
      const query = closeZh[2].trim();
      if (query && !/^(?:当前|这个|此)$/.test(query)) {
        return {
          commands: [],
          label: `Closing browser tab (${query})`,
          zeroScreenshot: true,
          category: "browser",
          browserAction: { action: "close", query, ...(browser ? { browser } : {}) }
        };
      }
    }

    const closeEn = raw.match(
      /^close\s+(?:(Google\s+Chrome|Chrome|Safari|Arc|Microsoft\s+Edge|Edge)\s+)?(.+?)\s+tab$/i
    );
    if (closeEn) {
      const browser = parseBrowserFromText(closeEn[1]);
      const query = closeEn[2].trim();
      if (query && !/^(?:this|current|active)$/i.test(query)) {
        return {
          commands: [],
          label: `Closing browser tab (${query})`,
          zeroScreenshot: true,
          category: "browser",
          browserAction: { action: "close", query, ...(browser ? { browser } : {}) }
        };
      }
    }

    // Open URL in explicit browser: "在 Chrome 打开 https://github.com", "open https://github.com in Safari"
    const openZh = raw.match(
      /^(?:在|用)\s*(Google\s+Chrome|Chrome|谷歌浏览器|Safari|Arc|Microsoft\s+Edge|Edge)\s*(?:中|里)?(?:打开|访问)\s+(.+)$/i
    );
    if (openZh) {
      const browser = parseBrowserFromText(openZh[1]);
      const urlCandidate = normalizeUrlTarget(openZh[2]);
      if (browser && urlCandidate && validateHttpUrl(urlCandidate).ok) {
        return {
          commands: [`open_url ${urlCandidate}`],
          label: `Opening ${urlCandidate} in ${browser}`,
          zeroScreenshot: true,
          category: "browser",
          browserAction: { action: "open", url: urlCandidate, browser }
        };
      }
    }

    const openEn = raw.match(
      /^(?:open|visit|go\s+to)\s+(\S+)\s+in\s+(Google\s+Chrome|Chrome|Safari|Arc|Microsoft\s+Edge|Edge)$/i
    );
    if (openEn) {
      const browser = parseBrowserFromText(openEn[2]);
      const urlCandidate = normalizeUrlTarget(openEn[1]);
      if (browser && urlCandidate && validateHttpUrl(urlCandidate).ok) {
        return {
          commands: [`open_url ${urlCandidate}`],
          label: `Opening ${urlCandidate} in ${browser}`,
          zeroScreenshot: true,
          category: "browser",
          browserAction: { action: "open", url: urlCandidate, browser }
        };
      }
    }

    return null;
  }

  private matchSafeShortcut(raw: string, lower: string): HybridFastPathMatch | null {
    if (/^(close tab|close current tab|关闭标签|关闭标签页|关闭当前标签)$/.test(lower)) {
      return { commands: ["press cmd+w"], label: "Closing tab", zeroScreenshot: true, category: "shortcut" };
    }
    if (/^(reopen tab|restore tab|恢复标签|恢复关闭的标签)$/.test(lower)) {
      return { commands: ["press cmd+shift+t"], label: "Reopening closed tab", zeroScreenshot: true, category: "shortcut" };
    }
    if (/^(new tab|open new tab|新建标签|新建标签页|打开新标签|开新标签页)$/.test(lower)) {
      return { commands: ["press cmd+t"], label: "Opening new tab", zeroScreenshot: true, category: "shortcut" };
    }
    if (/^(next tab|switch tab|下一个标签|切换标签|切到下一个标签)$/.test(lower)) {
      return {
        commands: ["press ctrl+tab"],
        label: "Next tab",
        repeatable: true,
        zeroScreenshot: true,
        category: "shortcut"
      };
    }
    if (/^(previous tab|prev tab|上一个标签|切回上一个标签)$/.test(lower)) {
      return {
        commands: ["press ctrl+shift+tab"],
        label: "Previous tab",
        repeatable: true,
        zeroScreenshot: true,
        category: "shortcut"
      };
    }
    if (/^(refresh|reload|refresh page|reload page|刷新|刷新页面|重新加载)$/.test(lower)) {
      return { commands: ["press cmd+r"], label: "Refreshing page", zeroScreenshot: true, category: "shortcut" };
    }
    if (/^(hard refresh|hard reload|强制刷新)$/.test(lower)) {
      return { commands: ["press cmd+shift+r"], label: "Hard refreshing", zeroScreenshot: true, category: "shortcut" };
    }
    if (/^(go back|browser back|后退|返回上一页)$/.test(lower)) {
      return { commands: ["press cmd+["], label: "Going back", zeroScreenshot: true, category: "shortcut" };
    }
    if (/^(go forward|browser forward|前进)$/.test(lower)) {
      return { commands: ["press cmd+]"], label: "Going forward", zeroScreenshot: true, category: "shortcut" };
    }
    if (/^(focus address bar|address bar|聚焦地址栏|选中地址栏)$/.test(lower)) {
      return { commands: ["press cmd+l"], label: "Focusing address bar", zeroScreenshot: true, category: "shortcut" };
    }
    if (/^(find in page|页面查找|页内搜索)$/.test(lower)) {
      return { commands: ["press cmd+f"], label: "Finding in page", zeroScreenshot: true, category: "shortcut" };
    }
    if (/^(select all|全选)$/.test(lower)) {
      return { commands: ["press cmd+a"], label: "Selecting all", zeroScreenshot: true, category: "shortcut" };
    }
    if (/^(copy|复制)$/.test(lower)) {
      return { commands: ["selection copy"], label: "Copying selection", zeroScreenshot: true, category: "shortcut" };
    }
    if (/^(cut|剪切)$/.test(lower)) {
      return { commands: ["selection cut"], label: "Cutting selection", zeroScreenshot: true, category: "shortcut" };
    }
    if (/^(paste|粘贴)$/.test(lower)) {
      return { commands: ["selection paste"], label: "Pasting clipboard", zeroScreenshot: true, category: "shortcut" };
    }
    if (/^(undo|撤销)$/.test(lower)) {
      return { commands: ["press cmd+z"], label: "Undoing last action", zeroScreenshot: true, category: "shortcut" };
    }
    if (/^(redo|重做)$/.test(lower)) {
      return { commands: ["press cmd+shift+z"], label: "Redoing action", zeroScreenshot: true, category: "shortcut" };
    }
    if (/^(save|保存)$/.test(lower)) {
      return { commands: ["press cmd+s"], label: "Saving", zeroScreenshot: true, category: "shortcut" };
    }
    if (/^(minimize|minimize window|最小化|最小化窗口)$/.test(lower)) {
      return { commands: ["press cmd+m"], label: "Minimizing window", zeroScreenshot: true, category: "shortcut" };
    }
    if (/^(switch app|切换应用)$/.test(lower)) {
      return { commands: ["press cmd+tab"], label: "Switching app", zeroScreenshot: true, category: "shortcut" };
    }

    const pressMatch = raw.match(/^(?:press|按|按下)\s+([a-zA-Z0-9+_-]+)$/i);
    if (pressMatch) {
      const chord = pressMatch[1].toLowerCase();
      if (chord === "ctrl+cmd+q" || chord === "cmd+ctrl+q") {
        return null;
      }
      return {
        commands: [`press ${chord}`],
        label: `Pressing ${pressMatch[1]}`,
        zeroScreenshot: true,
        category: "shortcut"
      };
    }

    return null;
  }

  /**
   * Executes a `click` command preferring AX semantic press (`axPress`) when targeting
   * a SoM element (`#N`) or a known pressable control, seamlessly falling back to CGEvent click.
   */
  async dispatchClick(
    adapter: DesktopAdapter,
    cmd: Extract<OpenDiveCommand, { kind: "click" }>,
    snapshot: DesktopSnapshot,
    resolvedElement?: AxElement,
    options?: HybridDispatchClickOptions
  ): Promise<HybridDispatchResult> {
    const canContinue = () =>
      !options?.signal?.aborted && options?.isCurrent?.() !== false;
    const abortedResult = (): HybridDispatchResult => ({
      channel: "vision",
      method: "aborted",
      usedAxDirect: false,
      usedVisionFallback: false
    });

    if (!canContinue()) return abortedResult();

    const tx = cmd.x ?? snapshot.cursor.x;
    const ty = cmd.y ?? snapshot.cursor.y;
    const effectiveTargetWindow =
      options?.targetWindow ?? snapshot.targetWindow ?? snapshot.frontmostWindow;
    const isBackground =
      Boolean(options?.background) ||
      Boolean((options?.windowId || options?.pid !== undefined) && options?.background !== false);
    const allowGlobalFallback = isBackground ? false : options?.allowGlobalFallback !== false;
    const targetWindowId = isBackground
      ? (options?.windowId ?? effectiveTargetWindow?.id)
      : options?.windowId;
    const targetPid = isBackground
      ? (options?.pid ?? effectiveTargetWindow?.pid)
      : options?.pid;

    const scopedElements =
      isBackground && targetWindowId
        ? snapshot.elements.filter((e) => e.windowId === targetWindowId)
        : snapshot.elements;

    const hitElement =
      resolvedElement ??
      (cmd.somId !== undefined
        ? scopedElements.find((e) => e.somId === cmd.somId)
        : findSmallestAxElementAtPoint(scopedElements, tx, ty));

    const canTryAx =
      !options?.forceCgEvent &&
      Boolean(adapter.axPress) &&
      cmd.button === "left" &&
      cmd.count === 1 &&
      (isBackground
        ? Boolean(hitElement ? !hitElement.secure : true)
        : shouldUseNativeAxPress(hitElement, effectiveTargetWindow));

    if (canTryAx && adapter.axPress) {
      const axRes = await adapter.axPress({
        x: tx,
        y: ty,
        role: hitElement?.role,
        title: hitElement?.label,
        index: cmd.somId ?? hitElement?.somId,
        ...(targetWindowId ? { windowId: targetWindowId } : {}),
        ...(targetPid !== undefined ? { pid: targetPid } : {}),
        ...(isBackground ? { background: true, allowGlobalFallback: false } : {})
      });
      if (!canContinue()) return abortedResult();
      if (axRes.ok) {
        return {
          ok: true,
          channel: "ax_direct",
          method: axRes.method ?? "ax-press",
          usedAxDirect: true,
          usedVisionFallback: false
        };
      }
      if (axRes.privacyBlocked || axRes.code === "PRIVACY_BLOCKED") {
        throw new Error(axRes.reason ?? "Action blocked by Privacy Shield");
      }
      if (
        axRes.requiresForeground ||
        axRes.code === BACKGROUND_CONTROL_ERROR_CODES.REQUIRES_FOREGROUND
      ) {
        return {
          ok: false,
          channel: "ax_direct",
          method: "requires_foreground",
          usedAxDirect: false,
          usedVisionFallback: false,
          requiresForeground: true,
          code: BACKGROUND_CONTROL_ERROR_CODES.REQUIRES_FOREGROUND,
          error: axRes.reason ?? "Background click requires foreground activation"
        };
      }
      if (isBackground || !allowGlobalFallback) {
        return {
          ok: false,
          channel: "ax_direct",
          method: "requires_foreground",
          usedAxDirect: false,
          usedVisionFallback: false,
          requiresForeground: axRes.code !== BACKGROUND_CONTROL_ERROR_CODES.PERMISSION_DENIED,
          code: axRes.code ?? BACKGROUND_CONTROL_ERROR_CODES.REQUIRES_FOREGROUND,
          error: axRes.reason ?? "Background click cannot fall back to foreground CGEvent"
        };
      }
      if (axRes.fallbackNeeded === false) {
        throw new Error(axRes.reason ?? "Action blocked by Privacy Shield");
      }
    }

    if (isBackground || !allowGlobalFallback) {
      return {
        ok: false,
        channel: "vision",
        method: "requires_foreground",
        usedAxDirect: false,
        usedVisionFallback: false,
        requiresForeground: true,
        code: BACKGROUND_CONTROL_ERROR_CODES.REQUIRES_FOREGROUND,
        error: "Background click requires AX semantic press (or CDP selector) and cannot fall back to global CGEvent"
      };
    }

    if (!canContinue()) return abortedResult();
    if (adapter.axPress) {
      await adapter.click(tx, ty, cmd.button, cmd.count, {
        somId: cmd.somId,
        element: hitElement,
        skipAx: true
      });
    } else {
      await adapter.click(tx, ty, cmd.button, cmd.count);
    }
    if (!canContinue()) return abortedResult();
    return {
      ok: true,
      channel: "vision",
      method: "cgevent-click",
      usedAxDirect: false,
      usedVisionFallback: true
    };
  }

  /**
   * Executes a `text` / `type #N` / `type_target` command preferring native `axSetValue` when targeting
   * a SoM input or native focused input field, seamlessly falling back to clipboard/typing input.
   */
  async dispatchText(
    adapter: DesktopAdapter,
    cmd: Extract<OpenDiveCommand, { kind: "text" }>,
    snapshot: DesktopSnapshot,
    delayMs: number,
    resolvedElement?: AxElement,
    options?: HybridDispatchTextOptions
  ): Promise<HybridDispatchResult> {
    const canContinue = () =>
      !options?.signal?.aborted && options?.isCurrent?.() !== false;
    const abortedResult = (): HybridDispatchResult => ({
      channel: "vision",
      method: "aborted",
      usedAxDirect: false,
      usedVisionFallback: false
    });

    if (!canContinue()) return abortedResult();

    const effectiveTargetWindow =
      options?.targetWindow ?? snapshot.targetWindow ?? snapshot.frontmostWindow;
    const isBackground =
      Boolean(options?.background) ||
      Boolean((options?.windowId || options?.pid !== undefined) && options?.background !== false);
    const allowGlobalFallback = isBackground ? false : options?.allowGlobalFallback !== false;
    const targetWindowId = isBackground
      ? (options?.windowId ?? effectiveTargetWindow?.id)
      : options?.windowId;
    const targetPid = isBackground
      ? (options?.pid ?? effectiveTargetWindow?.pid)
      : options?.pid;

    const scopedElements =
      isBackground && targetWindowId
        ? snapshot.elements.filter((e) => e.windowId === targetWindowId)
        : snapshot.elements;

    const hitElement =
      resolvedElement ??
      (cmd.somId !== undefined
        ? scopedElements.find((e) => e.somId === cmd.somId)
        : typeof cmd.x === "number" && typeof cmd.y === "number"
          ? findSmallestAxElementAtPoint(scopedElements, cmd.x, cmd.y)
          : undefined);

    const hasInputElementInFocus = scopedElements.some((el) => isInputAxElement(el));
    const hasWebArea = scopedElements.some((el) => el.role.toLowerCase() === "webarea");
    const isElectronOrBrowser = isElectronOrBrowserWindow(effectiveTargetWindow);
    const canTryAx =
      !options?.forceCgEvent &&
      !isElectronOrBrowser &&
      !hasWebArea &&
      Boolean(adapter.axSetValue) &&
      (hitElement
        ? shouldUseNativeAxSetValue(hitElement, effectiveTargetWindow)
        : cmd.somId !== undefined || hasInputElementInFocus || scopedElements.length === 0);

    if (canTryAx && adapter.axSetValue) {
      const axRes = await adapter.axSetValue(cmd.content, {
        x: cmd.x,
        y: cmd.y,
        role: hitElement?.role,
        title: hitElement?.label,
        index: cmd.somId ?? hitElement?.somId,
        focus: isBackground ? false : true,
        submit: cmd.submit ?? false,
        ...(targetWindowId ? { windowId: targetWindowId } : {}),
        ...(targetPid !== undefined ? { pid: targetPid } : {}),
        ...(isBackground ? { background: true, allowGlobalFallback: false } : {})
      });
      if (!canContinue()) return abortedResult();
      if (axRes.ok) {
        return {
          ok: true,
          channel: "ax_direct",
          method: axRes.method ?? "ax-set-value",
          usedAxDirect: true,
          usedVisionFallback: false
        };
      }
      if (axRes.privacyBlocked || axRes.code === "PRIVACY_BLOCKED") {
        throw new Error(axRes.reason ?? "Action blocked by Privacy Shield");
      }
      if (!isBackground && allowGlobalFallback && axRes.fallbackNeeded === false) {
        throw new Error(axRes.reason ?? "Action blocked by Privacy Shield");
      }
      if (isBackground && axRes.code === BACKGROUND_CONTROL_ERROR_CODES.PERMISSION_DENIED) {
        return {
          ok: false,
          channel: "ax_direct",
          method: "requires_foreground",
          usedAxDirect: false,
          usedVisionFallback: false,
          requiresForeground: false,
          code: BACKGROUND_CONTROL_ERROR_CODES.PERMISSION_DENIED,
          error: axRes.reason ?? "Accessibility permission denied"
        };
      }
    }

    if (isBackground || !allowGlobalFallback) {
      // Safe plain-text postTextToPid route (strictly no submit, no newlines, non-secure target)
      const isSafePlainText =
        !hitElement?.secure &&
        !cmd.submit &&
        !/[\r\n]/.test(cmd.content) &&
        typeof targetPid === "number" &&
        Number.isInteger(targetPid) &&
        targetPid > 1;
      if (isSafePlainText && adapter.postTextToPid) {
        const postRes = await adapter.postTextToPid({
          pid: targetPid,
          ...(targetWindowId ? { windowId: targetWindowId } : {}),
          text: cmd.content
        });
        if (!canContinue()) return abortedResult();
        if (postRes.ok) {
          return {
            ok: true,
            channel: "ax_direct",
            method: postRes.method ?? "post_to_pid",
            usedAxDirect: false,
            usedVisionFallback: false
          };
        }
        if (postRes.privacyBlocked || postRes.code === "PRIVACY_BLOCKED") {
          throw new Error(postRes.error ?? "Action blocked by Privacy Shield");
        }
        if (postRes.code === BACKGROUND_CONTROL_ERROR_CODES.PERMISSION_DENIED) {
          return {
            ok: false,
            channel: "vision",
            method: "requires_foreground",
            usedAxDirect: false,
            usedVisionFallback: false,
            requiresForeground: false,
            code: BACKGROUND_CONTROL_ERROR_CODES.PERMISSION_DENIED,
            error: postRes.error ?? "Accessibility permission denied"
          };
        }
      }
      return {
        ok: false,
        channel: "vision",
        method: "requires_foreground",
        usedAxDirect: false,
        usedVisionFallback: false,
        requiresForeground: true,
        code: BACKGROUND_CONTROL_ERROR_CODES.REQUIRES_FOREGROUND,
        error:
          "Background text input requires AX semantic write or safe postTextToPid and cannot fall back to foreground clipboard/CGEvent"
      };
    }

    if (!canContinue()) return abortedResult();
    if (options?.focusByClick && typeof cmd.x === "number" && typeof cmd.y === "number") {
      await adapter.click(cmd.x, cmd.y, "left", 1, {
        somId: cmd.somId,
        element: hitElement,
        skipAx: true
      });
      if (!canContinue()) return abortedResult();
    }

    if (!canContinue()) return abortedResult();
    if (adapter.axSetValue) {
      await adapter.typeText(cmd.content, delayMs, {
        somId: cmd.somId,
        element: hitElement,
        x: cmd.x,
        y: cmd.y,
        submit: cmd.submit,
        skipAx: true
      });
    } else {
      await adapter.typeText(cmd.content, delayMs);
    }
    if (!canContinue()) return abortedResult();
    return {
      ok: true,
      channel: "vision",
      method: "paste-type",
      usedAxDirect: false,
      usedVisionFallback: true
    };
  }

  /**
   * Executes a browser action preferring local Chrome/Arc/Edge CDP (`cdp-bridge.ts`)
   * when connected, and seamlessly falling back to AppleScript (`browser-bridge.ts`).
   */
  async executeBrowserAction(
    actionSpec: BrowserFastPathAction,
    options: BrowserActionExecutionOptions = {}
  ): Promise<BrowserActionExecutionResult> {
    const blockedSet = new Set(options.blockedBrowsers ?? []);
    const allowedBrowsers = options.allowedBrowsers;
    const isTabAllowed = options.isTabAllowed ?? (() => ({ allowed: true }));

    // 1. Try CDP Light Channel first for Chromium-family browsers when connected
    const canTryCdp =
      actionSpec.browser !== "Safari" &&
      (actionSpec.action === "list" ||
        actionSpec.action === "active" ||
        actionSpec.action === "open" ||
        actionSpec.action === "click_dom" ||
        actionSpec.action === "type_dom");

    if (canTryCdp) {
      const cdpOpts: CdpBridgeOptions = {
        ...options.cdpOptions,
        probeTimeoutMs: options.cdpProbeTimeoutMs ?? options.cdpOptions?.probeTimeoutMs ?? 300
      };
      const status = await probeCdpStatus(cdpOpts).catch(() => null);
      if (status?.available) {
        const cdpBrowser = normalizeBrowserName(status.browser ?? "");
        const browserAllowed =
          cdpBrowser !== null &&
          !blockedSet.has(cdpBrowser) &&
          (!actionSpec.browser ||
            cdpBrowser.toLowerCase() === actionSpec.browser.toLowerCase()) &&
          (!allowedBrowsers || allowedBrowsers.includes(cdpBrowser));

        if (browserAllowed) {
          const pagesRes = await listCdpPages(cdpOpts).catch(() => null);
          if (pagesRes?.available) {
            if (actionSpec.action === "list") {
              const safeTabs: BrowserTabInfo[] = pagesRes.pages
                .map((p, idx) => ({
                  browser: cdpBrowser,
                  windowIndex: 1,
                  tabIndex: idx + 1,
                  title: p.title,
                  url: p.url,
                  active: idx === 0
                }))
                .filter((t) => isTabAllowed(t).allowed);
              return {
                ok: true,
                channel: "cdp",
                data: { tabs: safeTabs, browser: cdpBrowser, cdpPort: pagesRes.port },
                summaryText: `Listed ${safeTabs.length} browser tab(s) via CDP`
              };
            }

            if (actionSpec.action === "active") {
              const targetResolved = resolveCdpPageIdStrict(pagesRes.pages, {
                pageId: options.pageId,
                title: options.targetWindow?.title,
                background: options.background
              });
              if (!targetResolved.ok) {
                return {
                  ok: false,
                  channel: "cdp",
                  code: targetResolved.code,
                  summaryText: targetResolved.error,
                  error: targetResolved.error
                };
              }
              const first = targetResolved.page;
              const tab: BrowserTabInfo = {
                browser: cdpBrowser,
                windowIndex: 1,
                tabIndex: 1,
                title: first.title,
                url: first.url,
                active: true
              };
              const tabGuard = isTabAllowed(tab);
              if (!tabGuard.allowed) {
                const err = tabGuard.reason ?? "Active tab blocked by guardrail";
                return { ok: false, channel: "cdp", summaryText: err, error: err };
              }
              return {
                ok: true,
                channel: "cdp",
                data: { browser: cdpBrowser, tab, cdpPort: pagesRes.port },
                summaryText: `${tab.title || tab.url}`
              };
            }

            if (actionSpec.action === "open") {
              const targetResolved = resolveCdpPageIdStrict(pagesRes.pages, {
                pageId: options.pageId,
                title: options.targetWindow?.title,
                background: options.background
              });
              if (!targetResolved.ok) {
                return {
                  ok: false,
                  channel: "cdp",
                  code: targetResolved.code,
                  summaryText: targetResolved.error,
                  error: targetResolved.error
                };
              }
              const first = targetResolved.page;
              const targetTab: BrowserTabInfo = {
                browser: cdpBrowser,
                windowIndex: 1,
                tabIndex: 1,
                title: first.title,
                url: first.url,
                active: true
              };
              const tabGuard = isTabAllowed(targetTab);
              if (!tabGuard.allowed) {
                const err = tabGuard.reason ?? "Target tab blocked by guardrail";
                return { ok: false, channel: "cdp", summaryText: err, error: err };
              }
              const navRes = await cdpNavigate(first.id, actionSpec.url, cdpOpts);
              if (navRes.ok) {
                return {
                  ok: true,
                  channel: "cdp",
                  data: {
                    browser: cdpBrowser,
                    url: navRes.url ?? actionSpec.url,
                    pageId: navRes.pageId,
                    cdpPort: pagesRes.port
                  },
                  summaryText: `Opened ${navRes.url ?? actionSpec.url} via CDP`
                };
              }
            }

            if (actionSpec.action === "click_dom") {
              const targetResolved = resolveCdpPageIdStrict(pagesRes.pages, {
                pageId: actionSpec.pageId ?? options.pageId,
                title: options.targetWindow?.title,
                background: options.background
              });
              if (!targetResolved.ok) {
                return {
                  ok: false,
                  channel: "cdp",
                  code: targetResolved.code,
                  error: targetResolved.error,
                  summaryText: targetResolved.error
                };
              }
              const targetPage = targetResolved.page;
              const clickRes = await this.cdpClickIfAvailable(
                targetPage.id,
                actionSpec.selector,
                {
                  ...cdpOpts,
                  blockedBrowsers: options.blockedBrowsers,
                  allowedBrowsers: options.allowedBrowsers,
                  isTabAllowed: options.isTabAllowed
                }
              );
              if (clickRes.ok) {
                return {
                  ok: true,
                  channel: "cdp",
                  data: {
                    browser: cdpBrowser,
                    pageId: targetPage.id,
                    selector: actionSpec.selector,
                    detail: clickRes.detail,
                    cdpPort: pagesRes.port
                  },
                  summaryText: `Clicked ${actionSpec.selector} via CDP`
                };
              }
              return {
                ok: false,
                channel: "cdp",
                ...(clickRes.code ? { code: clickRes.code } : {}),
                error: clickRes.error ?? "CDP click failed",
                summaryText: clickRes.error ?? "CDP click failed"
              };
            }

            if (actionSpec.action === "type_dom") {
              const targetResolved = resolveCdpPageIdStrict(pagesRes.pages, {
                pageId: actionSpec.pageId ?? options.pageId,
                title: options.targetWindow?.title,
                background: options.background
              });
              if (!targetResolved.ok) {
                return {
                  ok: false,
                  channel: "cdp",
                  code: targetResolved.code,
                  error: targetResolved.error,
                  summaryText: targetResolved.error
                };
              }
              const targetPage = targetResolved.page;
              const typeRes = await this.cdpTypeIfAvailable(
                targetPage.id,
                actionSpec.selector,
                actionSpec.text,
                {
                  ...cdpOpts,
                  pressEnter: actionSpec.pressEnter,
                  blockedBrowsers: options.blockedBrowsers,
                  allowedBrowsers: options.allowedBrowsers,
                  isTabAllowed: options.isTabAllowed
                }
              );
              if (typeRes.ok) {
                return {
                  ok: true,
                  channel: "cdp",
                  data: {
                    browser: cdpBrowser,
                    pageId: targetPage.id,
                    selector: actionSpec.selector,
                    detail: typeRes.detail,
                    cdpPort: pagesRes.port
                  },
                  summaryText: `Typed into ${actionSpec.selector} via CDP`
                };
              }
              return {
                ok: false,
                channel: "cdp",
                ...(typeRes.code ? { code: typeRes.code } : {}),
                error: typeRes.error ?? "CDP type failed",
                summaryText: typeRes.error ?? "CDP type failed"
              };
            }
          }
        }
      }
    }

    if (actionSpec.action === "click_dom" || actionSpec.action === "type_dom") {
      const err = "CDP browser DOM action unavailable or blocked by guardrail";
      return { ok: false, channel: "cdp", error: err, summaryText: err };
    }

    // 2. Fallback to AppleScript browser-bridge.ts
    const bridgeOpts = options.browserBridgeOptions;
    if (actionSpec.action === "list") {
      if (!actionSpec.browser && blockedSet.size > 0 && allowedBrowsers && allowedBrowsers.length > 0) {
        const tabs: BrowserTabInfo[] = [];
        for (const b of allowedBrowsers) {
          const r = await listBrowserTabs(b, bridgeOpts);
          if (r.ok) tabs.push(...r.tabs);
        }
        const safeTabs = tabs.filter((t) => isTabAllowed(t).allowed);
        return {
          ok: true,
          channel: "applescript",
          data: { tabs: safeTabs },
          summaryText: `Listed ${safeTabs.length} browser tab(s)`
        };
      }
      const r = await listBrowserTabs(actionSpec.browser, bridgeOpts);
      if (r.ok) {
        const safeTabs = r.tabs.filter((t) => isTabAllowed(t).allowed);
        return {
          ok: true,
          channel: "applescript",
          data: { tabs: safeTabs, browser: r.browser },
          summaryText: `Listed ${safeTabs.length} browser tab(s)`
        };
      }
      return {
        ok: false,
        channel: "applescript",
        error: r.error,
        summaryText: r.error ?? "Failed to list browser tabs"
      };
    }

    if (actionSpec.action === "active") {
      const targetBrowser =
        actionSpec.browser ??
        (blockedSet.size > 0 && allowedBrowsers?.length ? allowedBrowsers[0] : undefined);
      const r = await getActiveBrowserTab(targetBrowser, bridgeOpts);
      if (r.ok && r.tab) {
        const tabGuard = isTabAllowed(r.tab);
        if (!tabGuard.allowed) {
          const err = tabGuard.reason ?? "Active tab blocked by guardrail";
          return { ok: false, channel: "applescript", error: err, summaryText: err };
        }
        return {
          ok: true,
          channel: "applescript",
          data: { browser: r.browser, tab: r.tab },
          summaryText: `${r.tab.title || r.tab.url}`
        };
      }
      return {
        ok: false,
        channel: "applescript",
        error: r.error,
        summaryText: r.error ?? "Failed to get active browser tab"
      };
    }

    if (actionSpec.action === "switch") {
      let res = null;
      if (!actionSpec.browser && blockedSet.size > 0 && allowedBrowsers?.length) {
        for (const b of allowedBrowsers) {
          const attempt = await switchBrowserTab(actionSpec.queryOrIndex, b, bridgeOpts);
          if (attempt.ok) {
            res = attempt;
            break;
          }
          res = attempt;
        }
      } else {
        res = await switchBrowserTab(actionSpec.queryOrIndex, actionSpec.browser, bridgeOpts);
      }
      if (res?.ok) {
        return {
          ok: true,
          channel: "applescript",
          data: { browser: res.browser, tab: res.tab },
          summaryText: `Switched to ${res.tab?.title || actionSpec.queryOrIndex}`
        };
      }
      const err = res?.error ?? "Failed to switch tab";
      return { ok: false, channel: "applescript", error: err, summaryText: err };
    }

    if (actionSpec.action === "reload") {
      const targetBrowser =
        actionSpec.browser ??
        (blockedSet.size > 0 && allowedBrowsers?.length ? allowedBrowsers[0] : undefined);
      const res = await reloadActiveTab(targetBrowser, bridgeOpts);
      if (res.ok) {
        return {
          ok: true,
          channel: "applescript",
          data: { browser: res.browser, tab: res.tab },
          summaryText: `Reloaded ${res.tab?.title || res.browser || "tab"}`
        };
      }
      const err = res.error ?? "Failed to reload tab";
      return { ok: false, channel: "applescript", error: err, summaryText: err };
    }

    if (actionSpec.action === "close") {
      let res = null;
      if (!actionSpec.browser && blockedSet.size > 0 && allowedBrowsers?.length) {
        for (const b of allowedBrowsers) {
          const attempt = await closeMatchingTab(actionSpec.query, b, bridgeOpts);
          if (attempt.ok) {
            res = attempt;
            break;
          }
          res = attempt;
        }
      } else {
        res = await closeMatchingTab(actionSpec.query, actionSpec.browser, bridgeOpts);
      }
      if (res?.ok) {
        return {
          ok: true,
          channel: "applescript",
          data: { browser: res.browser, closed: res.closed },
          summaryText: `Closed ${res.closed?.title || actionSpec.query}`
        };
      }
      const err = res?.error ?? "Failed to close tab";
      return { ok: false, channel: "applescript", error: err, summaryText: err };
    }

    // actionSpec.action === "open"
    const targetBrowser =
      actionSpec.browser ??
      (blockedSet.size > 0 && allowedBrowsers?.length ? allowedBrowsers[0] : undefined);
    const res = await openBrowserUrl(actionSpec.url, targetBrowser, bridgeOpts);
    if (res.ok) {
      return {
        ok: true,
        channel: "applescript",
        data: { browser: res.browser, url: res.url, tab: res.tab },
        summaryText: `Opened ${res.url}`
      };
    }
    if (res.fallbackRecommended && options.onFallbackOpenUrl) {
      await options.onFallbackOpenUrl(actionSpec.url);
      return {
        ok: true,
        channel: "os_open",
        data: { url: actionSpec.url },
        summaryText: `Opened ${actionSpec.url}`
      };
    }
    const err = res.error ?? "Failed to open URL";
    return { ok: false, channel: "applescript", error: err, summaryText: err };
  }

  private async verifyCdpDomGuardrails(
    pageId: string,
    options?: CdpBridgeOptions &
      Pick<BrowserActionExecutionOptions, "blockedBrowsers" | "allowedBrowsers" | "isTabAllowed">
  ): Promise<{ ok: true; browser: SupportedBrowser } | { ok: false; error: string }> {
    const cdpOpts: CdpBridgeOptions = {
      ...options,
      probeTimeoutMs: options?.probeTimeoutMs ?? 300
    };
    const status = await probeCdpStatus(cdpOpts).catch(() => null);
    if (!status?.available) {
      return { ok: false, error: status?.reason ?? "CDP debugging port unavailable" };
    }
    const cdpBrowser = normalizeBrowserName(status.browser ?? "");
    if (!cdpBrowser) {
      return { ok: false, error: `Unrecognized CDP browser "${status.browser ?? ""}" blocked by guardrail` };
    }
    const blockedSet = new Set(options?.blockedBrowsers ?? []);
    if (blockedSet.has(cdpBrowser)) {
      return { ok: false, error: `Browser "${cdpBrowser}" is blocked by guardrail` };
    }
    if (options?.allowedBrowsers && !options.allowedBrowsers.includes(cdpBrowser)) {
      return { ok: false, error: `Browser "${cdpBrowser}" is not in allowedBrowsers` };
    }
    const pagesRes = await listCdpPages(cdpOpts).catch(() => null);
    if (!pagesRes?.available) {
      return { ok: false, error: pagesRes?.error ?? "Unable to list CDP pages" };
    }
    const page = pagesRes.pages.find((p) => p.id === pageId);
    if (!page) {
      return { ok: false, error: `CDP page "${pageId}" not found` };
    }
    const tabGuard = options?.isTabAllowed
      ? options.isTabAllowed({ browser: cdpBrowser, title: page.title, url: page.url })
      : evaluateBrowserBridgeGuardrail({
          browser: cdpBrowser,
          targetTitle: page.title,
          targetUrl: page.url,
          privacyShield: true
        });
    if (!tabGuard.allowed) {
      return { ok: false, error: tabGuard.reason ?? "Target tab blocked by guardrail" };
    }
    return { ok: true, browser: cdpBrowser };
  }

  async cdpClickIfAvailable(
    pageId: string,
    selector: string,
    options?: CdpBridgeOptions &
      Pick<BrowserActionExecutionOptions, "blockedBrowsers" | "allowedBrowsers" | "isTabAllowed">
  ): Promise<CdpActionResult> {
    const guard = await this.verifyCdpDomGuardrails(pageId, options);
    if (!guard.ok) {
      return {
        ok: false,
        available: false,
        pageId,
        selector,
        fallbackRecommended: true,
        error: guard.error
      };
    }
    return cdpClickSelector(pageId, selector, options);
  }

  async cdpTypeIfAvailable(
    pageId: string,
    selector: string,
    text: string,
    options?: CdpBridgeOptions &
      Pick<BrowserActionExecutionOptions, "blockedBrowsers" | "allowedBrowsers" | "isTabAllowed"> & {
        pressEnter?: boolean;
      }
  ): Promise<CdpActionResult> {
    const guard = await this.verifyCdpDomGuardrails(pageId, options);
    if (!guard.ok) {
      return {
        ok: false,
        available: false,
        pageId,
        selector,
        fallbackRecommended: true,
        error: guard.error
      };
    }
    return cdpTypeSelector(pageId, selector, text, options);
  }
}
