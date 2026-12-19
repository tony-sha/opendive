// MacControlConsole — Clean macOS Control Center with Compact Segmented Tabs
// Tabs: Overview / History / Macros / Guardrails / Stats (bilingual zh-CN / en-US).

import {
  Activity,
  AlertTriangle,
  BarChart3,
  Brain,
  CheckCircle2,
  Cpu,
  ExternalLink,
  Globe,
  History,
  LayoutGrid,
  Package,
  PanelRight,
  Settings,
  Shield,
  ShieldCheck,
  Volume2,
  VolumeX,
  Wrench,
  Zap
} from "lucide-react";
import React, { useEffect, useMemo, useState } from "react";
import type { TelemetrySummary } from "../../core/telemetry";
import type {
  ConfirmPrompt,
  ExecutionMode,
  HistoryEntry,
  OpenDiveMacro,
  OpenDiveEnvelope,
  OpenDiveSettings,
  OpenDiveTask,
  PlatformName
} from "../../core/types";
import type { ProviderDescriptor } from "../../providers/index";
import type { PermissionKey, PermissionsStateResponse } from "../../server/permissions";
import { getUiCopy, UI_TEXT, type UILanguage } from "../i18n";
import { formatCleanDisplayModelName } from "../model-display";
import { BenchmarkPanel } from "./BenchmarkPanel";
import { GuardrailsPanel } from "./GuardrailsPanel";
import { HistoryPanel } from "./HistoryPanel";
import { LiveCompanionCard } from "./LiveCompanionCard";
import { MacrosPanel, type RecorderStatusState } from "./MacrosPanel";
import { MemoryAndWorkflowsPanel } from "./MemoryAndWorkflowsPanel";
import { PermissionsPanel } from "./PermissionsPanel";
import { PlaybooksAndToolsPanel } from "./PlaybooksAndToolsPanel";
import { SkillPacksPanel } from "./SkillPacksPanel";
import { SmartRouterControl } from "./SmartRouterControl";

export type ConsoleTabKey = "overview" | "automation" | "safety" | "activity";
export type AutomationSubTab = "macros" | "workflows" | "packs";
export type SafetySubTab = "memory" | "guardrails" | "tools";
export type ActivitySubTab = "history" | "benchmark";

export type LegacyConsoleTabKey =
  | ConsoleTabKey
  | "memory"
  | "workflows"
  | "macros"
  | "packs"
  | "tools"
  | "guardrails"
  | "history"
  | "stats";

export interface ConsoleNavTarget {
  tab: ConsoleTabKey;
  automationSub?: AutomationSubTab;
  safetySub?: SafetySubTab;
  activitySub?: ActivitySubTab;
  canonicalHash: string;
}

export { formatCleanDisplayModelName };

