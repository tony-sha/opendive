// App-Level High-Sensitivity & Block Guardrails
// Persists user-configured rules to `guardrails.json` (0600) alongside state.json,
// with OPENDIVE_DATA_DIR isolation and case-insensitive substring/bundleId matching.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface AppGuardrailsConfig {
  alwaysConfirmApps: string[];
  blockedApps: string[];
  /** Exact case-insensitive bundle IDs to block (never matched against windowTitle substrings). */
  blockedBundleIds?: string[];
  /** Exact case-insensitive app names to block (never matched against windowTitle substrings). */
  blockedExactAppNames?: string[];
}

export interface AppGuardrailContext {
  appName?: string | null;
  bundleId?: string | null;
  windowTitle?: string | null;
}

export type AppGuardrailDecision = "allow" | "always_confirm" | "block";

export interface AppGuardrailEvaluation {
  decision: AppGuardrailDecision;
  matchedRule: string | null;
  matchedField: "bundleId" | "appName" | "windowTitle" | null;
  reason: string | null;
}

export interface GuardrailsPathOptions {
  guardrailsPath?: string | null;
  persistPath?: string | null;
  env?: NodeJS.ProcessEnv;
}

export const DEFAULT_APP_GUARDRAILS_CONFIG: AppGuardrailsConfig = {
  alwaysConfirmApps: [],
  blockedApps: []
};

export const MCP_DEFAULT_BLOCKED_BUNDLE_IDS: readonly string[] = [
  "com.apple.Terminal",
  "com.googlecode.iterm2",
  "dev.warp.Warp-Stable",
  "dev.warp.Warp-Preview",
  "org.alacritty",
  "net.kovidgoyal.kitty",
  "co.zeit.hyper",
  "com.github.wez.wezterm",
  "com.mitchellh.ghostty",
  "com.apple.ScriptEditor2",
  "com.apple.shortcuts",
  "com.apple.Automator"
];

export const MCP_DEFAULT_BLOCKED_EXACT_APP_NAMES: readonly string[] = [
  "Terminal",
  "终端",
  "iTerm",
  "iTerm2",
  "Warp",
  "Alacritty",
  "Kitty",
  "Hyper",
  "WezTerm",
  "Ghostty",
  "Script Editor",
  "脚本编辑器",
  "Shortcuts",
  "快捷指令",
  "Automator",
  "自动操作"
];

export const PROTECTED_EXACT_APP_NAMES: readonly string[] = [
  "LastPass",
  "Keychain Access",
  "钥匙串访问",
  "Passwords",
  "密码",
  "System Settings",
  "System Preferences",
  "系统设置",
  "系统偏好设置"
];

/**
 * Plain lowercase window-title substrings synced to native Swift / macOS adapter guardrails
 * (which perform substring matching rather than regex matching).
 */
export const PRIVATE_WINDOW_TITLE_SUBSTRINGS: readonly string[] = [
  "(incognito)",
  "(inkognito)",
  "(private)",
  "inprivate",
  "private browsing",
  "无痕模式",
  "隐私窗口",
  "隐私浏览",
  "私密浏览",
  "访客模式",
  "- private",
  "(guest)",
  "guest mode",
  "guest -"
];

