// OpenDive Main Studio Application
// Connects via live WebSocket to /realtime/od, handles Control+Space composer toggle,
// Esc (clear annotations) & Esc×2 (emergency stop), physical mouse override,
// TTS spoken replies, macOS Control Console (without nested desktop preview), and Sandbox DesktopStage.

import { Monitor, Moon, PanelRight, RotateCcw, Settings, Shield, Sparkles, Sun } from "lucide-react";
import React, { useCallback, useEffect, useRef, useState } from "react";
import type { SandboxState } from "../adapters/sandbox";
import type { OverlayStateSnapshot } from "../core/session";
import type { TelemetrySummary } from "../core/telemetry";
import {
  DEFAULT_OPENDIVE_SETTINGS,
  normalizeTheme,
  type DesktopSnapshot,
  type ExecutionMode,
  type HistoryEntry,
  type OpenDiveEnvelope,
  type OpenDiveMacro,
  type OpenDiveSettings,
  type OpenDiveTask,
  type OpenDiveTheme,
  type PlatformName,
  type VfsNote
} from "../core/types";
import type { ProviderCatalog, ProviderDescriptor } from "../providers/discovery";
import type { PermissionKey, PermissionsStateResponse } from "../server/permissions";
import { AgentCursor } from "./components/AgentCursor";
import { CommandInspector } from "./components/CommandInspector";
import { DesktopStage } from "./components/DesktopStage";
import { GlassComposer } from "./components/GlassComposer";
import { InkwashOverlay } from "./components/InkwashOverlay";
import { MacControlConsole, formatCleanDisplayModelName } from "./components/MacControlConsole";
import { SettingsModal } from "./components/SettingsModal";
import { getInitialLanguage, getUiCopy, saveLanguage, type UILanguage } from "./i18n";
import {
  applyThemeToDocument,
  getInitialTheme,
  nextCycleTheme,
  saveThemePreference,
  subscribeSystemTheme
} from "./theme";

