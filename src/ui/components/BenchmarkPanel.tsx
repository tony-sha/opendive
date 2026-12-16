// BenchmarkPanel — Model Latency, Token Usage, Cost & Hybrid Acceleration Comparison
// Connects to GET /api/history/stats with graceful 404 degradation to /api/history summary or clean empty state.

import { Award, BarChart3, Clock, Coins, Cpu, Layers, RefreshCw, Sparkles, Zap } from "lucide-react";
import React, { useCallback, useEffect, useMemo, useState } from "react";
import type { HistoryTaskRecord } from "../../core/types";
import { UI_TEXT, type UILanguage } from "../i18n";

export interface ModelBenchmarkStat {
  provider: string;
  taskCount: number;
  completedCount: number;
  successRate: number; // normalized 0..100
  avgDurationMs: number;
  totalTokens: number;
  estimatedCostUsd: number;
  accelInstant: number;
  accelAx: number;
  accelVision: number;
}

export interface BenchmarkSummary {
  totalTasks: number;
  completedTasks: number;
  successRate: number;
  totalTokens: number;
  estimatedCostUsd: number;
}

export interface ChannelEfficiencyMetric {
  steps: number;
  avgLatencyMs: number;
}

export interface ChannelEfficiencySummary {
  playbook: ChannelEfficiencyMetric;
  ax: ChannelEfficiencyMetric;
  browser: ChannelEfficiencyMetric;
  vision: ChannelEfficiencyMetric;
}

export interface EvalBenchmarkSummary {
  id: string;
  suite: string;
  passRate: number; // normalized 0..100
  passedCases: number;
  totalCases: number;
  avgStepMs: number;
  timestamp?: number;
}

export interface BenchmarkData {
  models: ModelBenchmarkStat[];
  summary: BenchmarkSummary;
  channels?: ChannelEfficiencySummary;
  recentEvaluations?: EvalBenchmarkSummary[];
}

export interface BenchmarkPanelProps {
  lang: UILanguage;
  refreshSignal?: number;
  initialData?: BenchmarkData;
  initialPreviewMode?: boolean;
}

type SortKey = "tasks" | "speed" | "success" | "cost";

function toFiniteNumber(value: unknown, fallback = 0): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function normalizeRate(rawRate: unknown, completed: number, total: number): number {
  if (rawRate !== undefined && rawRate !== null) {
    const n = toFiniteNumber(rawRate, 0);
    // Support either 0..1 fraction or 0..100 percentage
    const pct = n > 0 && n <= 1 ? n * 100 : n;
    return Math.max(0, Math.min(100, pct));
  }
  if (total <= 0) return 0;
  return Math.max(0, Math.min(100, (completed / total) * 100));
}

function emptyChannelSummary(): ChannelEfficiencySummary {
  return {
    playbook: { steps: 0, avgLatencyMs: 0 },
    ax: { steps: 0, avgLatencyMs: 0 },
    browser: { steps: 0, avgLatencyMs: 0 },
    vision: { steps: 0, avgLatencyMs: 0 }
  };
}

function parseChannelMetric(raw: unknown): ChannelEfficiencyMetric {
  if (typeof raw === "number") {
    return { steps: Math.max(0, Math.round(toFiniteNumber(raw, 0))), avgLatencyMs: 0 };
  }
  if (!raw || typeof raw !== "object") return { steps: 0, avgLatencyMs: 0 };
  const rec = raw as Record<string, unknown>;
  return {
    steps: Math.max(0, Math.round(toFiniteNumber(rec.steps ?? rec.count ?? rec.hits, 0))),
    avgLatencyMs: Math.max(0, toFiniteNumber(rec.avgLatencyMs ?? rec.avgMs ?? rec.latencyMs, 0))
  };
}