const TARGET_APP_ALIAS_TABLE: Record<string, readonly string[]> = {
  terminal: ["Terminal", "终端", "com.apple.Terminal"],
  "终端": ["Terminal", "终端", "com.apple.Terminal"],
  iterm: ["iTerm", "iTerm2", "com.googlecode.iterm2"],
  iterm2: ["iTerm", "iTerm2", "com.googlecode.iterm2"],
  warp: ["Warp", "dev.warp.Warp-Stable", "dev.warp.Warp-Preview"],
  alacritty: ["Alacritty", "org.alacritty"],
  kitty: ["Kitty", "net.kovidgoyal.kitty"],
  hyper: ["Hyper", "co.zeit.hyper"],
  wezterm: ["WezTerm", "com.github.wez.wezterm"],
  ghostty: ["Ghostty", "com.mitchellh.ghostty"],
  "script editor": ["Script Editor", "脚本编辑器", "com.apple.ScriptEditor2"],
  scripteditor: ["Script Editor", "脚本编辑器", "com.apple.ScriptEditor2"],
  scripteditor2: ["Script Editor", "脚本编辑器", "com.apple.ScriptEditor2"],
  "脚本编辑器": ["Script Editor", "脚本编辑器", "com.apple.ScriptEditor2"],
  shortcuts: ["Shortcuts", "快捷指令", "com.apple.shortcuts"],
  "快捷指令": ["Shortcuts", "快捷指令", "com.apple.shortcuts"],
  automator: ["Automator", "自动操作", "com.apple.Automator"],
  "自动操作": ["Automator", "自动操作", "com.apple.Automator"],
  "system settings": ["System Settings", "System Preferences", "系统设置", "系统偏好设置", "com.apple.systempreferences"],
  "system preferences": ["System Settings", "System Preferences", "系统设置", "系统偏好设置", "com.apple.systempreferences"],
  "系统设置": ["System Settings", "System Preferences", "系统设置", "系统偏好设置", "com.apple.systempreferences"],
  "系统偏好设置": ["System Settings", "System Preferences", "系统设置", "系统偏好设置", "com.apple.systempreferences"],
  "设置": ["System Settings", "System Preferences", "系统设置", "系统偏好设置", "com.apple.systempreferences"],
  passwords: ["Passwords", "密码", "com.apple.Passwords"],
  "密码": ["Passwords", "密码", "com.apple.Passwords"],
  "keychain access": ["Keychain Access", "钥匙串访问", "com.apple.keychainaccess"],
  keychain: ["Keychain Access", "钥匙串访问", "com.apple.keychainaccess"],
  "钥匙串访问": ["Keychain Access", "钥匙串访问", "com.apple.keychainaccess"],
  "钥匙串": ["Keychain Access", "钥匙串访问", "com.apple.keychainaccess"],
  lastpass: ["LastPass", "com.lastpass.LastPass"],
  "1password": ["1Password", "com.1password.1password", "com.agilebits.onepassword7"],
  bitwarden: ["Bitwarden", "com.bitwarden.desktop"],
  keepass: ["KeePassXC", "org.keepassxc.keepassxc"],
  keepassxc: ["KeePassXC", "org.keepassxc.keepassxc"],
  dashlane: ["Dashlane", "com.dashlane.dashlanephonefinal"],
  nordpass: ["NordPass", "com.nordsec.nordpass"],
  "proton pass": ["Proton Pass", "me.proton.pass.catalyst", "me.proton.pass.electron"],
  protonpass: ["Proton Pass", "me.proton.pass.catalyst", "me.proton.pass.electron"],
  feishu: ["Lark", "Feishu", "飞书", "com.electron.lark", "com.bytedance.feishu"],
  "飞书": ["Lark", "Feishu", "飞书", "com.electron.lark", "com.bytedance.feishu"],
  lark: ["Lark", "com.electron.lark"],
  wechat: ["WeChat", "微信", "com.tencent.xinWeChat"],
  "微信": ["WeChat", "微信", "com.tencent.xinWeChat"]
};

export function normalizeExactAppName(name: string): string {
  return name.trim().replace(/\.app$/i, "").trim().toLowerCase();
}

/**
 * Expands a target app string (including `.app` paths, Chinese/English names, and bundle IDs)
 * into candidate app names and bundle IDs for guardrail evaluation.
 */
