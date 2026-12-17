import { AlertCircle, CheckCircle2, Route } from "lucide-react";
import React, { useCallback, useEffect, useState } from "react";
import { UI_TEXT, type UILanguage } from "../i18n";

export type RouterStrategy = "balanced" | "fastest" | "accuracy" | "cost";

export interface RouterConfigState {
  enabled: boolean;
  strategy: RouterStrategy;
}

export const ROUTER_CONFIG_UPDATED_EVENT = "opendive:router-config-updated";
const ROUTER_CONFIG_PREVIEW_KEY = "opendive.routerConfig.preview";

export function normalizeRouterStrategyValue(raw: unknown): RouterStrategy {
  const s = String(raw ?? "").toLowerCase();
  if (s === "fast" || s === "fastest" || s === "latency" || s === "speed") return "fastest";
  if (s === "accuracy" || s === "accurate" || s === "highest_accuracy" || s === "quality") {
    return "accuracy";
  }
  if (s === "cost" || s === "lowest_cost" || s === "cheap" || s === "economy") return "cost";
  return "balanced";
}

export function normalizeRouterConfigPayload(raw: unknown): RouterConfigState {
  const obj = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const inner =
    obj.config && typeof obj.config === "object" && !Array.isArray(obj.config)
      ? (obj.config as Record<string, unknown>)
      : obj;
  return {
    enabled: Boolean(inner.enabled ?? inner.smartRoutingEnabled),
    strategy: normalizeRouterStrategyValue(inner.strategy)
  };
}

function readRouterPreview(): RouterConfigState | null {
  try {
    if (typeof window === "undefined") return null;
    const raw = window.localStorage.getItem(ROUTER_CONFIG_PREVIEW_KEY);
    if (!raw) return null;
    return normalizeRouterConfigPayload(JSON.parse(raw));
  } catch {
    return null;
  }
}

function writeRouterPreview(cfg: RouterConfigState): void {
  try {
    if (typeof window === "undefined") return;
    window.localStorage.setItem(ROUTER_CONFIG_PREVIEW_KEY, JSON.stringify(cfg));
  } catch {
    // Ignore storage quota errors
  }
}

interface SmartRouterControlProps {
  lang: UILanguage;
  variant?: "compact" | "settings";
  initialConfig?: RouterConfigState;
}

export const SmartRouterControl: React.FC<SmartRouterControlProps> = ({
  lang,
  variant = "compact",
  initialConfig
}) => {
  const t = UI_TEXT[lang];
  const [config, setConfig] = useState<RouterConfigState>(
    () => initialConfig ?? { enabled: false, strategy: "balanced" }
  );
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

  const showNotice = useCallback((kind: "ok" | "err", text: string) => {
    setNotice({ kind, text });
    setTimeout(() => {
      setNotice((prev) => (prev?.text === text ? null : prev));
    }, 3000);
  }, []);

  const loadConfig = useCallback(async () => {
    try {
      const res = await fetch("/api/router/config");
      if (res.ok) {
        const json = (await res.json().catch(() => null)) as unknown;
        setConfig(normalizeRouterConfigPayload(json));
      } else if (res.status === 404) {
        const cached = readRouterPreview();
        if (cached) setConfig(cached);
      }
    } catch {
      const cached = readRouterPreview();
      if (cached) setConfig(cached);
    }
  }, []);

  useEffect(() => {
    if (!initialConfig) {
      void loadConfig();
    }
    if (typeof window === "undefined") return;
    const onExternalUpdate = (ev: Event) => {
      const detail = (ev as CustomEvent<RouterConfigState>).detail;
      if (detail) setConfig(detail);
    };
    window.addEventListener(ROUTER_CONFIG_UPDATED_EVENT, onExternalUpdate);
    return () => window.removeEventListener(ROUTER_CONFIG_UPDATED_EVENT, onExternalUpdate);
  }, [initialConfig, loadConfig]);

  const updateConfig = async (patch: Partial<RouterConfigState>) => {
    const prev = config;
    const next: RouterConfigState = { ...config, ...patch };
    setConfig(next);
    setSaving(true);
    try {
      const res = await fetch("/api/router/config", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(next)
      });
      if (res.status === 404) {
        writeRouterPreview(next);
        if (typeof window !== "undefined") {
          window.dispatchEvent(new CustomEvent(ROUTER_CONFIG_UPDATED_EVENT, { detail: next }));
        }
        showNotice("ok", t.routerSavedNotice);
        return;
      }
      const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      if (!res.ok) {
        setConfig(prev);
        showNotice("err", typeof json?.error === "string" && json.error ? json.error : `HTTP ${res.status}`);
        return;
      }
      const committed = normalizeRouterConfigPayload(json ?? next);
      setConfig(committed);
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent(ROUTER_CONFIG_UPDATED_EVENT, { detail: committed }));
      }
      showNotice("ok", t.routerSavedNotice);
    } catch (err) {
      setConfig(prev);
      showNotice("err", err instanceof Error ? err.message : t.actionFailed);
    } finally {
      setSaving(false);
    }
  };

  const strategies: Array<[RouterStrategy, string]> = [
    ["balanced", t.routerStrategyBalanced],
    ["fastest", t.routerStrategyFastest],
    ["cost", t.routerStrategyCost],
    ["accuracy", t.routerStrategyAccuracy]
  ];

  return (
    <div className={`router-control-block ${variant}`}>
      <div className="router-control-top">
        <div className="router-control-label">
          <Route size={13} color="#38bdf8" />
          <span>{t.routerSectionTitle}</span>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={config.enabled}
          className={`tools-toggle-btn ${config.enabled ? "on" : "off"}`}
          disabled={saving}
          onClick={() => void updateConfig({ enabled: !config.enabled })}
        >
          {config.enabled ? t.enabled : t.disabled}
        </button>
      </div>

      {variant === "settings" && (
        <p className="router-control-hint">{t.routerSectionDesc}</p>
      )}

      <div className="mode-seg-group" role="group" aria-label={t.routerStrategyLabel}>
        {strategies.map(([key, label]) => (
          <button
            key={key}
            type="button"
            className={`mode-seg-btn ${config.strategy === key ? "active" : ""}`}
            disabled={saving}
            onClick={() => void updateConfig({ strategy: key })}
          >
            {label}
          </button>
        ))}
      </div>

      {notice && (
        <div className={`router-control-notice ${notice.kind}`} role="status">
          {notice.kind === "err" ? <AlertCircle size={11} /> : <CheckCircle2 size={11} />}
          <span>{notice.text}</span>
        </div>
      )}
    </div>
  );
};