function normalizeChannelEfficiency(
  obj: Record<string, unknown>,
  models: ModelBenchmarkStat[]
): ChannelEfficiencySummary {
  const rawChannels = obj.channels ?? obj.channelEfficiency ?? obj.channelStats;
  if (rawChannels && typeof rawChannels === "object" && !Array.isArray(rawChannels)) {
    const ch = rawChannels as Record<string, unknown>;
    return {
      playbook: parseChannelMetric(ch.playbook ?? ch.playbooks ?? ch.instant ?? ch.fastPath),
      ax: parseChannelMetric(ch.ax ?? ch.axDirect ?? ch.ax_direct ?? ch.semantic),
      browser: parseChannelMetric(ch.browser ?? ch.cdp ?? ch.dom),
      vision: parseChannelMetric(ch.vision ?? ch.visual)
    };
  }

  if (Array.isArray(rawChannels)) {
    const summary = emptyChannelSummary();
    for (const item of rawChannels) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      const key = String(rec.channel ?? rec.name ?? "").toLowerCase();
      const metric = parseChannelMetric(rec);
      if (/playbook|instant|fast/.test(key)) summary.playbook = metric;
      else if (/ax|semantic/.test(key)) summary.ax = metric;
      else if (/browser|cdp|dom/.test(key)) summary.browser = metric;
      else if (/vision|visual/.test(key)) summary.vision = metric;
    }
    return summary;
  }

  // Fallback aggregation from model acceleration counters
  const summary = emptyChannelSummary();
  for (const m of models) {
    summary.playbook.steps += m.accelInstant;
    summary.ax.steps += m.accelAx;
    summary.vision.steps += m.accelVision;
  }
  return summary;
}

function normalizeRecentEvaluations(obj: Record<string, unknown>): EvalBenchmarkSummary[] {
  const rawList = obj.recentEvaluations ?? obj.evaluations ?? obj.benchmarks ?? obj.evalSuites;
  if (!Array.isArray(rawList)) return [];
  const out: EvalBenchmarkSummary[] = [];
  for (let i = 0; i < rawList.length; i += 1) {
    const item = rawList[i];
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const suite = String(rec.suite ?? rec.name ?? rec.title ?? "").trim();
    if (!suite) continue;
    const totalCases = Math.max(0, Math.round(toFiniteNumber(rec.totalCases ?? rec.total ?? rec.cases, 0)));
    const passedCases = Math.max(0, Math.round(toFiniteNumber(rec.passedCases ?? rec.passed ?? rec.succeeded, 0)));
    const passRate = normalizeRate(rec.passRate ?? rec.accuracy ?? rec.successRate, passedCases, totalCases);
    const avgStepMs = Math.max(0, toFiniteNumber(rec.avgStepMs ?? rec.avgLatencyMs ?? rec.stepTimeMs, 0));
    const timestamp = typeof rec.timestamp === "number" ? rec.timestamp : undefined;
    out.push({
      id: String(rec.id ?? `eval-${i}`),
      suite,
      passRate,
      passedCases,
      totalCases,
      avgStepMs,
      timestamp
    });
  }
  return out;
}

export function computeChannelEfficiencyPercentages(channels: ChannelEfficiencySummary): {
  playbookPct: number;
  axPct: number;
  browserPct: number;
  visionPct: number;
  totalSteps: number;
} {
  const totalSteps =
    channels.playbook.steps + channels.ax.steps + channels.browser.steps + channels.vision.steps;
  if (totalSteps <= 0) {
    return { playbookPct: 0, axPct: 0, browserPct: 0, visionPct: 0, totalSteps: 0 };
  }
  const playbookPct = Math.round((channels.playbook.steps / totalSteps) * 100);
  const axPct = Math.round((channels.ax.steps / totalSteps) * 100);
  const browserPct = Math.round((channels.browser.steps / totalSteps) * 100);
  const visionPct = Math.max(0, 100 - playbookPct - axPct - browserPct);
  return { playbookPct, axPct, browserPct, visionPct, totalSteps };
}

