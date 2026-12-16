// GuardrailsPanel — Visual App-Level Guardrails Configuration
// Connects to GET/POST /api/guardrails with graceful 404 local-preview fallback.

import {
  AlertCircle,
  CheckCircle2,
  EyeOff,
  Plus,
  RefreshCw,
  Save,
  ShieldAlert,
  ShieldCheck,
  X
} from "lucide-react";
import React, { useCallback, useEffect, useState } from "react";
import { UI_TEXT, type UILanguage } from "../i18n";

export interface AppGuardrailsConfig {
  confirmApps: string[];
  blockedApps: string[];
  updatedAt?: number;
}

export interface GuardrailsPanelProps {
  lang: UILanguage;
  initialConfig?: AppGuardrailsConfig;
  initialPreviewMode?: boolean;
}

export const GUARDRAILS_PREVIEW_STORAGE_KEY = "opendive.guardrails.preview";

export interface GuardrailPreset {
  id: string;
  label: Record<UILanguage, string>;
  rules: string[];
}

export const DEFAULT_SENSITIVE_PRESETS: readonly GuardrailPreset[] = [
  { id: "lark", label: { "zh-CN": "飞书 / Lark", "en-US": "Lark / Feishu" }, rules: ["Lark", "Feishu", "飞书"] },
  { id: "wechat", label: { "zh-CN": "微信 / WeChat", "en-US": "WeChat" }, rules: ["WeChat", "微信"] },
  { id: "slack", label: { "zh-CN": "Slack", "en-US": "Slack" }, rules: ["Slack"] },
  { id: "mail", label: { "zh-CN": "邮件 / Mail", "en-US": "Mail" }, rules: ["Mail"] },
  { id: "terminal", label: { "zh-CN": "终端 / Terminal", "en-US": "Terminal" }, rules: ["Terminal"] }
];

export const DEFAULT_BLOCKED_PRESETS: readonly GuardrailPreset[] = [
  { id: "photos", label: { "zh-CN": "照片 / Photos", "en-US": "Photos" }, rules: ["Photos"] },
  { id: "notes", label: { "zh-CN": "备忘录 / Notes", "en-US": "Notes" }, rules: ["Notes"] },
  { id: "1password", label: { "zh-CN": "1Password", "en-US": "1Password" }, rules: ["1Password"] },
  { id: "bitwarden", label: { "zh-CN": "Bitwarden", "en-US": "Bitwarden" }, rules: ["Bitwarden"] },
  { id: "terminal", label: { "zh-CN": "终端 / Terminal", "en-US": "Terminal" }, rules: ["Terminal"] }
];

function sanitizeAppList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    const clean = String(item ?? "").trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out;
}

export function normalizeGuardrailsPayload(raw: unknown): AppGuardrailsConfig {
  const obj = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const inner =
    obj.guardrails && typeof obj.guardrails === "object"
      ? (obj.guardrails as Record<string, unknown>)
      : obj.config && typeof obj.config === "object"
        ? (obj.config as Record<string, unknown>)
        : obj;

  const confirmApps = sanitizeAppList(
    inner.confirmApps ?? inner.alwaysConfirmApps ?? inner.sensitiveApps ?? inner.confirm_apps
  );
  const blockedApps = sanitizeAppList(
    inner.blockedApps ?? inner.privacyBlockedApps ?? inner.privacyApps ?? inner.blocked_apps
  );
  const updatedAt = typeof inner.updatedAt === "number" ? inner.updatedAt : undefined;

  return { confirmApps, blockedApps, updatedAt };
}

export function addGuardrailApp(list: string[], candidate: string): string[] {
  const clean = candidate.trim();
  if (!clean) return list;
  const lower = clean.toLowerCase();
  if (list.some((item) => item.toLowerCase() === lower)) {
    return list;
  }
  return [...list, clean];
}

export function addGuardrailApps(list: string[], candidates: readonly string[]): string[] {
  let next = list;
  for (const candidate of candidates) {
    next = addGuardrailApp(next, candidate);
  }
  return next;
}

export function isGuardrailPresetApplied(list: string[], preset: GuardrailPreset): boolean {
  if (preset.rules.length === 0) return false;
  const existing = new Set(list.map((item) => item.trim().toLowerCase()));
  return preset.rules.every((rule) => existing.has(rule.trim().toLowerCase()));
}

export function removeGuardrailApp(list: string[], target: string): string[] {
  const lower = target.toLowerCase();
  return list.filter((item) => item.toLowerCase() !== lower);
}

function readLocalPreview(): AppGuardrailsConfig | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(GUARDRAILS_PREVIEW_STORAGE_KEY);
    if (!raw) return null;
    return normalizeGuardrailsPayload(JSON.parse(raw));
  } catch {
    return null;
  }
}

function writeLocalPreview(config: AppGuardrailsConfig): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(
      GUARDRAILS_PREVIEW_STORAGE_KEY,
      JSON.stringify({ ...config, updatedAt: Date.now() })
    );
  } catch {
    // Ignore storage quota or private mode errors
  }
}

