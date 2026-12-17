// MacrosPanel — Compact Local Macros & Replayable Workflows Manager
// Supports one-click replay, creating/deleting macros, saving completed tasks as macros,
// / slash alias, custom shortcut tag, and lightweight scheduling (interval / daily + notification).

import {
  Bell,
  BookmarkPlus,
  Braces,
  ChevronDown,
  ChevronRight,
  Circle,
  Clock,
  Keyboard,
  Play,
  Plus,
  Slash,
  Square,
  Trash2,
  Zap
} from "lucide-react";
import React, { useCallback, useEffect, useMemo, useState } from "react";
import type { OpenDiveMacro, OpenDiveTask } from "../../core/types";
import { UI_TEXT, type UILanguage } from "../i18n";

export type MacroScheduleKind = "interval" | "daily";

export interface MacroParamSpec {
  name: string;
  label: string;
  defaultValue: string;
}

export type RawMacroParamInput =
  | string
  | {
      name?: string;
      key?: string;
      label?: string;
      defaultValue?: string;
      default?: string;
    };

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
  params?: RawMacroParamInput[] | Record<string, string | { label?: string; default?: string; defaultValue?: string }>;
  schedule?: {
    enabled?: boolean;
    kind?: MacroScheduleKind;
    mode?: MacroScheduleKind;
    intervalMinutes?: number;
    dailyTime?: string;
    notifyOnComplete?: boolean;
  };
}

export interface RecorderStatusState {
  recording: boolean;
  stepCount: number;
}

export interface MacrosPanelProps {
  lang?: UILanguage;
  macros: ScheduledOpenDiveMacro[];
  tasks: OpenDiveTask[];
  onRunMacro?: (macroId: string, params?: Record<string, string>) => Promise<void> | void;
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
  recorderState?: RecorderStatusState | null;
  initialRecorderState?: RecorderStatusState;
  initialParamRunnerId?: string | null;
}

export function extractMacroParams(macro: ScheduledOpenDiveMacro): MacroParamSpec[] {
  const byName = new Map<string, MacroParamSpec>();

  if (Array.isArray(macro.params)) {
    for (const item of macro.params) {
      if (typeof item === "string") {
        const clean = item.trim();
        if (clean && !byName.has(clean)) {
          byName.set(clean, { name: clean, label: clean, defaultValue: "" });
        }
      } else if (item && typeof item === "object") {
        const name = String(item.name ?? item.key ?? "").trim();
        if (!name) continue;
        const label = String(item.label ?? name).trim() || name;
        const defaultValue = String(item.defaultValue ?? item.default ?? "");
        byName.set(name, { name, label, defaultValue });
      }
    }
  } else if (macro.params && typeof macro.params === "object") {
    for (const [rawKey, rawVal] of Object.entries(macro.params)) {
      const name = rawKey.trim();
      if (!name) continue;
      if (typeof rawVal === "string") {
        byName.set(name, { name, label: name, defaultValue: rawVal });
      } else if (rawVal && typeof rawVal === "object") {
        byName.set(name, {
          name,
          label: String(rawVal.label ?? name).trim() || name,
          defaultValue: String(rawVal.defaultValue ?? rawVal.default ?? "")
        });
      }
    }
  }

  // Also scan {{var}} or {{var=default}} or {{var:default}} tokens in commands
  const pattern = /\{\{\s*([a-zA-Z0-9_.-]+)(?:\s*[=:]\s*([^}]+))?\s*\}\}/g;
  for (const cmd of macro.commands) {
    let match: RegExpExecArray | null;
    pattern.lastIndex = 0;
    while ((match = pattern.exec(cmd)) !== null) {
      const name = match[1].trim();
      const inlineDefault = (match[2] ?? "").trim();
      const existing = byName.get(name);
      if (!existing) {
        byName.set(name, { name, label: name, defaultValue: inlineDefault });
      } else if (!existing.defaultValue && inlineDefault) {
        byName.set(name, { ...existing, defaultValue: inlineDefault });
      }
    }
  }

  return Array.from(byName.values());
}

