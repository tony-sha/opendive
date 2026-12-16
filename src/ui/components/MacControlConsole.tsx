// MacControlConsole — Clean macOS Control Center with Compact Segmented Tabs
// Tabs: Overview / History / Macros / Guardrails / Stats (bilingual zh-CN / en-US).

import {
  Activity,
  AlertTriangle,
  BarChart3,
  CheckCircle2,
  Cpu,
  ExternalLink,
  Globe,
  History,
  LayoutGrid,
  PanelRight,
  Settings,
  Shield,
  ShieldCheck,
  Volume2,
  VolumeX,
  Wrench,
  Zap
} from "lucide-react";
import React, { useMemo, useState } from "react";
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
import { getUiCopy, UI_TEXT, type UILanguage } from "../i18n";
import { BenchmarkPanel } from "./BenchmarkPanel";
import { GuardrailsPanel } from "./GuardrailsPanel";
import { HistoryPanel } from "./HistoryPanel";
import { MacrosPanel, type RecorderStatusState } from "./MacrosPanel";
import { PermissionsPanel } from "./PermissionsPanel";
import { PlaybooksAndToolsPanel } from "./PlaybooksAndToolsPanel";

export type ConsoleTabKey = "overview" | "history" | "macros" | "tools" | "guardrails" | "stats";

interface MacControlConsoleProps {
  lang: UILanguage;
  onChangeLang: (lang: UILanguage) => void;
  settings: OpenDiveSettings;
  providers: ProviderDescriptor[];
  tasks: OpenDiveTask[];
  macros: OpenDiveMacro[];
  recorderState?: RecorderStatusState | null;
  history: HistoryEntry[];
  historyRefreshSignal?: number;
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
  initialTab?: ConsoleTabKey;
}

