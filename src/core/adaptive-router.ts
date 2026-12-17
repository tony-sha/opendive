// History-Driven Adaptive Model Router
// Combines SQLite/JSONL task history benchmarks, cross-model live eval leaderboards,
// task complexity classification, and cost/latency/accuracy preferences into transparent
// routing and stall-escalation decisions. Persists `router-config.json` with 0600 mode.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ProviderDescriptor } from "../providers/discovery.js";
import type { HistoryDatabase, ModelBenchmarkStats, ProviderBenchmarkStat } from "./history-db.js";
import type { ExecutionMode } from "./types.js";

export type AdaptiveRouterStrategy =
  | "balanced"
  | "fastest"
  | "highest_accuracy"
  | "lowest_cost";

export type TaskComplexity =
  | "trivial_ask"
  | "browser_light"
  | "standard_gui"
  | "complex_cross_app";

export interface AdaptiveRouterConfig {
  enabled: boolean;
  strategy: AdaptiveRouterStrategy;
  minSamplesForLearning: number;
  autoEscalateOnStall: boolean;
}

export const DEFAULT_ADAPTIVE_ROUTER_CONFIG: AdaptiveRouterConfig = {
  enabled: false,
  strategy: "balanced",
  minSamplesForLearning: 3,
  autoEscalateOnStall: true
};

export const ADAPTIVE_ROUTER_STRATEGIES: readonly AdaptiveRouterStrategy[] = [
  "balanced",
  "fastest",
  "highest_accuracy",
  "lowest_cost"
] as const;

export interface RouterConfigPathOptions {
  routerConfigPath?: string | null;
  persistPath?: string | null;
  env?: NodeJS.ProcessEnv;
}

export interface LeaderboardPathOptions {
  leaderboardPath?: string | null;
  latestEvalPath?: string | null;
  persistPath?: string | null;
  env?: NodeJS.ProcessEnv;
}

export interface ClassifyTaskContext {
  foregroundApp?: string | null;
  bundleId?: string | null;
  windowTitle?: string | null;
  mode?: ExecutionMode | "ask";
  isAsk?: boolean;
  elementCount?: number;
  hasBrowserTabs?: boolean;
  openAppsCount?: number;
}

export interface EvalCategoryLeaderboardScore {
  category: string;
  total: number;
  passed: number;
  firstPass: number;
  passRate: number;
  firstPassSuccessRate: number;
  avgTurns: number;
  avgLatencyMs: number;
  totalTokens: number;
  estimatedCostUsd: number;
}

export interface EvalLeaderboardModelEntry {
  rank: number;
  provider: string;
  mode: "offline" | "live";
  totalScenarios: number;
  passedScenarios: number;
  firstPassScenarios: number;
  firstPassSuccessRate: number;
  passRate: number;
  avgTurns: number;
  avgLatencyMs: number;
  p50LatencyMs: number;
  p95LatencyMs: number;
  totalTokens: number;
  estimatedCostUsd: number;
  accelStepRate: number;
  zeroTurnRate: number;
  compositeScore: number;
  categoryScores: Record<string, EvalCategoryLeaderboardScore>;
}

export interface EvalLeaderboardReport {
  version: string;
  generatedAt: string;
  totalWallTimeMs: number;
  scenarioCount: number;
  providers: string[];
  models: EvalLeaderboardModelEntry[];
  markdown?: string;
}

export interface ModelCandidateScore {
  provider: string;
  totalScore: number;
  accuracyScore: number;
  speedScore: number;
  costScore: number;
  effectiveSuccessRate: number;
  effectiveLatencyMs: number;
  effectiveTokensPerTask: number;
  effectiveCostUsd: number;
  historySamples: number;
  evalPassRate: number | null;
  evalFirstPassRate: number | null;
  dataSource: "history+eval" | "history" | "eval" | "prior";
  reason: string;
}

export interface ModelRecommendationResult {
  selectedProvider: string;
  recommendedProvider: string;
  complexity: TaskComplexity;
  strategy: AdaptiveRouterStrategy;
  enabled: boolean;
  changed: boolean;
  reason: string;
  scores: ModelCandidateScore[];
}

export interface RecommendModelInput {
  instruction: string;
  foregroundApp?: string | null;
  availableProviders?: Array<string | ProviderDescriptor>;
  currentProvider?: string;
  fallbackProvider?: string;
  context?: ClassifyTaskContext;
  strategyOverride?: AdaptiveRouterStrategy;
}

export interface SelectEscalationInput {
  currentProvider: string;
  availableProviders?: Array<string | ProviderDescriptor>;
  fallbackProvider?: string;
  stallCount: number;
}

export interface EscalationSelectionResult {
  selectedProvider: string | null;
  changed: boolean;
  reason: string;
  stallCount: number;
  candidates: ModelCandidateScore[];
}

export interface LearnedModelProfile {
  provider: string;
  historySamples: number;
  historySuccessRate: number | null;
  historyAvgDurationMs: number | null;
  historyAvgTokens: number | null;
  historyAvgCostUsd: number | null;
  evalPassRate: number | null;
  evalFirstPassRate: number | null;
  evalP50LatencyMs: number | null;
  evalP95LatencyMs: number | null;
  evalEstimatedCostUsd: number | null;
  effectiveSuccessRate: number;
  effectiveLatencyMs: number;
  effectiveCostUsd: number;
  tier: "fast" | "balanced" | "accurate";
  dataSource: "history+eval" | "history" | "eval" | "prior";
}

export interface RouterProfileSummary {
  config: AdaptiveRouterConfig;
  totalHistoryTasks: number;
  leaderboardGeneratedAt: string | null;
  profiles: LearnedModelProfile[];
}

export interface AdaptiveModelRouterOptions {
  historyDb?: Pick<HistoryDatabase, "getModelBenchmarkStats"> | null;
  config?: Partial<AdaptiveRouterConfig> | null;
  configPathOptions?: RouterConfigPathOptions;
  leaderboard?: EvalLeaderboardReport | null;
  leaderboardPathOptions?: LeaderboardPathOptions;
}

