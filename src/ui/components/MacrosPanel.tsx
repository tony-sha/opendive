// MacrosPanel — Compact Local Macros & Replayable Workflows Manager
// Supports one-click replay, creating/deleting macros, saving completed tasks as macros,
// / slash alias, custom shortcut tag, and lightweight scheduling (interval / daily + notification).

import {
  Bell,
  BookmarkPlus,
  ChevronDown,
  ChevronRight,
  Clock,
  Keyboard,
  Play,
  Plus,
  Slash,
  Trash2,
  Zap
} from "lucide-react";
import React, { useEffect, useMemo, useState } from "react";
import type { OpenDiveMacro, OpenDiveTask } from "../../core/types";
import { UI_TEXT, type UILanguage } from "../i18n";

export type MacroScheduleKind = "interval" | "daily";

export interface MacroScheduleConfig {
  enabled: boolean;
  kind: MacroScheduleKind;
  intervalMinutes: number;
  dailyTime: string;
  notifyOnComplete: boolean;
  slashAlias: string;
  shortcutLabel: string;
}

export interface ScheduledOpenDiveMacro extends OpenDiveMacro {
  slashAlias?: string;
  hotkey?: string;
  shortcut?: string;
  shortcutLabel?: string;
  schedule?: {
    enabled?: boolean;
    kind?: MacroScheduleKind;
    mode?: MacroScheduleKind;
    intervalMinutes?: number;
    dailyTime?: string;
    notifyOnComplete?: boolean;
  };
}

export interface MacrosPanelProps {
  lang?: UILanguage;
  macros: ScheduledOpenDiveMacro[];
  tasks: OpenDiveTask[];
  onRunMacro?: (macroId: string) => Promise<void> | void;
  onCreateMacro?: (input: {
    name: string;
    triggers: string[];
    commands: string[];
    description?: string;
  }) => Promise<void> | void;
  onDeleteMacro?: (macroId: string) => Promise<void> | void;
  onSaveTaskAsMacro?: (taskId: number, name?: string) => Promise<void> | void;
  onScheduleMacro?: (macroId: string, config: MacroScheduleConfig) => Promise<void> | void;
  onRefresh?: () => Promise<void> | void;
}

const MACRO_SCHEDULE_STORAGE_KEY = "opendive.macroSchedules";

export function normalizeSlashAlias(raw: string): string {
  const cleaned = raw.trim().replace(/\s+/g, "-");
  if (!cleaned) return "";
  return cleaned.startsWith("/") ? cleaned : `/${cleaned}`;
}

export function buildMacroSchedulePayload(config: MacroScheduleConfig): MacroScheduleConfig {
  const interval = Number.isFinite(config.intervalMinutes)
    ? Math.max(1, Math.min(1440, Math.round(config.intervalMinutes)))
    : 30;
  const dailyTime = /^\d{2}:\d{2}$/.test(config.dailyTime.trim()) ? config.dailyTime.trim() : "09:00";
  return {
    enabled: Boolean(config.enabled),
    kind: config.kind === "daily" ? "daily" : "interval",
    intervalMinutes: interval,
    dailyTime,
    notifyOnComplete: Boolean(config.notifyOnComplete),
    slashAlias: normalizeSlashAlias(config.slashAlias),
    shortcutLabel: config.shortcutLabel.trim()
  };
}

export function extractMacroScheduleConfig(
  macro: ScheduledOpenDiveMacro,
  localOverrides?: Record<string, MacroScheduleConfig>
): MacroScheduleConfig {
  const override = localOverrides?.[macro.id];
  const triggerSlash = macro.triggers.find((tr) => tr.trim().startsWith("/")) ?? "";
  const baseSlash = macro.slashAlias ?? triggerSlash;
  const serverShortcut = macro.shortcutLabel ?? macro.hotkey ?? macro.shortcut;
  const baseShortcut = serverShortcut ?? "";
  const sched = macro.schedule;
  const schedKind = sched?.kind ?? sched?.mode;
  const hasServerSchedule = sched !== undefined;
  const hasServerSlash = macro.slashAlias !== undefined;
  const hasServerShortcut = serverShortcut !== undefined;

  return {
    enabled: hasServerSchedule ? Boolean(sched?.enabled) : (override?.enabled ?? false),
    kind: hasServerSchedule
      ? schedKind === "daily"
        ? "daily"
        : "interval"
      : (override?.kind ?? "interval"),
    intervalMinutes: hasServerSchedule
      ? (sched?.intervalMinutes ?? 30)
      : (override?.intervalMinutes ?? 30),
    dailyTime: hasServerSchedule ? (sched?.dailyTime ?? "09:00") : (override?.dailyTime ?? "09:00"),
    notifyOnComplete: hasServerSchedule
      ? (sched?.notifyOnComplete ?? true)
      : (override?.notifyOnComplete ?? true),
    slashAlias: hasServerSlash
      ? normalizeSlashAlias(baseSlash)
      : (override?.slashAlias ?? normalizeSlashAlias(baseSlash)),
    shortcutLabel: hasServerShortcut ? baseShortcut : (override?.shortcutLabel ?? baseShortcut)
  };
}

