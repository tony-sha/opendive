// Focus-Free macOS Browser Bridge (Google Chrome / Arc / Safari / Microsoft Edge)
// Uses static JXA (`osascript -l JavaScript`) with argv parameter passing to prevent
// AppleScript/JXA injection, strict http/https URL validation, bounded timeouts,
// injectable `execFile` for unit testing, and graceful fallback responses.

import { execFile as nodeExecFile } from "node:child_process";
import { promisify } from "node:util";

const defaultExecFile = promisify(nodeExecFile);

export const DEFAULT_BROWSER_BRIDGE_TIMEOUT_MS = 2500;

export const SUPPORTED_BROWSERS = [
  "Google Chrome",
  "Arc",
  "Safari",
  "Microsoft Edge"
] as const;

export type SupportedBrowser = (typeof SUPPORTED_BROWSERS)[number];

export interface BrowserTabInfo {
  browser: SupportedBrowser;
  windowIndex: number;
  tabIndex: number;
  title: string;
  url: string;
  active: boolean;
}

export interface BrowserBridgeResult {
  ok: boolean;
  error?: string;
  fallbackRecommended?: boolean;
}

export interface ListBrowserTabsResult extends BrowserBridgeResult {
  browser?: SupportedBrowser;
  tabs: BrowserTabInfo[];
  errors?: Partial<Record<SupportedBrowser, string>>;
}

export interface ActiveBrowserTabResult extends BrowserBridgeResult {
  browser?: SupportedBrowser;
  tab: BrowserTabInfo | null;
}

export interface SwitchBrowserTabResult extends BrowserBridgeResult {
  browser?: SupportedBrowser;
  tab: BrowserTabInfo | null;
}

export interface OpenBrowserUrlResult extends BrowserBridgeResult {
  browser?: SupportedBrowser;
  url?: string;
  tab?: BrowserTabInfo | null;
}

export interface ReloadBrowserTabResult extends BrowserBridgeResult {
  browser?: SupportedBrowser;
  tab?: BrowserTabInfo | null;
}

export interface CloseBrowserTabResult extends BrowserBridgeResult {
  browser?: SupportedBrowser;
  closed: BrowserTabInfo | null;
}

export type BrowserBridgeExecFileFn = (
  file: string,
  args: readonly string[],
  options?: { timeout?: number; maxBuffer?: number }
) => Promise<{ stdout: string; stderr?: string }>;

export interface BrowserBridgeOptions {
  execFile?: BrowserBridgeExecFileFn;
  timeoutMs?: number;
  platform?: NodeJS.Platform;
}

const BROWSER_ALIASES: Record<string, SupportedBrowser> = {
  "google chrome": "Google Chrome",
  chrome: "Google Chrome",
  "谷歌浏览器": "Google Chrome",
  arc: "Arc",
  safari: "Safari",
  "safari浏览器": "Safari",
  "microsoft edge": "Microsoft Edge",
  edge: "Microsoft Edge"
};

/**
 * Normalizes a browser name or common alias to one of the 4 supported macOS browsers.
 * Returns null if the input is non-empty and does not match any supported browser.
 */
export function normalizeBrowserName(input?: string | null): SupportedBrowser | null {
  if (input == null) return null;
  const trimmed = String(input).trim().toLowerCase();
  if (!trimmed) return null;
  const exact = BROWSER_ALIASES[trimmed];
  if (exact) return exact;
  if (trimmed.includes("microsoft edge") || /(?:^|[\s/])edg(?:e|a|ios)?(?:\/|$|\s)/i.test(trimmed)) {
    return "Microsoft Edge";
  }
  if (/(?:^|[\s/])arc(?:\/|$|\s)/i.test(trimmed)) {
    return "Arc";
  }
  if (/(?:^|[\s/])safari(?:\/|$|\s)/i.test(trimmed)) {
    return "Safari";
  }
  if (
    trimmed.includes("google chrome") ||
    /(?:^|[\s/])(?:headless)?chrom(?:e|ium)(?:\/|$|\s)/i.test(trimmed)
  ) {
    return "Google Chrome";
  }
  return null;
}

/**
 * Validates that a URL uses an explicit http:// or https:// protocol without control chars.
 */