function roundNum(value: number, decimals = 4): number {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function resolveDefaultDataDir(env: NodeJS.ProcessEnv = process.env): string {
  const envDataDir = env.OPENDIVE_DATA_DIR?.trim();
  if (envDataDir) {
    return path.resolve(envDataDir);
  }
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library/Application Support/OpenDive");
  }
  return path.join(os.homedir(), ".opendive");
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

export function isValidRouterStrategy(value: unknown): value is AdaptiveRouterStrategy {
  return (
    typeof value === "string" &&
    (ADAPTIVE_ROUTER_STRATEGIES as readonly string[]).includes(value)
  );
}

export function normalizeAdaptiveRouterConfig(
  raw?: Partial<AdaptiveRouterConfig> | null
): AdaptiveRouterConfig {
  if (!raw || typeof raw !== "object") {
    return { ...DEFAULT_ADAPTIVE_ROUTER_CONFIG };
  }
  const enabled =
    typeof raw.enabled === "boolean" ? raw.enabled : DEFAULT_ADAPTIVE_ROUTER_CONFIG.enabled;
  const strategy = isValidRouterStrategy(raw.strategy)
    ? raw.strategy
    : DEFAULT_ADAPTIVE_ROUTER_CONFIG.strategy;
  const rawMinSamples = Number(raw.minSamplesForLearning);
  const minSamplesForLearning =
    Number.isFinite(rawMinSamples) && rawMinSamples >= 1
      ? Math.min(100, Math.round(rawMinSamples))
      : DEFAULT_ADAPTIVE_ROUTER_CONFIG.minSamplesForLearning;
  const autoEscalateOnStall =
    typeof raw.autoEscalateOnStall === "boolean"
      ? raw.autoEscalateOnStall
      : DEFAULT_ADAPTIVE_ROUTER_CONFIG.autoEscalateOnStall;

  return {
    enabled,
    strategy,
    minSamplesForLearning,
    autoEscalateOnStall
  };
}

/**
 * Resolves `router-config.json` path with precedence:
 *   1. Explicit `routerConfigPath`
 *   2. `OPENDIVE_ROUTER_CONFIG_PATH`
 *   3. `OPENDIVE_DATA_DIR/router-config.json`
 *   4. Same directory as `persistPath`
 *   5. `null` when `persistPath === null` (in-memory isolation)
 *   6. OS default OpenDive app data directory
 */
export function resolveRouterConfigPath(options?: RouterConfigPathOptions): string | null {
  const env = options?.env ?? process.env;
  if (options?.routerConfigPath !== undefined) {
    return options.routerConfigPath ? path.resolve(options.routerConfigPath) : null;
  }
  const envExplicit = env.OPENDIVE_ROUTER_CONFIG_PATH?.trim();
  if (envExplicit) {
    return path.resolve(envExplicit);
  }
  const envDataDir = env.OPENDIVE_DATA_DIR?.trim();
  if (envDataDir) {
    return path.join(path.resolve(envDataDir), "router-config.json");
  }
  if (options?.persistPath) {
    return path.join(path.dirname(path.resolve(options.persistPath)), "router-config.json");
  }
  if (options?.persistPath === null) {
    return null;
  }
  return path.join(resolveDefaultDataDir(env), "router-config.json");
}

export function loadAdaptiveRouterConfig(
  options?: RouterConfigPathOptions
): AdaptiveRouterConfig {
  const filePath = resolveRouterConfigPath(options);
  if (!filePath || !fs.existsSync(filePath)) {
    return { ...DEFAULT_ADAPTIVE_ROUTER_CONFIG };
  }
  try {
    ensureSecureFileMode(filePath);
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as Partial<AdaptiveRouterConfig>;
    return normalizeAdaptiveRouterConfig(raw);
  } catch {
    return { ...DEFAULT_ADAPTIVE_ROUTER_CONFIG };
  }
}

export function saveAdaptiveRouterConfig(
  config: Partial<AdaptiveRouterConfig>,
  options?: RouterConfigPathOptions
): { config: AdaptiveRouterConfig; path: string | null } {
  const normalized = normalizeAdaptiveRouterConfig(config);
  const filePath = resolveRouterConfigPath(options);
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
    // Non-fatal filesystem permission enforcement error
  }
  return { config: normalized, path: filePath };
}

export function resolveEvalLeaderboardPath(options?: LeaderboardPathOptions): string | null {
  const env = options?.env ?? process.env;
  if (options?.leaderboardPath !== undefined) {
    return options.leaderboardPath ? path.resolve(options.leaderboardPath) : null;
  }
  const envExplicit = env.OPENDIVE_LEADERBOARD_PATH?.trim();
  if (envExplicit) {
    return path.resolve(envExplicit);
  }
  const envDataDir = env.OPENDIVE_DATA_DIR?.trim();
  if (envDataDir) {
    return path.join(path.resolve(envDataDir), "eval-leaderboard.json");
  }
  if (options?.persistPath) {
    return path.join(path.dirname(path.resolve(options.persistPath)), "eval-leaderboard.json");
  }
  if (options?.persistPath === null) {
    return null;
  }
  return path.join(resolveDefaultDataDir(env), "eval-leaderboard.json");
}

export function resolveEvalLatestPath(options?: LeaderboardPathOptions): string | null {
  const env = options?.env ?? process.env;
  if (options?.latestEvalPath !== undefined) {
    return options.latestEvalPath ? path.resolve(options.latestEvalPath) : null;
  }
  const envDataDir = env.OPENDIVE_DATA_DIR?.trim();
  if (envDataDir) {
    return path.join(path.resolve(envDataDir), "eval-latest.json");
  }
  if (options?.persistPath) {
    return path.join(path.dirname(path.resolve(options.persistPath)), "eval-latest.json");
  }
  if (options?.persistPath === null) {
    return null;
  }
  return path.join(resolveDefaultDataDir(env), "eval-latest.json");
}

function isValidLeaderboardReport(raw: unknown): raw is EvalLeaderboardReport {
  if (!raw || typeof raw !== "object") return false;
  const obj = raw as Record<string, unknown>;
  return Array.isArray(obj.models) && typeof obj.generatedAt === "string";
}

