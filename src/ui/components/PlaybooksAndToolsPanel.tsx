// PlaybooksAndToolsPanel — App Shortcut Playbooks, External MCP Tool Extensions & CDP Browser Channel
// Connects to GET/POST /api/playbooks, GET/POST /api/mcp-clients, and GET /api/cdp/status
// with graceful 404 local-preview fallback and zero plain-text secret exposure.

import {
  AlertCircle,
  CheckCircle2,
  Chrome,
  Code2,
  Folder,
  Globe,
  Lock,
  MessageSquare,
  Plug,
  Plus,
  RefreshCw,
  Sparkles,
  Wrench,
  Zap
} from "lucide-react";
import React, { useCallback, useEffect, useState } from "react";
import { UI_TEXT, type UILanguage } from "../i18n";

export type PlaybookCategory = "messaging" | "browser" | "editor" | "finder" | "custom";

export interface PlaybookEntry {
  id: string;
  name: string;
  category: PlaybookCategory;
  apps: string[];
  shortcutHint: string;
  enabled: boolean;
  builtIn?: boolean;
}

export type McpClientStatus = "connected" | "disconnected" | "disabled";

export interface McpClientEntry {
  id: string;
  name: string;
  endpoint: string;
  enabled: boolean;
  status: McpClientStatus;
  toolCount: number;
  hasSecret?: boolean;
}

export interface CdpStatusInfo {
  ready: boolean;
  browser?: string;
  port?: number;
  tabCount?: number;
}

export interface PlaybooksAndToolsInitialState {
  playbooks?: PlaybookEntry[];
  mcpClients?: McpClientEntry[];
  cdp?: CdpStatusInfo;
}

export interface PlaybooksAndToolsPanelProps {
  lang: UILanguage;
  initialState?: PlaybooksAndToolsInitialState;
  initialPreviewMode?: boolean;
}

const PLAYBOOKS_PREVIEW_KEY = "opendive.playbooks.preview";
const MCP_PREVIEW_KEY = "opendive.mcpClients.preview";

export function getDefaultPlaybooks(lang: UILanguage): PlaybookEntry[] {
  const isEn = lang === "en-US";
  return [
    {
      id: "builtin-messaging",
      name: isEn ? "Messaging Apps Fast Switch" : "通讯软件快捷策略",
      category: "messaging",
      apps: isEn ? ["Lark", "WeChat", "Slack"] : ["飞书", "微信", "Slack"],
      shortcutHint: isEn ? "⌘K Jump chat · ⌘⏎ Send" : "⌘K 跳转会话 · ⌘⏎ 发送",
      enabled: true,
      builtIn: true
    },
    {
      id: "builtin-browser",
      name: isEn ? "Browser Address & Tabs" : "浏览器极速导航策略",
      category: "browser",
      apps: ["Chrome", "Arc", "Safari"],
      shortcutHint: isEn ? "⌘L Address bar · ⌘T New tab · ⌘W Close" : "⌘L 地址栏 · ⌘T 新标签 · ⌘W 关闭",
      enabled: true,
      builtIn: true
    },
    {
      id: "builtin-editor",
      name: isEn ? "Code Editor Navigation" : "代码编辑器快捷策略",
      category: "editor",
      apps: ["VS Code", "Cursor", "Xcode"],
      shortcutHint: isEn ? "⌘P Quick open · ⇧⌘P Command palette" : "⌘P 打开文件 · ⇧⌘P 命令面板",
      enabled: true,
      builtIn: true
    },
    {
      id: "builtin-finder",
      name: isEn ? "Finder & Quick Look" : "访达与文件快捷策略",
      category: "finder",
      apps: isEn ? ["Finder"] : ["访达", "Finder"],
      shortcutHint: isEn ? "⇧⌘G Go to folder · Space Quick Look" : "⇧⌘G 前往路径 · Space 快速预览",
      enabled: true,
      builtIn: true
    }
  ];
}