export function validateHttpUrl(rawUrl: string): { ok: true; url: string } | { ok: false; error: string } {
  const trimmed = String(rawUrl ?? "").trim();
  if (!trimmed) {
    return { ok: false, error: "URL is required" };
  }
  if (/[\x00-\x1f\x7f]/.test(trimmed)) {
    return { ok: false, error: "URL contains invalid control characters" };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: "Invalid URL format" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return {
      ok: false,
      error: `Disallowed URL protocol "${parsed.protocol}"; only http:// and https:// are permitted`
    };
  }
  if (!parsed.hostname) {
    return { ok: false, error: "URL must include a hostname" };
  }
  return { ok: true, url: parsed.toString() };
}

/**
 * Static JXA script executed via `osascript -l JavaScript -e <script> -- <action> <browser> <arg>`.
 * User-supplied values NEVER enter script text; everything is passed via `argv`.
 * AppKit NSWorkspace checks running browsers first without launching closed apps or stealing focus.
 */
const JXA_BROWSER_BRIDGE_SCRIPT = `
function run(argv) {
  ObjC.import("AppKit");
  var action = String(argv[0] || "list");
  var requestedBrowser = String(argv[1] || "");
  var actionArg = String(argv[2] || "");

  var BROWSERS = [
    { name: "Google Chrome", bundleIds: ["com.google.Chrome", "com.google.Chrome.canary"], kind: "chromium" },
    { name: "Arc", bundleIds: ["company.thebrowser.Browser"], kind: "arc" },
    { name: "Safari", bundleIds: ["com.apple.Safari", "com.apple.SafariTechnologyPreview"], kind: "safari" },
    { name: "Microsoft Edge", bundleIds: ["com.microsoft.edgemac"], kind: "chromium" }
  ];

  function getRunningSet() {
    var running = $.NSWorkspace.sharedWorkspace.runningApplications;
    var map = {};
    var count = running.count;
    for (var i = 0; i < count; i++) {
      var proc = running.objectAtIndex(i);
      var bid = proc.bundleIdentifier ? String(ObjC.unwrap(proc.bundleIdentifier)) : "";
      var lname = proc.localizedName ? String(ObjC.unwrap(proc.localizedName)) : "";
      if (bid) map["bid:" + bid] = true;
      if (lname) map["name:" + lname] = true;
    }
    return map;
  }

  function isBrowserRunning(spec, runningMap) {
    if (runningMap["name:" + spec.name]) return true;
    for (var i = 0; i < spec.bundleIds.length; i++) {
      if (runningMap["bid:" + spec.bundleIds[i]]) return true;
    }
    return false;
  }

  function formatErr(err) {
    if (!err) return "Unknown AppleEvent error";
    var msg = err.message ? String(err.message) : String(err);
    var num = typeof err.errorNumber !== "undefined" ? " (" + err.errorNumber + ")" : "";
    return msg + num;
  }

  var PRIVATE_TITLE_RES = [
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

  function isPrivateTitleText(title) {
    var s = String(title || "").trim();
    if (!s) return false;
    for (var i = 0; i < PRIVATE_TITLE_RES.length; i++) {
      if (PRIVATE_TITLE_RES[i].test(s)) return true;
    }
    return false;
  }

  function isPrivateWindow(win, spec) {
    try {
      if (spec.kind === "chromium" && typeof win.mode === "function") {
        var m = String(win.mode() || "").toLowerCase();
        if (m === "incognito") return true;
      }
    } catch (_) {}
    try {
      if (spec.kind === "arc" && typeof win.incognito === "function") {
        if (Boolean(win.incognito())) return true;
      }
    } catch (_) {}
    try {
      var winName = "";
      if (typeof win.name === "function") winName = String(win.name() || "");
      else if (typeof win.title === "function") winName = String(win.title() || "");
      if (isPrivateTitleText(winName)) return true;
    } catch (_) {}
    return false;
  }

  function findFirstNormalWindow(wins, spec) {
    for (var i = 0; i < wins.length; i++) {
      if (!isPrivateWindow(wins[i], spec)) {
        return { win: wins[i], index: i };
      }
    }
    return null;
  }

  function readBrowserTabs(spec) {
    var app = Application(spec.name);
    var tabsOut = [];
    var wins = app.windows();
    for (var w = 0; w < wins.length; w++) {
      var win = wins[w];
      var activeIdx = 0;
      var activeId = "";
      var activeUrl = "";

      if (spec.kind === "chromium") {
        try { activeIdx = Number(win.activeTabIndex()) || 0; } catch (_) {}
      } else if (spec.kind === "safari") {
        try {
          var cur = win.currentTab();
          if (cur) {
            try { activeIdx = Number(cur.index()) || 0; } catch (_) {}
            try { activeUrl = String(cur.url() || ""); } catch (_) {}
          }
        } catch (_) {}
      } else if (spec.kind === "arc") {
        try {
          var act = win.activeTab();
          if (act) {
            try { activeId = String(act.id() || ""); } catch (_) {}
            try { activeUrl = String(act.url() || ""); } catch (_) {}
          }
        } catch (_) {}
      }

      var winTabs = [];
      try { winTabs = win.tabs(); } catch (_) { winTabs = []; }
      for (var t = 0; t < winTabs.length; t++) {
        var tab = winTabs[t];
        var title = "";
        var url = "";
        var tabIdx = t + 1;
        var tabId = "";
        var isActive = false;

        try {
          title = spec.kind === "safari" ? String(tab.name() || "") : String(tab.title() || "");
        } catch (_) {}
        try { url = String(tab.url() || ""); } catch (_) {}

        if (spec.kind === "safari") {
          try { tabIdx = Number(tab.index()) || (t + 1); } catch (_) {}
          var vis = false;
          try { vis = Boolean(tab.visible()); } catch (_) {}
          isActive = vis || (activeIdx > 0 ? tabIdx === activeIdx : (activeUrl !== "" && url === activeUrl));
        } else if (spec.kind === "arc") {
          try { tabId = String(tab.id() || ""); } catch (_) {}
          isActive = activeId ? (tabId === activeId) : (activeUrl !== "" && url === activeUrl);
        } else {
          isActive = tabIdx === activeIdx;
        }

        tabsOut.push({
          browser: spec.name,
          windowIndex: w + 1,
          tabIndex: tabIdx,
          rawWindowIndex: w,
          rawTabIndex: t,
          title: title,
          url: url,
          active: Boolean(isActive)
        });
      }
    }
    return tabsOut;
  }

  function stripInternal(t) {
    return {
      browser: t.browser,
      windowIndex: t.windowIndex,
      tabIndex: t.tabIndex,
      title: t.title,
      url: t.url,
      active: t.active
    };
  }

  var runningMap = getRunningSet();
  var targets = [];
  for (var i = 0; i < BROWSERS.length; i++) {
    if (!requestedBrowser || BROWSERS[i].name === requestedBrowser) {
      targets.push(BROWSERS[i]);
    }
  }

  if (targets.length === 0) {
    return JSON.stringify({ ok: false, error: "Unsupported browser: " + requestedBrowser, fallbackRecommended: true });
  }

  var runningTargets = [];
  for (var i = 0; i < targets.length; i++) {
    if (isBrowserRunning(targets[i], runningMap)) {
      runningTargets.push(targets[i]);
    }
  }

  if (runningTargets.length === 0) {
    var msg = requestedBrowser ? (requestedBrowser + " is not running") : "No supported browser is currently running";
    return JSON.stringify({ ok: false, error: msg, tabs: [], fallbackRecommended: true });
  }

  if (action === "list" || action === "active") {
    var allTabs = [];
    var errors = {};
    var hadSuccess = false;
    for (var i = 0; i < runningTargets.length; i++) {
      var spec = runningTargets[i];
      try {
        var list = readBrowserTabs(spec);
        hadSuccess = true;
        for (var j = 0; j < list.length; j++) {
          allTabs.push(stripInternal(list[j]));
        }
      } catch (err) {
        errors[spec.name] = formatErr(err);
      }
    }
    if (!hadSuccess) {
      var firstErrKey = Object.keys(errors)[0];
      return JSON.stringify({
        ok: false,
        tabs: [],
        error: firstErrKey ? (firstErrKey + ": " + errors[firstErrKey]) : "Failed to query browser tabs",
        errors: errors,
        fallbackRecommended: true
      });
    }
    if (action === "active") {
      var activeTab = null;
      for (var k = 0; k < allTabs.length; k++) {
        if (allTabs[k].active) {
          activeTab = allTabs[k];
          break;
        }
      }
      if (!activeTab && allTabs.length > 0) {
        activeTab = allTabs[0];
      }
      if (!activeTab) {
        return JSON.stringify({ ok: false, tab: null, error: "No open browser tab found", fallbackRecommended: true });
      }
      return JSON.stringify({ ok: true, browser: activeTab.browser, tab: activeTab });
    }
    var out = { ok: true, tabs: allTabs };
    if (Object.keys(errors).length > 0) out.errors = errors;
    if (requestedBrowser) out.browser = requestedBrowser;
    return JSON.stringify(out);
  }

  if (action === "open") {
    var targetSpec = runningTargets[0];
    try {
      var app = Application(targetSpec.name);
      var wins = app.windows();
      var tabObj;
      if (wins.length > 0) {
        var normalEntry = findFirstNormalWindow(wins, targetSpec);
        if (!normalEntry) {
          return JSON.stringify({
            ok: false,
            browser: targetSpec.name,
            error: "Only private/incognito windows are open in " + targetSpec.name + "; refusing to open URL in private window",
            fallbackRecommended: false
          });
        }
        var win = normalEntry.win;
        tabObj = app.Tab({ url: actionArg });
        win.tabs.push(tabObj);
      } else {
        if (targetSpec.kind === "safari") {
          app.Document({ url: actionArg }).make();
        } else if (targetSpec.kind === "arc") {
          var newWin = app.Window();
          app.windows.push(newWin);
          tabObj = app.Tab({ url: actionArg });
          newWin.tabs.push(tabObj);
        } else {
          var newWin = app.Window();
          app.windows.push(newWin);
          newWin.tabs[0].url = actionArg;
        }
      }
      var refreshed = readBrowserTabs(targetSpec);
      var createdTab = null;
      for (var i = 0; i < refreshed.length; i++) {
        if (refreshed[i].url === actionArg) { createdTab = stripInternal(refreshed[i]); break; }
      }
      if (!createdTab) {
        for (var j = 0; j < refreshed.length; j++) {
          if (refreshed[j].active) { createdTab = stripInternal(refreshed[j]); break; }
        }
      }
      return JSON.stringify({ ok: true, browser: targetSpec.name, url: actionArg, tab: createdTab });
    } catch (err) {
      return JSON.stringify({ ok: false, browser: targetSpec.name, error: formatErr(err), fallbackRecommended: true });
    }
  }

  if (action === "reload") {
    var targetSpec = runningTargets[0];
    try {
      var app = Application(targetSpec.name);
      var wins = app.windows();
      if (wins.length === 0) {
        return JSON.stringify({ ok: false, browser: targetSpec.name, error: "No open window in " + targetSpec.name, fallbackRecommended: true });
      }
      var normalEntry = findFirstNormalWindow(wins, targetSpec);
      if (!normalEntry) {
        return JSON.stringify({
          ok: false,
          browser: targetSpec.name,
          error: "Only private/incognito windows are open in " + targetSpec.name + "; refusing to reload private window",
          fallbackRecommended: false
        });
      }
      var win = normalEntry.win;
      if (targetSpec.kind === "safari") {
        var cur = win.currentTab();
        if (!cur) {
          return JSON.stringify({ ok: false, browser: targetSpec.name, error: "No active tab in Safari", fallbackRecommended: true });
        }
        cur.url = cur.url();
      } else {
        var act = win.activeTab();
        if (!act) {
          return JSON.stringify({ ok: false, browser: targetSpec.name, error: "No active tab in " + targetSpec.name, fallbackRecommended: true });
        }
        act.reload();
      }
      var refreshed = readBrowserTabs(targetSpec);
      var activeTab = null;
      for (var i = 0; i < refreshed.length; i++) {
        if (refreshed[i].rawWindowIndex === normalEntry.index && refreshed[i].active) {
          activeTab = stripInternal(refreshed[i]);
          break;
        }
      }
      return JSON.stringify({ ok: true, browser: targetSpec.name, tab: activeTab });
    } catch (err) {
      return JSON.stringify({ ok: false, browser: targetSpec.name, error: formatErr(err), fallbackRecommended: true });
    }
  }

  if (action === "switch" || action === "close") {
    var needle = actionArg.trim().toLowerCase();
    var isNumeric = /^\\d+$/.test(needle);
    var numericIdx = isNumeric ? Number(needle) : -1;
    var candidates = [];
    var errors = {};

    for (var i = 0; i < runningTargets.length; i++) {
      var spec = runningTargets[i];
      try {
        var list = readBrowserTabs(spec);
        for (var j = 0; j < list.length; j++) {
          candidates.push({ spec: spec, tab: list[j] });
        }
      } catch (err) {
        errors[spec.name] = formatErr(err);
      }
    }

    if (candidates.length === 0) {
      var firstErr = Object.keys(errors)[0];
      return JSON.stringify({
        ok: false,
        error: firstErr ? (firstErr + ": " + errors[firstErr]) : "No open browser tabs found",
        fallbackRecommended: true
      });
    }

    var matched = null;
    if (action === "switch" && isNumeric && numericIdx >= 1 && numericIdx <= candidates.length) {
      matched = candidates[numericIdx - 1];
    } else {
      for (var k = 0; k < candidates.length; k++) {
        var c = candidates[k];
        if (
          c.tab.title.toLowerCase().indexOf(needle) !== -1 ||
          c.tab.url.toLowerCase().indexOf(needle) !== -1
        ) {
          matched = c;
          break;
        }
      }
    }

    if (!matched) {
      return JSON.stringify({
        ok: false,
        error: "No tab matched: " + actionArg,
        fallbackRecommended: true
      });
    }

    try {
      var mApp = Application(matched.spec.name);
      var mWin = mApp.windows[matched.tab.rawWindowIndex];
      if (action === "switch") {
        if (matched.spec.kind === "safari") {
          mWin.currentTab = mWin.tabs[matched.tab.rawTabIndex];
        } else if (matched.spec.kind === "arc") {
          mWin.tabs[matched.tab.rawTabIndex].select();
        } else {
          mWin.activeTabIndex = matched.tab.tabIndex;
        }
        var updatedTab = stripInternal(matched.tab);
        updatedTab.active = true;
        return JSON.stringify({ ok: true, browser: matched.spec.name, tab: updatedTab });
      } else {
        mWin.tabs[matched.tab.rawTabIndex].close();
        return JSON.stringify({ ok: true, browser: matched.spec.name, closed: stripInternal(matched.tab) });
      }
    } catch (err) {
      return JSON.stringify({ ok: false, browser: matched.spec.name, error: formatErr(err), fallbackRecommended: true });
    }
  }

  return JSON.stringify({ ok: false, error: "Unsupported action: " + action, fallbackRecommended: true });
}
`.trim();