function readLocalScheduleOverrides(): Record<string, MacroScheduleConfig> {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(MACRO_SCHEDULE_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, MacroScheduleConfig>) : {};
  } catch {
    return {};
  }
}

function writeLocalScheduleOverrides(map: Record<string, MacroScheduleConfig>): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(MACRO_SCHEDULE_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // Ignore storage quota errors
  }
}

export const MacrosPanel: React.FC<MacrosPanelProps> = ({
  lang = "zh-CN",
  macros,
  tasks,
  onRunMacro,
  onCreateMacro,
  onDeleteMacro,
  onSaveTaskAsMacro,
  onScheduleMacro,
  onRefresh
}) => {
  const t = UI_TEXT[lang];
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const [triggersText, setTriggersText] = useState("");
  const [commandsText, setCommandsText] = useState("");
  const [description, setDescription] = useState("");
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [editingScheduleId, setEditingScheduleId] = useState<string | null>(null);
  const [scheduleDraft, setScheduleDraft] = useState<MacroScheduleConfig>({
    enabled: false,
    kind: "interval",
    intervalMinutes: 30,
    dailyTime: "09:00",
    notifyOnComplete: true,
    slashAlias: "",
    shortcutLabel: ""
  });
  const [localSchedules, setLocalSchedules] = useState<Record<string, MacroScheduleConfig>>(() =>
    readLocalScheduleOverrides()
  );
  const [fetchedMacros, setFetchedMacros] = useState<ScheduledOpenDiveMacro[] | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [noticeMsg, setNoticeMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    setLocalSchedules(readLocalScheduleOverrides());
  }, []);

  useEffect(() => {
    setFetchedMacros(null);
  }, [macros]);

  const effectiveMacros = fetchedMacros ?? macros;

  const refreshMacrosList = async () => {
    if (onRefresh) {
      await onRefresh();
      return;
    }
    try {
      const res = await fetch("/api/macros");
      if (!res.ok) return;
      const data = (await res.json()) as { macros?: ScheduledOpenDiveMacro[] };
      if (Array.isArray(data.macros)) {
        setFetchedMacros(data.macros);
      }
    } catch {
      // Ignore transient refresh failure
    }
  };

  const completedTasks = useMemo(
    () =>
      tasks
        .filter((task) => task.state === "completed" && ((task.lastCommands?.length ?? 0) > 0 || task.commandCount > 0))
        .slice(0, 5),
    [tasks]
  );

  const showTransientNotice = (msg: string) => {
    setNoticeMsg(msg);
    setTimeout(() => {
      setNoticeMsg((prev) => (prev === msg ? null : prev));
    }, 2500);
  };

  const handleRun = async (macroId: string) => {
    setErrorMsg(null);
    setBusyId(`run:${macroId}`);
    try {
      if (onRunMacro) {
        await onRunMacro(macroId);
      } else {
        const res = await fetch(`/api/macros/${encodeURIComponent(macroId)}/run`, { method: "POST" });
        if (!res.ok) {
          const data = (await res.json().catch(() => ({}))) as { error?: string };
          throw new Error(data.error ?? "Failed to run macro");
        }
      }
      await refreshMacrosList();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (macroId: string) => {
    setErrorMsg(null);
    setBusyId(`del:${macroId}`);
    try {
      if (onDeleteMacro) {
        await onDeleteMacro(macroId);
      } else {
        const res = await fetch(`/api/macros/${encodeURIComponent(macroId)}`, { method: "DELETE" });
        if (!res.ok) {
          const data = (await res.json().catch(() => ({}))) as { error?: string };
          throw new Error(data.error ?? "Failed to delete macro");
        }
      }
      await refreshMacrosList();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    const trimmedName = name.trim();
    const commands = commandsText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const triggers = triggersText
      .split(/[,，\n]/)
      .map((tr) => tr.trim())
      .filter(Boolean);

    if (!trimmedName || commands.length === 0) {
      setErrorMsg(t.macrosValidationErr);
      return;
    }

    setBusyId("create");
    try {
      const payload = {
        name: trimmedName,
        triggers: triggers.length > 0 ? triggers : [trimmedName],
        commands,
        description: description.trim() || undefined
      };
      if (onCreateMacro) {
        await onCreateMacro(payload);
      } else {
        const res = await fetch("/api/macros", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload)
        });
        if (!res.ok) {
          const data = (await res.json().catch(() => ({}))) as { error?: string };
          throw new Error(data.error ?? "Failed to save macro");
        }
      }
      setName("");
      setTriggersText("");
      setCommandsText("");
      setDescription("");
      setCreating(false);
      await refreshMacrosList();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleSaveTask = async (task: OpenDiveTask) => {
    setErrorMsg(null);
    setBusyId(`task:${task.id}`);
    try {
      if (onSaveTaskAsMacro) {
        await onSaveTaskAsMacro(task.id, task.title);
      } else {
        const res = await fetch(`/api/tasks/${task.id}/save-macro`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name: task.title })
        });
        if (!res.ok) {
          const data = (await res.json().catch(() => ({}))) as { error?: string };
          throw new Error(data.error ?? "Failed to save task as macro");
        }
      }
      await refreshMacrosList();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const openScheduleEditor = (macro: ScheduledOpenDiveMacro) => {
    if (editingScheduleId === macro.id) {
      setEditingScheduleId(null);
      return;
    }
    setScheduleDraft(extractMacroScheduleConfig(macro, localSchedules));
    setEditingScheduleId(macro.id);
  };

  const handleSaveSchedule = async (macroId: string, e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    setBusyId(`sched:${macroId}`);
    const payload = buildMacroSchedulePayload(scheduleDraft);

    try {
      if (onScheduleMacro) {
        await onScheduleMacro(macroId, payload);
        const nextMap = { ...localSchedules, [macroId]: payload };
        setLocalSchedules(nextMap);
        writeLocalScheduleOverrides(nextMap);
        setEditingScheduleId(null);
        showTransientNotice(t.macrosScheduleSaved);
        return;
      }

      const res = await fetch(`/api/macros/${encodeURIComponent(macroId)}/schedule`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
      });

      if (res.status === 404) {
        const nextMap = { ...localSchedules, [macroId]: payload };
        setLocalSchedules(nextMap);
        writeLocalScheduleOverrides(nextMap);
        setEditingScheduleId(null);
        showTransientNotice(t.macrosSchedulePreviewSaved);
        return;
      }

      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { error?: string };
        setErrorMsg(data.error ?? `HTTP ${res.status}`);
        return;
      }

      if (localSchedules[macroId]) {
        const nextMap = { ...localSchedules };
        delete nextMap[macroId];
        setLocalSchedules(nextMap);
        writeLocalScheduleOverrides(nextMap);
      }
      setEditingScheduleId(null);
      showTransientNotice(t.macrosScheduleSaved);
      await refreshMacrosList();
    } catch {
      // Graceful fallback only when network is unreachable
      const nextMap = { ...localSchedules, [macroId]: payload };
      setLocalSchedules(nextMap);
      writeLocalScheduleOverrides(nextMap);
      setEditingScheduleId(null);
      showTransientNotice(t.macrosSchedulePreviewSaved);
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      {/* Header */}
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, fontWeight: 700, color: "#e2e8f0" }}>
          <Zap size={14} color="#38bdf8" />
          <span>
            {t.macrosHeaderTitle} ({effectiveMacros.length})
          </span>
        </div>
        <button
          type="button"
          onClick={() => setCreating((v) => !v)}
          style={{
            padding: "4px 10px",
            borderRadius: 8,
            border: "1px solid rgba(56,189,248,0.4)",
            background: creating ? "rgba(56,189,248,0.22)" : "rgba(56,189,248,0.12)",
            color: "#7dd3fc",
            fontSize: 11,
            fontWeight: 600,
            cursor: "pointer",
            display: "inline-flex",
            alignItems: "center",
            gap: 4
          }}
        >
          <Plus size={11} /> {creating ? t.macrosCancelBtn : t.macrosNewBtn}
        </button>
      </div>

      {noticeMsg && <div className="macro-notice-banner">{noticeMsg}</div>}

      {errorMsg && (
        <div
          style={{
            padding: "6px 8px",
            borderRadius: 7,
            background: "rgba(244,63,94,0.16)",
            border: "1px solid rgba(244,63,94,0.4)",
            color: "#fda4af",
            fontSize: 11
          }}
        >
          {errorMsg}
        </div>
      )}

      {/* Create Macro Form */}
      {creating && (
        <form
          onSubmit={handleCreate}
          style={{
            padding: 10,
            borderRadius: 10,
            background: "rgba(255,255,255,0.04)",
            border: "1px solid rgba(56,189,248,0.3)",
            display: "flex",
            flexDirection: "column",
            gap: 6
          }}
        >
          <input
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={t.macrosNamePlaceholder}
            style={inputStyle}
          />
          <input
            type="text"
            value={triggersText}
            onChange={(e) => setTriggersText(e.target.value)}
            placeholder={t.macrosTriggersPlaceholder}
            style={inputStyle}
          />
          <textarea
            value={commandsText}
            onChange={(e) => setCommandsText(e.target.value)}
            rows={3}
            placeholder={t.macrosCommandsPlaceholder}
            style={{ ...inputStyle, fontFamily: "var(--font-mono)", resize: "vertical" }}
          />
          <input
            type="text"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder={t.macrosDescPlaceholder}
            style={inputStyle}
          />
          <button
            type="submit"
            disabled={busyId === "create"}
            style={{
              padding: "6px 10px",
              borderRadius: 7,
              border: "none",
              background: "linear-gradient(135deg, #38bdf8, #6366f1)",
              color: "#fff",
              fontSize: 11.5,
              fontWeight: 600,
              cursor: "pointer"
            }}
          >
            {busyId === "create" ? t.macrosSavingBtn : t.macrosSaveBtn}
          </button>
        </form>
      )}

      {/* Saved Macros List */}
      <div style={{ display: "flex", flexDirection: "column", gap: 7 }}>
        {effectiveMacros.length === 0 ? (
          <div
            style={{
              padding: 12,
              borderRadius: 9,
              background: "rgba(255,255,255,0.03)",
              border: "1px dashed rgba(255,255,255,0.1)",
              fontSize: 11.5,
              color: "#64748b"
            }}
          >
            {t.macrosEmptyHint}
          </div>
        ) : (
          effectiveMacros.map((macro) => {
            const expanded = expandedId === macro.id;
            const editingSched = editingScheduleId === macro.id;
            const running = busyId === `run:${macro.id}`;
            const cfg = extractMacroScheduleConfig(macro, localSchedules);

            return (
              <div
                key={macro.id}
                style={{
                  padding: "9px 10px",
                  borderRadius: 10,
                  background: "rgba(255,255,255,0.04)",
                  border: "1px solid rgba(255,255,255,0.09)",
                  display: "flex",
                  flexDirection: "column",
                  gap: 6
                }}
              >
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                  <button
                    type="button"
                    onClick={() => setExpandedId(expanded ? null : macro.id)}
                    style={{
                      background: "transparent",
                      border: "none",
                      color: "#f8fafc",
                      fontSize: 12.5,
                      fontWeight: 600,
                      cursor: "pointer",
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 4,
                      textAlign: "left",
                      minWidth: 0,
                      flex: 1
                    }}
                  >
                    {expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                    <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {macro.name}
                    </span>
                  </button>

                  <div style={{ display: "flex", alignItems: "center", gap: 4, flexShrink: 0, flexWrap: "wrap" }}>
                    <span
                      style={{
                        fontSize: 10,
                        padding: "2px 6px",
                        borderRadius: 999,
                        background: "rgba(56,189,248,0.14)",
                        color: "#7dd3fc",
                        fontFamily: "var(--font-mono)"
                      }}
                    >
                      {macro.commands.length} {t.macrosStepUnit} · {macro.runCount}×
                    </span>
                    <button
                      type="button"
                      className={`macro-meta-edit-btn ${editingSched ? "active" : ""}`}
                      onClick={() => openScheduleEditor(macro)}
                      title={t.macrosScheduleBtn}
                    >
                      <Clock size={10} />
                      <span>{t.macrosScheduleBtn}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleRun(macro.id)}
                      disabled={running}
                      title={t.macrosRunTitle}
                      style={{
                        padding: "4px 8px",
                        borderRadius: 6,
                        border: "none",
                        background: "rgba(16,185,129,0.22)",
                        color: "#6ee7b7",
                        fontSize: 10.5,
                        fontWeight: 600,
                        cursor: "pointer",
                        display: "inline-flex",
                        alignItems: "center",
                        gap: 3
                      }}
                    >
                      <Play size={10} /> {running ? "..." : t.macrosRunBtn}
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleDelete(macro.id)}
                      disabled={busyId === `del:${macro.id}`}
                      title={t.macrosDeleteTitle}
                      style={{
                        padding: "4px 6px",
                        borderRadius: 6,
                        border: "1px solid rgba(255,255,255,0.1)",
                        background: "rgba(244,63,94,0.12)",
                        color: "#fda4af",
                        cursor: "pointer",
                        display: "inline-flex",
                        alignItems: "center"
                      }}
                    >
                      <Trash2 size={10} />
                    </button>
                  </div>
                </div>

                {/* Metadata Badges: / Slash Alias, Shortcut Tag, Schedule Status & Trigger tags */}
                <div style={{ display: "flex", flexWrap: "wrap", gap: 4, alignItems: "center" }}>
                  {cfg.slashAlias && (
                    <span className="macro-badge slash">
                      <Slash size={9} />
                      {cfg.slashAlias.replace(/^\//, "")}
                    </span>
                  )}
                  {cfg.shortcutLabel && (
                    <span className="macro-badge shortcut">
                      <Keyboard size={9} />
                      {cfg.shortcutLabel}
                    </span>
                  )}
                  {cfg.enabled && (
                    <span className="macro-badge schedule">
                      <Clock size={9} />
                      {cfg.kind === "daily"
                        ? `${t.macrosScheduleDaily.split(" ")[0]} ${cfg.dailyTime}`
                        : `${cfg.intervalMinutes} ${t.macrosIntervalMinutesUnit}`}
                      {cfg.notifyOnComplete && <Bell size={9} />}
                    </span>
                  )}
                  {macro.triggers.map((tr) => (
                    <span
                      key={tr}
                      style={{
                        fontSize: 10,
                        padding: "1px 6px",
                        borderRadius: 5,
                        background: "rgba(255,255,255,0.06)",
                        color: "#94a3b8"
                      }}
                    >
                      「{tr}」
                    </span>
                  ))}
                </div>

                {/* Inline Alias, Shortcut & Schedule Editor */}
                {editingSched && (
                  <form className="macro-schedule-editor" onSubmit={(e) => void handleSaveSchedule(macro.id, e)}>
                    <div className="macro-schedule-fields-grid">
                      <label className="macro-schedule-field">
                        <span>{t.macrosSlashAliasLabel}</span>
                        <input
                          type="text"
                          value={scheduleDraft.slashAlias}
                          onChange={(e) =>
                            setScheduleDraft((prev) => ({ ...prev, slashAlias: e.target.value }))
                          }
                          placeholder={t.macrosSlashAliasPlaceholder}
                          style={inputStyle}
                        />
                      </label>
                      <label className="macro-schedule-field">
                        <span>{t.macrosShortcutLabel}</span>
                        <input
                          type="text"
                          value={scheduleDraft.shortcutLabel}
                          onChange={(e) =>
                            setScheduleDraft((prev) => ({ ...prev, shortcutLabel: e.target.value }))
                          }
                          placeholder={t.macrosShortcutPlaceholder}
                          style={inputStyle}
                        />
                      </label>
                    </div>
                    <div className="macro-shortcut-hint">{t.macrosShortcutHint}</div>

                    <div className="macro-schedule-controls-row">
                      <label className="macro-checkbox-label">
                        <input
                          type="checkbox"
                          checked={scheduleDraft.enabled}
                          onChange={(e) =>
                            setScheduleDraft((prev) => ({ ...prev, enabled: e.target.checked }))
                          }
                        />
                        <span>{t.macrosScheduleToggle}</span>
                      </label>

                      <label className="macro-checkbox-label">
                        <input
                          type="checkbox"
                          checked={scheduleDraft.notifyOnComplete}
                          onChange={(e) =>
                            setScheduleDraft((prev) => ({ ...prev, notifyOnComplete: e.target.checked }))
                          }
                        />
                        <Bell size={11} />
                        <span>{t.macrosNotifyOnComplete}</span>
                      </label>
                    </div>

                    {scheduleDraft.enabled && (
                      <div className="macro-schedule-timing-row">
                        <div className="lang-seg">
                          <button
                            type="button"
                            className={scheduleDraft.kind === "interval" ? "active" : ""}
                            onClick={() => setScheduleDraft((prev) => ({ ...prev, kind: "interval" }))}
                          >
                            {t.macrosScheduleInterval}
                          </button>
                          <button
                            type="button"
                            className={scheduleDraft.kind === "daily" ? "active" : ""}
                            onClick={() => setScheduleDraft((prev) => ({ ...prev, kind: "daily" }))}
                          >
                            {t.macrosScheduleDaily}
                          </button>
                        </div>

                        {scheduleDraft.kind === "interval" ? (
                          <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                            <input
                              type="number"
                              min={1}
                              max={1440}
                              value={scheduleDraft.intervalMinutes}
                              onChange={(e) =>
                                setScheduleDraft((prev) => ({
                                  ...prev,
                                  intervalMinutes: Math.max(1, Number(e.target.value) || 1)
                                }))
                              }
                              style={{ ...inputStyle, width: 76 }}
                            />
                            <span style={{ fontSize: 11, color: "#94a3b8" }}>
                              {t.macrosIntervalMinutesUnit}
                            </span>
                          </div>
                        ) : (
                          <input
                            type="time"
                            value={scheduleDraft.dailyTime}
                            onChange={(e) =>
                              setScheduleDraft((prev) => ({ ...prev, dailyTime: e.target.value }))
                            }
                            style={{ ...inputStyle, width: 120 }}
                          />
                        )}
                      </div>
                    )}

                    <div style={{ display: "flex", justifyContent: "flex-end", gap: 6 }}>
                      <button
                        type="button"
                        className="console-btn ghost"
                        onClick={() => setEditingScheduleId(null)}
                        style={{ padding: "4px 10px", fontSize: 11 }}
                      >
                        {t.macrosCancelBtn}
                      </button>
                      <button
                        type="submit"
                        className="console-btn primary"
                        disabled={busyId === `sched:${macro.id}`}
                        style={{ padding: "4px 12px", fontSize: 11 }}
                      >
                        {busyId === `sched:${macro.id}` ? t.macrosSavingBtn : t.macrosSaveScheduleBtn}
                      </button>
                    </div>
                  </form>
                )}

                {expanded && (
                  <div
                    style={{
                      padding: 7,
                      borderRadius: 7,
                      background: "rgba(2,6,23,0.7)",
                      fontFamily: "var(--font-mono)",
                      fontSize: 10.5,
                      color: "#cbd5e1",
                      whiteSpace: "pre-wrap",
                      wordBreak: "break-word"
                    }}
                  >
                    {macro.description && (
                      <div style={{ color: "#94a3b8", marginBottom: 4, fontFamily: "var(--font-sans)" }}>
                        {macro.description}
                      </div>
                    )}
                    {macro.commands.join("\n")}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>

      {/* Recent Completed Tasks -> Save as Macro */}
      {completedTasks.length > 0 && (
        <div style={{ display: "flex", flexDirection: "column", gap: 5, marginTop: 4 }}>
          <div style={{ fontSize: 10.5, fontWeight: 700, color: "#94a3b8" }}>{t.macrosRecentTasksTitle}</div>
          {completedTasks.map((task) => {
            const cmdLen = task.lastCommands?.length ?? task.commandCount;
            return (
              <div
                key={task.id}
                style={{
                  padding: "6px 8px",
                  borderRadius: 7,
                  background: "rgba(255,255,255,0.03)",
                  border: "1px solid rgba(255,255,255,0.06)",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 6
                }}
              >
                <span
                  style={{
                    fontSize: 11,
                    color: "#cbd5e1",
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                    flex: 1
                  }}
                >
                  #{task.id} {task.title} ({cmdLen})
                </span>
                <button
                  type="button"
                  onClick={() => void handleSaveTask(task)}
                  disabled={busyId === `task:${task.id}`}
                  style={{
                    padding: "3px 7px",
                    borderRadius: 6,
                    border: "1px solid rgba(56,189,248,0.35)",
                    background: "rgba(56,189,248,0.14)",
                    color: "#7dd3fc",
                    fontSize: 10.5,
                    fontWeight: 600,
                    cursor: "pointer",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 4,
                    flexShrink: 0
                  }}
                >
                  <BookmarkPlus size={10} /> {busyId === `task:${task.id}` ? "..." : t.macrosSaveAsMacroBtn}
                </button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};

const inputStyle: React.CSSProperties = {
  width: "100%",
  padding: "6px 8px",
  borderRadius: 7,
  background: "rgba(2,6,23,0.75)",
  border: "1px solid rgba(255,255,255,0.14)",
  color: "#f8fafc",
  fontSize: 11.5
};