export function resolveConsoleNavFromHash(rawHash: string): ConsoleNavTarget | null {
  const cleaned = rawHash
    .trim()
    .replace(/^#/, "")
    .replace(/^\/+/, "")
    .replace(/^tab=/i, "")
    .toLowerCase();
  if (!cleaned) return null;
  if (cleaned === "overview" || cleaned === "control" || cleaned === "live") {
    return { tab: "overview", canonicalHash: "#overview" };
  }
  if (cleaned === "automation" || cleaned === "macros") {
    return { tab: "automation", automationSub: "macros", canonicalHash: "#macros" };
  }
  if (cleaned === "workflows" || cleaned === "flows") {
    return { tab: "automation", automationSub: "workflows", canonicalHash: "#workflows" };
  }
  if (cleaned === "packs" || cleaned === "skills" || cleaned === "skill-packs") {
    return { tab: "automation", automationSub: "packs", canonicalHash: "#packs" };
  }
  if (cleaned === "safety" || cleaned === "memory") {
    return { tab: "safety", safetySub: "memory", canonicalHash: "#memory" };
  }
  if (cleaned === "guardrails") {
    return { tab: "safety", safetySub: "guardrails", canonicalHash: "#guardrails" };
  }
  if (cleaned === "tools" || cleaned === "playbooks" || cleaned === "mcp") {
    return { tab: "safety", safetySub: "tools", canonicalHash: "#tools" };
  }
  if (cleaned === "activity" || cleaned === "history") {
    return { tab: "activity", activitySub: "history", canonicalHash: "#history" };
  }
  if (
    cleaned === "stats" ||
    cleaned === "benchmark" ||
    cleaned === "leaderboard" ||
    cleaned === "eval" ||
    cleaned === "router"
  ) {
    return { tab: "activity", activitySub: "benchmark", canonicalHash: "#benchmark" };
  }
  return null;
}

export function resolveConsoleTabFromHash(rawHash: string): ConsoleTabKey | null {
  return resolveConsoleNavFromHash(rawHash)?.tab ?? null;
}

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
  onSubscribeLiveEvents?: (listener: (env: OpenDiveEnvelope) => void) => () => void;
  onSendWs?: (type: string, data?: Record<string, unknown>) => void;
  platform?: PlatformName;
  nativeAudioPlayback?: boolean;
  wsConnected?: boolean;
  initialTab?: LegacyConsoleTabKey;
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
  onSubscribeLiveEvents,
  onSendWs,
  platform,
  nativeAudioPlayback,
  wsConnected,
  initialTab
}) => {
  const t = UI_TEXT[lang];
  const initialNav = useMemo<ConsoleNavTarget>(() => {
    if (initialTab) {
      return resolveConsoleNavFromHash(`#${initialTab}`) ?? { tab: "overview", canonicalHash: "#overview" };
    }
    if (typeof window !== "undefined") {
      return resolveConsoleNavFromHash(window.location.hash) ?? { tab: "overview", canonicalHash: "#overview" };
    }
    return { tab: "overview", canonicalHash: "#overview" };
  }, [initialTab]);

  const [activeTab, setActiveTab] = useState<ConsoleTabKey>(initialNav.tab);
  const [automationSub, setAutomationSub] = useState<AutomationSubTab>(
    initialNav.automationSub ?? "macros"
  );
  const [safetySub, setSafetySub] = useState<SafetySubTab>(initialNav.safetySub ?? "memory");
  const [activitySub, setActivitySub] = useState<ActivitySubTab>(
    initialNav.activitySub ?? "history"
  );
  const [permsDetailsOpen, setPermsDetailsOpen] = useState(false);

  const replaceLocationHash = (hash: string) => {
    if (typeof window !== "undefined" && typeof window.history?.replaceState === "function") {
      try {
        window.history.replaceState(null, "", hash);
      } catch {
        // Ignore security/history errors
      }
    }
  };

  const applyNavTarget = (nav: ConsoleNavTarget, syncHash = true) => {
    setActiveTab(nav.tab);
    if (nav.automationSub) setAutomationSub(nav.automationSub);
    if (nav.safetySub) setSafetySub(nav.safetySub);
    if (nav.activitySub) setActivitySub(nav.activitySub);
    if (syncHash) {
      replaceLocationHash(nav.canonicalHash);
    }
  };

  useEffect(() => {
    if (typeof window === "undefined") return;
    const syncFromHash = () => {
      const resolved = resolveConsoleNavFromHash(window.location.hash);
      if (resolved) applyNavTarget(resolved, false);
    };
    window.addEventListener("hashchange", syncFromHash);
    return () => window.removeEventListener("hashchange", syncFromHash);
  }, []);

  const selectTab = (tab: ConsoleTabKey) => {
    if (tab === "overview") {
      applyNavTarget({ tab: "overview", canonicalHash: "#overview" });
    } else if (tab === "automation") {
      const hash =
        automationSub === "workflows"
          ? "#workflows"
          : automationSub === "packs"
            ? "#packs"
            : "#macros";
      applyNavTarget({ tab: "automation", automationSub, canonicalHash: hash });
    } else if (tab === "safety") {
      const hash =
        safetySub === "guardrails"
          ? "#guardrails"
          : safetySub === "tools"
            ? "#tools"
            : "#memory";
      applyNavTarget({ tab: "safety", safetySub, canonicalHash: hash });
    } else {
      const hash = activitySub === "benchmark" ? "#benchmark" : "#history";
      applyNavTarget({ tab: "activity", activitySub, canonicalHash: hash });
    }
  };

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

  const allPermsReady = Boolean(permissions?.supported && permissions.allGranted);

  const tabs: Array<{ key: ConsoleTabKey; label: string; icon: React.ReactNode; badge?: number }> = [
    { key: "overview", label: t.consoleTabWorkspace, icon: <LayoutGrid size={13} /> },
    {
      key: "automation",
      label: t.consoleTabAutomation,
      icon: <Zap size={13} />,
      badge: macros.length > 0 ? macros.length : undefined
    },
    { key: "safety", label: t.consoleTabMemorySafety, icon: <ShieldCheck size={13} /> },
    { key: "activity", label: t.consoleTabActivityInsights, icon: <BarChart3 size={13} /> }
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

        {/* Console Hero Header + Compact 4-Tab Primary Strip */}
        <div className="console-hero">
          <div className="console-hero-title-area">
            <div className="console-eyebrow-row">
              <span className="console-eyebrow">{t.consoleBadge}</span>
              {allPermsReady && (
                <button
                  type="button"
                  className={`perms-header-pill ready ${permsDetailsOpen ? "open" : ""}`}
                  aria-expanded={permsDetailsOpen}
                  onClick={() => setPermsDetailsOpen((v) => !v)}
                  title={t.permsAllReady}
                >
                  <span className="perms-header-dot" />
                  <ShieldCheck size={11} />
                  <span>{t.permsReadyCompactPill}</span>
                </button>
              )}
            </div>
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
                  onClick={() => selectTab(tab.key)}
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

        {/* Tab 1: Workspace (Overview) */}
        {activeTab === "overview" && (
          <>
            {(!allPermsReady || permsDetailsOpen) && (
              <PermissionsPanel
                lang={lang}
                data={permissions}
                loading={permissionsLoading}
                openingKey={openingPermission}
                forceExpanded={allPermsReady && permsDetailsOpen}
                onCollapse={() => setPermsDetailsOpen(false)}
                onRefresh={onRefreshPermissions}
                onOpenPermission={onOpenPermission}
              />
            )}

            <LiveCompanionCard
              lang={lang}
              platform={platform}
              nativeAudioPlayback={nativeAudioPlayback}
              wsConnected={wsConnected}
              onSubscribeLiveEvents={onSubscribeLiveEvents}
              onSendWs={onSendWs}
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
                  <div className="model-summary-name" title={settings.provider}>
                    {formatCleanDisplayModelName(settings.provider) || activeProvider?.label || settings.provider}
                  </div>
                  <div className="model-summary-meta">
                    <span className="console-pill info" title={settings.provider}>
                      {formatCleanDisplayModelName(settings.provider) || settings.provider}
                    </span>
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

                <SmartRouterControl lang={lang} variant="compact" />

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
                    onClick={() =>
                      applyNavTarget({
                        tab: "activity",
                        activitySub: "history",
                        canonicalHash: "#history"
                      })
                    }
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
              </section>
            </div>
          </>
        )}

        {/* Tab 2: Automation (Macros / Multi-Step Workflows / Skill Packs) */}
        {activeTab === "automation" && (
          <>
            <div className="console-sub-tabs" role="tablist" aria-label={t.consoleTabAutomation}>
              {(
                [
                  ["macros", t.subTabMacros, <Zap size={12} key="m" />, "#macros"],
                  ["workflows", t.subTabWorkflows, <Brain size={12} key="w" />, "#workflows"],
                  ["packs", t.subTabPacks, <Package size={12} key="p" />, "#packs"]
                ] as const
              ).map(([sub, label, icon, hash]) => (
                <button
                  key={sub}
                  type="button"
                  role="tab"
                  aria-selected={automationSub === sub}
                  className={`console-sub-tab ${automationSub === sub ? "active" : ""}`}
                  onClick={() =>
                    applyNavTarget({
                      tab: "automation",
                      automationSub: sub,
                      canonicalHash: hash
                    })
                  }
                >
                  {icon}
                  <span>{label}</span>
                </button>
              ))}
            </div>

            {automationSub === "macros" && (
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
            {automationSub === "workflows" && (
              <MemoryAndWorkflowsPanel lang={lang} incognito={isIncognito} section="workflows" />
            )}
            {automationSub === "packs" && (
              <SkillPacksPanel lang={lang} onPackInstalled={onRefreshMacros} />
            )}
          </>
        )}

        {/* Tab 3: Memory & Safety (Personal Memory / App Guardrails / External Tools) */}
        {activeTab === "safety" && (
          <>
            <div className="console-sub-tabs" role="tablist" aria-label={t.consoleTabMemorySafety}>
              {(
                [
                  ["memory", t.subTabMemory, <Brain size={12} key="mem" />, "#memory"],
                  ["guardrails", t.subTabGuardrails, <ShieldCheck size={12} key="grd" />, "#guardrails"],
                  ["tools", t.subTabTools, <Wrench size={12} key="tls" />, "#tools"]
                ] as const
              ).map(([sub, label, icon, hash]) => (
                <button
                  key={sub}
                  type="button"
                  role="tab"
                  aria-selected={safetySub === sub}
                  className={`console-sub-tab ${safetySub === sub ? "active" : ""}`}
                  onClick={() =>
                    applyNavTarget({
                      tab: "safety",
                      safetySub: sub,
                      canonicalHash: hash
                    })
                  }
                >
                  {icon}
                  <span>{label}</span>
                </button>
              ))}
            </div>

            {safetySub === "memory" && (
              <MemoryAndWorkflowsPanel lang={lang} incognito={isIncognito} section="memory" />
            )}
            {safetySub === "guardrails" && <GuardrailsPanel lang={lang} />}
            {safetySub === "tools" && <PlaybooksAndToolsPanel lang={lang} />}
          </>
        )}

        {/* Tab 4: Activity & Insights (Execution History / Performance & Eval) */}
        {activeTab === "activity" && (
          <>
            <div className="console-sub-tabs" role="tablist" aria-label={t.consoleTabActivityInsights}>
              {(
                [
                  ["history", t.subTabHistory, <History size={12} key="his" />, "#history"],
                  ["benchmark", t.subTabBenchmark, <BarChart3 size={12} key="bm" />, "#benchmark"]
                ] as const
              ).map(([sub, label, icon, hash]) => (
                <button
                  key={sub}
                  type="button"
                  role="tab"
                  aria-selected={activitySub === sub}
                  className={`console-sub-tab ${activitySub === sub ? "active" : ""}`}
                  onClick={() =>
                    applyNavTarget({
                      tab: "activity",
                      activitySub: sub,
                      canonicalHash: hash
                    })
                  }
                >
                  {icon}
                  <span>{label}</span>
                </button>
              ))}
            </div>

            {activitySub === "history" && (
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
            {activitySub === "benchmark" && (
              <BenchmarkPanel
                lang={lang}
                refreshSignal={historyRefreshSignal}
                onAdjustRouting={onOpenSettings}
              />
            )}
          </>
        )}
      </div>
    </div>
  );
};
