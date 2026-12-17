// HistoryPanel — Bilingual SQLite Task History, Incognito Toggle, Search-Query Cleanup & Step Thumbnail Timeline
// Integrates into MacControlConsole and Web Studio CommandInspector.

import {
  BookmarkPlus,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  EyeOff,
  History,
  Image as ImageIcon,
  Play,
  RefreshCw,
  Search,
  Trash2,
  X,
  Zap
} from "lucide-react";
import React, { useCallback, useEffect, useRef, useState } from "react";
import type {
  HistoryStepChannel,
  HistorySummaryStats,
  HistoryTaskRecord,
  HistoryTaskStatus,
  HistoryTaskStepRecord
} from "../../core/types";
import { UI_TEXT, type UILanguage } from "../i18n";

export interface HistoryStepWithThumbnail extends HistoryTaskStepRecord {
  thumbnailDataUrl?: string | null;
}

export interface HistoryPanelProps {
  lang: UILanguage;
  refreshSignal?: number;
  compact?: boolean;
  incognito?: boolean;
  onToggleIncognito?: (next: boolean) => void;
  onRefreshMacros?: () => Promise<void> | void;
  initialTasks?: HistoryTaskRecord[];
  initialExpandedId?: string | null;
  initialStepsByTask?: Record<string, HistoryStepWithThumbnail[]>;
  initialConfirmClearAll?: boolean;
}

export function pruneRunningStepsCache(
  cache: Record<string, HistoryStepWithThumbnail[]>,
  tasks: HistoryTaskRecord[]
): Record<string, HistoryStepWithThumbnail[]> {
  const runningIds = new Set(tasks.filter((task) => task.status === "running").map((task) => task.id));
  if (runningIds.size === 0) return cache;
  let changed = false;
  const next: Record<string, HistoryStepWithThumbnail[]> = {};
  for (const [id, steps] of Object.entries(cache)) {
    if (runningIds.has(id)) {
      changed = true;
      continue;
    }
    next[id] = steps;
  }
  return changed ? next : cache;
}

interface LightboxPreview {
  src: string;
  command: string;
  stepIndex: number;
  channel: HistoryStepChannel;
  latencyMs: number;
}

export function buildHistoryClearByQueryUrl(query: string): string {
  const trimmed = query.trim();
  if (!trimmed) return "/api/history";
  const params = new URLSearchParams({ q: trimmed });
  return `/api/history?${params.toString()}`;
}

function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return "—";
  const safe = Math.max(0, ms);
  if (safe < 1000) return `${Math.round(safe)}ms`;
  const sec = safe / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const mins = Math.floor(sec / 60);
  const rem = Math.round(sec % 60);
  return `${mins}m ${rem}s`;
}