export const GuardrailsPanel: React.FC<GuardrailsPanelProps> = ({
  lang,
  initialConfig,
  initialPreviewMode = false
}) => {
  const t = UI_TEXT[lang];
  const [confirmApps, setConfirmApps] = useState<string[]>(() =>
    sanitizeAppList(initialConfig?.confirmApps ?? [])
  );
  const [blockedApps, setBlockedApps] = useState<string[]>(() =>
    sanitizeAppList(initialConfig?.blockedApps ?? [])
  );
  const [confirmInput, setConfirmInput] = useState("");
  const [blockedInput, setBlockedInput] = useState("");
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [localPreview, setLocalPreview] = useState(initialPreviewMode);
  const [feedback, setFeedback] = useState<{ kind: "ok" | "preview" | "err"; text: string } | null>(null);

  const showTransientFeedback = useCallback((kind: "ok" | "preview" | "err", text: string) => {
    setFeedback({ kind, text });
    setTimeout(() => {
      setFeedback((prev) => (prev?.text === text ? null : prev));
    }, 2800);
  }, []);

  const loadGuardrails = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch("/api/guardrails");
      if (res.status === 404) {
        setLocalPreview(true);
        const cached = readLocalPreview();
        if (cached) {
          setConfirmApps(cached.confirmApps);
          setBlockedApps(cached.blockedApps);
        }
        return;
      }
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        setLocalPreview(false);
        showTransientFeedback("err", body.error ?? `HTTP ${res.status}`);
        return;
      }
      const data = (await res.json()) as unknown;
      const normalized = normalizeGuardrailsPayload(data);
      setConfirmApps(normalized.confirmApps);
      setBlockedApps(normalized.blockedApps);
      setLocalPreview(false);
    } catch {
      setLocalPreview(true);
      const cached = readLocalPreview();
      if (cached) {
        setConfirmApps(cached.confirmApps);
        setBlockedApps(cached.blockedApps);
      }
    } finally {
      setLoading(false);
    }
  }, [showTransientFeedback]);

  useEffect(() => {
    if (!initialConfig) {
      void loadGuardrails();
    }
  }, [initialConfig, loadGuardrails]);

  const handleSave = async () => {
    setSaving(true);
    const payload: AppGuardrailsConfig = {
      confirmApps: sanitizeAppList(confirmApps),
      blockedApps: sanitizeAppList(blockedApps)
    };
    try {
      const res = await fetch("/api/guardrails", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
      });
      if (res.status === 404) {
        setLocalPreview(true);
        writeLocalPreview(payload);
        showTransientFeedback("preview", t.guardrailsPreviewSavedNotice);
        return;
      }
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        setLocalPreview(false);
        showTransientFeedback("err", body.error ?? `HTTP ${res.status}`);
        return;
      }
      const data = (await res.json().catch(() => payload)) as unknown;
      const normalized = normalizeGuardrailsPayload(data);
      if (normalized.confirmApps.length > 0 || normalized.blockedApps.length > 0 || payload.confirmApps.length === 0) {
        setConfirmApps(normalized.confirmApps);
        setBlockedApps(normalized.blockedApps);
      }
      setLocalPreview(false);
      showTransientFeedback("ok", t.guardrailsSavedNotice);
    } catch {
      // Graceful fallback only when server is unreachable
      setLocalPreview(true);
      writeLocalPreview(payload);
      showTransientFeedback("preview", t.guardrailsPreviewSavedNotice);
    } finally {
      setSaving(false);
    }
  };

  const addSensitive = (app: string) => {
    setConfirmApps((prev) => addGuardrailApp(prev, app));
  };

  const addSensitiveRules = (rules: readonly string[]) => {
    setConfirmApps((prev) => addGuardrailApps(prev, rules));
  };

  const addBlocked = (app: string) => {
    setBlockedApps((prev) => addGuardrailApp(prev, app));
  };

  const addBlockedRules = (rules: readonly string[]) => {
    setBlockedApps((prev) => addGuardrailApps(prev, rules));
  };

  const handleConfirmSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!confirmInput.trim()) return;
    addSensitive(confirmInput);
    setConfirmInput("");
  };

  const handleBlockedSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!blockedInput.trim()) return;
    addBlocked(blockedInput);
    setBlockedInput("");
  };

  return (
    <section className="console-card">
      <div className="console-card-header">
        <div>
          <div className="console-card-title-row">
            <ShieldCheck size={16} color="#38bdf8" />
            <h2 className="console-card-title">{t.guardrailsTitle}</h2>
            <span className={`console-pill ${localPreview ? "warn" : "info"}`}>
              {localPreview ? t.guardrailsPreviewBadge : t.guardrailsLiveBadge}
            </span>
          </div>
          <p className="console-card-subtitle">{t.guardrailsSubtitle}</p>
        </div>

        <div className="perms-compact-actions">
          <button
            type="button"
            className="console-btn ghost"
            onClick={() => void loadGuardrails()}
            disabled={loading}
          >
            <RefreshCw size={12} className={loading ? "spin-icon" : ""} />
            {t.guardrailsReloadBtn}
          </button>
          <button
            type="button"
            className="console-btn primary"
            onClick={() => void handleSave()}
            disabled={saving}
          >
            <Save size={12} />
            {saving ? t.guardrailsSavingBtn : t.guardrailsSaveBtn}
          </button>
        </div>
      </div>

      {feedback && (
        <div className={`guardrail-feedback ${feedback.kind}`} role={feedback.kind === "err" ? "alert" : "status"}>
          {feedback.kind === "err" ? <AlertCircle size={13} /> : <CheckCircle2 size={13} />}
          <span>{feedback.text}</span>
        </div>
      )}

      <div className="guardrails-grid">
        {/* Card 1: High-Sensitivity Apps (Always Confirm) */}
        <div className="guardrail-subcard sensitive">
          <div className="guardrail-subcard-header">
            <div className="guardrail-subcard-title">
              <ShieldAlert size={15} color="#fbbf24" />
              <span>{t.guardrailsSensitiveTitle}</span>
              <span className="console-pill warn">{confirmApps.length}</span>
            </div>
            <p className="guardrail-subcard-desc">{t.guardrailsSensitiveDesc}</p>
          </div>

          <form className="guardrail-add-form" onSubmit={handleConfirmSubmit}>
            <input
              type="text"
              className="guardrail-input"
              value={confirmInput}
              onChange={(e) => setConfirmInput(e.target.value)}
              placeholder={t.guardrailsInputPlaceholder}
              aria-label={t.guardrailsSensitiveTitle}
            />
            <button type="submit" className="console-btn">
              <Plus size={12} />
              {t.guardrailsAddBtn}
            </button>
          </form>

          <div className="guardrail-presets-row">
            <span className="guardrail-presets-label">{t.guardrailsPresetsLabel}</span>
            {DEFAULT_SENSITIVE_PRESETS.map((preset) => {
              const exists = isGuardrailPresetApplied(confirmApps, preset);
              return (
                <button
                  key={preset.id}
                  type="button"
                  className={`guardrail-preset-btn ${exists ? "added" : ""}`}
                  onClick={() => addSensitiveRules(preset.rules)}
                  disabled={exists}
                >
                  + {preset.label[lang]}
                </button>
              );
            })}
          </div>

          <div className="guardrail-tags-wrap">
            {confirmApps.length === 0 ? (
              <div className="guardrail-empty-hint">{t.guardrailsEmptyList}</div>
            ) : (
              confirmApps.map((app) => (
                <span key={app} className="guardrail-tag sensitive">
                  <span>{app}</span>
                  <button
                    type="button"
                    className="guardrail-tag-remove"
                    onClick={() => setConfirmApps((prev) => removeGuardrailApp(prev, app))}
                    title={t.guardrailsRemoveTagTitle}
                    aria-label={`${t.guardrailsRemoveTagTitle} ${app}`}
                  >
                    <X size={11} />
                  </button>
                </span>
              ))
            )}
          </div>
        </div>

        {/* Card 2: Privacy-Blocked Apps (No Screen Capture & Control) */}
        <div className="guardrail-subcard blocked">
          <div className="guardrail-subcard-header">
            <div className="guardrail-subcard-title">
              <EyeOff size={15} color="#fb7185" />
              <span>{t.guardrailsBlockedTitle}</span>
              <span className="console-pill muted">{blockedApps.length}</span>
            </div>
            <p className="guardrail-subcard-desc">{t.guardrailsBlockedDesc}</p>
          </div>

          <form className="guardrail-add-form" onSubmit={handleBlockedSubmit}>
            <input
              type="text"
              className="guardrail-input"
              value={blockedInput}
              onChange={(e) => setBlockedInput(e.target.value)}
              placeholder={t.guardrailsInputPlaceholder}
              aria-label={t.guardrailsBlockedTitle}
            />
            <button type="submit" className="console-btn">
              <Plus size={12} />
              {t.guardrailsAddBtn}
            </button>
          </form>

          <div className="guardrail-presets-row">
            <span className="guardrail-presets-label">{t.guardrailsPresetsLabel}</span>
            {DEFAULT_BLOCKED_PRESETS.map((preset) => {
              const exists = isGuardrailPresetApplied(blockedApps, preset);
              return (
                <button
                  key={preset.id}
                  type="button"
                  className={`guardrail-preset-btn ${exists ? "added" : ""}`}
                  onClick={() => addBlockedRules(preset.rules)}
                  disabled={exists}
                >
                  + {preset.label[lang]}
                </button>
              );
            })}
          </div>

          <div className="guardrail-tags-wrap">
            {blockedApps.length === 0 ? (
              <div className="guardrail-empty-hint">{t.guardrailsEmptyList}</div>
            ) : (
              blockedApps.map((app) => (
                <span key={app} className="guardrail-tag blocked">
                  <span>{app}</span>
                  <button
                    type="button"
                    className="guardrail-tag-remove"
                    onClick={() => setBlockedApps((prev) => removeGuardrailApp(prev, app))}
                    title={t.guardrailsRemoveTagTitle}
                    aria-label={`${t.guardrailsRemoveTagTitle} ${app}`}
                  >
                    <X size={11} />
                  </button>
                </span>
              ))
            )}
          </div>
        </div>
      </div>
    </section>
  );
};