function formatBridgeError(err: unknown, timeoutMs: number): string {
  if (err && typeof err === "object") {
    const rec = err as { code?: unknown; killed?: unknown; message?: unknown; stderr?: unknown };
    const stderr = typeof rec.stderr === "string" ? rec.stderr.trim() : "";
    const msg = typeof rec.message === "string" ? rec.message : String(err);
    const combined = stderr ? `${msg} (${stderr})` : msg;

    if (rec.killed === true || rec.code === "ETIMEDOUT" || /timed?\s*out/i.test(combined)) {
      return `Browser bridge timed out after ${timeoutMs}ms`;
    }
    if (/-1743|not authorized to send apple events|errAEEventNotPermitted/i.test(combined)) {
      return `Browser automation permission denied: ${combined}. Enable Automation in System Settings > Privacy & Security > Automation.`;
    }
    if (/-600|isn['’]t running/i.test(combined)) {
      return `Target browser is not running: ${combined}`;
    }
    return combined;
  }
  return String(err);
}

function normalizeParsedError(rawError: string): string {
  if (/-1743|not authorized to send apple events|errAEEventNotPermitted/i.test(rawError)) {
    return `Browser automation permission denied: ${rawError}. Enable Automation in System Settings > Privacy & Security > Automation.`;
  }
  return rawError;
}

async function runBrowserBridgeJxa(
  action: "list" | "active" | "switch" | "open" | "reload" | "close",
  browser: SupportedBrowser | null,
  actionArg: string,
  options?: BrowserBridgeOptions
): Promise<Record<string, unknown>> {
  const effectivePlatform = options?.platform ?? (options?.execFile ? "darwin" : process.platform);
  if (effectivePlatform !== "darwin") {
    return {
      ok: false,
      error: `macOS browser bridge is unsupported on platform "${effectivePlatform}"`,
      fallbackRecommended: true
    };
  }

  const execFileFn = options?.execFile ?? defaultExecFile;
  const timeoutMs =
    typeof options?.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? Math.round(options.timeoutMs)
      : DEFAULT_BROWSER_BRIDGE_TIMEOUT_MS;

  try {
    const { stdout } = await execFileFn(
      "osascript",
      ["-l", "JavaScript", "-e", JXA_BROWSER_BRIDGE_SCRIPT, "--", action, browser ?? "", actionArg],
      { timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024 }
    );
    const trimmed = String(stdout ?? "").trim();
    if (!trimmed) {
      return {
        ok: false,
        error: "Browser bridge returned empty output",
        fallbackRecommended: true
      };
    }
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (parsed.ok === false && typeof parsed.error === "string") {
      parsed.error = normalizeParsedError(parsed.error);
      parsed.fallbackRecommended = true;
    }
    return parsed;
  } catch (err) {
    return {
      ok: false,
      error: formatBridgeError(err, timeoutMs),
      fallbackRecommended: true
    };
  }
}

function resolveOptionalBrowser(
  browser?: string | null
): { ok: true; browser: SupportedBrowser | null } | { ok: false; error: string } {
  if (browser == null || String(browser).trim() === "") {
    return { ok: true, browser: null };
  }
  const normalized = normalizeBrowserName(browser);
  if (!normalized) {
    return {
      ok: false,
      error: `Unsupported browser "${browser}". Supported: ${SUPPORTED_BROWSERS.join(", ")}`
    };
  }
  return { ok: true, browser: normalized };
}

/**
 * Lists open tabs across Chrome, Arc, Safari, and Microsoft Edge without activating or focusing windows.
 */
export async function listBrowserTabs(
  browser?: string,
  options?: BrowserBridgeOptions
): Promise<ListBrowserTabsResult> {
  const resolved = resolveOptionalBrowser(browser);
  if (!resolved.ok) {
    return { ok: false, tabs: [], error: resolved.error, fallbackRecommended: true };
  }

  const res = await runBrowserBridgeJxa("list", resolved.browser, "", options);
  const tabs = Array.isArray(res.tabs) ? (res.tabs as BrowserTabInfo[]) : [];
  if (res.ok === true) {
    return {
      ok: true,
      browser: (res.browser as SupportedBrowser | undefined) ?? resolved.browser ?? undefined,
      tabs,
      ...(res.errors && typeof res.errors === "object"
        ? { errors: res.errors as Partial<Record<SupportedBrowser, string>> }
        : {})
    };
  }
  return {
    ok: false,
    browser: resolved.browser ?? undefined,
    tabs: [],
    error: typeof res.error === "string" ? res.error : "Failed to list browser tabs",
    fallbackRecommended: true,
    ...(res.errors && typeof res.errors === "object"
      ? { errors: res.errors as Partial<Record<SupportedBrowser, string>> }
      : {})
  };
}

/**
 * Reads the currently active tab's title and URL from the target (or first active) browser without stealing focus.
 */
export async function getActiveBrowserTab(
  browser?: string,
  options?: BrowserBridgeOptions
): Promise<ActiveBrowserTabResult> {
  const resolved = resolveOptionalBrowser(browser);
  if (!resolved.ok) {
    return { ok: false, tab: null, error: resolved.error, fallbackRecommended: true };
  }

  const res = await runBrowserBridgeJxa("active", resolved.browser, "", options);
  if (res.ok === true && res.tab && typeof res.tab === "object") {
    return {
      ok: true,
      browser: (res.browser as SupportedBrowser | undefined) ?? resolved.browser ?? undefined,
      tab: res.tab as BrowserTabInfo
    };
  }
  return {
    ok: false,
    browser: resolved.browser ?? undefined,
    tab: null,
    error: typeof res.error === "string" ? res.error : "No active browser tab found",
    fallbackRecommended: true
  };
}

/**
 * Switches to a browser tab matching a 1-based index or title/URL keyword without stealing window focus.
 */
export async function switchBrowserTab(
  queryOrIndex: string | number,
  browser?: string,
  options?: BrowserBridgeOptions
): Promise<SwitchBrowserTabResult> {
  const resolved = resolveOptionalBrowser(browser);
  if (!resolved.ok) {
    return { ok: false, tab: null, error: resolved.error, fallbackRecommended: true };
  }

  const rawArg =
    typeof queryOrIndex === "number"
      ? Number.isInteger(queryOrIndex) && queryOrIndex >= 1
        ? String(queryOrIndex)
        : ""
      : String(queryOrIndex ?? "").trim();

  if (!rawArg) {
    return {
      ok: false,
      browser: resolved.browser ?? undefined,
      tab: null,
      error: "Tab query or positive integer index is required",
      fallbackRecommended: true
    };
  }

  const res = await runBrowserBridgeJxa("switch", resolved.browser, rawArg, options);
  if (res.ok === true && res.tab && typeof res.tab === "object") {
    return {
      ok: true,
      browser: (res.browser as SupportedBrowser | undefined) ?? resolved.browser ?? undefined,
      tab: res.tab as BrowserTabInfo
    };
  }
  return {
    ok: false,
    browser: resolved.browser ?? undefined,
    tab: null,
    error: typeof res.error === "string" ? res.error : "Failed to switch browser tab",
    fallbackRecommended: true
  };
}

/**
 * Validates an http:// or https:// URL and opens it in a new browser tab without stealing focus.
 */
export async function openBrowserUrl(
  url: string,
  browser?: string,
  options?: BrowserBridgeOptions
): Promise<OpenBrowserUrlResult> {
  const resolved = resolveOptionalBrowser(browser);
  if (!resolved.ok) {
    return { ok: false, error: resolved.error, fallbackRecommended: true };
  }

  const validated = validateHttpUrl(url);
  if (!validated.ok) {
    return {
      ok: false,
      browser: resolved.browser ?? undefined,
      error: validated.error,
      fallbackRecommended: true
    };
  }

  const res = await runBrowserBridgeJxa("open", resolved.browser, validated.url, options);
  if (res.ok === true) {
    return {
      ok: true,
      browser: (res.browser as SupportedBrowser | undefined) ?? resolved.browser ?? undefined,
      url: validated.url,
      tab: res.tab && typeof res.tab === "object" ? (res.tab as BrowserTabInfo) : null
    };
  }
  return {
    ok: false,
    browser: resolved.browser ?? undefined,
    error: typeof res.error === "string" ? res.error : "Failed to open URL in browser",
    fallbackRecommended: true
  };
}

/**
 * Reloads the active tab of the specified (or first running) browser without focusing its window.
 */
export async function reloadActiveTab(
  browser?: string,
  options?: BrowserBridgeOptions
): Promise<ReloadBrowserTabResult> {
  const resolved = resolveOptionalBrowser(browser);
  if (!resolved.ok) {
    return { ok: false, error: resolved.error, fallbackRecommended: true };
  }

  const res = await runBrowserBridgeJxa("reload", resolved.browser, "", options);
  if (res.ok === true) {
    return {
      ok: true,
      browser: (res.browser as SupportedBrowser | undefined) ?? resolved.browser ?? undefined,
      tab: res.tab && typeof res.tab === "object" ? (res.tab as BrowserTabInfo) : null
    };
  }
  return {
    ok: false,
    browser: resolved.browser ?? undefined,
    error: typeof res.error === "string" ? res.error : "Failed to reload active browser tab",
    fallbackRecommended: true
  };
}

/**
 * Closes the first browser tab whose title or URL matches the given query without focusing the window.
 */
export async function closeMatchingTab(
  query: string,
  browser?: string,
  options?: BrowserBridgeOptions
): Promise<CloseBrowserTabResult> {
  const resolved = resolveOptionalBrowser(browser);
  if (!resolved.ok) {
    return { ok: false, closed: null, error: resolved.error, fallbackRecommended: true };
  }

  const trimmed = String(query ?? "").trim();
  if (!trimmed) {
    return {
      ok: false,
      browser: resolved.browser ?? undefined,
      closed: null,
      error: "Tab query is required",
      fallbackRecommended: true
    };
  }

  const res = await runBrowserBridgeJxa("close", resolved.browser, trimmed, options);
  if (res.ok === true && res.closed && typeof res.closed === "object") {
    return {
      ok: true,
      browser: (res.browser as SupportedBrowser | undefined) ?? resolved.browser ?? undefined,
      closed: res.closed as BrowserTabInfo
    };
  }
  return {
    ok: false,
    browser: resolved.browser ?? undefined,
    closed: null,
    error: typeof res.error === "string" ? res.error : "Failed to close matching browser tab",
    fallbackRecommended: true
  };
}