export function loadEvalLeaderboard(
  options?: LeaderboardPathOptions
): { leaderboard: EvalLeaderboardReport | null; path: string | null } {
  const primary = resolveEvalLeaderboardPath(options);
  const candidates: string[] = [];
  if (primary) candidates.push(primary);

  const hasExplicitScope =
    options?.leaderboardPath !== undefined ||
    options?.persistPath !== undefined ||
    Boolean((options?.env ?? process.env).OPENDIVE_DATA_DIR?.trim()) ||
    Boolean((options?.env ?? process.env).OPENDIVE_LEADERBOARD_PATH?.trim());

  if (!hasExplicitScope) {
    candidates.push(path.resolve(process.cwd(), "output/eval-leaderboard.json"));
    candidates.push(path.resolve(process.cwd(), "eval-leaderboard.json"));
  }

  const seen = new Set<string>();
  for (const filePath of candidates) {
    if (seen.has(filePath)) continue;
    seen.add(filePath);
    try {
      if (!fs.existsSync(filePath)) continue;
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
      if (isValidLeaderboardReport(parsed)) {
        return { leaderboard: parsed, path: filePath };
      }
    } catch {
      // Ignore malformed/unreadable leaderboard files
    }
  }
  return { leaderboard: null, path: null };
}

export function saveEvalLeaderboard(
  report: EvalLeaderboardReport,
  options?: LeaderboardPathOptions
): string | null {
  const filePath = resolveEvalLeaderboardPath(options);
  if (!filePath) return null;
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  fs.writeFileSync(filePath, JSON.stringify(report, null, 2) + "\n", {
    encoding: "utf8",
    mode: 0o600
  });
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // Non-fatal filesystem permission enforcement error
  }
  return filePath;
}

function fmtPct(rate: number): string {
  return `${roundNum(rate * 100, 1)}%`;
}

function fmtUsd(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return "$0.0000";
  return `$${usd.toFixed(4)}`;
}

/**
 * Formats an `EvalLeaderboardReport` into a README-ready Markdown leaderboard table
 * plus a per-category pass-rate matrix.
 */
export function formatLeaderboardMarkdown(report: EvalLeaderboardReport): string {
  const lines: string[] = [];
  lines.push("# OpenDive Cross-Model Live Eval Leaderboard");
  lines.push("");
  lines.push(
    `- **Generated**: ${report.generatedAt} | **Scenarios**: ${report.scenarioCount} | **Wall Time**: ${report.totalWallTimeMs}ms | **Models**: ${report.models.length}`
  );
  lines.push("");
  lines.push(
    "| Rank | Provider | Mode | Pass Rate | First-Pass | Avg Turns | P50 Latency | P95 Latency | Total Tokens | Est. Cost | Score |"
  );
  lines.push(
    "| ---: | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |"
  );

  for (const m of report.models) {
    lines.push(
      `| #${m.rank} | \`${m.provider}\` | ${m.mode} | ${m.passedScenarios}/${m.totalScenarios} (${fmtPct(m.passRate)}) | ${m.firstPassScenarios}/${m.totalScenarios} (${fmtPct(m.firstPassSuccessRate)}) | ${m.avgTurns} | ${m.p50LatencyMs}ms | ${m.p95LatencyMs}ms | ${m.totalTokens} | ${fmtUsd(m.estimatedCostUsd)} | ${roundNum(m.compositeScore * 100, 1)} |`
    );
  }
  lines.push("");

  const categories = Array.from(
    new Set(report.models.flatMap((m) => Object.keys(m.categoryScores ?? {})))
  );
  if (categories.length > 0 && report.models.length > 0) {
    lines.push("## Category Pass-Rate Matrix");
    lines.push("");
    const headerCols = report.models.map((m) => `\`${m.provider}\``).join(" | ");
    const alignCols = report.models.map(() => "---:").join(" | ");
    lines.push(`| Category | ${headerCols} |`);
    lines.push(`| --- | ${alignCols} |`);
    for (const cat of categories) {
      const cells = report.models.map((m) => {
        const c = m.categoryScores?.[cat];
        if (!c || c.total === 0) return "-";
        return `${c.passed}/${c.total} (${fmtPct(c.passRate)})`;
      });
      lines.push(`| ${cat} | ${cells.join(" | ")} |`);
    }
    lines.push("");
  }

  return lines.join("\n");
}

// --- Task Complexity Classifier ---

const BROWSER_APP_PATTERNS = [
  "chrome",
  "google chrome",
  "arc",
  "safari",
  "firefox",
  "edge",
  "microsoft edge",
  "brave",
  "chromium"
];

const APP_MENTION_GROUPS: ReadonlyArray<{ id: string; pattern: RegExp }> = [
  { id: "browser", pattern: /\b(?:chrome|safari|arc|firefox|edge|browser)\b|浏览器|网页/i },
  { id: "messaging", pattern: /\b(?:slack|lark|discord|telegram|wechat|teams|dingtalk)\b|飞书|微信|钉钉/i },
  { id: "mail", pattern: /\b(?:mail|outlook|gmail|email)\b|邮件|邮箱/i },
  { id: "notes", pattern: /\b(?:notes|notion|obsidian|memo)\b|备忘录|笔记/i },
  { id: "spreadsheet", pattern: /\b(?:excel|numbers|sheets|spreadsheet|csv|xlsx)\b|表格|账单|excel/i },
  { id: "terminal", pattern: /\b(?:terminal|iterm|shell|bash|zsh)\b|终端|命令行/i },
  { id: "editor", pattern: /\b(?:vscode|vs code|xcode|cursor|orca|figma)\b/i },
  { id: "finder", pattern: /\b(?:finder|files|desktop)\b|访达|文件管理/i }
];

function isBrowserForegroundApp(app?: string | null, bundleId?: string | null): boolean {
  const hay = `${app ?? ""} ${bundleId ?? ""}`.toLowerCase();
  if (!hay.trim()) return false;
  return BROWSER_APP_PATTERNS.some((p) => hay.includes(p));
}

/**
 * Classifies a user desktop instruction into 4 complexity tiers:
 *   - `trivial_ask`: read-only screen Q&A / explanation / summary without UI mutation
 *   - `browser_light`: lightweight single-step browser tab/URL/scroll/reload operations
 *   - `standard_gui`: normal single-app GUI interaction (messaging, form fill, button click)
 *   - `complex_cross_app`: multi-app workflows, cross-window transfers, or multi-stage chains
 */