export function sanitizeEndpointDisplay(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  // Mask userinfo in URLs (e.g. https://user:secret@host -> https://***@host)
  let masked = trimmed.replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/@\s]+@)/g, "$1***@");
  // Mask sensitive query params (token, key, secret, auth, password, apikey)
  masked = masked.replace(
    /([?&](?:token|key|secret|auth|password|api_?key|access_?token)=)[^&\s]+/gi,
    "$1***"
  );
  // Mask inline CLI env/token flags if accidentally pasted
  masked = masked.replace(/(--(?:token|api-key|secret|auth|password)[=\s]+)([^\s]+)/gi, "$1***");
  return masked;
}

function inferCategory(rawCategory: unknown, apps: string[]): PlaybookCategory {
  const cat = String(rawCategory ?? "").toLowerCase();
  if (cat === "messaging" || cat === "browser" || cat === "editor" || cat === "finder" || cat === "custom") {
    return cat;
  }
  const joined = apps.join(" ").toLowerCase();
  if (/lark|feishu|wechat|slack|discord|telegram|飞书|微信/.test(joined)) return "messaging";
  if (/chrome|arc|safari|firefox|edge|browser|浏览器/.test(joined)) return "browser";
  if (/code|cursor|xcode|zed|intellij|vim|编辑器/.test(joined)) return "editor";
  if (/finder|访达/.test(joined)) return "finder";
  return "custom";
}

function formatShortcutList(rawShortcuts: unknown): string {
  if (typeof rawShortcuts === "string") return rawShortcuts.trim();
  if (!Array.isArray(rawShortcuts)) return "";
  return rawShortcuts
    .map((item) => {
      if (typeof item === "string") return item.trim();
      if (item && typeof item === "object") {
        const obj = item as Record<string, unknown>;
        const keys = String(obj.keys ?? obj.shortcut ?? obj.hotkey ?? "").trim();
        const action = String(obj.action ?? obj.label ?? obj.name ?? "").trim();
        if (keys && action) return `${keys} ${action}`;
        return keys || action;
      }
      return "";
    })
    .filter(Boolean)
    .slice(0, 3)
    .join(" · ");
}

export function normalizePlaybooksPayload(raw: unknown, lang: UILanguage): PlaybookEntry[] {
  const obj = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const list = Array.isArray(raw)
    ? raw
    : Array.isArray(obj.playbooks)
      ? obj.playbooks
      : Array.isArray(obj.items)
        ? obj.items
        : [];

  const parsed: PlaybookEntry[] = [];
  for (let i = 0; i < list.length; i += 1) {
    const item = list[i];
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const name = String(rec.name ?? rec.title ?? rec.app ?? "").trim();
    if (!name) continue;
    const rawApps = Array.isArray(rec.apps)
      ? rec.apps.map((a) => String(a).trim()).filter(Boolean)
      : typeof rec.app === "string" && rec.app.trim()
        ? [rec.app.trim()]
        : [];
    const shortcutHint =
      String(rec.shortcutHint ?? rec.hint ?? "").trim() ||
      formatShortcutList(rec.shortcuts ?? rec.actions ?? rec.steps) ||
      "—";
    const id = String(rec.id ?? `pb-${i}`).trim() || `pb-${i}`;
    parsed.push({
      id,
      name,
      category: inferCategory(rec.category, rawApps),
      apps: rawApps,
      shortcutHint,
      enabled: rec.enabled !== false,
      builtIn: Boolean(rec.builtIn ?? rec.builtin)
    });
  }

  return parsed.length > 0 ? parsed : getDefaultPlaybooks(lang);
}

function hasAnySecretField(rec: Record<string, unknown>): boolean {
  if (rec.hasSecret === true || rec.secretConfigured === true || rec.hasAuth === true) return true;
  const candidateKeys = ["apiKey", "token", "authToken", "secret", "authHeader", "password"];
  for (const key of candidateKeys) {
    const val = rec[key];
    if (typeof val === "string" && val.trim().length > 0) return true;
  }
  if (rec.env && typeof rec.env === "object" && Object.keys(rec.env as object).length > 0) {
    return true;
  }
  if (rec.headers && typeof rec.headers === "object" && Object.keys(rec.headers as object).length > 0) {
    return true;
  }
  return false;
}