export function normalizeBenchmarkResponse(raw: unknown): BenchmarkData {
  const obj = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const rawList = Array.isArray(obj.models)
    ? obj.models
    : Array.isArray(obj.byProvider)
      ? obj.byProvider
      : Array.isArray(obj.providers)
        ? obj.providers
        : Array.isArray(obj.stats)
          ? obj.stats
          : [];

  const models: ModelBenchmarkStat[] = rawList
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
    .map((item) => {
      const provider = String(item.provider ?? item.model ?? "unknown").trim() || "unknown";
      const taskCount = Math.max(0, Math.round(toFiniteNumber(item.taskCount ?? item.totalTasks ?? item.count, 0)));
      const completedCount = Math.max(
        0,
        Math.round(toFiniteNumber(item.completedCount ?? item.completedTasks ?? item.succeeded, 0))
      );
      const successRate = normalizeRate(item.successRate, completedCount, taskCount);
      const avgDurationMs = Math.max(0, toFiniteNumber(item.avgDurationMs ?? item.avgLatencyMs, 0));
      const totalTokens = Math.max(
        0,
        Math.round(
          toFiniteNumber(
            item.totalTokens ??
              (toFiniteNumber(item.promptTokens, 0) + toFiniteNumber(item.completionTokens, 0)),
            0
          )
        )
      );
      const estimatedCostUsd = Math.max(
        0,
        toFiniteNumber(
          item.estimatedCostUsd ?? item.totalEstimatedCostUsd ?? item.costUsd ?? item.estimatedCost,
          0
        )
      );
      const accelInstant = Math.max(0, Math.round(toFiniteNumber(item.accelInstant ?? item.instant, 0)));
      const accelAx = Math.max(0, Math.round(toFiniteNumber(item.accelAx ?? item.axDirect ?? item.ax, 0)));
      const accelVision = Math.max(0, Math.round(toFiniteNumber(item.accelVision ?? item.vision, 0)));

      return {
        provider,
        taskCount,
        completedCount,
        successRate,
        avgDurationMs,
        totalTokens,
        estimatedCostUsd,
        accelInstant,
        accelAx,
        accelVision
      };
    });

  const rawSummary = (obj.summary && typeof obj.summary === "object" ? obj.summary : obj) as Record<
    string,
    unknown
  >;

  const totalTasks =
    rawSummary.totalTasks !== undefined
      ? Math.max(0, Math.round(toFiniteNumber(rawSummary.totalTasks, 0)))
      : models.reduce((acc, m) => acc + m.taskCount, 0);
  const completedTasks =
    rawSummary.completedTasks !== undefined
      ? Math.max(0, Math.round(toFiniteNumber(rawSummary.completedTasks, 0)))
      : models.reduce((acc, m) => acc + m.completedCount, 0);
  const totalTokens =
    rawSummary.totalTokens !== undefined
      ? Math.max(0, Math.round(toFiniteNumber(rawSummary.totalTokens, 0)))
      : models.reduce((acc, m) => acc + m.totalTokens, 0);
  const estimatedCostUsd =
    rawSummary.estimatedCostUsd !== undefined || rawSummary.totalEstimatedCostUsd !== undefined
      ? Math.max(0, toFiniteNumber(rawSummary.estimatedCostUsd ?? rawSummary.totalEstimatedCostUsd, 0))
      : models.reduce((acc, m) => acc + m.estimatedCostUsd, 0);

  const successRate = normalizeRate(
    rawSummary.successRate ?? rawSummary.overallSuccessRate,
    completedTasks,
    totalTasks
  );

  const channels = normalizeChannelEfficiency(obj, models);
  const recentEvaluations = normalizeRecentEvaluations(obj);

  return {
    models,
    summary: {
      totalTasks,
      completedTasks,
      successRate,
      totalTokens,
      estimatedCostUsd
    },
    channels,
    recentEvaluations
  };
}

