// MacControlConsole — Clean macOS Control Center (replaces nested DesktopStage preview)
// Shows: Critical permission alert banner (when needed), PermissionsPanel (4-item checkup),
// Active Model & Runtime Status card, and Recent Tasks & Execution History card.

import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Clock,
  Cpu,
  ExternalLink,
  Globe,
  History,
  PanelRight,
  Settings,
  Shield,
  Volume2,
  VolumeX
} from "lucide-react";
import React, { useMemo } from "react";
import type { TelemetrySummary } from "../../core/telemetry";
import type {
  ConfirmPrompt,
  ExecutionMode,
  HistoryEntry,
  OpenDiveMacro,
  OpenDiveSettings,
  OpenDiveTask
} from "../../core/types";
import type { ProviderDescriptor } from "../../providers/index";
import type { PermissionKey, PermissionsStateResponse } from "../../server/permissions";
import { UI_TEXT, type UILanguage } from "../i18n";
import { MacrosPanel } from "./MacrosPanel";
import { PermissionsPanel } from "./PermissionsPanel";

interface MacControlConsoleProps {
  lang: UILanguage;
  onChangeLang: (lang: UILanguage) => void;
  settings: OpenDiveSettings;
  providers: ProviderDescriptor[];
  tasks: OpenDiveTask[];
  macros: OpenDiveMacro[];
  history: HistoryEntry[];
  telemetry: TelemetrySummary | null;
  pendingConfirm: ConfirmPrompt | null;
  permissions: PermissionsStateResponse | null;
  permissionsLoading: boolean;
  openingPermission: PermissionKey | null;
  onRefreshPermissions: () => void;
  onOpenPermission: (key: PermissionKey) => void;
  onRefreshMacros?: () => Promise<void> | void;
  onUpdateSettings: (patch: Partial<OpenDiveSettings>) => void;
  onOpenSettings: () => void;
  onApproveConfirm: () => void;
  onCancelConfirm: () => void;
}

function formatDuration(ms: number): string {
  const safe = Math.max(0, ms);
  if (safe < 1000) return `${Math.round(safe)}ms`;
  const sec = safe / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const mins = Math.floor(sec / 60);
  const rem = Math.round(sec % 60);
  return `${mins}m ${rem}s`;
}