export function normalizeMcpClientsPayload(raw: unknown, toolsRaw?: unknown): McpClientEntry[] {
  const obj = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const list = Array.isArray(raw)
    ? raw
    : Array.isArray(obj.clients)
      ? obj.clients
      : Array.isArray(obj.servers)
        ? obj.servers
        : Array.isArray(obj.mcpClients)
          ? obj.mcpClients
          : [];

  const toolsObj = (toolsRaw && typeof toolsRaw === "object" ? toolsRaw : {}) as Record<string, unknown>;
  const serverStatusById = new Map<string, { ok: boolean; toolCount: number }>();
  if (Array.isArray(toolsObj.servers)) {
    for (const s of toolsObj.servers) {
      if (!s || typeof s !== "object") continue;
      const sr = s as Record<string, unknown>;
      const sid = String(sr.id ?? "").trim();
      if (!sid) continue;
      serverStatusById.set(sid, {
        ok: sr.ok === true || sr.connected === true,
        toolCount: Math.max(0, Math.round(Number(sr.toolCount ?? 0) || 0))
      });
    }
  }
  const toolCountByServerId = new Map<string, number>();
  if (Array.isArray(toolsObj.tools)) {
    for (const item of toolsObj.tools) {
      if (!item || typeof item !== "object") continue;
      const tr = item as Record<string, unknown>;
      const sid = String(tr.serverId ?? "").trim();
      if (!sid) continue;
      toolCountByServerId.set(sid, (toolCountByServerId.get(sid) ?? 0) + 1);
    }
  }

  const out: McpClientEntry[] = [];
  for (let i = 0; i < list.length; i += 1) {
    const item = list[i];
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const name = String(rec.name ?? rec.id ?? "").trim();
    if (!name) continue;
    const id = String(rec.id ?? `mcp-${i}`).trim() || `mcp-${i}`;
    const rawEndpoint = String(
      rec.endpoint ??
        rec.url ??
        (Array.isArray(rec.args)
          ? [rec.command, ...rec.args].filter(Boolean).join(" ")
          : rec.command) ??
        ""
    ).trim();
    const enabled = rec.enabled !== false;
    const mergedServerStatus = serverStatusById.get(id);
    const mergedToolsCount = toolCountByServerId.get(id);
    const rawStatus = String(rec.status ?? "").toLowerCase();
    const status: McpClientStatus = !enabled
      ? "disabled"
      : rawStatus === "connected" || rec.connected === true || mergedServerStatus?.ok === true
        ? "connected"
        : rawStatus === "disabled"
          ? "disabled"
          : "disconnected";
    const baseToolCount = Array.isArray(rec.tools)
      ? rec.tools.length
      : Math.max(0, Math.round(Number(rec.toolCount ?? rec.toolsCount ?? 0) || 0));
    const toolCount =
      mergedToolsCount !== undefined
        ? mergedToolsCount
        : mergedServerStatus && mergedServerStatus.toolCount > baseToolCount
          ? mergedServerStatus.toolCount
          : baseToolCount;

    out.push({
      id,
      name,
      endpoint: sanitizeEndpointDisplay(rawEndpoint),
      enabled,
      status,
      toolCount,
      hasSecret: hasAnySecretField(rec)
    });
  }
  return out;
}

export function normalizeCdpStatusPayload(raw: unknown): CdpStatusInfo {
  const obj = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const ready = Boolean(obj.ready ?? obj.connected ?? obj.available ?? obj.active);
  const browser = typeof obj.browser === "string" && obj.browser.trim() ? obj.browser.trim() : undefined;
  const port = typeof obj.port === "number" && Number.isFinite(obj.port) ? obj.port : undefined;
  const tabCount =
    typeof obj.tabCount === "number" && Number.isFinite(obj.tabCount)
      ? obj.tabCount
      : Array.isArray(obj.tabs)
        ? obj.tabs.length
        : undefined;
  return { ready, browser, port, tabCount };
}

function readLocalStorageJson<T>(key: string): T | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return null;
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function writeLocalStorageJson(key: string, value: unknown): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Ignore storage quota errors
  }
}