export function applyMacroParamValues(commands: string[], values: Record<string, string>): string[] {
  const pattern = /\{\{\s*([a-zA-Z0-9_.-]+)(?:\s*[=:]\s*([^}]+))?\s*\}\}/g;
  return commands.map((cmd) =>
    cmd.replace(pattern, (full, rawName: string, rawDefault?: string) => {
      const key = rawName.trim();
      if (Object.prototype.hasOwnProperty.call(values, key)) {
        const val = values[key];
        if (val !== undefined && val !== "") return val;
      }
      if (rawDefault !== undefined && rawDefault.trim() !== "") {
        return rawDefault.trim();
      }
      return full;
    })
  );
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
  onRefresh,
  recorderState,
  initialRecorderState,
  initialParamRunnerId = null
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

  // Demo Recorder state
  const [recording, setRecording] = useState<boolean>(initialRecorderState?.recording ?? false);
  const [recordedSteps, setRecordedSteps] = useState<number>(initialRecorderState?.stepCount ?? 0);
  const [recordName, setRecordName] = useState("");
  const [recorderBusy, setRecorderBusy] = useState(false);
  const [localRecorderPreview, setLocalRecorderPreview] = useState(false);

  // Parameterized macro inline input state
  const [paramRunnerId, setParamRunnerId] = useState<string | null>(initialParamRunnerId);
  const [paramValues, setParamValues] = useState<Record<string, string>>(() => {
    if (!initialParamRunnerId) return {};
    const target = macros.find((m) => m.id === initialParamRunnerId);
    if (!target) return {};
    const init: Record<string, string> = {};
    for (const spec of extractMacroParams(target)) {
      init[spec.name] = spec.defaultValue;
    }
    return init;
  });

  useEffect(() => {
    setLocalSchedules(readLocalScheduleOverrides());
  }, []);

  useEffect(() => {
    setFetchedMacros(null);
  }, [macros]);

  const effectiveMacros = fetchedMacros ?? macros;

  const syncRecorderStatus = useCallback(async () => {
    try {
      const res = await fetch("/api/recorder/status").catch(() => null);
      if (!res || !res.ok) return;
      const data = (await res.json().catch(() => ({}))) as {
        recording?: boolean;
        active?: boolean;
        stepCount?: number;
        steps?: unknown[];
      };
      const isRec = Boolean(data.recording ?? data.active);
      const count =
        typeof data.stepCount === "number"
          ? data.stepCount
          : Array.isArray(data.steps)
            ? data.steps.length
            : 0;
      setRecording(isRec);
      setRecordedSteps(count);
      setLocalRecorderPreview(false);
    } catch {
      // Silent fallback when recorder endpoint is unavailable
    }
  }, []);

  useEffect(() => {
    if (recorderState && initialRecorderState === undefined) {
      setRecording(recorderState.recording);
      setRecordedSteps(recorderState.stepCount);
      setLocalRecorderPreview(false);
    }
  }, [recorderState, initialRecorderState]);

  useEffect(() => {
    if (initialRecorderState === undefined) {
      void syncRecorderStatus();
    }
  }, [initialRecorderState, syncRecorderStatus]);

  useEffect(() => {
    if (!recording || localRecorderPreview || initialRecorderState !== undefined) return;
    const timer = setInterval(() => {
      void syncRecorderStatus();
    }, 1000);
    return () => clearInterval(timer);
  }, [recording, localRecorderPreview, initialRecorderState, syncRecorderStatus]);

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

  const showTransientNotice = (msg: string, durationMs = 5000) => {
    setNoticeMsg(msg);
    setTimeout(() => {
      setNoticeMsg((prev) => (prev === msg ? null : prev));
    }, durationMs);
  };

  const handleStartRecording = async () => {
    setErrorMsg(null);
    setRecorderBusy(true);
    try {
      const res = await fetch("/api/recorder/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({})
      }).catch(() => null);

      if (!res || res.status === 404) {
        setLocalRecorderPreview(true);
        setRecording(true);
        setRecordedSteps(0);
        showTransientNotice(t.macrosRecordStartedNotice);
        return;
      }

      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { error?: string };
        setErrorMsg(data.error ?? `HTTP ${res.status}`);
        return;
      }

      setLocalRecorderPreview(false);
      setRecording(true);
      setRecordedSteps(0);
      showTransientNotice(t.macrosRecordStartedNotice);
    } finally {
      setRecorderBusy(false);
    }
  };

  const handleStopRecording = async () => {
    setErrorMsg(null);
    setRecorderBusy(true);
    const trimmedName = recordName.trim();
    try {
      if (localRecorderPreview) {
        const previewMacro: ScheduledOpenDiveMacro = {
          id: `rec-${Date.now()}`,
          name: trimmedName || (lang === "en-US" ? "Recorded Demo" : "演示录制宏"),
          triggers: [trimmedName || (lang === "en-US" ? "recorded demo" : "演示录制宏")],
          commands: ["open_app Finder", "sleep 250"],
          createdAt: Date.now(),
          updatedAt: Date.now(),
          runCount: 0
        };
        setFetchedMacros([previewMacro, ...effectiveMacros]);
        setRecording(false);
        setRecordedSteps(0);
        setRecordName("");
        setLocalRecorderPreview(false);
        showTransientNotice(t.macrosRecordPreviewNotice);
        return;
      }

      const res = await fetch("/api/recorder/stop", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          save: true,
          language: lang,
          ...(trimmedName ? { name: trimmedName } : {})
        })
      }).catch(() => null);

      if (!res || res.status === 404) {
        setRecording(false);
        setRecordedSteps(0);
        setRecordName("");
        showTransientNotice(t.macrosRecordPreviewNotice);
        return;
      }

      const stopData = (await res.json().catch(() => ({}))) as {
        empty?: boolean;
        saved?: unknown;
        error?: string;
        message?: string;
        name?: string;
        draft?: { name?: string; stepCount?: number };
        macro?: ScheduledOpenDiveMacro;
      };

      setRecording(false);
      setRecordedSteps(0);

      if (!res.ok) {
        setErrorMsg(stopData.error ?? stopData.message ?? `HTTP ${res.status}`);
        return;
      }

      if (stopData.empty || stopData.saved === false) {
        setErrorMsg(stopData.error ?? stopData.message ?? t.macrosRecordEmptyNotice);
        return;
      }

      setRecordName("");
      const savedMacro =
        stopData.macro && typeof stopData.macro === "object" ? stopData.macro : undefined;
      if (savedMacro && !onRefresh) {
        setFetchedMacros((prev) => {
          const base = prev ?? macros;
          return [savedMacro, ...base.filter((m) => m.id !== savedMacro.id)];
        });
      }
      const savedName = (savedMacro?.name ?? stopData.name ?? stopData.draft?.name ?? trimmedName).trim();
      const stepCount =
        stopData.draft?.stepCount ?? savedMacro?.commands?.length ?? 0;
      const savedNotice =
        savedName && stepCount > 0
          ? lang === "en-US"
            ? `Saved "${savedName}" (${stepCount} steps)`
            : `已保存「${savedName}」（共 ${stepCount} 步）`
          : savedName
            ? lang === "en-US"
              ? `Saved "${savedName}"`
              : `已保存「${savedName}」`
            : t.macrosRecordSavedNotice;
      showTransientNotice(savedNotice, 5000);
      await refreshMacrosList();
    } finally {
      setRecorderBusy(false);
    }
  };

  const handleRun = async (macro: ScheduledOpenDiveMacro, overrideParams?: Record<string, string>) => {
    const specs = extractMacroParams(macro);
    if (specs.length > 0 && !overrideParams) {
      if (paramRunnerId === macro.id) {
        setParamRunnerId(null);
        return;
      }
      const defaults: Record<string, string> = {};
      for (const spec of specs) {
        defaults[spec.name] = spec.defaultValue;
      }
      setParamValues(defaults);
      setParamRunnerId(macro.id);
      return;
    }

    setErrorMsg(null);
    setBusyId(`run:${macro.id}`);
    try {
      if (onRunMacro) {
        await onRunMacro(macro.id, overrideParams);
      } else {
        const res = await fetch(`/api/macros/${encodeURIComponent(macro.id)}/run`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(
            overrideParams ? { params: overrideParams, variables: overrideParams } : {}
          )
        });
        if (!res.ok) {
          const data = (await res.json().catch(() => ({}))) as { error?: string };
          throw new Error(data.error ?? "Failed to run macro");
        }
      }
      setParamRunnerId(null);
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
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, fontWeight: 700, color: "var(--od-text)" }}>
          <Zap size={14} color="var(--od-accent)" />
          <span>
            {t.macrosHeaderTitle} ({effectiveMacros.length})
          </span>
          {recording && (
            <span className="macro-recording-pill" role="status">
              <span className="macro-record-dot" aria-hidden="true" />
              <span>{t.macrosRecordingLabel}</span>
              <span>· {recordedSteps} {t.macrosRecordedStepsUnit}</span>
            </span>
          )}
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
          {recording ? (
            <button
              type="button"
              className="macro-record-btn active"
              onClick={() => void handleStopRecording()}
              disabled={recorderBusy}
            >
              <Square size={10} fill="currentColor" />
              <span>{t.macrosRecordStopBtn}</span>
            </button>
          ) : (
            <button
              type="button"
              className="macro-record-btn"
              onClick={() => void handleStartRecording()}
              disabled={recorderBusy}
            >
              <Circle size={10} fill="#fb7185" color="#fb7185" />
              <span>{t.macrosRecordStartBtn}</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => setCreating((v) => !v)}
            style={{
              padding: "4px 10px",
              borderRadius: 8,
              border: "1px solid var(--od-accent-border)",
              background: creating ? "var(--od-accent-bg)" : "var(--od-surface-subtle)",
              color: "var(--od-accent-text)",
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
      </div>

      {recording && (
        <div className="macro-recording-bar">
          <span className="macro-record-dot" aria-hidden="true" />
          <span className="macro-recording-count">
            {t.macrosRecordingLabel} · {recordedSteps} {t.macrosRecordedStepsUnit}
          </span>
          <input
            type="text"
            value={recordName}
            onChange={(e) => setRecordName(e.target.value)}
            placeholder={t.macrosRecordNamePlaceholder}
            style={{ ...inputStyle, flex: 1, minWidth: 160 }}
          />
          <button
            type="button"
            className="macro-record-btn active"
            onClick={() => void handleStopRecording()}
            disabled={recorderBusy}
          >
            <Square size={10} fill="currentColor" />
            <span>{t.macrosRecordStopBtn}</span>
          </button>
        </div>
      )}

      {noticeMsg && <div className="macro-notice-banner">{noticeMsg}</div>}

      {errorMsg && (
        <div
          role="alert"
          style={{
            padding: "8px 10px",
            borderRadius: 8,
            background: "var(--od-danger-bg)",
            border: "1px solid var(--od-danger-border)",
            color: "var(--od-danger-text)",
            fontSize: 11.5,
            fontWeight: 500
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
            background: "var(--od-surface-subtle)",
            border: "1px solid var(--od-accent-border)",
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
              background: "var(--od-surface-subtle)",
              border: "1px dashed var(--od-border-strong)",
              fontSize: 11.5,
              color: "var(--od-text-muted)"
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
            const macroParams = extractMacroParams(macro);
            const paramRunnerOpen = paramRunnerId === macro.id && macroParams.length > 0;

            return (
              <div
                key={macro.id}
                style={{
                  padding: "9px 10px",
                  borderRadius: 10,
                  background: "var(--od-surface-subtle)",
                  border: "1px solid var(--od-border)",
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
                      color: "var(--od-text)",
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
                      onClick={() => void handleRun(macro)}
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
                        border: "1px solid var(--od-danger-border)",
                        background: "var(--od-danger-bg)",
                        color: "var(--od-danger-text)",
                        cursor: "pointer",
                        display: "inline-flex",
                        alignItems: "center"
                      }}
                    >
                      <Trash2 size={10} />
                    </button>
                  </div>
                </div>

                {/* Metadata Badges: / Slash Alias, Shortcut Tag, Schedule Status, Params & Trigger tags */}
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
                  {macroParams.map((p) => (
                    <span key={p.name} className="macro-badge param">
                      <Braces size={9} />
                      {`{{${p.name}}}`}
                    </span>
                  ))}
                  {macro.triggers.map((tr) => (
                    <span
                      key={tr}
                      style={{
                        fontSize: 10,
                        padding: "1px 6px",
                        borderRadius: 5,
                        background: "var(--od-surface-subtle)",
                        color: "var(--od-text-muted)"
                      }}
                    >
                      「{tr}」
                    </span>
                  ))}
                </div>

                {/* Compact Inline Parameter Input Runner */}
                {paramRunnerOpen && (
                  <form
                    className="macro-param-runner"
                    onSubmit={(e) => {
                      e.preventDefault();
                      void handleRun(macro, paramValues);
                    }}
                  >
                    <div className="macro-param-runner-title">
                      <Braces size={12} color="#7dd3fc" />
                      <span>{t.macrosParamsPromptTitle}</span>
                    </div>
                    <div className="macro-param-fields-grid">
                      {macroParams.map((spec) => (
                        <label key={spec.name} className="macro-schedule-field">
                          <span>
                            {spec.label}
                            {spec.defaultValue ? ` (${t.macrosParamDefaultHint}: ${spec.defaultValue})` : ""}
                          </span>
                          <input
                            type="text"
                            value={paramValues[spec.name] ?? spec.defaultValue}
                            onChange={(e) =>
                              setParamValues((prev) => ({ ...prev, [spec.name]: e.target.value }))
                            }
                            placeholder={spec.defaultValue || t.macrosParamInputPlaceholder}
                            style={inputStyle}
                          />
                        </label>
                      ))}
                    </div>
                    <div style={{ display: "flex", justifyContent: "flex-end", gap: 6 }}>
                      <button
                        type="button"
                        className="console-btn ghost"
                        onClick={() => setParamRunnerId(null)}
                        style={{ padding: "4px 10px", fontSize: 11 }}
                      >
                        {t.macrosCancelBtn}
                      </button>
                      <button
                        type="submit"
                        className="console-btn primary"
                        disabled={running}
                        style={{ padding: "4px 12px", fontSize: 11 }}
                      >
                        <Play size={10} />
                        {running ? "..." : t.macrosParamsRunBtn}
                      </button>
                    </div>
                  </form>
                )}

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
                            <span style={{ fontSize: 11, color: "var(--od-text-muted)" }}>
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
                      background: "var(--od-surface-input)",
                      fontFamily: "var(--font-mono)",
                      fontSize: 10.5,
                      color: "var(--od-text-subtle)",
                      whiteSpace: "pre-wrap",
                      wordBreak: "break-word"
                    }}
                  >
                    {macro.description && (
                      <div style={{ color: "var(--od-text-muted)", marginBottom: 4, fontFamily: "var(--font-sans)" }}>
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
          <div style={{ fontSize: 10.5, fontWeight: 700, color: "var(--od-text-muted)" }}>{t.macrosRecentTasksTitle}</div>
          {completedTasks.map((task) => {
            const cmdLen = task.lastCommands?.length ?? task.commandCount;
            return (
              <div
                key={task.id}
                style={{
                  padding: "6px 8px",
                  borderRadius: 7,
                  background: "var(--od-surface-subtle)",
                  border: "1px solid var(--od-border)",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 6
                }}
              >
                <span
                  style={{
                    fontSize: 11,
                    color: "var(--od-text-subtle)",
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
                    border: "1px solid var(--od-accent-border)",
                    background: "var(--od-accent-bg)",
                    color: "var(--od-accent-text)",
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
  background: "var(--od-surface-input)",
  border: "1px solid var(--od-border-strong)",
  color: "var(--od-text)",
  fontSize: 11.5
};
