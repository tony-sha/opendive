// Cross-Model Live Evaluation Matrix & Leaderboard Generator
// Reuses `eval/scenarios.ts` and `eval/runner.ts`.
// Usage:
//   npx tsx eval/live-matrix.ts
//   npx tsx eval/live-matrix.ts --providers demo:fast,demo:balanced,demo:accurate
//   npx tsx eval/live-matrix.ts --providers openai:gpt-4o,anthropic:claude-sonnet-4-20250514 --md-out leaderboard.md

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  formatLeaderboardMarkdown,
  resolveEvalLatestPath,
  resolveEvalLeaderboardPath,
  saveEvalLeaderboard,
  type EvalCategoryLeaderboardScore,
  type EvalLeaderboardModelEntry,
  type EvalLeaderboardReport
} from "../adaptive-router.js";
import {
  runEvalBenchmark,
  type EvalBenchmarkReport,
  type EvalBenchmarkSuite,
  type EvalScenarioResult
} from "./runner.js";
import { EVAL_CATEGORIES, type EvalCategory } from "./scenarios.js";

export const DEFAULT_LIVE_MATRIX_PROVIDERS: readonly string[] = [
  "demo:fast",
  "demo:balanced",
  "demo:accurate"
] as const;

export interface LiveEvalMatrixOptions {
  providers?: string[];
  category?: EvalCategory;
  scenarioId?: string;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  persist?: boolean;
  leaderboardPath?: string | null;
  latestEvalPath?: string | null;
  persistPath?: string | null;
  onScenarioComplete?: (result: EvalScenarioResult, reportIndex: number) => void;
}

export interface LiveMatrixRunOutput {
  leaderboard: EvalLeaderboardReport;
  suite: EvalBenchmarkSuite;
  leaderboardPath: string | null;
  latestEvalPath: string | null;
}