export function classifyTaskComplexity(
  instruction: string,
  context?: ClassifyTaskContext
): TaskComplexity {
  const trimmed = (instruction ?? "").trim();
  if (context?.isAsk === true || context?.mode === "ask") {
    return "trivial_ask";
  }
  if (!trimmed) {
    return "standard_gui";
  }

  const lower = trimmed.toLowerCase();

  // 1. Complex cross-app & multi-stage pipeline detection
  const matchedAppGroups = APP_MENTION_GROUPS.filter((g) => g.pattern.test(trimmed)).length;
  const hasCrossAppConnector =
    /(?:across\s+apps|cross[- ]app|between\s+\w+\s+and\s+\w+|copy\s+(?:it\s+)?from\s+.+\s+to\s+|export\s+.+\s+and\s+(?:send|paste|import|save)|and\s+then\s+(?:open|switch|send|paste)|after\s+that|finally[, ]|跨应用|跨窗口|先.{1,30}再.{1,30}(?:最后|然后|接着|并)|从.{1,25}(?:导出|复制|提取).{1,25}(?:到|发送|粘贴|同步)|整理到|同步到|批量.{1,20}并)/i.test(
      trimmed
    );
  const clauseCount = trimmed
    .split(/(?:;|；|\bthen\b|\band then\b|然后|接着|并且|随后|\d+\s*[.)、])/i)
    .map((s) => s.trim())
    .filter(Boolean).length;
  const hasMultiStepNumbering = /(?:1[.、)]\s*.+\s*2[.、)])/.test(trimmed);

  if (
    matchedAppGroups >= 2 ||
    hasCrossAppConnector ||
    hasMultiStepNumbering ||
    clauseCount >= 3 ||
    ((context?.openAppsCount ?? 0) >= 3 && clauseCount >= 2)
  ) {
    return "complex_cross_app";
  }

  // 2. Trivial read-only screen ask / summary / Q&A
  const hasAskIntent =
    /^(?:what(?:'s|\s+is)\s+(?:on|wrong|happening|this|the)|explain\b|summarize\b|describe\b|analyze\b|tell\s+me\b|check\s+(?:what|if|whether)\b|read\s+(?:the\s+)?(?:screen|error|page|text)\b|how\s+many\b|why\s+(?:is|does|did)\b|is\s+there\b)|(?:屏幕上(?:有什么|显示了什么|发生了什么)|看看(?:屏幕|这个|当前)|帮我(?:看|读|总结|解释|分析)(?:一下)?|总结(?:一下)?|解释(?:一下)?|分析(?:一下)?|问屏|什么意思|报错是什么|显示了什么)/i.test(
      trimmed
    ) ||
    (/(?:what|which|who|why|how|explain|summarize|什么|哪个|为什么|怎么回事|总结|概括|解释)/.test(
      lower
    ) &&
      /[?？]$/.test(trimmed));

  const hasUiMutationVerb =
    /(?:\b(?:click|tap|press|type|enter|write|send|reply|submit|fill|delete|remove|open|close|switch|scroll|drag|buy|checkout|reload|refresh|save|export|run|execute)\b|点击|按下|输入|写|发送|回复|提交|填写|删除|移除|打开|关闭|切换|滚动|拖拽|购买|下单|刷新|保存|导出|运行)/i.test(
      trimmed
    );

  if (hasAskIntent && !hasUiMutationVerb) {
    return "trivial_ask";
  }

  // 3. Lightweight browser actions (tab switch, reload, URL open, scroll, back/forward)
  const isHeavyFormOrCheckout =
    /(?:\b(?:form|checkout|fill\s+out|address|password|register|sign\s+up|payment|compose|reply|submit)\b|表单|填写|收货地址|结账|支付|下单|密码|注册|回复)/i.test(
      trimmed
    );

  const hasExplicitLightBrowserCue =
    /(?:\b(?:switch\s+(?:to\s+)?(?:the\s+)?.{0,25}\btab|reload\b|refresh\b|new\s+tab|close\s+tab|open\s+(?:url|link|https?:\/\/)|navigate\s+to|go\s+to\s+https?:\/\/|bookmark|go\s+back|go\s+forward|scroll\s+(?:up|down))\b|切换.{0,12}标签页|标签页|刷新(?:当前)?(?:网页|页面|标签)|新建标签|关闭标签|打开(?:网页|链接|网址)|https?:\/\/|向下滚动|向上滚动|后退|前进)/i.test(
      trimmed
    );

  const isForegroundBrowser = isBrowserForegroundApp(context?.foregroundApp, context?.bundleId);

  if (!isHeavyFormOrCheckout && (hasExplicitLightBrowserCue || (isForegroundBrowser && clauseCount <= 1))) {
    return "browser_light";
  }

  // 4. Default: standard desktop GUI task
  return "standard_gui";
}

// --- Model Tier Priors & Scoring ---

interface ModelPrior {
  tier: "fast" | "balanced" | "accurate";
  successRate: number;
  latencyMs: number;
  tokensPerTask: number;
  costUsd: number;
}

function inferModelPrior(providerSpec: string): ModelPrior {
  const lower = providerSpec.toLowerCase();

  if (
    /demo:fast|:fast\b|flash|mini\b|nano\b|haiku|instant|lite\b|deepseek-chat|turbo\b|3\.5/.test(
      lower
    )
  ) {
    return {
      tier: "fast",
      successRate: 0.88,
      latencyMs: 850,
      tokensPerTask: 950,
      costUsd: 0.0005
    };
  }

  if (
    /demo:accurate|:accurate\b|opus|o1\b|o3\b|gpt-5|gpt-6|terra|reasoner|deepseek-r1|ultra|max\b/.test(
      lower
    )
  ) {
    return {
      tier: "accurate",
      successRate: 0.98,
      latencyMs: 4200,
      tokensPerTask: 3200,
      costUsd: 0.0085
    };
  }

  return {
    tier: "balanced",
    successRate: 0.94,
    latencyMs: 1850,
    tokensPerTask: 1800,
    costUsd: 0.0022
  };
}