export function expandTargetAppCandidates(rawApp: string): string[] {
  const trimmed = rawApp.trim().replace(/^["'“”‘’]+|["'“”‘’]+$/g, "").trim();
  if (!trimmed) return [];

  const out: string[] = [];
  const seen = new Set<string>();
  const add = (val: string) => {
    const clean = val.trim();
    if (!clean) return;
    const lower = clean.toLowerCase();
    if (seen.has(lower)) return;
    seen.add(lower);
    out.push(clean);
  };

  add(trimmed);
  // Handle full bundle paths such as /System/Applications/Utilities/Terminal.app
  const baseName = trimmed.includes("/") || trimmed.includes("\\")
    ? path.posix.basename(trimmed.replace(/\\/g, "/"))
    : trimmed;
  const stripped = baseName.replace(/\.app$/i, "").trim();
  add(baseName);
  add(stripped);

  const keys = Array.from(new Set([trimmed.toLowerCase(), baseName.toLowerCase(), stripped.toLowerCase()]));
  for (const key of keys) {
    const mapped = TARGET_APP_ALIAS_TABLE[key];
    if (mapped) {
      for (const candidate of mapped) {
        add(candidate);
      }
    }
  }
  return out;
}

const DEFAULT_SENSITIVE_PRESETS: AppGuardrailsConfig = {
  blockedApps: [
    "com.apple.keychainaccess",
    "com.apple.Passwords",
    "com.apple.systempreferences",
    "com.lastpass.LastPass",
    "com.1password.1password",
    "com.agilebits.onepassword7",
    "com.bitwarden.desktop",
    "org.keepassxc.keepassxc",
    "com.dashlane.dashlanephonefinal",
    "com.nordsec.nordpass",
    "me.proton.pass.catalyst",
    "me.proton.pass.electron",
    "1Password",
    "Bitwarden",
    "KeePassXC",
    "LastPass",
    "Keychain Access",
    "MetaMask"
  ],
  blockedBundleIds: [
    "com.apple.keychainaccess",
    "com.apple.Passwords",
    "com.apple.systempreferences",
    "com.lastpass.LastPass",
    "com.apple.securityagent",
    "com.apple.localauthentication.uiagent",
    "com.apple.coreservicesuiagent",
    "com.apple.usernotificationcenter",
    "com.apple.loginwindow",
    "com.apple.screensaver.engine"
  ],
  blockedExactAppNames: [
    "Keychain Access",
    "钥匙串访问",
    "Passwords",
    "密码",
    "System Settings",
    "System Preferences",
    "系统设置",
    "系统偏好设置",
    "LastPass"
  ],
  alwaysConfirmApps: [
    "WeChat",
    "微信",
    "Lark",
    "Feishu",
    "飞书",
    "Slack",
    "Discord",
    "Telegram",
    "Mail",
    "Messages",
    "Outlook",
    "DingTalk",
    "钉钉",
    "Terminal",
    "iTerm",
    "Alipay",
    "支付宝"
  ]
};

/**
 * Returns a fresh copy of recommended default sensitive-app presets
 * (password managers/wallets in blockedApps; messaging/mail/terminals/payments in alwaysConfirmApps).
 */
export function getDefaultSensitiveAppPresets(): AppGuardrailsConfig {
  return {
    alwaysConfirmApps: [...DEFAULT_SENSITIVE_PRESETS.alwaysConfirmApps],
    blockedApps: [...DEFAULT_SENSITIVE_PRESETS.blockedApps],
    ...(DEFAULT_SENSITIVE_PRESETS.blockedBundleIds
      ? { blockedBundleIds: [...DEFAULT_SENSITIVE_PRESETS.blockedBundleIds] }
      : {}),
    ...(DEFAULT_SENSITIVE_PRESETS.blockedExactAppNames
      ? { blockedExactAppNames: [...DEFAULT_SENSITIVE_PRESETS.blockedExactAppNames] }
      : {})
  };
}

function dedupeRules(list: unknown): string[] {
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
}

/**
 * Normalizes and deduplicates an AppGuardrailsConfig (case-insensitive dedupe, trimmed entries).
 */
export function normalizeAppGuardrailsConfig(
  raw?: Partial<AppGuardrailsConfig> | null
): AppGuardrailsConfig {
  if (!raw || typeof raw !== "object") {
    return { alwaysConfirmApps: [], blockedApps: [] };
  }
  const blockedBundleIds = dedupeRules(raw.blockedBundleIds);
  const blockedExactAppNames = dedupeRules(raw.blockedExactAppNames);
  return {
    alwaysConfirmApps: dedupeRules(raw.alwaysConfirmApps),
    blockedApps: dedupeRules(raw.blockedApps),
    ...(blockedBundleIds.length > 0 ? { blockedBundleIds } : {}),
    ...(blockedExactAppNames.length > 0 ? { blockedExactAppNames } : {})
  };
}

/**
 * Merges an existing guardrails config with default sensitive-app presets without duplicating entries.
 */
export function mergeWithSensitiveAppPresets(
  base?: Partial<AppGuardrailsConfig> | null
): AppGuardrailsConfig {
  const current = normalizeAppGuardrailsConfig(base);
  const presets = getDefaultSensitiveAppPresets();
  return normalizeAppGuardrailsConfig({
    alwaysConfirmApps: [...current.alwaysConfirmApps, ...presets.alwaysConfirmApps],
    blockedApps: [...current.blockedApps, ...presets.blockedApps],
    blockedBundleIds: [...(current.blockedBundleIds ?? []), ...(presets.blockedBundleIds ?? [])],
    blockedExactAppNames: [
      ...(current.blockedExactAppNames ?? []),
      ...(presets.blockedExactAppNames ?? [])
    ]
  });
}

/**
 * Resolves `guardrails.json` path with precedence:
 *   1. Explicit `guardrailsPath`
 *   2. `OPENDIVE_GUARDRAILS_PATH`
 *   3. `OPENDIVE_DATA_DIR/guardrails.json`
 *   4. Same directory as `persistPath` (`state.json` / `.opendive-state.json`)
 *   5. `null` when `persistPath === null` (in-memory isolation)
 *   6. OS default OpenDive app data directory
 */
export function resolveGuardrailsPath(options?: GuardrailsPathOptions): string | null {
  const env = options?.env ?? process.env;
  if (options?.guardrailsPath !== undefined) {
    return options.guardrailsPath ? path.resolve(options.guardrailsPath) : null;
  }
  const envExplicit = env.OPENDIVE_GUARDRAILS_PATH?.trim();
  if (envExplicit) {
    return path.resolve(envExplicit);
  }
  const envDataDir = env.OPENDIVE_DATA_DIR?.trim();
  if (envDataDir) {
    return path.join(path.resolve(envDataDir), "guardrails.json");
  }
  if (options?.persistPath) {
    return path.join(path.dirname(path.resolve(options.persistPath)), "guardrails.json");
  }
  if (options?.persistPath === null) {
    return null;
  }
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library/Application Support/OpenDive/guardrails.json");
  }
  return path.join(os.homedir(), ".opendive", "guardrails.json");
}

function ensureSecureFileMode(filePath: string): void {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    if (fs.existsSync(filePath)) {
      fs.chmodSync(filePath, 0o600);
    }
  } catch {
    // Non-fatal filesystem permission enforcement error
  }
}