function categoryIcon(category: PlaybookCategory): React.ReactNode {
  switch (category) {
    case "messaging":
      return <MessageSquare size={13} color="#38bdf8" />;
    case "browser":
      return <Globe size={13} color="#10b981" />;
    case "editor":
      return <Code2 size={13} color="#a855f7" />;
    case "finder":
      return <Folder size={13} color="#fbbf24" />;
    case "custom":
    default:
      return <Sparkles size={13} color="#7dd3fc" />;
  }
}

export const PlaybooksAndToolsPanel: React.FC<PlaybooksAndToolsPanelProps> = ({
  lang,
  initialState,
  initialPreviewMode = false
}) => {
  const t = UI_TEXT[lang];
  const [playbooks, setPlaybooks] = useState<PlaybookEntry[]>(() =>
    initialState?.playbooks ? initialState.playbooks : getDefaultPlaybooks(lang)
  );
  const [mcpClients, setMcpClients] = useState<McpClientEntry[]>(() => initialState?.mcpClients ?? []);
  const [cdp, setCdp] = useState<CdpStatusInfo>(() => initialState?.cdp ?? { ready: false });
  const [localPreview, setLocalPreview] = useState(initialPreviewMode);
  const [loading, setLoading] = useState(false);
  const [feedback, setFeedback] = useState<{ kind: "ok" | "preview" | "err"; text: string } | null>(null);

  // Add Playbook form
  const [addingPlaybook, setAddingPlaybook] = useState(false);
  const [pbName, setPbName] = useState("");
  const [pbApps, setPbApps] = useState("");
  const [pbShortcut, setPbShortcut] = useState("");
  const [savingPlaybook, setSavingPlaybook] = useState(false);

  // Add MCP Tool form
  const [addingMcp, setAddingMcp] = useState(false);
  const [mcpName, setMcpName] = useState("");
  const [mcpEndpoint, setMcpEndpoint] = useState("");
  const [mcpSecretInput, setMcpSecretInput] = useState("");
  const [savingMcp, setSavingMcp] = useState(false);

  const showTransientFeedback = useCallback((kind: "ok" | "preview" | "err", text: string) => {
    setFeedback({ kind, text });
    setTimeout(() => {
      setFeedback((prev) => (prev?.text === text ? null : prev));
    }, 2600);
  }, []);

  const loadAll = useCallback(async () => {
    setLoading(true);
    try {
      const [pbRes, mcpRes, mcpToolsRes, cdpRes] = await Promise.all([
        fetch("/api/playbooks?includeDisabled=true").catch(() => null),
        fetch("/api/mcp-clients").catch(() => null),
        fetch("/api/mcp-clients/tools").catch(() => null),
        fetch("/api/cdp/status").catch(() => null)
      ]);

      let anyLive = false;

      if (pbRes && pbRes.ok) {
        const json = (await pbRes.json().catch(() => null)) as unknown;
        setPlaybooks(normalizePlaybooksPayload(json, lang));
        anyLive = true;
      } else {
        const cachedPb = readLocalStorageJson<PlaybookEntry[]>(PLAYBOOKS_PREVIEW_KEY);
        if (Array.isArray(cachedPb) && cachedPb.length > 0) {
          setPlaybooks(cachedPb);
        } else {
          setPlaybooks(getDefaultPlaybooks(lang));
        }
      }

      if (mcpRes && mcpRes.ok) {
        const json = (await mcpRes.json().catch(() => null)) as unknown;
        const toolsJson =
          mcpToolsRes && mcpToolsRes.ok ? ((await mcpToolsRes.json().catch(() => null)) as unknown) : undefined;
        setMcpClients(normalizeMcpClientsPayload(json, toolsJson));
        anyLive = true;
      } else {
        const cachedMcp = readLocalStorageJson<McpClientEntry[]>(MCP_PREVIEW_KEY);
        if (Array.isArray(cachedMcp)) {
          setMcpClients(normalizeMcpClientsPayload(cachedMcp));
        }
      }

      if (cdpRes && cdpRes.ok) {
        const json = (await cdpRes.json().catch(() => null)) as unknown;
        setCdp(normalizeCdpStatusPayload(json));
        anyLive = true;
      } else {
        setCdp({ ready: false });
      }

      setLocalPreview(!anyLive);
    } catch {
      setLocalPreview(true);
    } finally {
      setLoading(false);
    }
  }, [lang]);

  useEffect(() => {
    if (!initialState) {
      void loadAll();
    }
  }, [initialState, loadAll]);

  const recheckCdp = async () => {
    setLoading(true);
    try {
      const res = await fetch("/api/cdp/status").catch(() => null);
      if (res && res.ok) {
        const json = (await res.json().catch(() => null)) as unknown;
        setCdp(normalizeCdpStatusPayload(json));
      } else {
        setCdp({ ready: false });
      }
    } catch {
      setCdp({ ready: false });
    } finally {
      setLoading(false);
    }
  };

  const persistPlaybookChange = async (nextList: PlaybookEntry[], changed: PlaybookEntry) => {
    setPlaybooks(nextList);
    try {
      const res = await fetch("/api/playbooks", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ playbook: changed, playbooks: nextList })
      });
      if (res.status === 404) {
        setLocalPreview(true);
        writeLocalStorageJson(PLAYBOOKS_PREVIEW_KEY, nextList);
        showTransientFeedback("preview", t.playbooksPreviewNotice);
        return;
      }
      if (!res.ok) {
        const err = (await res.json().catch(() => ({}))) as { error?: string };
        showTransientFeedback("err", err.error ?? `HTTP ${res.status}`);
        return;
      }
      const data = (await res.json().catch(() => null)) as unknown;
      if (data && typeof data === "object" && ("playbooks" in data || Array.isArray(data))) {
        setPlaybooks(normalizePlaybooksPayload(data, lang));
      }
      setLocalPreview(false);
      showTransientFeedback("ok", t.playbooksSavedNotice);
    } catch {
      setLocalPreview(true);
      writeLocalStorageJson(PLAYBOOKS_PREVIEW_KEY, nextList);
      showTransientFeedback("preview", t.playbooksPreviewNotice);
    }
  };

  const handleTogglePlaybook = (id: string) => {
    const nextList = playbooks.map((pb) => (pb.id === id ? { ...pb, enabled: !pb.enabled } : pb));
    const changed = nextList.find((pb) => pb.id === id);
    if (changed) {
      void persistPlaybookChange(nextList, changed);
    }
  };

  const handleCreatePlaybook = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanName = pbName.trim();
    const cleanShortcut = pbShortcut.trim();
    if (!cleanName || !cleanShortcut) {
      showTransientFeedback("err", t.playbooksValidationErr);
      return;
    }
    setSavingPlaybook(true);
    try {
      const apps = pbApps
        .split(/[,，]/)
        .map((s) => s.trim())
        .filter(Boolean);
      const entry: PlaybookEntry = {
        id: `custom-${Date.now()}`,
        name: cleanName,
        category: inferCategory("custom", apps),
        apps,
        shortcutHint: cleanShortcut,
        enabled: true,
        builtIn: false
      };
      await persistPlaybookChange([entry, ...playbooks], entry);
      setPbName("");
      setPbApps("");
      setPbShortcut("");
      setAddingPlaybook(false);
    } finally {
      setSavingPlaybook(false);
    }
  };

  const persistMcpClient = async (
    nextList: McpClientEntry[],
    payload: Record<string, unknown>
  ) => {
    // Store only sanitized metadata in UI state & local preview (never raw secrets)
    const sanitizedList = nextList.map((item) => ({
      ...item,
      endpoint: sanitizeEndpointDisplay(item.endpoint)
    }));
    setMcpClients(sanitizedList);

    try {
      const res = await fetch("/api/mcp-clients", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
      });
      if (res.status === 404) {
        setLocalPreview(true);
        writeLocalStorageJson(MCP_PREVIEW_KEY, sanitizedList);
        showTransientFeedback("preview", t.mcpPreviewNotice);
        return;
      }
      if (!res.ok) {
        const err = (await res.json().catch(() => ({}))) as { error?: string };
        showTransientFeedback("err", err.error ?? `HTTP ${res.status}`);
        return;
      }
      const data = (await res.json().catch(() => null)) as unknown;
      if (data && typeof data === "object" && ("clients" in data || "servers" in data || "mcpClients" in data || Array.isArray(data))) {
        const toolsRes = await fetch("/api/mcp-clients/tools").catch(() => null);
        const toolsJson = toolsRes && toolsRes.ok ? ((await toolsRes.json().catch(() => null)) as unknown) : undefined;
        setMcpClients(normalizeMcpClientsPayload(data, toolsJson));
      }
      setLocalPreview(false);
      showTransientFeedback("ok", t.mcpSavedNotice);
    } catch {
      setLocalPreview(true);
      writeLocalStorageJson(MCP_PREVIEW_KEY, sanitizedList);
      showTransientFeedback("preview", t.mcpPreviewNotice);
    }
  };

  const handleToggleMcp = (id: string) => {
    const nextList = mcpClients.map((c) => {
      if (c.id !== id) return c;
      const nextEnabled = !c.enabled;
      return {
        ...c,
        enabled: nextEnabled,
        status: (nextEnabled ? "disconnected" : "disabled") as McpClientStatus
      };
    });
    const target = nextList.find((c) => c.id === id);
    if (target) {
      void persistMcpClient(nextList, { action: "toggle", id: target.id, enabled: target.enabled });
    }
  };

  const handleAddMcp = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanName = mcpName.trim();
    const cleanEndpoint = mcpEndpoint.trim();
    if (!cleanName || !cleanEndpoint) {
      showTransientFeedback("err", t.mcpValidationErr);
      return;
    }
    setSavingMcp(true);
    const hasSecret = mcpSecretInput.trim().length > 0;
    const rawSecret = mcpSecretInput.trim();
    // Clear secret input immediately so it never lingers in component state
    setMcpSecretInput("");
    try {
      const entry: McpClientEntry = {
        id: `mcp-${Date.now()}`,
        name: cleanName,
        endpoint: sanitizeEndpointDisplay(cleanEndpoint),
        enabled: true,
        status: "disconnected",
        toolCount: 0,
        hasSecret
      };
      await persistMcpClient([...mcpClients, entry], {
        name: cleanName,
        endpoint: cleanEndpoint,
        enabled: true,
        ...(hasSecret ? { authToken: rawSecret } : {})
      });
      setMcpName("");
      setMcpEndpoint("");
      setAddingMcp(false);
    } finally {
      setSavingMcp(false);
    }
  };

  const mcpStatusLabel = (status: McpClientStatus) => {
    switch (status) {
      case "connected":
        return t.mcpStatusConnected;
      case "disabled":
        return t.mcpStatusDisabled;
      case "disconnected":
      default:
        return t.mcpStatusDisconnected;
    }
  };

  return (
    <section className="console-card">
      <div className="console-card-header">
        <div>
          <div className="console-card-title-row">
            <Wrench size={16} color="#38bdf8" />
            <h2 className="console-card-title">{t.toolsPanelTitle}</h2>
            <span className={`console-pill ${localPreview ? "warn" : "info"}`}>
              {localPreview ? t.toolsPreviewBadge : t.toolsSyncedBadge}
            </span>
          </div>
          <p className="console-card-subtitle">{t.toolsPanelSubtitle}</p>
        </div>

        <button
          type="button"
          className="console-btn ghost"
          onClick={() => void loadAll()}
          disabled={loading}
        >
          <RefreshCw size={12} className={loading ? "spin-icon" : ""} />
          {t.toolsRefreshBtn}
        </button>
      </div>

      {feedback && (
        <div
          className={`guardrail-feedback ${feedback.kind}`}
          role={feedback.kind === "err" ? "alert" : "status"}
        >
          {feedback.kind === "err" ? <AlertCircle size={13} /> : <CheckCircle2 size={13} />}
          <span>{feedback.text}</span>
        </div>
      )}

      {/* CDP Fast Browser Direct Channel Status Card */}
      <div className={`tools-cdp-card ${cdp.ready ? "ready" : "inactive"}`}>
        <div className="tools-cdp-left">
          <div className="tools-cdp-title-row">
            <Chrome size={15} color={cdp.ready ? "var(--od-success-text)" : "var(--od-text-muted)"} />
            <span className="tools-cdp-title">{t.cdpTitle}</span>
            <span className={`console-pill ${cdp.ready ? "success" : "muted"}`}>
              {cdp.ready ? t.cdpReadyBadge : t.cdpInactiveBadge}
            </span>
            {cdp.ready && cdp.browser && (
              <span className="console-pill info">
                {cdp.browser}
                {cdp.port ? ` :${cdp.port}` : ""}
              </span>
            )}
            {cdp.ready && typeof cdp.tabCount === "number" && (
              <span className="console-pill muted">
                {cdp.tabCount} {t.cdpTabsUnit}
              </span>
            )}
          </div>
          <p className="tools-cdp-desc">{cdp.ready ? t.cdpReadyDesc : t.cdpInactiveHint}</p>
        </div>

        <button
          type="button"
          className="console-btn ghost"
          onClick={() => void recheckCdp()}
          disabled={loading}
        >
          <RefreshCw size={11} className={loading ? "spin-icon" : ""} />
          {t.cdpRecheckBtn}
        </button>
      </div>

      {/* 2-Column Grid: App Shortcut Playbooks + External MCP Tools */}
      <div className="tools-two-col">
        {/* Left: App Shortcut Playbooks */}
        <div className="tools-subcard">
          <div className="tools-subcard-header">
            <div>
              <div className="tools-subcard-title">
                <Zap size={15} color="#38bdf8" />
                <span>{t.playbooksTitle}</span>
                <span className="console-pill info">{playbooks.filter((p) => p.enabled).length}</span>
              </div>
              <p className="tools-subcard-desc">{t.playbooksDesc}</p>
            </div>
            <button
              type="button"
              className="console-btn"
              onClick={() => setAddingPlaybook((v) => !v)}
            >
              <Plus size={12} />
              {addingPlaybook ? t.playbooksCancelBtn : t.playbooksNewBtn}
            </button>
          </div>

          {addingPlaybook && (
            <form className="tools-inline-form" onSubmit={(e) => void handleCreatePlaybook(e)}>
              <input
                type="text"
                className="guardrail-input"
                value={pbName}
                onChange={(e) => setPbName(e.target.value)}
                placeholder={t.playbooksNamePlaceholder}
              />
              <input
                type="text"
                className="guardrail-input"
                value={pbApps}
                onChange={(e) => setPbApps(e.target.value)}
                placeholder={t.playbooksAppPlaceholder}
              />
              <input
                type="text"
                className="guardrail-input"
                value={pbShortcut}
                onChange={(e) => setPbShortcut(e.target.value)}
                placeholder={t.playbooksShortcutPlaceholder}
              />
              <div className="tools-form-actions">
                <button
                  type="button"
                  className="console-btn ghost"
                  onClick={() => setAddingPlaybook(false)}
                >
                  {t.playbooksCancelBtn}
                </button>
                <button type="submit" className="console-btn primary" disabled={savingPlaybook}>
                  {savingPlaybook ? t.playbooksSavingBtn : t.playbooksSaveBtn}
                </button>
              </div>
            </form>
          )}

          <div className="tools-items-list">
            {playbooks.map((pb) => (
              <div key={pb.id} className={`tools-item-row ${pb.enabled ? "enabled" : "paused"}`}>
                <div className="tools-item-main">
                  <div className="tools-item-title-row">
                    {categoryIcon(pb.category)}
                    <span className="tools-item-name">{pb.name}</span>
                    <span className="console-pill muted">
                      {pb.builtIn ? t.playbooksBuiltinBadge : t.playbooksCustomBadge}
                    </span>
                  </div>
                  {pb.apps.length > 0 && (
                    <div className="tools-app-chips">
                      {pb.apps.map((app) => (
                        <span key={app} className="tools-app-chip">
                          {app}
                        </span>
                      ))}
                    </div>
                  )}
                  <div className="tools-shortcut-line">{pb.shortcutHint}</div>
                </div>

                <button
                  type="button"
                  className={`tools-toggle-btn ${pb.enabled ? "on" : "off"}`}
                  onClick={() => handleTogglePlaybook(pb.id)}
                  aria-pressed={pb.enabled}
                >
                  {pb.enabled ? t.playbooksEnabledLabel : t.playbooksDisabledLabel}
                </button>
              </div>
            ))}
          </div>
        </div>

        {/* Right: External MCP Tool Extensions */}
        <div className="tools-subcard">
          <div className="tools-subcard-header">
            <div>
              <div className="tools-subcard-title">
                <Plug size={15} color="#a855f7" />
                <span>{t.mcpToolsTitle}</span>
                <span className="console-pill muted">{mcpClients.length}</span>
              </div>
              <p className="tools-subcard-desc">{t.mcpToolsDesc}</p>
            </div>
            <button type="button" className="console-btn" onClick={() => setAddingMcp((v) => !v)}>
              <Plus size={12} />
              {addingMcp ? t.mcpCancelBtn : t.mcpAddBtn}
            </button>
          </div>

          {addingMcp && (
            <form className="tools-inline-form" onSubmit={(e) => void handleAddMcp(e)}>
              <input
                type="text"
                className="guardrail-input"
                value={mcpName}
                onChange={(e) => setMcpName(e.target.value)}
                placeholder={t.mcpNamePlaceholder}
              />
              <input
                type="text"
                className="guardrail-input"
                value={mcpEndpoint}
                onChange={(e) => setMcpEndpoint(e.target.value)}
                placeholder={t.mcpEndpointPlaceholder}
              />
              <input
                type="password"
                className="guardrail-input"
                value={mcpSecretInput}
                onChange={(e) => setMcpSecretInput(e.target.value)}
                placeholder={t.mcpAuthPlaceholder}
                autoComplete="off"
              />
              <div className="tools-form-actions">
                <button
                  type="button"
                  className="console-btn ghost"
                  onClick={() => {
                    setAddingMcp(false);
                    setMcpSecretInput("");
                  }}
                >
                  {t.mcpCancelBtn}
                </button>
                <button type="submit" className="console-btn primary" disabled={savingMcp}>
                  {t.mcpSaveBtn}
                </button>
              </div>
            </form>
          )}

          <div className="tools-items-list">
            {mcpClients.length === 0 ? (
              <div className="guardrail-tags-wrap">
                <div className="guardrail-empty-hint">{t.mcpEmptyHint}</div>
              </div>
            ) : (
              mcpClients.map((client) => (
                <div
                  key={client.id}
                  className={`tools-item-row ${client.enabled ? "enabled" : "paused"}`}
                >
                  <div className="tools-item-main">
                    <div className="tools-item-title-row">
                      <Plug size={13} color={client.status === "connected" ? "var(--od-success-text)" : "var(--od-text-muted)"} />
                      <span className="tools-item-name">{client.name}</span>
                      <span
                        className={`console-pill ${
                          client.status === "connected"
                            ? "success"
                            : client.status === "disabled"
                              ? "muted"
                              : "warn"
                        }`}
                      >
                        {mcpStatusLabel(client.status)}
                      </span>
                      <span className="console-pill info">
                        {client.toolCount} {t.mcpToolsCountUnit}
                      </span>
                    </div>
                    {client.endpoint && (
                      <div className="tools-endpoint-line">{sanitizeEndpointDisplay(client.endpoint)}</div>
                    )}
                    {client.hasSecret && (
                      <div className="tools-secret-badge">
                        <Lock size={10} />
                        <span>{t.mcpSecretProtectedBadge}</span>
                      </div>
                    )}
                  </div>

                  <button
                    type="button"
                    className={`tools-toggle-btn ${client.enabled ? "on" : "off"}`}
                    onClick={() => handleToggleMcp(client.id)}
                    aria-pressed={client.enabled}
                  >
                    {client.enabled ? t.playbooksEnabledLabel : t.playbooksDisabledLabel}
                  </button>
                </div>
              ))
            )}
          </div>
        </div>
      </div>
    </section>
  );
};
