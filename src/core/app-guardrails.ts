// App-Level High-Sensitivity & Block Guardrails
// Persists user-configured rules to `guardrails.json` (0600) alongside state.json,
// with OPENDIVE_DATA_DIR isolation and case-insensitive substring/bundleId matching.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface AppGuardrailsConfig {
  alwaysConfirmApps: string[];
  blockedApps: string[];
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

const DEFAULT_SENSITIVE_PRESETS: AppGuardrailsConfig = {
  blockedApps: [
    "com.apple.keychainaccess",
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
    "Keychain Access",
    "MetaMask"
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
    blockedApps: [...DEFAULT_SENSITIVE_PRESETS.blockedApps]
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
  return {
    alwaysConfirmApps: dedupeRules(raw.alwaysConfirmApps),
    blockedApps: dedupeRules(raw.blockedApps)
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
    blockedApps: [...current.blockedApps, ...presets.blockedApps]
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