/**
 * Loads guardrails config from `guardrails.json` (returning empty defaults if missing/corrupted).
 */
export function loadAppGuardrails(options?: GuardrailsPathOptions): AppGuardrailsConfig {
  const filePath = resolveGuardrailsPath(options);
  if (!filePath || !fs.existsSync(filePath)) {
    return { alwaysConfirmApps: [], blockedApps: [] };
  }
  try {
    ensureSecureFileMode(filePath);
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as Partial<AppGuardrailsConfig>;
    return normalizeAppGuardrailsConfig(raw);
  } catch {
    return { alwaysConfirmApps: [], blockedApps: [] };
  }
}

/**
 * Persists guardrails config to `guardrails.json` with 0600 file permissions.
 * Returns the normalized config and resolved file path (or null when in-memory only).
 */
export function saveAppGuardrails(
  config: Partial<AppGuardrailsConfig>,
  options?: GuardrailsPathOptions
): { config: AppGuardrailsConfig; path: string | null } {
  const normalized = normalizeAppGuardrailsConfig(config);
  const filePath = resolveGuardrailsPath(options);
  if (!filePath) {
    return { config: normalized, path: null };
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  fs.writeFileSync(filePath, JSON.stringify(normalized, null, 2) + "\n", {
    encoding: "utf8",
    mode: 0o600
  });
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // Non-fatal permission enforcement error
  }
  return { config: normalized, path: filePath };
}