export const HistoryPanel: React.FC<HistoryPanelProps> = ({
  lang,
  refreshSignal = 0,
  compact = false,
  incognito = false,
  onToggleIncognito,
  onRefreshMacros,
  initialTasks,
  initialExpandedId = null,
  initialStepsByTask,
  initialConfirmClearAll = false
}) => {
  const t = UI_TEXT[lang];
  const [tasks, setTasks] = useState<HistoryTaskRecord[]>(() => initialTasks ?? []);
  const [total, setTotal] = useState(() => initialTasks?.length ?? 0);
  const [stats, setStats] = useState<HistorySummaryStats>({
    totalTasks: 0,
    completedTasks: 0,
    accelInstant: 0,
    accelAx: 0,
    accelVision: 0
  });
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(false);
  const [expandedId, setExpandedId] = useState<string | null>(initialExpandedId);
  const [stepsByTask, setStepsByTask] = useState<Record<string, HistoryStepWithThumbnail[]>>(
    () => initialStepsByTask ?? {}
  );
  const [loadingStepsId, setLoadingStepsId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [savedMacroId, setSavedMacroId] = useState<string | null>(null);
  const [confirmClearQuery, setConfirmClearQuery] = useState(false);
  const [confirmClearAll, setConfirmClearAll] = useState(initialConfirmClearAll);
  const [lightbox, setLightbox] = useState<LightboxPreview | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const expandedIdRef = useRef(expandedId);
  expandedIdRef.current = expandedId;
  const tasksRef = useRef(tasks);
  tasksRef.current = tasks;

  const fetchTaskSteps = useCallback(async (taskId: string) => {
    setLoadingStepsId(taskId);
    try {
      const res = await fetch(`/api/history/${encodeURIComponent(taskId)}`);
      if (!res.ok) return;
      const data = (await res.json()) as { steps?: HistoryStepWithThumbnail[] };
      if (Array.isArray(data.steps)) {
        setStepsByTask((prev) => ({ ...prev, [taskId]: data.steps! }));
      }
    } catch {
      // Ignore transient load error
    } finally {
      setLoadingStepsId((prev) => (prev === taskId ? null : prev));
    }
  }, []);

  const loadHistory = useCallback(
    async (searchText: string) => {
      setLoading(true);
      try {
        const params = new URLSearchParams({ limit: compact ? "15" : "30", offset: "0" });
        if (searchText.trim()) params.set("q", searchText.trim());
        const res = await fetch(`/api/history?${params.toString()}`);
        if (!res.ok) return;
        const data = (await res.json()) as {
          tasks?: HistoryTaskRecord[];
          total?: number;
          stats?: HistorySummaryStats;
        };
        if (Array.isArray(data.tasks)) setTasks(data.tasks);
        if (typeof data.total === "number") setTotal(data.total);
        if (data.stats) setStats(data.stats);
      } catch {
        // Server may be starting
      } finally {
        setLoading(false);
      }
    },
    [compact]
  );

  useEffect(() => {
    if (initialTasks) return;
    const timer = setTimeout(() => {
      void loadHistory(query);
    }, query ? 150 : 0);
    return () => clearTimeout(timer);
  }, [query, refreshSignal, loadHistory, initialTasks]);

  useEffect(() => {
    if (initialTasks || refreshSignal === 0) return;
    setStepsByTask((prev) => pruneRunningStepsCache(prev, tasksRef.current));
    const openId = expandedIdRef.current;
    if (openId) {
      const openTask = tasksRef.current.find((item) => item.id === openId);
      if (!openTask || openTask.status === "running") {
        void fetchTaskSteps(openId);
      }
    }
  }, [refreshSignal, initialTasks, fetchTaskSteps]);

  useEffect(() => {
    if (!lightbox) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setLightbox(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [lightbox]);

  const toggleExpand = async (taskId: string) => {
    if (expandedId === taskId) {
      setExpandedId(null);
      return;
    }
    setExpandedId(taskId);
    const task = tasks.find((item) => item.id === taskId);
    if (stepsByTask[taskId] && task?.status !== "running") return;
    await fetchTaskSteps(taskId);
  };

  const handleReplay = async (taskId: string) => {
    setErrorMsg(null);
    setBusyId(`replay:${taskId}`);
    try {
      const res = await fetch(`/api/history/${encodeURIComponent(taskId)}/replay`, {
        method: "POST"
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(body.error ?? "Failed to replay task");
      }
      setStepsByTask((prev) => {
        if (!prev[taskId]) return prev;
        const next = { ...prev };
        delete next[taskId];
        return next;
      });
      await loadHistory(query);
      if (expandedIdRef.current === taskId) {
        await fetchTaskSteps(taskId);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleSaveMacro = async (task: HistoryTaskRecord) => {
    setErrorMsg(null);
    setBusyId(`macro:${task.id}`);
    try {
      const res = await fetch(`/api/history/${encodeURIComponent(task.id)}/save-macro`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: task.instruction })
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(body.error ?? "Failed to save macro");
      }
      setSavedMacroId(task.id);
      setTimeout(() => setSavedMacroId((prev) => (prev === task.id ? null : prev)), 2000);
      await onRefreshMacros?.();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (taskId: string) => {
    setErrorMsg(null);
    setBusyId(`del:${taskId}`);
    try {
      const res = await fetch(`/api/history/${encodeURIComponent(taskId)}`, {
        method: "DELETE"
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(body.error ?? "Failed to delete history entry");
      }
      if (expandedId === taskId) setExpandedId(null);
      await loadHistory(query);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleClearByQuery = async () => {
    const trimmed = query.trim();
    if (!trimmed) return;
    setErrorMsg(null);
    setBusyId("clear-query");
    try {
      const res = await fetch(buildHistoryClearByQueryUrl(trimmed), { method: "DELETE" });
      if (res.ok) {
        setConfirmClearQuery(false);
        setExpandedId(null);
        setStepsByTask({});
        await loadHistory(query);
      } else if (res.status !== 404) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        setErrorMsg(body.error ?? `HTTP ${res.status}`);
      } else {
        setConfirmClearQuery(false);
      }
    } catch {
      setConfirmClearQuery(false);
    } finally {
      setBusyId(null);
    }
  };

  const handleClearAll = async () => {
    setErrorMsg(null);
    setBusyId("clear");
    try {
      const res = await fetch("/api/history", { method: "DELETE" });
      if (res.ok) {
        setConfirmClearAll(false);
        setExpandedId(null);
        setStepsByTask({});
        await loadHistory(query);
      } else {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        setErrorMsg(body.error ?? `HTTP ${res.status}`);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const statusLabel = (status: HistoryTaskStatus): string => {
    switch (status) {
      case "running":
        return t.historyStatusRunning;
      case "completed":
        return t.historyStatusCompleted;
      case "failed":
        return t.historyStatusFailed;
      case "cancelled":
        return t.historyStatusCancelled;
    }
  };

  const channelLabel = (channel: HistoryStepChannel): string => {
    switch (channel) {
      case "ax_direct":
        return t.accelAxBadge;
      case "instant":
        return t.accelInstantBadge;
      case "macro":
        return t.accelMacroBadge;
      case "vision":
      default:
        return t.accelVisionBadge;
    }
  };

  const channelColor = (channel: HistoryStepChannel): { bg: string; fg: string } => {
    switch (channel) {
      case "ax_direct":
        return { bg: "var(--od-success-bg)", fg: "var(--od-success-text)" };
      case "instant":
      case "macro":
        return { bg: "var(--od-accent-bg)", fg: "var(--od-accent-text)" };
      case "vision":
      default:
        return { bg: "rgba(168, 85, 247, 0.14)", fg: "var(--od-indigo-text)" };
    }
  };

  const hasSearchQuery = query.trim().length > 0;

  return (
    <section className={compact ? "history-panel-compact" : "console-card"}>
      <div className="console-card-header">
        <div className="console-card-title-row">
          <History size={16} color="#a855f7" />
          <h2 className="console-card-title">{t.historyTitle}</h2>
          <span className="console-pill muted">{total}</span>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
          {onToggleIncognito && (
            <button
              type="button"
              className={`history-incognito-toggle ${incognito ? "active" : ""}`}
              onClick={() => onToggleIncognito(!incognito)}
              aria-pressed={incognito}
              title={incognito ? t.historyIncognitoHint : t.historyIncognitoOffHint}
            >
              <EyeOff size={11} />
              <span>{t.historyIncognitoLabel}</span>
              <span className="history-incognito-state">
                {incognito ? t.historyIncognitoOn : t.historyIncognitoOff}
              </span>
            </button>
          )}
          <button
            type="button"
            className="console-btn ghost"
            onClick={() => void loadHistory(query)}
            disabled={loading}
            title={t.historyRefresh}
            style={{ padding: "4px 8px", fontSize: 11 }}
          >
            <RefreshCw size={11} className={loading ? "spin-icon" : ""} />
            {!compact && t.historyRefresh}
          </button>
          {total > 0 && (
            <button
              type="button"
              className="console-btn ghost"
              onClick={() => {
                setConfirmClearQuery(false);
                setConfirmClearAll((v) => !v);
              }}
              disabled={busyId === "clear"}
              title={t.historyClearAll}
              style={{ padding: "4px 8px", fontSize: 11, color: "#fda4af" }}
            >
              <Trash2 size={11} />
              {!compact && t.historyClearAll}
            </button>
          )}
        </div>
      </div>

      {/* Inline Two-Step Confirmation for Clear All History */}
      {confirmClearAll && total > 0 && (
        <div className="history-confirm-query-bar" role="alertdialog" aria-label={t.historyClearAllConfirm}>
          <span className="history-confirm-query-text">
            {t.historyClearAllConfirm} ({total})
          </span>
          <div style={{ display: "flex", gap: 6, flexShrink: 0 }}>
            <button
              type="button"
              className="history-action-btn delete"
              onClick={() => void handleClearAll()}
              disabled={busyId === "clear"}
            >
              {t.historyConfirmAllBtn}
            </button>
            <button
              type="button"
              className="history-action-btn"
              onClick={() => setConfirmClearAll(false)}
            >
              {t.historyCancelBtn}
            </button>
          </div>
        </div>
      )}

      {/* Incognito Session Status Hint */}
      {incognito && (
        <div className="history-incognito-banner" role="status">
          <EyeOff size={13} color="#fcd34d" />
          <span>{t.historyIncognitoHint}</span>
        </div>
      )}

      {/* Aggregate Acceleration Stats Strip */}
      <div className="history-stats-strip">
        <span className="history-accel-pill ax">
          <Zap size={10} /> {t.accelAxBadge}: {stats.accelAx}
        </span>
        <span className="history-accel-pill instant">
          <Zap size={10} /> {t.accelInstantBadge}: {stats.accelInstant}
        </span>
        <span className="history-accel-pill vision">
          {t.accelVisionBadge}: {stats.accelVision}
        </span>
      </div>

      {/* Search Box + Query-Scoped Cleanup */}
      <div className="history-search-row">
        <div className="history-search-wrap" style={{ flex: 1 }}>
          <Search size={13} color="#64748b" />
          <input
            type="text"
            className="history-search-input"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setConfirmClearQuery(false);
            }}
            placeholder={t.historySearchPlaceholder}
          />
          {hasSearchQuery && (
            <button
              type="button"
              className="history-search-clear-x"
              onClick={() => {
                setQuery("");
                setConfirmClearQuery(false);
              }}
              aria-label={t.historyCancelBtn}
            >
              <X size={11} />
            </button>
          )}
        </div>

        {hasSearchQuery && !confirmClearQuery && (
          <button
            type="button"
            className="history-action-btn delete"
            onClick={() => {
              setConfirmClearAll(false);
              setConfirmClearQuery(true);
            }}
            disabled={busyId === "clear-query"}
            style={{ padding: "6px 10px", fontSize: 11 }}
          >
            <Trash2 size={11} />
            {t.historyClearByQuery}
          </button>
        )}
      </div>

      {/* Two-step Confirmation for Clear Matching Query */}
      {hasSearchQuery && confirmClearQuery && (
        <div className="history-confirm-query-bar" role="alertdialog">
          <span className="history-confirm-query-text">
            {t.historyClearByQueryConfirm} ({query.trim()})
          </span>
          <div style={{ display: "flex", gap: 6, flexShrink: 0 }}>
            <button
              type="button"
              className="history-action-btn delete"
              onClick={() => void handleClearByQuery()}
              disabled={busyId === "clear-query"}
            >
              {t.historyConfirmBtn}
            </button>
            <button
              type="button"
              className="history-action-btn"
              onClick={() => setConfirmClearQuery(false)}
            >
              {t.historyCancelBtn}
            </button>
          </div>
        </div>
      )}

      {errorMsg && (
        <div
          style={{
            padding: "6px 10px",
            borderRadius: 8,
            background: "var(--od-danger-bg)",
            border: "1px solid var(--od-danger-border)",
            color: "var(--od-danger-text)",
            fontSize: 11.5
          }}
        >
          {errorMsg}
        </div>
      )}

      {tasks.length === 0 ? (
        <div className="tasks-empty-state">
          <CheckCircle2 size={20} color="#475569" />
          <p>{t.historyEmpty}</p>
        </div>
      ) : (
        <div className="tasks-list">
          {tasks.map((task) => {
            const expanded = expandedId === task.id;
            const steps = stepsByTask[task.id] ?? [];
            const canSaveMacro = task.dslCommands.length > 0;
            const pillClass =
              task.status === "completed"
                ? "completed"
                : task.status === "running"
                  ? "active"
                  : task.status === "failed"
                    ? "aborted"
                    : "dismissed";

            return (
              <div key={task.id} className="task-row-card">
                <div className="task-row-top">
                  <button
                    type="button"
                    className="history-expand-btn"
                    onClick={() => void toggleExpand(task.id)}
                  >
                    {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                    <span className="history-instruction-text">{task.instruction}</span>
                  </button>
                  <span className={`task-state-pill ${pillClass}`}>{statusLabel(task.status)}</span>
                </div>

                {/* Acceleration badges + metadata */}
                <div className="history-row-badges">
                  {task.accelAx > 0 && (
                    <span className="history-accel-pill ax">
                      {t.accelAxBadge} ×{task.accelAx}
                    </span>
                  )}
                  {task.accelInstant > 0 && (
                    <span className="history-accel-pill instant">
                      {t.accelInstantBadge} ×{task.accelInstant}
                    </span>
                  )}
                  {task.accelVision > 0 && (
                    <span className="history-accel-pill vision">
                      {t.accelVisionBadge} ×{task.accelVision}
                    </span>
                  )}
                  <span className="task-row-meta" style={{ marginLeft: "auto" }}>
                    {t.historyDurationUnit} {formatDuration(task.durationMs)} ·{" "}
                    {new Date(task.startedAt).toLocaleTimeString()}
                  </span>
                </div>

                {/* One-click Actions */}
                <div className="history-row-actions">
                  <button
                    type="button"
                    className="history-action-btn replay"
                    onClick={() => void handleReplay(task.id)}
                    disabled={busyId === `replay:${task.id}`}
                  >
                    <Play size={10} />
                    {t.historyReplay}
                  </button>
                  {canSaveMacro && (
                    <button
                      type="button"
                      className="history-action-btn macro"
                      onClick={() => void handleSaveMacro(task)}
                      disabled={busyId === `macro:${task.id}`}
                    >
                      <BookmarkPlus size={10} />
                      {savedMacroId === task.id ? t.historySavedMacro : t.historySaveMacro}
                    </button>
                  )}
                  <button
                    type="button"
                    className="history-action-btn delete"
                    onClick={() => void handleDelete(task.id)}
                    disabled={busyId === `del:${task.id}`}
                    title={t.historyDelete}
                  >
                    <Trash2 size={10} />
                    {t.historyDelete}
                  </button>
                </div>

                {/* Expandable Step Timeline with Optional Thumbnails */}
                {expanded && (
                  <div className="history-steps-box">
                    {loadingStepsId === task.id ? (
                      <div className="history-steps-empty">{t.historyStepsLoading}</div>
                    ) : steps.length === 0 ? (
                      <div className="history-steps-empty">{t.historyNoSteps}</div>
                    ) : (
                      steps.map((step) => {
                        const colors = channelColor(step.channel);
                        const thumbUrl =
                          typeof step.thumbnailDataUrl === "string" && step.thumbnailDataUrl.trim().length > 0
                            ? step.thumbnailDataUrl.trim()
                            : null;
                        return (
                          <div key={step.id} className="history-step-row">
                            <span className="history-step-index">#{step.stepIndex + 1}</span>
                            <span style={{ color: step.ok ? "#6ee7b7" : "#fda4af", fontWeight: 700 }}>
                              {step.ok ? "✓" : "✗"}
                            </span>
                            <span
                              className="history-step-channel"
                              style={{ background: colors.bg, color: colors.fg }}
                            >
                              {channelLabel(step.channel)}
                            </span>
                            <span className="history-step-cmd">{step.command}</span>
                            {thumbUrl && (
                              <button
                                type="button"
                                className="history-step-thumb-btn"
                                onClick={() =>
                                  setLightbox({
                                    src: thumbUrl,
                                    command: step.command,
                                    stepIndex: step.stepIndex,
                                    channel: step.channel,
                                    latencyMs: step.latencyMs
                                  })
                                }
                                title={t.historyThumbZoomTitle}
                                aria-label={t.historyThumbZoomTitle}
                              >
                                <img
                                  src={thumbUrl}
                                  alt={`${t.historyThumbAlt} #${step.stepIndex + 1}`}
                                  className="history-step-thumb"
                                />
                              </button>
                            )}
                            <span className="history-step-latency">{step.latencyMs.toFixed(1)}ms</span>
                          </div>
                        );
                      })
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Lightweight Modal Lightbox for Step Screenshot Zoom */}
      {lightbox && (
        <div
          className="history-lightbox-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={t.historyLightboxTitle}
          onClick={() => setLightbox(null)}
        >
          <div className="history-lightbox-panel" onClick={(e) => e.stopPropagation()}>
            <div className="history-lightbox-header">
              <div className="history-lightbox-title-row">
                <ImageIcon size={15} color="#38bdf8" />
                <span>
                  {t.historyLightboxTitle} · {t.historyStepLabel} #{lightbox.stepIndex + 1}
                </span>
                <span className="console-pill muted">{channelLabel(lightbox.channel)}</span>
                <span className="console-pill info">{lightbox.latencyMs.toFixed(1)}ms</span>
              </div>
              <button
                type="button"
                className="history-lightbox-close"
                onClick={() => setLightbox(null)}
                aria-label={t.historyLightboxClose}
                title={t.historyLightboxClose}
              >
                <X size={15} />
              </button>
            </div>
            <div className="history-lightbox-cmd">{lightbox.command}</div>
            <div className="history-lightbox-img-wrap">
              <img src={lightbox.src} alt={lightbox.command} className="history-lightbox-img" />
            </div>
          </div>
        </div>
      )}
    </section>
  );
};