export const MacControlConsole: React.FC<MacControlConsoleProps> = ({
  lang,
  onChangeLang,
  settings,
  providers,
  tasks,
  macros,
  recorderState,
  history: _history,
  historyRefreshSignal = 0,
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
  onCancelConfirm,
  initialTab = "overview"
}) => {
  const t = UI_TEXT[lang];
  const [activeTab, setActiveTab] = useState<ConsoleTabKey>(initialTab);

  const activeProvider = useMemo(
    () => providers.find((p) => p.spec === settings.provider),
    [providers, settings.provider]
  );

  const missingCriticalKey = useMemo<PermissionKey | null>(() => {
    if (!permissions || !permissions.supported) return null;
    const missing = permissions.permissions.find((p) => p.critical && p.status !== "granted");
    return missing ? missing.key : null;
  }, [permissions]);

  const modeLabels: Record<ExecutionMode, string> = {
    drive: t.modeDrive,
    guide: t.modeGuide,
    background: t.modeBackground,
    "dry-run": t.modeDryRun
  };

  const recentTasks = useMemo(() => tasks.slice(-4).reverse(), [tasks]);

  const isIncognito = Boolean(settings.incognitoMode);

  const taskStateMeta = (state: OpenDiveTask["state"]) => {
    switch (state) {
      case "completed":
        return { label: t.taskStateCompleted, cls: "completed" };
      case "active":
        return { label: t.taskStateActive, cls: "active" };
      case "aborted":
        return { label: t.taskStateAborted, cls: "aborted" };
      case "paused":
        return { label: t.taskStatePaused, cls: "paused" };
      case "dismissed":
      default:
        return { label: t.taskStateDismissed, cls: "dismissed" };
    }
  };

  const tabs: Array<{ key: ConsoleTabKey; label: string; icon: React.ReactNode; badge?: number }> = [
    { key: "overview", label: t.consoleTabOverview, icon: <LayoutGrid size={13} /> },
    { key: "history", label: t.consoleTabHistory, icon: <History size={13} /> },
    {
      key: "macros",
      label: t.consoleTabMacros,
      icon: <Zap size={13} />,
      badge: macros.length > 0 ? macros.length : undefined
    },
    { key: "tools", label: t.consoleTabTools, icon: <Wrench size={13} /> },
    { key: "guardrails", label: t.consoleTabGuardrails, icon: <ShieldCheck size={13} /> },
    { key: "stats", label: t.consoleTabStats, icon: <BarChart3 size={13} /> }
  ];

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

        {/* Console Hero Header + Compact Segmented Tab Strip */}
        <div className="console-hero">
          <div>
            <span className="console-eyebrow">{t.consoleBadge}</span>
            <h1 className="console-heading">{t.consoleTitle}</h1>
          </div>

          <nav className="console-seg-tabs" role="tablist" aria-label={t.consoleTitle}>
            {tabs.map((tab) => {
              const active = activeTab === tab.key;
              return (
                <button
                  key={tab.key}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  className={`console-seg-tab ${active ? "active" : ""}`}
                  onClick={() => setActiveTab(tab.key)}
                >
                  {tab.icon}
                  <span>{tab.label}</span>
                  {tab.badge !== undefined && (
                    <span className="console-seg-badge">{tab.badge}</span>
                  )}
                </button>
              );
            })}
          </nav>
        </div>

        {/* Tab 1: Overview (Default Clean Landing Screen) */}
        {activeTab === "overview" && (
          <>
            <PermissionsPanel
              lang={lang}
              data={permissions}
              loading={permissionsLoading}
              openingKey={openingPermission}
              onRefresh={onRefreshPermissions}
              onOpenPermission={onOpenPermission}
            />

            <div className="console-grid">
              {/* Model & Runtime Status Summary Card */}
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
                      {t.modelSpeed}: {getUiCopy(lang).modelSpeedLabels[settings.modelSpeed]}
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
                      <Activity size={11} /> {t.actionsPerMin}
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

              {/* Right Card: Compact Recent Activity & Quick Section Jump */}
              <section className="console-card">
                <div className="console-card-header">
                  <div className="console-card-title-row">
                    <Activity size={16} color="#a855f7" />
                    <h2 className="console-card-title">{t.overviewRecentTasksTitle}</h2>
                    <span className="console-pill muted">
                      {tasks.length} {t.overviewTasksCount}
                    </span>
                  </div>
                  <button
                    type="button"
                    className="console-btn ghost"
                    onClick={() => setActiveTab("history")}
                  >
                    {t.overviewViewAllHistory}
                  </button>
                </div>

                {recentTasks.length === 0 ? (
                  <div className="tasks-empty-state">
                    <CheckCircle2 size={20} color="#475569" />
                    <p>{t.tasksEmpty}</p>
                  </div>
                ) : (
                  <div className="tasks-list">
                    {recentTasks.map((task) => {
                      const meta = taskStateMeta(task.state);
                      return (
                        <div key={task.id} className="task-row-card">
                          <div className="task-row-top">
                            <div className="task-row-title">
                              <span className="task-id-badge">#{task.id}</span>
                              <span>{task.title}</span>
                            </div>
                            <span className={`task-state-pill ${meta.cls}`}>{meta.label}</span>
                          </div>
                          {task.reason && (
                            <div className="task-row-reply">
                              <span className="task-reply-prefix">{t.latestReplyLabel}:</span>
                              {task.reason}
                            </div>
                          )}
                          <div className="task-row-meta">
                            <span>
                              {task.commandCount} {t.cmdsUnit}
                            </span>
                            <span>·</span>
                            <span>{new Date(task.updatedAt).toLocaleTimeString()}</span>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}

                <div className="overview-quick-links">
                  <button
                    type="button"
                    className="overview-quick-link"
                    onClick={() => setActiveTab("macros")}
                  >
                    <Zap size={13} color="#38bdf8" />
                    <span>{t.overviewOpenMacros}</span>
                    <span className="console-pill muted">
                      {macros.length} {t.overviewMacrosCount}
                    </span>
                  </button>
                  <button
                    type="button"
                    className="overview-quick-link"
                    onClick={() => setActiveTab("tools")}
                  >
                    <Wrench size={13} color="#38bdf8" />
                    <span>{t.overviewOpenTools}</span>
                  </button>
                  <button
                    type="button"
                    className="overview-quick-link"
                    onClick={() => setActiveTab("guardrails")}
                  >
                    <ShieldCheck size={13} color="#10b981" />
                    <span>{t.overviewOpenGuardrails}</span>
                  </button>
                  <button
                    type="button"
                    className="overview-quick-link"
                    onClick={() => setActiveTab("stats")}
                  >
                    <BarChart3 size={13} color="#a855f7" />
                    <span>{t.overviewOpenStats}</span>
                  </button>
                </div>
              </section>
            </div>
          </>
        )}

        {/* Tab 2: History (Incognito Toggle, Search Cleanup, Step Thumbnail Timeline) */}
        {activeTab === "history" && (
          <HistoryPanel
            lang={lang}
            refreshSignal={historyRefreshSignal}
            incognito={isIncognito}
            onToggleIncognito={(next) => {
              onUpdateSettings({ incognitoMode: next });
              void fetch("/api/history/incognito", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ incognito: next })
              }).catch(() => {});
            }}
            onRefreshMacros={onRefreshMacros}
          />
        )}

        {/* Tab 3: Macros (Slash Alias, Shortcut Tag, Lightweight Schedule) */}
        {activeTab === "macros" && (
          <section className="console-card">
            <MacrosPanel
              lang={lang}
              macros={macros}
              tasks={tasks}
              recorderState={recorderState}
              onRefresh={onRefreshMacros}
            />
          </section>
        )}

        {/* Tab 4: Playbooks & External Tools (CDP + Playbooks + MCP) */}
        {activeTab === "tools" && <PlaybooksAndToolsPanel lang={lang} />}

        {/* Tab 5: Guardrails (Sensitive Confirmation + Privacy Blocked Apps) */}
        {activeTab === "guardrails" && <GuardrailsPanel lang={lang} />}

        {/* Tab 6: Model Benchmark Stats */}
        {activeTab === "stats" && (
          <BenchmarkPanel lang={lang} refreshSignal={historyRefreshSignal} />
        )}
      </div>
    </div>
  );
};