function matchRuleAgainstContext(
  rule: string,
  ctx: AppGuardrailContext
): "bundleId" | "appName" | "windowTitle" | null {
  const needle = rule.trim().toLowerCase();
  if (!needle) return null;

  const bundleId = typeof ctx.bundleId === "string" ? ctx.bundleId.trim().toLowerCase() : "";
  if (bundleId) {
    if (bundleId === needle) return "bundleId";
    if (needle.includes(".") && bundleId.includes(needle)) return "bundleId";
    const segments = bundleId.split(".");
    if (
      segments.some((seg) => (needle.length >= 3 ? seg.includes(needle) : seg === needle))
    ) {
      return "bundleId";
    }
  }

  const appName = typeof ctx.appName === "string" ? ctx.appName.trim().toLowerCase() : "";
  if (appName && appName.includes(needle)) {
    return "appName";
  }

  const windowTitle =
    typeof ctx.windowTitle === "string" ? ctx.windowTitle.trim().toLowerCase() : "";
  if (windowTitle && windowTitle.includes(needle)) {
    return "windowTitle";
  }

  return null;
}

/**
 * Evaluates an app/window context against configured guardrails and returns full match details.
 * `blockedApps` always takes precedence over `alwaysConfirmApps`.
 */
export function evaluateAppGuardrailDetail(
  ctx: AppGuardrailContext | null | undefined,
  config: AppGuardrailsConfig | null | undefined
): AppGuardrailEvaluation {
  if (!ctx || !config) {
    return {
      decision: "allow",
      matchedRule: null,
      matchedField: null,
      reason: null
    };
  }

  const bundleId = typeof ctx.bundleId === "string" ? ctx.bundleId.trim().toLowerCase() : "";
  if (bundleId) {
    for (const rule of config.blockedBundleIds ?? []) {
      const needle = rule.trim().toLowerCase();
      if (needle && bundleId === needle) {
        return {
          decision: "block",
          matchedRule: rule,
          matchedField: "bundleId",
          reason: `Blocked by exact bundle ID guardrail "${rule}"`
        };
      }
    }
  }

  const normalizedAppName =
    typeof ctx.appName === "string" ? normalizeExactAppName(ctx.appName) : "";
  if (normalizedAppName) {
    for (const rule of config.blockedExactAppNames ?? []) {
      const needle = normalizeExactAppName(rule);
      if (needle && normalizedAppName === needle) {
        return {
          decision: "block",
          matchedRule: rule,
          matchedField: "appName",
          reason: `Blocked by exact app name guardrail "${rule}"`
        };
      }
    }
  }

  for (const rule of config.blockedApps ?? []) {
    const field = matchRuleAgainstContext(rule, ctx);
    if (field) {
      return {
        decision: "block",
        matchedRule: rule,
        matchedField: field,
        reason: `Blocked by app guardrail rule "${rule}" (matched ${field})`
      };
    }
  }

  for (const rule of config.alwaysConfirmApps ?? []) {
    const field = matchRuleAgainstContext(rule, ctx);
    if (field) {
      return {
        decision: "always_confirm",
        matchedRule: rule,
        matchedField: field,
        reason: `Force-confirmation required by app guardrail rule "${rule}" (matched ${field})`
      };
    }
  }

  return {
    decision: "allow",
    matchedRule: null,
    matchedField: null,
    reason: null
  };
}

/**
 * Evaluates an app/window context against `AppGuardrailsConfig`:
 * - returns `"block"` when matched against `blockedApps`
 * - returns `"always_confirm"` when matched against `alwaysConfirmApps`
 * - returns `"allow"` otherwise
 */
export function evaluateAppGuardrail(
  ctx: AppGuardrailContext | null | undefined,
  config: AppGuardrailsConfig | null | undefined
): AppGuardrailDecision {
  return evaluateAppGuardrailDetail(ctx, config).decision;
}