function getStrategyWeights(
  strategy: AdaptiveRouterStrategy,
  complexity: TaskComplexity
): { accuracy: number; speed: number; cost: number } {
  switch (strategy) {
    case "fastest":
      return complexity === "complex_cross_app"
        ? { accuracy: 0.3, speed: 0.58, cost: 0.12 }
        : { accuracy: 0.2, speed: 0.65, cost: 0.15 };
    case "highest_accuracy":
      return { accuracy: 0.96, speed: 0.025, cost: 0.015 };
    case "lowest_cost":
      return complexity === "complex_cross_app"
        ? { accuracy: 0.3, speed: 0.15, cost: 0.55 }
        : { accuracy: 0.22, speed: 0.18, cost: 0.6 };
    case "balanced":
    default:
      switch (complexity) {
        case "trivial_ask":
          return { accuracy: 0.25, speed: 0.45, cost: 0.3 };
        case "browser_light":
          return { accuracy: 0.3, speed: 0.45, cost: 0.25 };
        case "complex_cross_app":
          return { accuracy: 0.8, speed: 0.12, cost: 0.08 };
        case "standard_gui":
        default:
          return { accuracy: 0.45, speed: 0.3, cost: 0.25 };
      }
  }
}

function complexityBadgeLabel(complexity: TaskComplexity): string {
  switch (complexity) {
    case "trivial_ask":
      return "适合快速只读问屏";
    case "browser_light":
      return "适合轻量浏览器操作";
    case "complex_cross_app":
      return "适合复杂跨应用多步任务";
    case "standard_gui":
    default:
      return "适合标准桌面 GUI 交互";
  }
}

function normalizeCandidateSpecs(
  availableProviders?: Array<string | ProviderDescriptor>,
  currentProvider?: string,
  fallbackProvider?: string
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];

  const pushSpec = (raw: string | undefined | null) => {
    const trimmed = typeof raw === "string" ? raw.trim() : "";
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    out.push(trimmed);
  };

  if (Array.isArray(availableProviders) && availableProviders.length > 0) {
    const descriptors = availableProviders.filter(
      (item): item is ProviderDescriptor =>
        Boolean(item && typeof item === "object" && "spec" in item)
    );
    const stringSpecs = availableProviders.filter(
      (item): item is string => typeof item === "string"
    );

    if (descriptors.length > 0) {
      const hasConfiguredReal = descriptors.some(
        (d) => d.configured !== false && !/^demo:/i.test(d.spec)
      );
      const configured = descriptors.filter((d) =>
        hasConfiguredReal
          ? d.configured !== false && !/^demo:/i.test(d.spec)
          : d.configured !== false || /^demo:/i.test(d.spec)
      );
      const sourceList = configured.length > 0 ? configured : descriptors;
      for (const d of sourceList) {
        if (hasConfiguredReal && /^demo:/i.test(d.spec)) continue;
        pushSpec(d.spec);
      }
    }
    const hasRealString = stringSpecs.some((s) => !/^demo:/i.test(s));
    const hasAnyRealCandidate =
      descriptors.some((d) => d.configured !== false && !/^demo:/i.test(d.spec)) ||
      hasRealString;
    for (const s of stringSpecs) {
      if (hasAnyRealCandidate && /^demo:/i.test(s)) continue;
      pushSpec(s);
    }
  }

  if (out.length === 0) {
    pushSpec(currentProvider);
    pushSpec(fallbackProvider);
  }
  if (out.length === 0) {
    pushSpec("demo:opendive");
  }
  return out;
}

interface RawCandidateMetrics {
  provider: string;
  prior: ModelPrior;
  historySamples: number;
  historySuccessRate: number | null;
  historyAvgDurationMs: number | null;
  historyAvgTokens: number | null;
  historyAvgCostUsd: number | null;
  evalEntry: EvalLeaderboardModelEntry | null;
  effectiveSuccessRate: number;
  effectiveFirstPassRate: number;
  effectiveLatencyMs: number;
  effectiveTokensPerTask: number;
  effectiveCostUsd: number;
  dataSource: "history+eval" | "history" | "eval" | "prior";
}