export function aggregateTasksFallback(tasks: HistoryTaskRecord[]): BenchmarkData {
  if (!Array.isArray(tasks) || tasks.length === 0) {
    return {
      models: [],
      summary: { totalTasks: 0, completedTasks: 0, successRate: 0, totalTokens: 0, estimatedCostUsd: 0 },
      channels: emptyChannelSummary(),
      recentEvaluations: []
    };
  }

  const byProvider = new Map<
    string,
    {
      taskCount: number;
      completedCount: number;
      durationSum: number;
      durationCount: number;
      accelInstant: number;
      accelAx: number;
      accelVision: number;
    }
  >();

  for (const task of tasks) {
    const key = task.provider || "unknown";
    const entry = byProvider.get(key) ?? {
      taskCount: 0,
      completedCount: 0,
      durationSum: 0,
      durationCount: 0,
      accelInstant: 0,
      accelAx: 0,
      accelVision: 0
    };
    entry.taskCount += 1;
    if (task.status === "completed") entry.completedCount += 1;
    if (typeof task.durationMs === "number" && Number.isFinite(task.durationMs)) {
      entry.durationSum += Math.max(0, task.durationMs);
      entry.durationCount += 1;
    }
    entry.accelInstant += task.accelInstant ?? 0;
    entry.accelAx += task.accelAx ?? 0;
    entry.accelVision += task.accelVision ?? 0;
    byProvider.set(key, entry);
  }

  const models: ModelBenchmarkStat[] = Array.from(byProvider.entries()).map(([provider, entry]) => ({
    provider,
    taskCount: entry.taskCount,
    completedCount: entry.completedCount,
    successRate: entry.taskCount > 0 ? (entry.completedCount / entry.taskCount) * 100 : 0,
    avgDurationMs: entry.durationCount > 0 ? entry.durationSum / entry.durationCount : 0,
    totalTokens: 0,
    estimatedCostUsd: 0,
    accelInstant: entry.accelInstant,
    accelAx: entry.accelAx,
    accelVision: entry.accelVision
  }));

  const totalTasks = models.reduce((s, m) => s + m.taskCount, 0);
  const completedTasks = models.reduce((s, m) => s + m.completedCount, 0);

  const channels = emptyChannelSummary();
  for (const m of models) {
    channels.playbook.steps += m.accelInstant;
    channels.ax.steps += m.accelAx;
    channels.vision.steps += m.accelVision;
  }

  return {
    models,
    summary: {
      totalTasks,
      completedTasks,
      successRate: totalTasks > 0 ? (completedTasks / totalTasks) * 100 : 0,
      totalTokens: 0,
      estimatedCostUsd: 0
    },
    channels,
    recentEvaluations: []
  };
}

export function formatDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "—";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const mins = Math.floor(sec / 60);
  const rem = Math.round(sec % 60);
  return `${mins}m ${rem}s`;
}