export const MacControlConsole: React.FC<MacControlConsoleProps> = ({
  lang,
  onChangeLang,
  settings,
  providers,
  tasks,
  macros,
  history,
  telemetry,
  pendingConfirm,
  permissions,
  permissionsLoading,
  openingPermission,
  onRefreshPermissions,
  onOpenPermission,
  onRefreshMacros,
  onUpdateSettings,
  onOpenSettings,
  onApproveConfirm,
  onCancelConfirm
}) => {
  const t = UI_TEXT[lang];

  const activeProvider = useMemo(
    () => providers.find((p) => p.spec === settings.provider),
    [providers, settings.provider]
  );

  const missingCriticalKey = useMemo<PermissionKey | null>(() => {
    if (!permissions || !permissions.supported) return null;
    const missing = permissions.permissions.find((p) => p.critical && p.status !== "granted");
    return missing ? missing.key : null;
  }, [permissions]);

  const replyByTaskId = useMemo(() => {
    const map = new Map<number, HistoryEntry>();
    for (const entry of history) {
      if (entry.taskId != null && entry.role === "assistant") {
        map.set(entry.taskId, entry);
      }
    }
    return map;
  }, [history]);

  const modeLabels: Record<ExecutionMode, string> = {
    drive: t.modeDrive,
    guide: t.modeGuide,
    background: t.modeBackground,
    "dry-run": t.modeDryRun
  };

  const taskStateLabel = (state: OpenDiveTask["state"]): string => {
    switch (state) {
      case "active":
        return t.taskStateActive;
      case "completed":
        return t.taskStateCompleted;
      case "aborted":
        return t.taskStateAborted;
      case "paused":
        return t.taskStatePaused;
      case "dismissed":
        return t.taskStateDismissed;
    }
  };

  return (
    <div className="mac-console-scroll">
      <div className="mac-console-inner">
        {/* Top Critical Permissions Warning Banner */}
        {missingCriticalKey && (
          <div className="critical-perm-banner" role="alert">
            <div className="critical-perm-banner-left">
              <AlertTriangle size={18} color="#fbbf24" />
              <div>
                <div className="critical-perm-title">{t.criticalBannerTitle}</div>
                <div className="critical-perm-desc">{t.criticalBannerDesc}</div>
              </div>
            </div>
            <div className="critical-perm-actions">
              <button
                type="button"
                className="console-btn primary"
                onClick={() => onOpenPermission(missingCriticalKey)}
                disabled={openingPermission === missingCriticalKey}
              >
                <ExternalLink size={12} />
                {t.grantAccess}
              </button>
              <button
                type="button"
                className="console-btn ghost"
                onClick={onRefreshPermissions}
                disabled={permissionsLoading}
              >
                {t.recheck}
              </button>
            </div>
          </div>
        )}

        {/* Inline Safety Confirmation Prompt (when pending on macOS) */}
        {pendingConfirm && (
          <div className="mac-confirm-banner" role="alertdialog">
            <div className="critical-perm-banner-left">
              <Shield size={18} color="#fb7185" />
              <div>
                <div className="critical-perm-title">{t.confirmBannerTitle}</div>
                <div className="critical-perm-desc">{pendingConfirm.reason}</div>
              </div>
            </div>
            <div className="critical-perm-actions">
              <button type="button" className="console-btn primary" onClick={onApproveConfirm}>
                {t.confirmApprove}
              </button>
              <button type="button" className="console-btn ghost" onClick={onCancelConfirm}>
                {t.confirmCancel}
              </button>
            </div>
          </div>
        )}

        {/* Console Hero Header */}
        <div className="console-hero">
          <div>
            <span className="console-eyebrow">{t.consoleBadge}</span>
            <h1 className="console-heading">{t.consoleTitle}</h1>
            <p className="console-lead">{t.consoleDesc}</p>
          </div>
        </div>

        {/* 1. Permissions Checkup Card */}
        <PermissionsPanel
          lang={lang}
          data={permissions}
          loading={permissionsLoading}
          openingKey={openingPermission}
          onRefresh={onRefreshPermissions}
          onOpenPermission={onOpenPermission}
        />

        {/* 2 & 3. Two-Column Summary + Tasks Grid */}
        <div className="console-grid">
          {/* Model & Status Summary Card */}
          <section className="console-card">
            <div className="console-card-header">
              <div className="console-card-title-row">
                <Cpu size={16} color="#38bdf8" />
                <h2 className="console-card-title">{t.modelCardTitle}</h2>
              </div>
              <button type="button" className="console-btn ghost" onClick={onOpenSettings}>
                <Settings size={13} />
                {t.settings}
              </button>
            </div>

            <div className="model-summary-box">
              <div className="model-summary-label">{t.activeModel}</div>
              <div className="model-summary-name">{activeProvider?.label ?? settings.provider}</div>
              <div className="model-summary-meta">
                <span className="console-pill info">{settings.provider}</span>
                <span className="console-pill muted">
                  {t.modelSpeed}: {settings.modelSpeed}
                </span>
              </div>
            </div>

            <div className="console-field">
              <div className="console-field-label">{t.executionMode}</div>
              <div className="mode-seg-group">
                {(["drive", "guide", "background", "dry-run"] as ExecutionMode[]).map((m) => (
                  <button
                    key={m}
                    type="button"
                    className={`mode-seg-btn ${settings.mode === m ? "active" : ""}`}
                    onClick={() => onUpdateSettings({ mode: m })}
                  >
                    {modeLabels[m]}
                  </button>
                ))}
              </div>
            </div>

            <div className="console-toggles-grid">
              <div className="console-mini-control">
                <span className="console-mini-label">
                  <Globe size={13} />
                  {t.languageLabel}
                </span>
                <div className="lang-seg">
                  <button
                    type="button"
                    className={lang === "zh-CN" ? "active" : ""}
                    onClick={() => onChangeLang("zh-CN")}
                  >
                    中文
                  </button>
                  <button
                    type="button"
                    className={lang === "en-US" ? "active" : ""}
                    onClick={() => onChangeLang("en-US")}
                  >
                    EN
                  </button>
                </div>
              </div>

              <button
                type="button"
                className={`console-mini-control clickable ${settings.speakReplies ? "active" : ""}`}
                onClick={() => onUpdateSettings({ speakReplies: !settings.speakReplies })}
              >
                <span className="console-mini-label">
                  {settings.speakReplies ? <Volume2 size={13} /> : <VolumeX size={13} />}
                  {t.continuousVoice}
                </span>
                <span className={`console-pill ${settings.speakReplies ? "success" : "muted"}`}>
                  {settings.speakReplies ? t.continuousVoiceOn : t.continuousVoiceOff}
                </span>
              </button>
            </div>

            <div className="console-metrics-row">
              <div className="console-metric">
                <span className="console-metric-label">
                  <Activity size={11} /> {t.avgLatency}
                </span>
                <span className="console-metric-val">{telemetry?.avgTotalMs ?? 0} ms</span>
              </div>
              <div className="console-metric">
                <span className="console-metric-label">
                  <Clock size={11} /> {t.actionsPerMin}
                </span>
                <span className="console-metric-val">{telemetry?.actionsPerMinute ?? 0}</span>
              </div>
              <div className="console-metric">
                <span className="console-metric-label">
                  <Shield size={11} /> {t.privacyShieldLabel}
                </span>
                <span className="console-metric-val">
                  {settings.privacyShield ? t.enabled : t.disabled}
                </span>
              </div>
            </div>

            <div className="console-card-footer-actions">
              <button type="button" className="console-btn" onClick={onOpenSettings}>
                <Settings size={13} />
                {t.openSettingsBtn}
              </button>
              <button
                type="button"
                className="console-btn ghost"
                onClick={() => onUpdateSettings({ showCommands: !settings.showCommands })}
              >
                <PanelRight size={13} />
                {t.openInspectorBtn}
              </button>
            </div>
          </section>

          {/* Recent Tasks & Execution Records Card */}
          <section className="console-card">
            <div className="console-card-header">
              <div className="console-card-title-row">
                <History size={16} color="#a855f7" />
                <h2 className="console-card-title">{t.tasksCardTitle}</h2>
              </div>
              <span className="console-pill muted">
                {tasks.length} {t.tasksCountSuffix}
              </span>
            </div>

            {tasks.length === 0 ? (
              <div className="tasks-empty-state">
                <CheckCircle2 size={22} color="#475569" />
                <p>{t.tasksEmpty}</p>
              </div>
            ) : (
              <div className="tasks-list">
                {tasks.slice(0, 12).map((task) => {
                  const reply = replyByTaskId.get(task.id);
                  const replyText = reply?.text || task.reason;
                  return (
                    <div key={task.id} className="task-row-card">
                      <div className="task-row-top">
                        <div className="task-row-title">
                          <span className="task-id-badge">#{task.id}</span>
                          <span>{task.title}</span>
                        </div>
                        <span className={`task-state-pill ${task.state}`}>
                          {taskStateLabel(task.state)}
                        </span>
                      </div>

                      {replyText && (
                        <div className="task-row-reply">
                          <span className="task-reply-prefix">{t.latestReplyLabel}:</span>
                          <span>{replyText}</span>
                        </div>
                      )}

                      <div className="task-row-meta">
                        <span>
                          {task.commandCount} {t.cmdsUnit}
                        </span>
                        <span>·</span>
                        <span>
                          {t.durationLabel} {formatDuration(task.updatedAt - task.createdAt)}
                        </span>
                        <span>·</span>
                        <span>{new Date(task.updatedAt).toLocaleTimeString()}</span>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </div>

        {/* 4. Local Macros & Replayable Workflows Card */}
        <MacrosPanel macros={macros} tasks={tasks} onRefresh={onRefreshMacros} />
      </div>
    </div>
  );
};