function buildRawCandidateMetrics(
  provider: string,
  historyStat: ProviderBenchmarkStat | undefined,
  evalEntry: EvalLeaderboardModelEntry | null,
  evalScenarioCount: number,
  minSamplesForLearning: number
): RawCandidateMetrics {
  const prior = inferModelPrior(provider);
  const historySamples = historyStat?.taskCount ?? 0;
  const hasLearnedHistory = historySamples >= minSamplesForLearning;
  const hasPartialHistory = historySamples > 0 && historySamples < minSamplesForLearning;

  const historySuccessRate = historyStat ? clamp01(historyStat.successRate) : null;
  const historyAvgDurationMs =
    historyStat && historyStat.avgDurationMs > 0 ? historyStat.avgDurationMs : null;
  const historyAvgTokens =
    historyStat && historyStat.taskCount > 0
      ? Math.round(historyStat.totalTokens / historyStat.taskCount)
      : null;
  const historyAvgCostUsd =
    historyStat && historyStat.taskCount > 0
      ? historyStat.totalEstimatedCostUsd / historyStat.taskCount
      : null;

  const hasEval = evalEntry !== null;
  const evalSuccessRate = evalEntry ? clamp01(evalEntry.passRate) : null;
  const evalFirstPass = evalEntry ? clamp01(evalEntry.firstPassSuccessRate) : null;
  const evalLatency =
    evalEntry && (evalEntry.p50LatencyMs > 0 || evalEntry.avgLatencyMs > 0)
      ? evalEntry.p50LatencyMs > 0
        ? evalEntry.p50LatencyMs
        : evalEntry.avgLatencyMs
      : null;
  const evalTokens =
    evalEntry && evalEntry.totalTokens > 0
      ? Math.round(evalEntry.totalTokens / Math.max(1, evalScenarioCount || evalEntry.totalScenarios))
      : null;
  const evalCost =
    evalEntry && evalEntry.estimatedCostUsd > 0
      ? evalEntry.estimatedCostUsd / Math.max(1, evalScenarioCount || evalEntry.totalScenarios)
      : null;

  let dataSource: RawCandidateMetrics["dataSource"] = "prior";
  let effectiveSuccessRate = prior.successRate;
  let effectiveFirstPassRate = prior.successRate;
  let effectiveLatencyMs = prior.latencyMs;
  let effectiveTokensPerTask = prior.tokensPerTask;
  let effectiveCostUsd = prior.costUsd;

  if (hasLearnedHistory && hasEval) {
    dataSource = "history+eval";
    effectiveSuccessRate = clamp01(0.7 * historySuccessRate! + 0.3 * evalSuccessRate!);
    effectiveFirstPassRate = clamp01(0.65 * historySuccessRate! + 0.35 * evalFirstPass!);
    effectiveLatencyMs =
      historyAvgDurationMs !== null && evalLatency !== null
        ? 0.7 * historyAvgDurationMs + 0.3 * evalLatency
        : historyAvgDurationMs ?? evalLatency ?? prior.latencyMs;
    effectiveTokensPerTask =
      historyAvgTokens !== null && evalTokens !== null
        ? 0.7 * historyAvgTokens + 0.3 * evalTokens
        : historyAvgTokens ?? evalTokens ?? prior.tokensPerTask;
    effectiveCostUsd =
      historyAvgCostUsd !== null && evalCost !== null
        ? 0.7 * historyAvgCostUsd + 0.3 * evalCost
        : historyAvgCostUsd ?? evalCost ?? prior.costUsd;
  } else if (hasLearnedHistory) {
    dataSource = "history";
    effectiveSuccessRate = historySuccessRate!;
    effectiveFirstPassRate = historySuccessRate!;
    effectiveLatencyMs = historyAvgDurationMs ?? prior.latencyMs;
    effectiveTokensPerTask = historyAvgTokens ?? prior.tokensPerTask;
    effectiveCostUsd = historyAvgCostUsd ?? prior.costUsd;
  } else if (hasEval) {
    dataSource = "eval";
    const partialWeight = hasPartialHistory
      ? Math.min(0.35, (historySamples / minSamplesForLearning) * 0.35)
      : 0;
    effectiveSuccessRate = clamp01(
      (1 - partialWeight) * evalSuccessRate! +
        partialWeight * (historySuccessRate ?? prior.successRate)
    );
    effectiveFirstPassRate = clamp01(
      (1 - partialWeight) * evalFirstPass! +
        partialWeight * (historySuccessRate ?? prior.successRate)
    );
    effectiveLatencyMs =
      evalLatency !== null
        ? hasPartialHistory && historyAvgDurationMs !== null
          ? (1 - partialWeight) * evalLatency + partialWeight * historyAvgDurationMs
          : evalLatency
        : historyAvgDurationMs ?? prior.latencyMs;
    effectiveTokensPerTask = evalTokens ?? historyAvgTokens ?? prior.tokensPerTask;
    effectiveCostUsd = evalCost ?? historyAvgCostUsd ?? prior.costUsd;
  } else if (hasPartialHistory) {
    const partialWeight = Math.min(0.65, (historySamples / minSamplesForLearning) * 0.65);
    effectiveSuccessRate = clamp01(
      (1 - partialWeight) * prior.successRate + partialWeight * historySuccessRate!
    );
    effectiveFirstPassRate = effectiveSuccessRate;
    effectiveLatencyMs =
      historyAvgDurationMs !== null
        ? (1 - partialWeight) * prior.latencyMs + partialWeight * historyAvgDurationMs
        : prior.latencyMs;
    effectiveTokensPerTask =
      historyAvgTokens !== null
        ? (1 - partialWeight) * prior.tokensPerTask + partialWeight * historyAvgTokens
        : prior.tokensPerTask;
    effectiveCostUsd =
      historyAvgCostUsd !== null
        ? (1 - partialWeight) * prior.costUsd + partialWeight * historyAvgCostUsd
        : prior.costUsd;
  }

  return {
    provider,
    prior,
    historySamples,
    historySuccessRate,
    historyAvgDurationMs,
    historyAvgTokens,
    historyAvgCostUsd,
    evalEntry,
    effectiveSuccessRate: roundNum(effectiveSuccessRate, 4),
    effectiveFirstPassRate: roundNum(effectiveFirstPassRate, 4),
    effectiveLatencyMs: roundNum(Math.max(1, effectiveLatencyMs), 1),
    effectiveTokensPerTask: Math.max(0, Math.round(effectiveTokensPerTask)),
    effectiveCostUsd: roundNum(Math.max(0, effectiveCostUsd), 6),
    dataSource
  };
}

function minMaxRelative(value: number, min: number, max: number, invert = false): number {
  if (!Number.isFinite(value) || max <= min) return 0.5;
  const ratio = clamp01((value - min) / (max - min));
  return invert ? 1 - ratio : ratio;
}