export function formatTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "—";
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k`;
  return String(Math.round(tokens));
}

export function formatUsd(cost: number): string {
  if (!Number.isFinite(cost) || cost <= 0) return "$0.00";
  if (cost < 0.01) return `$${cost.toFixed(4)}`;
  return `$${cost.toFixed(2)}`;
}

export function computeAccelPercentages(stat: {
  accelInstant: number;
  accelAx: number;
  accelVision: number;
}): { instantPct: number; axPct: number; visionPct: number; total: number } {
  const total = stat.accelInstant + stat.accelAx + stat.accelVision;
  if (total <= 0) return { instantPct: 0, axPct: 0, visionPct: 0, total: 0 };
  const instantPct = Math.round((stat.accelInstant / total) * 100);
  const axPct = Math.round((stat.accelAx / total) * 100);
  const visionPct = Math.max(0, 100 - instantPct - axPct);
  return { instantPct, axPct, visionPct, total };
}

export const BenchmarkPanel: React.FC<BenchmarkPanelProps> = ({
  lang,
  refreshSignal = 0,
  initialData,
  initialPreviewMode = false
}) => {
  const t = UI_TEXT[lang];
  const [data, setData] = useState<BenchmarkData>(
    () =>
      initialData ?? {
        models: [],
        summary: { totalTasks: 0, completedTasks: 0, successRate: 0, totalTokens: 0, estimatedCostUsd: 0 }
      }
  );
  const [loading, setLoading] = useState(false);
  const [localPreview, setLocalPreview] = useState(initialPreviewMode);
  const [sortBy, setSortBy] = useState<SortKey>("tasks");

  const loadStats = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch("/api/history/stats");
      if (res.ok) {
        const json = (await res.json()) as unknown;
        setData(normalizeBenchmarkResponse(json));
        setLocalPreview(false);
        return;
      }

      if (res.status === 404) {
        setLocalPreview(true);
        // Safe Wave-1 fallback: compute non-token metrics from /api/history if available
        const histRes = await fetch("/api/history?limit=100").catch(() => null);
        if (histRes && histRes.ok) {
          const histJson = (await histRes.json().catch(() => ({}))) as {
            tasks?: HistoryTaskRecord[];
          };
          if (Array.isArray(histJson.tasks)) {
            setData(aggregateTasksFallback(histJson.tasks));
            return;
          }
        }
        setData({
          models: [],
          summary: { totalTasks: 0, completedTasks: 0, successRate: 0, totalTokens: 0, estimatedCostUsd: 0 }
        });
      }
    } catch {
      setLocalPreview(true);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!initialData) {
      void loadStats();
    }
  }, [initialData, refreshSignal, loadStats]);

  const effectiveChannels = useMemo(() => {
    if (data.channels) return data.channels;
    const ch = emptyChannelSummary();
    for (const m of data.models) {
      ch.playbook.steps += m.accelInstant;
      ch.ax.steps += m.accelAx;
      ch.vision.steps += m.accelVision;
    }
    return ch;
  }, [data.channels, data.models]);

  const channelPcts = useMemo(
    () => computeChannelEfficiencyPercentages(effectiveChannels),
    [effectiveChannels]
  );

  const recentEvaluations = data.recentEvaluations ?? [];

  const sortedModels = useMemo(() => {
    const list = [...data.models];
    list.sort((a, b) => {
      switch (sortBy) {
        case "speed":
          return (a.avgDurationMs || Number.MAX_SAFE_INTEGER) - (b.avgDurationMs || Number.MAX_SAFE_INTEGER);
        case "success":
          return b.successRate - a.successRate || b.taskCount - a.taskCount;
        case "cost":
          return a.estimatedCostUsd - b.estimatedCostUsd || b.taskCount - a.taskCount;
        case "tasks":
        default:
          return b.taskCount - a.taskCount || b.successRate - a.successRate;
      }
    });
    return list;
  }, [data.models, sortBy]);

  return (
    <section className="console-card">
      <div className="console-card-header">
        <div>
          <div className="console-card-title-row">
            <BarChart3 size={16} color="#a855f7" />
            <h2 className="console-card-title">{t.benchmarkTitle}</h2>
            {localPreview && <span className="console-pill warn">{t.benchmarkPreviewBadge}</span>}
          </div>
          <p className="console-card-subtitle">{t.benchmarkSubtitle}</p>
        </div>

        <button
          type="button"
          className="console-btn ghost"
          onClick={() => void loadStats()}
          disabled={loading}
        >
          <RefreshCw size={12} className={loading ? "spin-icon" : ""} />
          {t.benchmarkRefreshBtn}
        </button>
      </div>

      {/* Summary KPI Strip */}
      <div className="benchmark-kpi-grid">
        <div className="benchmark-kpi-card">
          <span className="console-metric-label">
            <Cpu size={11} /> {t.benchmarkTotalTasks}
          </span>
          <span className="benchmark-kpi-val">{data.summary.totalTasks}</span>
        </div>
        <div className="benchmark-kpi-card">
          <span className="console-metric-label">
            <Sparkles size={11} /> {t.benchmarkOverallSuccess}
          </span>
          <span className="benchmark-kpi-val">{Math.round(data.summary.successRate)}%</span>
        </div>
        <div className="benchmark-kpi-card">
          <span className="console-metric-label">
            <Zap size={11} /> {t.benchmarkTotalTokens}
          </span>
          <span className="benchmark-kpi-val">{formatTokens(data.summary.totalTokens)}</span>
        </div>
        <div className="benchmark-kpi-card">
          <span className="console-metric-label">
            <Coins size={11} /> {t.benchmarkEstCost}
          </span>
          <span className="benchmark-kpi-val">{formatUsd(data.summary.estimatedCostUsd)}</span>
        </div>
      </div>

      {/* Execution Channel Efficiency & Recent Evaluation Benchmark */}
      <div className="benchmark-insights-grid">
        <div className="benchmark-insight-card">
          <div className="benchmark-insight-header">
            <div className="benchmark-insight-title">
              <Layers size={14} color="#38bdf8" />
              <span>{t.benchmarkChannelSectionTitle}</span>
            </div>
            <span className="console-pill muted">
              {channelPcts.totalSteps} {t.benchmarkChannelStepsUnit}
            </span>
          </div>
          <p className="benchmark-insight-desc">{t.benchmarkChannelSectionDesc}</p>

          <div className="benchmark-accel-bar" aria-label={t.benchmarkChannelSectionTitle}>
            {channelPcts.totalSteps === 0 ? (
              <div className="benchmark-accel-seg empty" style={{ width: "100%" }} />
            ) : (
              <>
                {channelPcts.playbookPct > 0 && (
                  <div
                    className="benchmark-accel-seg instant"
                    style={{ width: `${channelPcts.playbookPct}%` }}
                  />
                )}
                {channelPcts.axPct > 0 && (
                  <div className="benchmark-accel-seg ax" style={{ width: `${channelPcts.axPct}%` }} />
                )}
                {channelPcts.browserPct > 0 && (
                  <div
                    className="benchmark-accel-seg browser"
                    style={{ width: `${channelPcts.browserPct}%` }}
                  />
                )}
                {channelPcts.visionPct > 0 && (
                  <div
                    className="benchmark-accel-seg vision"
                    style={{ width: `${channelPcts.visionPct}%` }}
                  />
                )}
              </>
            )}
          </div>

          <div className="benchmark-channel-cards">
            {(
              [
                {
                  key: "playbook",
                  cls: "instant",
                  label: t.channelPlaybookLabel,
                  pct: channelPcts.playbookPct,
                  metric: effectiveChannels.playbook
                },
                {
                  key: "ax",
                  cls: "ax",
                  label: t.channelAxLabel,
                  pct: channelPcts.axPct,
                  metric: effectiveChannels.ax
                },
                {
                  key: "browser",
                  cls: "browser",
                  label: t.channelBrowserLabel,
                  pct: channelPcts.browserPct,
                  metric: effectiveChannels.browser
                },
                {
                  key: "vision",
                  cls: "vision",
                  label: t.channelVisionLabel,
                  pct: channelPcts.visionPct,
                  metric: effectiveChannels.vision
                }
              ] as const
            ).map((ch) => (
              <div key={ch.key} className="benchmark-channel-tile">
                <span className={`legend-dot ${ch.cls}`}>{ch.label}</span>
                <div className="benchmark-channel-nums">
                  <span className="benchmark-channel-pct">{ch.pct}%</span>
                  <span className="benchmark-channel-meta">
                    {ch.metric.steps} {t.benchmarkChannelStepsUnit} · {formatDurationMs(ch.metric.avgLatencyMs)}
                  </span>
                </div>
              </div>
            ))}
          </div>
        </div>

        <div className="benchmark-insight-card">
          <div className="benchmark-insight-header">
            <div className="benchmark-insight-title">
              <Award size={14} color="#10b981" />
              <span>{t.benchmarkEvalSectionTitle}</span>
            </div>
            {recentEvaluations.length > 0 && (
              <span className="console-pill info">{recentEvaluations.length}</span>
            )}
          </div>

          {recentEvaluations.length === 0 ? (
            <div className="benchmark-eval-empty">{t.benchmarkEvalEmptyHint}</div>
          ) : (
            <div className="benchmark-eval-list">
              {recentEvaluations.map((ev) => {
                const pct = Math.round(ev.passRate);
                const cls = pct >= 80 ? "good" : pct >= 50 ? "mid" : "low";
                return (
                  <div key={ev.id} className="benchmark-eval-row">
                    <div className="benchmark-eval-main">
                      <span className="benchmark-eval-suite">{ev.suite}</span>
                      <span className="benchmark-eval-cases">
                        {ev.passedCases}/{ev.totalCases} {t.benchmarkEvalCasesUnit}
                      </span>
                    </div>
                    <div className="benchmark-eval-right">
                      <span className="benchmark-eval-time">
                        {t.benchmarkEvalAvgStepTime} {formatDurationMs(ev.avgStepMs)}
                      </span>
                      <span className={`benchmark-rate-pill ${cls}`}>
                        {t.benchmarkEvalPassRate} {pct}%
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {sortedModels.length === 0 ? (
        <div className="tasks-empty-state">
          <BarChart3 size={22} color="#475569" />
          <div style={{ fontWeight: 600, color: "#e2e8f0", fontSize: 13 }}>{t.benchmarkEmptyTitle}</div>
          <p style={{ maxWidth: 460 }}>{t.benchmarkEmptyDesc}</p>
        </div>
      ) : (
        <>
          <div className="benchmark-toolbar">
            <span className="benchmark-sort-label">{t.benchmarkSortLabel}:</span>
            <div className="benchmark-sort-pills">
              {(
                [
                  ["tasks", t.benchmarkSortTasks],
                  ["speed", t.benchmarkSortSpeed],
                  ["success", t.benchmarkSortSuccess],
                  ["cost", t.benchmarkSortCost]
                ] as const
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  className={`benchmark-sort-btn ${sortBy === key ? "active" : ""}`}
                  onClick={() => setSortBy(key)}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          <div className="benchmark-models-list">
            {sortedModels.map((item) => {
              const rateRounded = Math.round(item.successRate);
              const rateClass = rateRounded >= 80 ? "good" : rateRounded >= 50 ? "mid" : "low";
              const accel = computeAccelPercentages(item);

              return (
                <div key={item.provider} className="benchmark-model-row">
                  <div className="benchmark-model-top">
                    <div className="benchmark-model-name" title={item.provider}>
                      <Cpu size={13} color="#38bdf8" />
                      <span>{item.provider}</span>
                    </div>
                    <div className="benchmark-model-badges">
                      <span className="console-pill muted">
                        {item.taskCount} {t.benchmarkTasksCol}
                      </span>
                      <span className={`benchmark-rate-pill ${rateClass}`}>{rateRounded}%</span>
                    </div>
                  </div>

                  <div className="benchmark-model-metrics">
                    <div className="benchmark-mini-stat">
                      <Clock size={11} color="#94a3b8" />
                      <span className="benchmark-mini-label">{t.benchmarkAvgTimeCol}:</span>
                      <span className="benchmark-mini-val">{formatDurationMs(item.avgDurationMs)}</span>
                    </div>
                    <div className="benchmark-mini-stat">
                      <Coins size={11} color="#94a3b8" />
                      <span className="benchmark-mini-label">{t.benchmarkTokensCostCol}:</span>
                      <span className="benchmark-mini-val">
                        {formatTokens(item.totalTokens)} · {formatUsd(item.estimatedCostUsd)}
                      </span>
                    </div>
                  </div>

                  {/* Hybrid Acceleration Distribution Bar */}
                  <div className="benchmark-accel-block">
                    <div className="benchmark-accel-bar" aria-label={t.benchmarkAccelCol}>
                      {accel.total === 0 ? (
                        <div className="benchmark-accel-seg empty" style={{ width: "100%" }} />
                      ) : (
                        <>
                          {accel.instantPct > 0 && (
                            <div
                              className="benchmark-accel-seg instant"
                              style={{ width: `${accel.instantPct}%` }}
                              title={`${t.accelInstantBadge}: ${item.accelInstant} (${accel.instantPct}%)`}
                            />
                          )}
                          {accel.axPct > 0 && (
                            <div
                              className="benchmark-accel-seg ax"
                              style={{ width: `${accel.axPct}%` }}
                              title={`${t.accelAxBadge}: ${item.accelAx} (${accel.axPct}%)`}
                            />
                          )}
                          {accel.visionPct > 0 && (
                            <div
                              className="benchmark-accel-seg vision"
                              style={{ width: `${accel.visionPct}%` }}
                              title={`${t.accelVisionBadge}: ${item.accelVision} (${accel.visionPct}%)`}
                            />
                          )}
                        </>
                      )}
                    </div>
                    <div className="benchmark-accel-legend">
                      <span className="legend-dot instant">
                        {t.accelInstantBadge} {accel.instantPct}%
                      </span>
                      <span className="legend-dot ax">
                        {t.accelAxBadge} {accel.axPct}%
                      </span>
                      <span className="legend-dot vision">
                        {t.accelVisionBadge} {accel.visionPct}%
                      </span>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </>
      )}
    </section>
  );
};