export interface LiveMatrixCliArgs {
  providers: string[];
  category?: EvalCategory;
  scenarioId?: string;
  outPath?: string;
  mdOutPath?: string;
  latestOutPath?: string;
  timeoutMs?: number;
  json: boolean;
  quiet: boolean;
  noSave: boolean;
  help: boolean;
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

function computeCompositeScore(
  report: EvalBenchmarkReport,
  allReports: EvalBenchmarkReport[]
): number {
  const latencies = allReports.map((r) => Math.max(0, r.p50LatencyMs || r.avgLatencyMs));
  const costs = allReports.map((r) => Math.max(0, r.totalEstimatedCostUsd));
  const minLat = Math.min(...latencies);
  const maxLat = Math.max(...latencies);
  const minCost = Math.min(...costs);
  const maxCost = Math.max(...costs);

  const lat = Math.max(0, report.p50LatencyMs || report.avgLatencyMs);
  const speedNorm =
    maxLat > minLat ? 1 - clamp01((lat - minLat) / (maxLat - minLat)) : clamp01(1 / (1 + lat / 2500));

  const cost = Math.max(0, report.totalEstimatedCostUsd);
  const costNorm =
    maxCost > minCost
      ? 1 - clamp01((cost - minCost) / (maxCost - minCost))
      : clamp01(1 / (1 + cost * 150));

  const score =
    0.5 * clamp01(report.passRate) +
    0.25 * clamp01(report.firstPassSuccessRate) +
    0.15 * speedNorm +
    0.1 * costNorm;
  return roundNum(score, 4);
}

/**
 * Converts a raw `EvalBenchmarkSuite` into a ranked `EvalLeaderboardReport`
 * with README-ready Markdown included.
 */
export function buildLeaderboardFromSuite(suite: EvalBenchmarkSuite): EvalLeaderboardReport {
  const entries: EvalLeaderboardModelEntry[] = suite.reports.map((report) => {
    const categoryScores: Record<string, EvalCategoryLeaderboardScore> = {};
    for (const cat of EVAL_CATEGORIES) {
      const c = report.byCategory[cat];
      if (!c) continue;
      categoryScores[cat] = {
        category: c.category,
        total: c.total,
        passed: c.passed,
        firstPass: c.firstPass,
        passRate: c.passRate,
        firstPassSuccessRate: c.firstPassSuccessRate,
        avgTurns: c.avgTurns,
        avgLatencyMs: c.avgLatencyMs,
        totalTokens: c.totalTokens,
        estimatedCostUsd: c.estimatedCostUsd
      };
    }

    return {
      rank: 0,
      provider: report.provider,
      mode: report.mode,
      totalScenarios: report.totalScenarios,
      passedScenarios: report.passedScenarios,
      firstPassScenarios: report.firstPassScenarios,
      firstPassSuccessRate: report.firstPassSuccessRate,
      passRate: report.passRate,
      avgTurns: report.avgTurns,
      avgLatencyMs: report.avgLatencyMs,
      p50LatencyMs: report.p50LatencyMs,
      p95LatencyMs: report.p95LatencyMs,
      totalTokens: report.totalTokens,
      estimatedCostUsd: report.totalEstimatedCostUsd,
      accelStepRate: report.accelStepRate,
      zeroTurnRate: report.zeroTurnRate,
      compositeScore: computeCompositeScore(report, suite.reports),
      categoryScores
    };
  });

  entries.sort(
    (a, b) =>
      b.passRate - a.passRate ||
      b.firstPassSuccessRate - a.firstPassSuccessRate ||
      b.compositeScore - a.compositeScore ||
      a.avgTurns - b.avgTurns ||
      a.p50LatencyMs - b.p50LatencyMs ||
      a.estimatedCostUsd - b.estimatedCostUsd ||
      a.provider.localeCompare(b.provider)
  );

  entries.forEach((entry, idx) => {
    entry.rank = idx + 1;
  });

  const scenarioCount =
    entries.length > 0 ? Math.max(...entries.map((e) => e.totalScenarios)) : 0;

  const leaderboard: EvalLeaderboardReport = {
    version: suite.version,
    generatedAt: suite.generatedAt,
    totalWallTimeMs: suite.totalWallTimeMs,
    scenarioCount,
    providers: [...suite.providers],
    models: entries
  };
  leaderboard.markdown = formatLeaderboardMarkdown(leaderboard);
  return leaderboard;
}

export { formatLeaderboardMarkdown };

function saveEvalLatestSuite(
  suite: EvalBenchmarkSuite,
  options: { latestEvalPath?: string | null; persistPath?: string | null; env?: NodeJS.ProcessEnv }
): string | null {
  const filePath = resolveEvalLatestPath(options);
  if (!filePath) return null;
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  fs.writeFileSync(filePath, JSON.stringify(suite, null, 2) + "\n", {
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

/**
 * Runs the cross-model evaluation matrix across the requested providers,
 * aggregates a ranked `EvalLeaderboardReport`, and optionally persists both
 * `eval-leaderboard.json` and `eval-latest.json` into the data directory.
 */
export async function runLiveEvalMatrix(
  options: LiveEvalMatrixOptions = {}
): Promise<LiveMatrixRunOutput> {
  const providers =
    options.providers && options.providers.length > 0
      ? options.providers.map((p) => p.trim()).filter(Boolean)
      : [...DEFAULT_LIVE_MATRIX_PROVIDERS];

  const suite = await runEvalBenchmark({
    providers,
    category: options.category,
    scenarioId: options.scenarioId,
    timeoutMs: options.timeoutMs,
    env: options.env,
    onScenarioComplete: options.onScenarioComplete
  });

  const leaderboard = buildLeaderboardFromSuite(suite);
  let leaderboardPath: string | null = null;
  let latestEvalPath: string | null = null;

  if (options.persist !== false) {
    leaderboardPath = saveEvalLeaderboard(leaderboard, {
      leaderboardPath: options.leaderboardPath,
      persistPath: options.persistPath,
      env: options.env
    });
    latestEvalPath = saveEvalLatestSuite(suite, {
      latestEvalPath: options.latestEvalPath,
      persistPath: options.persistPath,
      env: options.env
    });
  }

  return {
    leaderboard,
    suite,
    leaderboardPath,
    latestEvalPath
  };
}

export function parseLiveMatrixArgs(argv: string[]): LiveMatrixCliArgs {
  const args: LiveMatrixCliArgs = {
    providers: [...DEFAULT_LIVE_MATRIX_PROVIDERS],
    json: false,
    quiet: false,
    noSave: false,
    help: false
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") {
      args.help = true;
    } else if (a === "--json") {
      args.json = true;
    } else if (a === "--quiet" || a === "-q") {
      args.quiet = true;
    } else if (a === "--no-save") {
      args.noSave = true;
    } else if ((a === "--providers" || a === "--provider") && i + 1 < argv.length) {
      const parsed = argv[++i]
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      if (parsed.length === 0) {
        throw new Error("--providers requires at least one provider spec");
      }
      args.providers = parsed;
    } else if (a === "--category" && i + 1 < argv.length) {
      const cat = argv[++i].trim() as EvalCategory;
      if (!EVAL_CATEGORIES.includes(cat)) {
        throw new Error(`Invalid --category "${cat}". Valid: ${EVAL_CATEGORIES.join(", ")}`);
      }
      args.category = cat;
    } else if (a === "--scenario" && i + 1 < argv.length) {
      args.scenarioId = argv[++i].trim();
    } else if (a === "--out" && i + 1 < argv.length) {
      args.outPath = argv[++i].trim();
    } else if (a === "--md-out" && i + 1 < argv.length) {
      args.mdOutPath = argv[++i].trim();
    } else if (a === "--latest-out" && i + 1 < argv.length) {
      args.latestOutPath = argv[++i].trim();
    } else if (a === "--timeout-ms" && i + 1 < argv.length) {
      const n = Number(argv[++i]);
      if (!Number.isFinite(n) || n <= 0) {
        throw new Error("Invalid --timeout-ms value");
      }
      args.timeoutMs = Math.round(n);
    } else {
      throw new Error(`Unknown CLI argument: ${a}`);
    }
  }

  return args;
}

function printUsage(): void {
  console.log(
    [
      "OpenDive Cross-Model Live Evaluation Matrix",
      "",
      "Usage:",
      "  npx tsx eval/live-matrix.ts [options]",
      "",
      "Options:",
      "  --providers <p1,p2,...>  Comma-separated provider specs (default: demo:fast,demo:balanced,demo:accurate)",
      "  --category <name>        Filter to a single category",
      "  --scenario <id>          Filter to a single scenario ID",
      "  --out <path>             Write EvalLeaderboardReport JSON to file",
      "  --md-out <path>          Write Markdown leaderboard table to file",
      "  --latest-out <path>      Write raw EvalBenchmarkSuite JSON to file",
      "  --timeout-ms <ms>        Per-scenario timeout override",
      "  --json                   Print EvalLeaderboardReport JSON to stdout",
      "  --no-save                Do not write eval-leaderboard.json / eval-latest.json to data dir",
      "  --quiet, -q              Suppress per-scenario progress output",
      "  --help, -h               Show help"
    ].join("\n")
  );
}

export async function runLiveMatrixCliMain(): Promise<void> {
  const cli = parseLiveMatrixArgs(process.argv.slice(2));
  if (cli.help) {
    printUsage();
    return;
  }

  const shouldPersist = !cli.noSave && !cli.category && !cli.scenarioId;
  const output = await runLiveEvalMatrix({
    providers: cli.providers,
    category: cli.category,
    scenarioId: cli.scenarioId,
    timeoutMs: cli.timeoutMs,
    persist: shouldPersist,
    leaderboardPath: cli.outPath ? path.resolve(cli.outPath) : undefined,
    latestEvalPath: cli.latestOutPath ? path.resolve(cli.latestOutPath) : undefined,
    onScenarioComplete:
      cli.quiet || cli.json
        ? undefined
        : (res) => {
            const icon = res.passed ? "✓" : "✗";
            console.error(
              `  ${icon} [${res.provider}] ${res.id} (${res.category}, ${res.durationMs}ms, turns=${res.turnsUsed})`
            );
          }
  });

  // Always write default data-dir leaderboard if --out was used for custom artifact AND not --no-save
  if (shouldPersist && cli.outPath) {
    const defaultLeaderboard = resolveEvalLeaderboardPath();
    const defaultLatest = resolveEvalLatestPath();
    if (defaultLeaderboard && defaultLeaderboard !== path.resolve(cli.outPath)) {
      saveEvalLeaderboard(output.leaderboard, { leaderboardPath: defaultLeaderboard });
    }
    if (defaultLatest && (!cli.latestOutPath || defaultLatest !== path.resolve(cli.latestOutPath))) {
      saveEvalLatestSuite(output.suite, { latestEvalPath: defaultLatest });
    }
  }

  if (cli.outPath && !shouldPersist) {
    const absOut = path.resolve(cli.outPath);
    fs.mkdirSync(path.dirname(absOut), { recursive: true });
    fs.writeFileSync(absOut, JSON.stringify(output.leaderboard, null, 2) + "\n", "utf8");
  }

  const markdown = output.leaderboard.markdown ?? formatLeaderboardMarkdown(output.leaderboard);
  if (cli.mdOutPath) {
    const absMd = path.resolve(cli.mdOutPath);
    fs.mkdirSync(path.dirname(absMd), { recursive: true });
    fs.writeFileSync(absMd, markdown + "\n", "utf8");
  }

  if (cli.json) {
    console.log(JSON.stringify(output.leaderboard, null, 2));
  } else {
    console.log(markdown);
  }
}

const isDirectExecution =
  typeof process !== "undefined" &&
  Array.isArray(process.argv) &&
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  runLiveMatrixCliMain().catch((err) => {
    console.error("[eval/live-matrix] Fatal error:", err instanceof Error ? err.message : err);
    process.exitCode = 1;
  });
}