function scoreCandidates(
  rawList: RawCandidateMetrics[],
  strategy: AdaptiveRouterStrategy,
  complexity: TaskComplexity
): ModelCandidateScore[] {
  const weights = getStrategyWeights(strategy, complexity);
  const latencies = rawList.map((r) => r.effectiveLatencyMs);
  const costs = rawList.map((r) => r.effectiveCostUsd);
  const tokens = rawList.map((r) => r.effectiveTokensPerTask);

  const minLat = Math.min(...latencies);
  const maxLat = Math.max(...latencies);
  const minCost = Math.min(...costs);
  const maxCost = Math.max(...costs);
  const minTok = Math.min(...tokens);
  const maxTok = Math.max(...tokens);

  const scored: ModelCandidateScore[] = rawList.map((r) => {
    const empiricalAccuracy = clamp01(
      0.75 * r.effectiveSuccessRate + 0.25 * r.effectiveFirstPassRate
    );
    const tierAccuracyBonus =
      r.prior.tier === "accurate" ? 0.02 : r.prior.tier === "balanced" ? 0.01 : 0;
    const accuracyScore = clamp01(empiricalAccuracy * 0.98 + tierAccuracyBonus);

    const absSpeed = clamp01(1 / (1 + r.effectiveLatencyMs / 2500));
    const relSpeed = minMaxRelative(r.effectiveLatencyMs, minLat, maxLat, true);
    const tierSpeedBonus =
      r.prior.tier === "fast" ? 0.03 : r.prior.tier === "balanced" ? 0.015 : 0;
    const speedScore = clamp01(0.7 * absSpeed + 0.27 * relSpeed + tierSpeedBonus);

    const absCost = clamp01(
      1 / (1 + r.effectiveCostUsd * 150 + r.effectiveTokensPerTask / 4500)
    );
    const relCost =
      maxCost > minCost
        ? minMaxRelative(r.effectiveCostUsd, minCost, maxCost, true)
        : minMaxRelative(r.effectiveTokensPerTask, minTok, maxTok, true);
    const tierCostBonus =
      r.prior.tier === "fast" ? 0.03 : r.prior.tier === "balanced" ? 0.015 : 0;
    const costScore = clamp01(0.7 * absCost + 0.27 * relCost + tierCostBonus);

    const totalScore = roundNum(
      weights.accuracy * accuracyScore +
        weights.speed * speedScore +
        weights.cost * costScore,
      4
    );

    const pct = Math.round(r.effectiveSuccessRate * 100);
    const sec = (r.effectiveLatencyMs / 1000).toFixed(1);
    const fitLabel = complexityBadgeLabel(complexity);

    let reason: string;
    if (r.dataSource === "history" || r.dataSource === "history+eval") {
      reason = `历史成功率 ${pct}%，平均耗时 ${sec}s（${r.historySamples} 次样本），${fitLabel}`;
    } else if (r.dataSource === "eval" && r.evalEntry) {
      const fpPct = Math.round(r.evalEntry.firstPassSuccessRate * 100);
      reason = `评测通过率 ${Math.round(r.evalEntry.passRate * 100)}%（首轮 ${fpPct}%），P50 耗时 ${sec}s，${fitLabel}`;
    } else {
      reason = `预估成功率 ${pct}%，预估耗时 ${sec}s，${fitLabel}`;
    }

    return {
      provider: r.provider,
      totalScore,
      accuracyScore: roundNum(accuracyScore, 4),
      speedScore: roundNum(speedScore, 4),
      costScore: roundNum(costScore, 4),
      effectiveSuccessRate: r.effectiveSuccessRate,
      effectiveLatencyMs: r.effectiveLatencyMs,
      effectiveTokensPerTask: r.effectiveTokensPerTask,
      effectiveCostUsd: r.effectiveCostUsd,
      historySamples: r.historySamples,
      evalPassRate: r.evalEntry ? r.evalEntry.passRate : null,
      evalFirstPassRate: r.evalEntry ? r.evalEntry.firstPassSuccessRate : null,
      dataSource: r.dataSource,
      reason
    };
  });

  scored.sort(
    (a, b) =>
      b.totalScore - a.totalScore ||
      b.accuracyScore - a.accuracyScore ||
      a.effectiveLatencyMs - b.effectiveLatencyMs ||
      a.provider.localeCompare(b.provider)
  );
  return scored;
}

/**
 * History-driven adaptive model router combining `HistoryDatabase.getModelBenchmarkStats()`,
 * latest `eval-leaderboard.json`, task complexity classification, and user strategy settings.
 */
export class AdaptiveModelRouter {
  private readonly historyDb: Pick<HistoryDatabase, "getModelBenchmarkStats"> | null;
  private readonly configPathOptions?: RouterConfigPathOptions;
  private readonly leaderboardPathOptions?: LeaderboardPathOptions;
  private config: AdaptiveRouterConfig;
  private explicitLeaderboard: EvalLeaderboardReport | null | undefined;

  constructor(options: AdaptiveModelRouterOptions = {}) {
    this.historyDb = options.historyDb ?? null;
    this.configPathOptions = options.configPathOptions;
    this.leaderboardPathOptions = options.leaderboardPathOptions;
    this.explicitLeaderboard = options.leaderboard;

    const loaded = options.configPathOptions
      ? loadAdaptiveRouterConfig(options.configPathOptions)
      : { ...DEFAULT_ADAPTIVE_ROUTER_CONFIG };
    this.config = options.config
      ? normalizeAdaptiveRouterConfig({ ...loaded, ...options.config })
      : loaded;
  }

  getConfig(): AdaptiveRouterConfig {
    return { ...this.config };
  }

  updateConfig(patch: Partial<AdaptiveRouterConfig>): AdaptiveRouterConfig {
    const merged = normalizeAdaptiveRouterConfig({ ...this.config, ...patch });
    if (this.configPathOptions) {
      const saved = saveAdaptiveRouterConfig(merged, this.configPathOptions);
      this.config = saved.config;
    } else {
      this.config = merged;
    }
    return this.getConfig();
  }

  getLeaderboard(): EvalLeaderboardReport | null {
    if (this.explicitLeaderboard !== undefined) {
      return this.explicitLeaderboard;
    }
    return loadEvalLeaderboard(this.leaderboardPathOptions).leaderboard;
  }

  setLeaderboard(leaderboard: EvalLeaderboardReport | null): void {
    this.explicitLeaderboard = leaderboard;
  }

  private getHistoryStats(): ModelBenchmarkStats | null {
    if (!this.historyDb) return null;
    try {
      return this.historyDb.getModelBenchmarkStats();
    } catch {
      return null;
    }
  }

  private collectRawMetrics(candidates: string[]): {
    metrics: RawCandidateMetrics[];
    totalHistoryTasks: number;
    leaderboardGeneratedAt: string | null;
  } {
    const historyStats = this.getHistoryStats();
    const leaderboard = this.getLeaderboard();

    const historyByProvider = new Map<string, ProviderBenchmarkStat>();
    for (const p of historyStats?.providers ?? []) {
      historyByProvider.set(p.provider, p);
      historyByProvider.set(p.provider.toLowerCase(), p);
    }

    const evalByProvider = new Map<string, EvalLeaderboardModelEntry>();
    for (const m of leaderboard?.models ?? []) {
      evalByProvider.set(m.provider, m);
      evalByProvider.set(m.provider.toLowerCase(), m);
    }

    const metrics = candidates.map((spec) => {
      const hStat =
        historyByProvider.get(spec) ?? historyByProvider.get(spec.toLowerCase());
      const eEntry =
        evalByProvider.get(spec) ?? evalByProvider.get(spec.toLowerCase()) ?? null;
      return buildRawCandidateMetrics(
        spec,
        hStat,
        eEntry,
        leaderboard?.scenarioCount ?? 0,
        this.config.minSamplesForLearning
      );
    });

    return {
      metrics,
      totalHistoryTasks: historyStats?.totalTasks ?? 0,
      leaderboardGeneratedAt: leaderboard?.generatedAt ?? null
    };
  }