export const App: React.FC = () => {
  const [connected, setConnected] = useState(false);
  const [platform, setPlatform] = useState<PlatformName | null>(null);
  const [settings, setSettings] = useState<OpenDiveSettings>(() => ({
    ...DEFAULT_OPENDIVE_SETTINGS,
    theme: getInitialTheme()
  }));
  const [providers, setProviders] = useState<ProviderDescriptor[]>([]);
  const [providerCatalog, setProviderCatalog] = useState<ProviderCatalog | null>(null);
  const [refreshingProviders, setRefreshingProviders] = useState(false);
  const [snapshot, setSnapshot] = useState<DesktopSnapshot | null>(null);
  const [sandboxState, setSandboxState] = useState<SandboxState | null>(null);
  const [overlay, setOverlay] = useState<OverlayStateSnapshot>({
    strokes: [],
    annotations: [],
    pendingConfirm: null,
    canvases: ["desktop"],
    label: getUiCopy(getInitialLanguage()).connectingLabel,
    launcherState: "visible",
    bgHighlightEnabled: false,
    bgHighlightColor: "#fde047"
  });
  const [events, setEvents] = useState<OpenDiveEnvelope[]>([]);
  const [dslHistory, setDslHistory] = useState<Array<{ line: string; source: string; ts: number }>>([]);
  const [telemetry, setTelemetry] = useState<TelemetrySummary | null>(null);
  const [tasks, setTasks] = useState<OpenDiveTask[]>([]);
  const [macros, setMacros] = useState<OpenDiveMacro[]>([]);
  const [recorderState, setRecorderState] = useState<{ recording: boolean; stepCount: number } | null>(null);
  const [history, setHistory] = useState<HistoryEntry[]>([]);
  const [historyRefreshSignal, setHistoryRefreshSignal] = useState(0);
  const [notes, setNotes] = useState<VfsNote[]>([]);
  const [permissions, setPermissions] = useState<PermissionsStateResponse | null>(null);
  const [permissionsLoading, setPermissionsLoading] = useState(false);
  const [openingPermission, setOpeningPermission] = useState<PermissionKey | null>(null);
  const [composerVisible, setComposerVisible] = useState(true);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [nativeAudioPlayback, setNativeAudioPlayback] = useState(false);
  const [scale, setScale] = useState(1);

  const wsRef = useRef<WebSocket | null>(null);
  const liveEventSubscribersRef = useRef<Set<(env: OpenDiveEnvelope) => void>>(new Set());
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const settingsRef = useRef(settings);
  settingsRef.current = settings;

  const subscribeLiveEvents = useCallback((listener: (env: OpenDiveEnvelope) => void) => {
    liveEventSubscribersRef.current.add(listener);
    return () => {
      liveEventSubscribersRef.current.delete(listener);
    };
  }, []);

  const lang: UILanguage = settings.language ?? "zh-CN";
  const copy = getUiCopy(lang);
  const themePref: OpenDiveTheme = normalizeTheme(settings.theme, "light");

  useEffect(() => {
    applyThemeToDocument(themePref);
    saveThemePreference(themePref);
    if (themePref === "system") {
      return subscribeSystemTheme(() => applyThemeToDocument("system"));
    }
    return undefined;
  }, [themePref]);

  const sendWs = useCallback((type: string, data: Record<string, unknown> = {}) => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type, data }));
    }
  }, []);

  const refreshPermissions = useCallback(async () => {
    setPermissionsLoading(true);
    try {
      const res = await fetch("/api/permissions");
      if (!res.ok) return;
      const d = (await res.json()) as PermissionsStateResponse;
      setPermissions(d);
      setPlatform((prev) => prev ?? d.platform);
    } catch {
      // Server may be starting
    } finally {
      setPermissionsLoading(false);
    }
  }, []);

  const handleOpenPermission = useCallback(
    async (key: PermissionKey) => {
      setOpeningPermission(key);
      try {
        await fetch("/api/permissions/open", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ permission: key })
        });
      } finally {
        setTimeout(() => {
          setOpeningPermission(null);
          void refreshPermissions();
        }, 800);
      }
    },
    [refreshPermissions]
  );

  const refreshMacros = useCallback(async () => {
    try {
      const res = await fetch("/api/macros");
      if (!res.ok) return;
      const d = (await res.json()) as { macros?: OpenDiveMacro[] };
      if (Array.isArray(d.macros)) {
        setMacros(d.macros);
      }
    } catch {
      // Ignore transient fetch errors
    }
  }, []);

  const refreshState = useCallback(async () => {
    try {
      const [stateRes, macrosRes] = await Promise.all([
        fetch("/api/state"),
        fetch("/api/macros").catch(() => null)
      ]);
      if (!stateRes.ok) return;
      const d = (await stateRes.json()) as {
        platform?: PlatformName;
        settings: OpenDiveSettings;
        overlay: OverlayStateSnapshot;
        snapshot: DesktopSnapshot;
        sandboxState: SandboxState | null;
        tasks: OpenDiveTask[];
        macros?: OpenDiveMacro[];
        history?: HistoryEntry[];
        notes: VfsNote[];
        telemetry: TelemetrySummary;
        providers: ProviderDescriptor[];
        providerCatalog?: ProviderCatalog;
      };
      if (d.platform) setPlatform(d.platform);
      setSettings((prev) => ({ ...d.settings, customApiKey: prev.customApiKey }));
      setOverlay(d.overlay);
      setSnapshot(d.snapshot);
      if (d.sandboxState) setSandboxState(d.sandboxState);
      setTasks(d.tasks);
      if (macrosRes && macrosRes.ok) {
        const enriched = (await macrosRes.json().catch(() => null)) as {
          macros?: OpenDiveMacro[];
        } | null;
        if (enriched && Array.isArray(enriched.macros)) {
          setMacros(enriched.macros);
        } else if (Array.isArray(d.macros)) {
          setMacros(d.macros);
        }
      } else if (Array.isArray(d.macros)) {
        setMacros(d.macros);
      }
      if (Array.isArray(d.history)) setHistory(d.history);
      setNotes(d.notes);
      setTelemetry(d.telemetry);
      setProviders(d.providers);
      if (d.providerCatalog) setProviderCatalog(d.providerCatalog);
    } catch {
      // Server may be starting
    }
  }, []);

  // Bootstrap health/platform + permissions on mount
  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const res = await fetch("/api/health");
        if (res.ok && active) {
          const h = (await res.json()) as { platform?: PlatformName };
          if (h.platform) setPlatform(h.platform);
        }
      } catch {
        if (active) setPlatform((prev) => prev ?? "sandbox");
      }
    })();
    void refreshPermissions();
    void refreshState();
    return () => {
      active = false;
    };
  }, [refreshPermissions, refreshState]);

  // Refresh permissions on window focus and periodically while waiting on grants
  useEffect(() => {
    const onFocus = () => {
      void refreshPermissions();
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [refreshPermissions]);

  useEffect(() => {
    if (platform !== "macos" || permissions?.allGranted) return;
    const timer = setInterval(() => {
      void refreshPermissions();
    }, 6000);
    return () => clearInterval(timer);
  }, [platform, permissions?.allGranted, refreshPermissions]);

  // Connect to /realtime/od WebSocket
  useEffect(() => {
    let alive = true;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

    const connect = () => {
      if (!alive) return;
      const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
      const wsUrl = `${proto}//${window.location.host}/realtime/od`;
      const ws = new WebSocket(wsUrl);
      wsRef.current = ws;

      ws.onopen = () => {
        if (!alive) return;
        setConnected(true);
      };

      ws.onmessage = (ev) => {
        try {
          const env = JSON.parse(ev.data as string) as OpenDiveEnvelope;
          setEvents((prev) => [...prev.slice(-120), env]);
          if (env.type.startsWith("live.") || env.type === "output.audio.delta") {
            for (const sub of liveEventSubscribersRef.current) {
              try {
                sub(env);
              } catch {
                // Isolate live subscriber errors
              }
            }
          }

          if (env.type === "session.created") {
            const d = env.data as Record<string, unknown>;
            if (typeof d.platform === "string") setPlatform(d.platform as PlatformName);
            if (d.settings) {
              setSettings((prev) => ({ ...(d.settings as OpenDiveSettings), customApiKey: prev.customApiKey }));
            }
            if (d.overlay) setOverlay(d.overlay as OverlayStateSnapshot);
            if (d.snapshot) setSnapshot(d.snapshot as DesktopSnapshot);
            if (d.sandboxState) setSandboxState(d.sandboxState as SandboxState);
            if (Array.isArray(d.tasks)) setTasks(d.tasks as OpenDiveTask[]);
            if (Array.isArray(d.macros)) setMacros(d.macros as OpenDiveMacro[]);
            if (d.recorderState && typeof d.recorderState === "object") {
              const rs = d.recorderState as { recording?: unknown; stepCount?: unknown };
              setRecorderState({
                recording: Boolean(rs.recording),
                stepCount: typeof rs.stepCount === "number" ? rs.stepCount : 0
              });
            }
            if (Array.isArray(d.notes)) setNotes(d.notes as VfsNote[]);
            if (d.telemetry) setTelemetry(d.telemetry as TelemetrySummary);
            if (Array.isArray(d.providers)) setProviders(d.providers as ProviderDescriptor[]);
            if (d.providerCatalog) setProviderCatalog(d.providerCatalog as ProviderCatalog);
            if (typeof d.nativeAudioPlayback === "boolean") {
              setNativeAudioPlayback(d.nativeAudioPlayback);
            }
            setHistoryRefreshSignal((n) => n + 1);
            void refreshState();
          } else if (env.type === "live.state" || env.type === "live.stopped") {
            const d = env.data as Record<string, unknown>;
            if (typeof d.nativeAudioPlayback === "boolean") {
              setNativeAudioPlayback(d.nativeAudioPlayback);
            }
          } else if (env.type === "settings.updated") {
            setSettings((prev) => ({
              ...(env.data.settings as OpenDiveSettings),
              customApiKey: prev.customApiKey
            }));
          } else if (env.type === "overlay.state") {
            setOverlay(env.data as unknown as OverlayStateSnapshot);
          } else if (env.type === "desktop.state") {
            if (env.data.snapshot) setSnapshot(env.data.snapshot as DesktopSnapshot);
            if (env.data.sandboxState) setSandboxState(env.data.sandboxState as SandboxState);
            if (Array.isArray(env.data.tasks)) setTasks(env.data.tasks as OpenDiveTask[]);
            if (Array.isArray(env.data.notes)) setNotes(env.data.notes as VfsNote[]);
          } else if (env.type === "computer.commands") {
            const lines = (env.data.lines as string[]) ?? [];
            const source = String(env.data.source ?? "model");
            setDslHistory((prev) => [
              ...prev.slice(-120),
              ...lines.map((line) => ({ line, source, ts: env.ts }))
            ]);
          } else if (env.type === "macros.updated") {
            if (Array.isArray(env.data.macros)) {
              setMacros(env.data.macros as OpenDiveMacro[]);
            }
          } else if (env.type === "recorder.state" || env.type === ("recorder.status" as string)) {
            const rs = env.data as Record<string, unknown>;
            const rec = Boolean(rs.recording ?? rs.active);
            const steps =
              typeof rs.stepCount === "number"
                ? rs.stepCount
                : typeof rs.eventCount === "number"
                  ? rs.eventCount
                  : 0;
            setRecorderState({ recording: rec, stepCount: steps });
          } else if (env.type === "telemetry.report" || env.type === "task.finish") {
            if (env.data.summary) setTelemetry(env.data.summary as TelemetrySummary);
            setHistoryRefreshSignal((n) => n + 1);
            void refreshState();
          } else if (env.type === "tool.result.submit" && env.data.kind === "speech_reply") {
            const text = String(env.data.text ?? "");
            if (settingsRef.current.speakReplies && "speechSynthesis" in window && text) {
              window.speechSynthesis.cancel();
              window.speechSynthesis.speak(new SpeechSynthesisUtterance(text));
            }
          }
        } catch {
          // Ignore malformed wire frames
        }
      };

      ws.onclose = () => {
        if (!alive) return;
        setConnected(false);
        reconnectTimer = setTimeout(connect, 1200);
      };
    };

    connect();
    return () => {
      alive = false;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      wsRef.current?.close();
    };
  }, [refreshState]);

  // Global keyboard shortcuts: Control+Space (summon/minimize composer) & Escape (clear / Esc×2 stop)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.ctrlKey && e.code === "Space") {
        e.preventDefault();
        setComposerVisible((v) => !v);
        return;
      }
      if (e.key === "Escape") {
        if (settingsOpen) {
          setSettingsOpen(false);
          return;
        }
        sendWs("computer.input.nack", { scope: "escape" });
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [sendWs, settingsOpen]);

  // Responsive scale calculation for the 1280×760 virtual desktop stage (non-macOS only)
  useEffect(() => {
    if (platform === "macos") return;
    const updateScale = () => {
      const el = viewportRef.current;
      if (!el) return;
      const sx = (el.clientWidth - 28) / 1280;
      const sy = (el.clientHeight - 132) / 760;
      setScale(Math.max(0.45, Math.min(1.02, Math.min(sx, sy))));
    };
    updateScale();
    window.addEventListener("resize", updateScale);
    return () => window.removeEventListener("resize", updateScale);
  }, [platform, settings.showCommands]);

  const handleUpdateSettings = (patch: Partial<OpenDiveSettings>) => {
    const { providerKeys: _omitKeysInState, ...safePatch } = patch;
    setSettings((prev) => ({ ...prev, ...safePatch }));
    if (patch.language) {
      saveLanguage(patch.language);
    }
    if (patch.theme) {
      const normalized = normalizeTheme(patch.theme, themePref);
      saveThemePreference(normalized);
      applyThemeToDocument(normalized);
    }
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      sendWs("settings.update", patch as Record<string, unknown>);
    } else {
      void fetch("/api/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(patch)
      })
        .then(async (res) => {
          if (!res.ok) return;
          const body = (await res.json()) as { settings?: OpenDiveSettings };
          if (body.settings) {
            setSettings((prev) => ({ ...body.settings!, customApiKey: prev.customApiKey }));
          }
        })
        .catch(() => {});
    }
  };

  const handleChangeLang = (next: UILanguage) => {
    handleUpdateSettings({ language: next });
  };

  const handleRefreshProviders = async () => {
    setRefreshingProviders(true);
    try {
      const res = await fetch("/api/providers/refresh", { method: "POST" });
      if (res.ok) {
        const catalog = (await res.json()) as ProviderCatalog;
        setProviderCatalog(catalog);
        setProviders(catalog.models);
      }
    } catch {
      // Ignore transient network errors
    } finally {
      setRefreshingProviders(false);
    }
  };

  const handleFocusWindow = async (windowId: string) => {
    await fetch("/api/sandbox/focus", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ windowId })
    }).catch(() => {});
    await refreshState();
  };

  const handleResetSandbox = async () => {
    setDslHistory([]);
    setOverlay((prev) => ({
      ...prev,
      strokes: [],
      annotations: [],
      pendingConfirm: null,
      launcherState: "visible"
    }));
    try {
      const res = await fetch("/api/sandbox/reset", { method: "POST" });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      await refreshState();
    } catch {
      setOverlay((prev) => ({
        ...prev,
        strokes: [],
        annotations: [],
        pendingConfirm: null,
        launcherState: "visible",
        label: copy.resetLocalNotice
      }));
    }
  };

  const handleVideoFrameTick = useCallback(
    (sent: boolean, fps: number) => {
      sendWs("input.frame.push", { sent, fps });
    },
    [sendWs]
  );

  const isMacPlatform = platform === "macos";
  const isWorking = overlay.launcherState === "working";
  const isPrivacyBlocked = Boolean(snapshot?.privacyBlocked);
  const shortProviderLabel = formatCleanDisplayModelName(settings.provider);

  return (
    <div className="opendive-studio">
      {/* Slim macOS Studio Bar */}
      <header className="macos-menubar">
        <div className="menubar-left">
          <span className="brand-pill">
            <img src="/favicon.png" alt="OpenDive" width={20} height={20} className="brand-icon" />
            OpenDive
          </span>
          <span style={{ fontSize: 11, fontWeight: 600, color: connected ? "var(--od-success-text)" : "var(--od-danger-text)" }}>
            {connected ? (lang === "en-US" ? "Live" : "在线") : copy.reconnecting}
          </span>
          <button
            type="button"
            className="menubar-btn"
            onClick={() => setSettingsOpen(true)}
            title={settings.provider}
            style={{
              maxWidth: 260,
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap"
            }}
          >
            <Sparkles size={11} color="var(--od-accent)" />
            <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{shortProviderLabel}</span>
          </button>
          {isPrivacyBlocked && (
            <span className="status-chip shield">
              <Shield size={11} />
              {copy.privacyShieldActive} ({snapshot?.privacyBlocked?.app})
            </span>
          )}
        </div>

        <div className="menubar-right">
          <button
            type="button"
            className="menubar-btn theme-cycle-btn"
            onClick={() => handleUpdateSettings({ theme: nextCycleTheme(themePref) })}
            title={copy.themeCycleTooltip}
            aria-label={copy.themeCycleTooltip}
          >
            {themePref === "light" ? (
              <Sun size={12} />
            ) : themePref === "dark" ? (
              <Moon size={12} />
            ) : (
              <Monitor size={12} />
            )}
            <span>
              {themePref === "light"
                ? copy.themeLight
                : themePref === "dark"
                  ? copy.themeDark
                  : copy.themeSystem}
            </span>
          </button>
          <button
            type="button"
            className="menubar-btn"
            onClick={() => handleChangeLang(lang === "en-US" ? "zh-CN" : "en-US")}
            title={copy.languageLabel}
          >
            {lang === "en-US" ? "EN / 中" : "中 / EN"}
          </button>
          <button type="button" className="menubar-btn" onClick={handleResetSandbox} title={copy.resetTooltip}>
            <RotateCcw size={12} /> {copy.resetShort}
          </button>
          <button
            type="button"
            className={`menubar-btn ${settings.showCommands ? "active" : ""}`}
            onClick={() => handleUpdateSettings({ showCommands: !settings.showCommands })}
          >
            <PanelRight size={12} /> {copy.inspector}
          </button>
          <button
            type="button"
            className="menubar-btn"
            onClick={() => setSettingsOpen(true)}
            title={copy.settingsBtnTitle}
          >
            <Settings size={12} /> {copy.settingsBtnLabel}
          </button>
        </div>
      </header>

      {/* Main Split Body */}
      <main className="studio-body">
        {isMacPlatform ? (
          <section className="mac-console-viewport">
            <MacControlConsole
              lang={lang}
              onChangeLang={handleChangeLang}
              settings={settings}
              providers={providers}
              tasks={tasks}
              macros={macros}
              recorderState={recorderState}
              history={history}
              historyRefreshSignal={historyRefreshSignal}
              telemetry={telemetry}
              pendingConfirm={overlay.pendingConfirm}
              permissions={permissions}
              permissionsLoading={permissionsLoading}
              openingPermission={openingPermission}
              onRefreshPermissions={() => void refreshPermissions()}
              onOpenPermission={(key) => void handleOpenPermission(key)}
              onRefreshMacros={refreshMacros}
              onUpdateSettings={handleUpdateSettings}
              onOpenSettings={() => setSettingsOpen(true)}
              onApproveConfirm={() => sendWs("confirm.approve")}
              onCancelConfirm={() => sendWs("confirm.cancel")}
              onSubscribeLiveEvents={subscribeLiveEvents}
              onSendWs={sendWs}
              platform={platform ?? "macos"}
              nativeAudioPlayback={nativeAudioPlayback}
              wsConnected={connected}
            />

            <GlassComposer
              visible={composerVisible}
              platform={platform ?? "macos"}
              working={isWorking}
              privacyBlocked={isPrivacyBlocked}
              hasConfirm={Boolean(overlay.pendingConfirm)}
              hasAnnotations={overlay.strokes.length > 0 || overlay.annotations.length > 0}
              label={overlay.label}
              settings={settings}
              onSubmit={(prompt, source) => sendWs("input.text.append", { text: prompt, source })}
              onApproveConfirm={() => sendWs("confirm.approve")}
              onCancelConfirm={() => sendWs("confirm.cancel")}
              onStop={() => sendWs("computer.input.nack", { scope: "stop_button", reason: "Stopped by user" })}
              onClearAnnotations={() => sendWs("annotations.clear")}
              onModeChange={(mode: ExecutionMode) => handleUpdateSettings({ mode })}
              onOpenSettings={() => setSettingsOpen(true)}
            />
          </section>
        ) : (
          <section className="desktop-viewport" ref={viewportRef}>
            {platform !== null && (
              <div style={{ transform: `scale(${scale})`, transformOrigin: "top center" }}>
                <DesktopStage
                  platform={platform}
                  snapshot={snapshot}
                  sandboxState={sandboxState}
                  settings={settings}
                  onFocusWindow={handleFocusWindow}
                  onPhysicalMouseMove={(x, y) => {
                    if (isWorking) {
                      sendWs("computer.input.nack", { scope: "mouse_override", x, y });
                    }
                  }}
                  onVideoFrameTick={handleVideoFrameTick}
                >
                  <InkwashOverlay
                    width={1280}
                    height={760}
                    strokes={overlay.strokes}
                    annotations={overlay.annotations}
                    pendingConfirm={overlay.pendingConfirm}
                    onDismissAnnotation={(id) => sendWs("annotation.dismiss", { id })}
                    onConfirmApprove={() => sendWs("confirm.approve")}
                    onConfirmCancel={() => sendWs("confirm.cancel")}
                  />
                  <AgentCursor
                    target={snapshot?.cursor ?? { x: 640, y: 380 }}
                    working={isWorking}
                    mode={settings.mode}
                    speed={settings.cursorSpeed}
                    label={overlay.label}
                    color={settings.overlayColor}
                    lastClickAt={sandboxState?.lastClick?.at}
                  />
                </DesktopStage>
              </div>
            )}

            {/* Floating Liquid Glass Composer Pill (centered in desktop viewport) */}
            <GlassComposer
              visible={composerVisible}
              platform={platform ?? "sandbox"}
              working={isWorking}
              privacyBlocked={isPrivacyBlocked}
              hasConfirm={Boolean(overlay.pendingConfirm)}
              hasAnnotations={overlay.strokes.length > 0 || overlay.annotations.length > 0}
              label={overlay.label}
              settings={settings}
              onSubmit={(prompt, source) => sendWs("input.text.append", { text: prompt, source })}
              onApproveConfirm={() => sendWs("confirm.approve")}
              onCancelConfirm={() => sendWs("confirm.cancel")}
              onStop={() => sendWs("computer.input.nack", { scope: "stop_button", reason: "Stopped by user" })}
              onClearAnnotations={() => sendWs("annotations.clear")}
              onModeChange={(mode: ExecutionMode) => handleUpdateSettings({ mode })}
              onOpenSettings={() => setSettingsOpen(true)}
            />
          </section>
        )}

        <CommandInspector
          visible={settings.showCommands}
          language={settings.language}
          events={events}
          dslHistory={dslHistory}
          telemetry={telemetry}
          tasks={tasks}
          notes={notes}
          historyRefreshSignal={historyRefreshSignal}
          onRefreshMacros={refreshMacros}
          onExecuteDsl={(lines) => sendWs("computer.commands", { lines })}
        />
      </main>

      {/* Settings Modal */}
      <SettingsModal
        open={settingsOpen}
        settings={settings}
        providers={providers}
        providerCatalog={providerCatalog}
        refreshingProviders={refreshingProviders}
        onRefreshProviders={() => void handleRefreshProviders()}
        onUpdate={handleUpdateSettings}
        onClose={() => setSettingsOpen(false)}
      />
    </div>
  );
};
