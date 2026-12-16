// BenchmarkPanel — Model Latency, Token Usage, Cost & Hybrid Acceleration Comparison
// Connects to GET /api/history/stats with graceful 404 degradation to /api/history summary or clean empty state.

import { BarChart3, Clock, Coins, Cpu, RefreshCw, Sparkles, Zap } from "lucide-react";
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

export interface BenchmarkData {
  models: ModelBenchmarkStat[];
  summary: BenchmarkSummary;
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

  return {
    models,
    summary: {
      totalTasks,
      completedTasks,
      successRate,
      totalTokens,
      estimatedCostUsd
    }
  };
}

export function aggregateTasksFallback(tasks: HistoryTaskRecord[]): BenchmarkData {
  if (!Array.isArray(tasks) || tasks.length === 0) {
    return {
      models: [],
      summary: { totalTasks: 0, completedTasks: 0, successRate: 0, totalTokens: 0, estimatedCostUsd: 0 }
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

  return {
    models,
    summary: {
      totalTasks,
      completedTasks,
      successRate: totalTasks > 0 ? (completedTasks / totalTasks) * 100 : 0,
      totalTokens: 0,
      estimatedCostUsd: 0
    }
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