  getModelProfiles(
    availableProviders?: Array<string | ProviderDescriptor>
  ): RouterProfileSummary {
    const historyStats = this.getHistoryStats();
    const leaderboard = this.getLeaderboard();

    const allKnown = new Set<string>();
    for (const s of normalizeCandidateSpecs(availableProviders)) {
      allKnown.add(s);
    }
    for (const p of historyStats?.providers ?? []) {
      allKnown.add(p.provider);
    }
    for (const m of leaderboard?.models ?? []) {
      allKnown.add(m.provider);
    }

    const { metrics, totalHistoryTasks, leaderboardGeneratedAt } = this.collectRawMetrics(
      Array.from(allKnown)
    );

    const profiles: LearnedModelProfile[] = metrics
      .map((m) => ({
        provider: m.provider,
        historySamples: m.historySamples,
        historySuccessRate: m.historySuccessRate,
        historyAvgDurationMs: m.historyAvgDurationMs,
        historyAvgTokens: m.historyAvgTokens,
        historyAvgCostUsd: m.historyAvgCostUsd,
        evalPassRate: m.evalEntry ? m.evalEntry.passRate : null,
        evalFirstPassRate: m.evalEntry ? m.evalEntry.firstPassSuccessRate : null,
        evalP50LatencyMs: m.evalEntry ? m.evalEntry.p50LatencyMs : null,
        evalP95LatencyMs: m.evalEntry ? m.evalEntry.p95LatencyMs : null,
        evalEstimatedCostUsd: m.evalEntry ? m.evalEntry.estimatedCostUsd : null,
        effectiveSuccessRate: m.effectiveSuccessRate,
        effectiveLatencyMs: m.effectiveLatencyMs,
        effectiveCostUsd: m.effectiveCostUsd,
        tier: m.prior.tier,
        dataSource: m.dataSource
      }))
      .sort(
        (a, b) =>
          b.historySamples - a.historySamples ||
          b.effectiveSuccessRate - a.effectiveSuccessRate ||
          a.effectiveLatencyMs - b.effectiveLatencyMs
      );

    return {
      config: this.getConfig(),
      totalHistoryTasks,
      leaderboardGeneratedAt,
      profiles
    };
  }

  recommendModel(input: RecommendModelInput): ModelRecommendationResult {
    const complexity = classifyTaskComplexity(input.instruction, {
      ...input.context,
      foregroundApp: input.foregroundApp ?? input.context?.foregroundApp
    });
    const strategy = input.strategyOverride ?? this.config.strategy;
    const candidates = normalizeCandidateSpecs(
      input.availableProviders,
      input.currentProvider,
      input.fallbackProvider
    );

    const { metrics } = this.collectRawMetrics(candidates);
    const scores = scoreCandidates(metrics, strategy, complexity);
    const top = scores[0];
    const recommendedProvider = top?.provider ?? input.currentProvider ?? "demo:opendive";

    const current = input.currentProvider?.trim() || "";
    if (!this.config.enabled && current) {
      return {
        selectedProvider: current,
        recommendedProvider,
        complexity,
        strategy,
        enabled: false,
        changed: false,
        reason: top
          ? `自适应路由未启用（保持当前模型 ${current}）；若开启将推荐 ${recommendedProvider}（${top.reason}）`
          : `自适应路由未启用，保持当前模型 ${current}`,
        scores
      };
    }

    const changed = Boolean(current && recommendedProvider !== current);
    return {
      selectedProvider: recommendedProvider,
      recommendedProvider,
      complexity,
      strategy,
      enabled: this.config.enabled,
      changed,
      reason: top?.reason ?? `选择模型 ${recommendedProvider}`,
      scores
    };
  }

  /**
   * Selects a higher-accuracy model to take over after repeated stalls.
   */
  selectEscalationModel(input: SelectEscalationInput): EscalationSelectionResult {
    const current = input.currentProvider.trim();
    const fallback = input.fallbackProvider?.trim() || "";
    const stallCount = Math.max(0, Math.floor(input.stallCount));

    const candidates = normalizeCandidateSpecs(
      input.availableProviders,
      current,
      fallback
    );
    if (fallback && !candidates.includes(fallback)) {
      candidates.push(fallback);
    }

    const { metrics } = this.collectRawMetrics(candidates);
    const scored = scoreCandidates(metrics, "highest_accuracy", "complex_cross_app");
    const currentScore = scored.find((s) => s.provider === current) ?? null;

    if (!this.config.autoEscalateOnStall || stallCount <= 0) {
      return {
        selectedProvider: current || null,
        changed: false,
        reason: !this.config.autoEscalateOnStall
          ? "停滞自动升级已关闭，保持当前模型"
          : "当前未触发连续停滞升级条件",
        stallCount,
        candidates: scored
      };
    }

    const currentAcc = currentScore?.accuracyScore ?? 0;
    const otherCandidates = scored.filter((s) => s.provider !== current);

    // Strictly stronger accuracy candidates first; allow fallbackProvider if explicitly configured
    const stronger = otherCandidates.filter((s) => s.accuracyScore > currentAcc + 0.005);
    const pool =
      stronger.length > 0
        ? stronger
        : fallback && fallback !== current
          ? otherCandidates.filter((s) => s.provider === fallback)
          : [];

    if (pool.length === 0) {
      return {
        selectedProvider: current || null,
        changed: false,
        reason: `当前模型 ${current} 已是可用候选中准确率最高的选择，无需升级`,
        stallCount,
        candidates: scored
      };
    }

    pool.sort((a, b) => {
      const accDiff = b.accuracyScore - a.accuracyScore;
      if (Math.abs(accDiff) > 0.01) return accDiff;
      if (fallback) {
        if (a.provider === fallback && b.provider !== fallback) return -1;
        if (b.provider === fallback && a.provider !== fallback) return 1;
      }
      return b.totalScore - a.totalScore || a.effectiveLatencyMs - b.effectiveLatencyMs;
    });

    const chosen = pool[0];
    const accPct = Math.round(chosen.effectiveSuccessRate * 100);
    return {
      selectedProvider: chosen.provider,
      changed: true,
      reason: `连续停滞 ${stallCount} 次，从 ${current} 升级至准确率更高的 ${chosen.provider}（成功率 ${accPct}%）`,
      stallCount,
      candidates: scored
    };
  }
}
