// SkillPacksPanel — Curated Built-In Skill Packs Store & Safe Export/Import
// Connects to GET /api/packs/builtin, POST /api/packs/install/:id,
// POST /api/packs/export, and POST /api/packs/import with graceful 404 degradation.

import {
  AlertCircle,
  Check,
  CheckCircle2,
  Download,
  FileUp,
  Package,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Upload
} from "lucide-react";
import React, { useCallback, useEffect, useRef, useState } from "react";
import { UI_TEXT, type UILanguage } from "../i18n";

export interface SkillPackCounts {
  playbooks: number;
  macros: number;
  workflows: number;
  rules: number;
}

export interface BuiltinSkillPack {
  id: string;
  name: string;
  description: string;
  version: string;
  installed: boolean;
  counts: SkillPackCounts;
  tags?: string[];
}

export interface ParsedSkillPackPreview {
  name: string;
  version?: string;
  counts: SkillPackCounts;
  payload: Record<string, unknown>;
  dryRunOk?: boolean;
  dryRunErrors?: string[];
  dryRunWarnings?: string[];
  dryRunConflicts?: number;
}

export interface SkillPacksPanelProps {
  lang: UILanguage;
  initialPacks?: BuiltinSkillPack[];
  initialImportPreview?: ParsedSkillPackPreview | null;
  initialPreviewMode?: boolean;
  onPackInstalled?: () => Promise<void> | void;
}

const INSTALLED_PACKS_PREVIEW_KEY = "opendive.packs.installed.preview";

export function getDefaultBuiltinPacks(lang: UILanguage): BuiltinSkillPack[] {
  const isEn = lang === "en-US";
  return [
    {
      id: "dev-efficiency-pack",
      name: isEn ? "Developer Efficiency Pack" : "研发工程提效包",
      description: isEn
        ? "IDE command palette playbooks, error clipboard triage macros, and terminal safety rules."
        : "集成代码编辑器快路径、报错剪贴板分析宏与终端高危操作护栏。",
      version: "1.0.0",
      installed: false,
      counts: { playbooks: 3, macros: 3, workflows: 1, rules: 2 },
      tags: isEn ? ["Code", "Safety"] : ["研发提效", "安全护栏"]
    },
    {
      id: "browser-research-pack",
      name: isEn ? "Browser Research & Digest Pack" : "浏览器调研与摘要包",
      description: isEn
        ? "Fast browser tab navigation, multi-page screen summary flows, and structured notes."
        : "提供浏览器多标签快捷导航、网页内容巡检与问屏总结工作流。",
      version: "1.0.0",
      installed: false,
      counts: { playbooks: 3, macros: 2, workflows: 1, rules: 1 },
      tags: isEn ? ["Browser", "Research"] : ["浏览器", "调研"]
    },
    {
      id: "messaging-safe-pack",
      name: isEn ? "Messaging & Safe Comms Pack" : "办公沟通效率包",
      description: isEn
        ? "Quick chat jump playbooks, daily standup summary macros, and messaging guardrails."
        : "包含飞书/Slack 快捷跳转策略、会议摘要宏、消息发送前人工确认规则。",
      version: "1.0.0",
      installed: false,
      counts: { playbooks: 3, macros: 2, workflows: 1, rules: 2 },
      tags: isEn ? ["Messaging", "Summary"] : ["办公沟通", "摘要"]
    }
  ];
}

function toCount(val: unknown): number {
  if (Array.isArray(val)) return val.length;
  const n = typeof val === "number" ? val : Number(val);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : 0;
}

export function normalizeBuiltinPacksPayload(raw: unknown, lang: UILanguage): BuiltinSkillPack[] {
  const obj = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const list = Array.isArray(raw)
    ? raw
    : Array.isArray(obj.packs)
      ? obj.packs
      : Array.isArray(obj.items)
        ? obj.items
        : [];

  const out: BuiltinSkillPack[] = [];
  for (let i = 0; i < list.length; i += 1) {
    const item = list[i];
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const name = String(rec.name ?? rec.title ?? "").trim();
    if (!name) continue;
    const rawCounts = (
      rec.counts && typeof rec.counts === "object" ? rec.counts : rec
    ) as Record<string, unknown>;
    out.push({
      id: String(rec.id ?? `pack-${i}`).trim() || `pack-${i}`,
      name,
      description: String(rec.description ?? rec.summary ?? "").trim(),
      version: String(rec.version ?? "1.0.0").trim() || "1.0.0",
      installed: Boolean(rec.installed),
      counts: {
        playbooks: toCount(rawCounts.playbooks ?? rec.playbooks),
        macros: toCount(rawCounts.macros ?? rec.macros),
        workflows: toCount(rawCounts.workflows ?? rawCounts.flows ?? rec.workflows),
        rules: toCount(rawCounts.rules ?? rawCounts.guardrails ?? rec.rules)
      },
      tags: Array.isArray(rec.tags)
        ? rec.tags.map((tag) => String(tag).trim()).filter(Boolean)
        : undefined
    });
  }

  return out.length > 0 ? out : getDefaultBuiltinPacks(lang);
}

export function parseSkillPackPreview(rawText: string): ParsedSkillPackPreview | null {
  try {
    const parsed = JSON.parse(rawText) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const obj = parsed as Record<string, unknown>;
    const inner =
      obj.pack && typeof obj.pack === "object" && !Array.isArray(obj.pack)
        ? (obj.pack as Record<string, unknown>)
        : obj;

    const hasKnownSection =
      Array.isArray(inner.playbooks) ||
      Array.isArray(inner.macros) ||
      Array.isArray(inner.workflows) ||
      Array.isArray(inner.flows) ||
      typeof inner.name === "string" ||
      typeof inner.schemaVersion === "string" ||
      typeof inner.format === "string";

    if (!hasKnownSection) {
      return null;
    }

    const guardrailsObj =
      inner.guardrails && typeof inner.guardrails === "object" && !Array.isArray(inner.guardrails)
        ? (inner.guardrails as Record<string, unknown>)
        : null;
    const rulesCount = guardrailsObj
      ? toCount(guardrailsObj.confirmApps) + toCount(guardrailsObj.blockedApps)
      : toCount(inner.rules ?? inner.guardrails);

    return {
      name: String(inner.name ?? inner.title ?? "OpenDive Skill Pack").trim() || "OpenDive Skill Pack",
      version: typeof inner.version === "string" ? inner.version : undefined,
      counts: {
        playbooks: toCount(inner.playbooks),
        macros: toCount(inner.macros),
        workflows: toCount(inner.workflows ?? inner.flows),
        rules: rulesCount
      },
      payload: obj
    };
  } catch {
    return null;
  }
}

function readInstalledPreviewIds(): string[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(INSTALLED_PACKS_PREVIEW_KEY);
    const parsed = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(parsed) ? parsed.map((x) => String(x)) : [];
  } catch {
    return [];
  }
}

function writeInstalledPreviewIds(ids: string[]): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(INSTALLED_PACKS_PREVIEW_KEY, JSON.stringify(ids));
  } catch {
    // Ignore storage errors
  }
}

function triggerJsonDownload(filename: string, data: unknown): void {
  if (typeof document === "undefined") return;
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export const SkillPacksPanel: React.FC<SkillPacksPanelProps> = ({
  lang,
  initialPacks,
  initialImportPreview = null,
  initialPreviewMode = false,
  onPackInstalled
}) => {
  const t = UI_TEXT[lang];
  const [packs, setPacks] = useState<BuiltinSkillPack[]>(
    () => initialPacks ?? getDefaultBuiltinPacks(lang)
  );
  const [loading, setLoading] = useState(false);
  const [installingId, setInstallingId] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const [importing, setImporting] = useState(false);
  const [importPreview, setImportPreview] = useState<ParsedSkillPackPreview | null>(
    initialImportPreview
  );
  const [localPreview, setLocalPreview] = useState(initialPreviewMode);
  const [feedback, setFeedback] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const showNotice = useCallback((kind: "ok" | "err", text: string) => {
    setFeedback({ kind, text });
    setTimeout(() => {
      setFeedback((prev) => (prev?.text === text ? null : prev));
    }, 3200);
  }, []);

  const loadPacks = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch("/api/packs/builtin");
      if (res.status === 404) {
        setLocalPreview(true);
        const installedSet = new Set(readInstalledPreviewIds());
        setPacks(
          getDefaultBuiltinPacks(lang).map((p) => ({
            ...p,
            installed: installedSet.has(p.id)
          }))
        );
        return;
      }
      if (res.ok) {
        const json = (await res.json().catch(() => null)) as unknown;
        setPacks(normalizeBuiltinPacksPayload(json, lang));
        setLocalPreview(false);
      }
    } catch {
      setLocalPreview(true);
    } finally {
      setLoading(false);
    }
  }, [lang]);

  useEffect(() => {
    if (!initialPacks) {
      void loadPacks();
    }
  }, [initialPacks, loadPacks]);

  const handleInstallPack = async (packId: string) => {
    setInstallingId(packId);
    try {
      const res = await fetch(`/api/packs/install/${encodeURIComponent(packId)}`, {
        method: "POST"
      });
      if (res.status === 404) {
        setLocalPreview(true);
        setPacks((prev) => {
          const next = prev.map((p) => (p.id === packId ? { ...p, installed: true } : p));
          writeInstalledPreviewIds(next.filter((p) => p.installed).map((p) => p.id));
          return next;
        });
        showNotice("ok", t.packsInstalledNotice);
        return;
      }
      if (!res.ok) {
        const errJson = (await res.json().catch(() => null)) as { error?: string } | null;
        showNotice("err", errJson?.error ?? `HTTP ${res.status}`);
        return;
      }
      setLocalPreview(false);
      setPacks((prev) => {
        const next = prev.map((p) => (p.id === packId ? { ...p, installed: true } : p));
        writeInstalledPreviewIds(next.filter((p) => p.installed).map((p) => p.id));
        return next;
      });
      showNotice("ok", t.packsInstalledNotice);
      await onPackInstalled?.();
    } catch (err) {
      showNotice("err", err instanceof Error ? err.message : t.actionFailed);
    } finally {
      setInstallingId(null);
    }
  };

  const handleExportPack = async () => {
    setExporting(true);
    const fallbackBundle = {
      format: "opendive-skill-pack",
      version: "1.0.0",
      exportedAt: new Date().toISOString(),
      playbooks: [],
      macros: [],
      workflows: []
    };
    try {
      const res = await fetch("/api/packs/export", { method: "POST" });
      if (res.status === 404) {
        setLocalPreview(true);
        triggerJsonDownload("my-skills.opendive-pack.json", fallbackBundle);
        showNotice("ok", t.packsExportedNotice);
        return;
      }
      if (res.ok) {
        const json = (await res.json().catch(() => fallbackBundle)) as Record<string, unknown>;
        const filename =
          typeof json?.filename === "string" && json.filename.trim()
            ? json.filename.trim()
            : "my-skills.opendive-pack.json";
        const payload = json?.pack && typeof json.pack === "object" ? json.pack : json;
        triggerJsonDownload(filename, payload);
        showNotice("ok", t.packsExportedNotice);
      } else {
        const errJson = (await res.json().catch(() => null)) as { error?: string } | null;
        showNotice("err", errJson?.error ?? `HTTP ${res.status}`);
      }
    } catch (err) {
      showNotice("err", err instanceof Error ? err.message : t.actionFailed);
    } finally {
      setExporting(false);
    }
  };

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const preview = parseSkillPackPreview(text);
      if (!preview) {
        showNotice("err", t.packsParseErr);
        setImportPreview(null);
        return;
      }
      const dryRes = await fetch("/api/packs/import", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pack: preview.payload, dryRun: true })
      }).catch(() => null);
      if (!dryRes || dryRes.status === 404) {
        setImportPreview({ ...preview, dryRunOk: true });
        return;
      }
      const dryJson = (await dryRes.json().catch(() => null)) as Record<string, unknown> | null;
      if (!dryRes.ok || dryJson?.ok === false) {
        const errs = Array.isArray(dryJson?.errors)
          ? dryJson.errors.map(String)
          : [String(dryJson?.error ?? `HTTP ${dryRes.status}`)];
        setImportPreview({
          ...preview,
          dryRunOk: false,
          dryRunErrors: errs,
          dryRunWarnings: Array.isArray(dryJson?.warnings) ? dryJson.warnings.map(String) : []
        });
        showNotice("err", `${t.packsDryRunBlockedPrefix}: ${errs[0] ?? t.packsParseErr}`);
        return;
      }
      const summary = (dryJson?.summary ?? {}) as Record<string, unknown>;
      const warnings = Array.isArray(dryJson?.warnings) ? dryJson.warnings.map(String) : [];
      const conflicts = Array.isArray(summary.conflicts) ? summary.conflicts.length : 0;
      setImportPreview({
        ...preview,
        dryRunOk: true,
        dryRunWarnings: warnings,
        dryRunConflicts: conflicts
      });
    } catch {
      showNotice("err", t.packsParseErr);
    } finally {
      e.target.value = "";
    }
  };

  const handleConfirmImport = async () => {
    if (!importPreview || importPreview.dryRunOk === false) return;
    setImporting(true);
    try {
      const res = await fetch("/api/packs/import", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pack: importPreview.payload, dryRun: false })
      });
      if (res.status === 404) {
        setLocalPreview(true);
        setImportPreview(null);
        showNotice("ok", t.packsImportedNotice);
        return;
      }
      if (!res.ok) {
        const errJson = (await res.json().catch(() => null)) as { error?: string } | null;
        showNotice("err", errJson?.error ?? t.packsParseErr);
        return;
      }
      setLocalPreview(false);
      setImportPreview(null);
      showNotice("ok", t.packsImportedNotice);
      await loadPacks();
      await onPackInstalled?.();
    } catch (err) {
      showNotice("err", err instanceof Error ? err.message : t.actionFailed);
    } finally {
      setImporting(false);
    }
  };

  return (
    <section className="console-card">
      <div className="console-card-header">
        <div>
          <div className="console-card-title-row">
            <Package size={16} color="#38bdf8" />
            <h2 className="console-card-title">{t.packsTitle}</h2>
            <span className={`console-pill ${localPreview ? "warn" : "info"}`}>
              {localPreview ? t.packsPreviewBadge : t.packsSyncedBadge}
            </span>
          </div>
          <p className="console-card-subtitle">{t.packsSubtitle}</p>
        </div>

        <button
          type="button"
          className="console-btn ghost"
          onClick={() => void loadPacks()}
          disabled={loading}
        >
          <RefreshCw size={12} className={loading ? "spin-icon" : ""} />
          {t.packsRefreshBtn}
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

      {/* Built-in 3 Curated Productivity Packs */}
      <div className="tools-subcard">
        <div className="tools-subcard-header">
          <div>
            <div className="tools-subcard-title">
              <Sparkles size={14} color="#a855f7" />
              <span>{t.packsBuiltinTitle}</span>
            </div>
            <p className="tools-subcard-desc">{t.packsBuiltinDesc}</p>
          </div>
        </div>

        <div className="packs-grid">
          {packs.map((pack) => (
            <div key={pack.id} className={`pack-card ${pack.installed ? "installed" : ""}`}>
              <div className="pack-card-top">
                <div className="pack-card-name">{pack.name}</div>
                <span className="console-pill muted">v{pack.version}</span>
              </div>
              <p className="pack-card-desc">{pack.description}</p>

              <div className="pack-counts-row">
                <span className="tools-app-chip">
                  {pack.counts.playbooks} {t.packsPlaybooksUnit}
                </span>
                <span className="tools-app-chip">
                  {pack.counts.macros} {t.packsMacrosUnit}
                </span>
                <span className="tools-app-chip">
                  {pack.counts.workflows} {t.packsWorkflowsUnit}
                </span>
                {pack.counts.rules > 0 && (
                  <span className="tools-app-chip">
                    {pack.counts.rules} {t.packsRulesUnit}
                  </span>
                )}
              </div>

              <div className="pack-card-footer">
                {pack.installed ? (
                  <span className="console-pill success">
                    <Check size={11} style={{ marginRight: 4 }} />
                    {t.packsInstalledBadge}
                  </span>
                ) : (
                  <button
                    type="button"
                    className="console-btn primary"
                    onClick={() => void handleInstallPack(pack.id)}
                    disabled={installingId === pack.id}
                  >
                    <Download size={12} />
                    {installingId === pack.id ? t.packsInstallingBtn : t.packsInstallBtn}
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
      </div>

      {/* Export & Safe Import */}
      <div className="tools-two-col">
        <div className="tools-subcard">
          <div className="tools-subcard-title">
            <Download size={14} color="#38bdf8" />
            <span>{t.packsExportTitle}</span>
          </div>
          <p className="tools-subcard-desc">{t.packsExportDesc}</p>
          <div>
            <button
              type="button"
              className="console-btn primary"
              onClick={() => void handleExportPack()}
              disabled={exporting}
            >
              <Download size={12} />
              {exporting ? t.packsExportingBtn : t.packsExportBtn}
            </button>
          </div>
        </div>

        <div className="tools-subcard">
          <div className="tools-subcard-title">
            <Upload size={14} color="#10b981" />
            <span>{t.packsImportTitle}</span>
          </div>
          <p className="tools-subcard-desc">{t.packsImportDesc}</p>

          <div>
            <input
              ref={fileInputRef}
              type="file"
              accept=".json,.opendive-pack.json"
              style={{ display: "none" }}
              onChange={(e) => void handleFileChange(e)}
            />
            <button
              type="button"
              className="console-btn"
              onClick={() => fileInputRef.current?.click()}
            >
              <FileUp size={12} />
              {t.packsSelectFileBtn}
            </button>
          </div>

          {importPreview && (
            <div className="pack-import-preview" role="region" aria-label={t.packsPreviewCardTitle}>
              <div className="pack-import-preview-title">
                <ShieldCheck size={14} color="#10b981" />
                <span>
                  {t.packsPreviewCardTitle}: {importPreview.name}
                </span>
              </div>
              <p className="tools-subcard-desc">{t.packsPreviewSafeHint}</p>
              {importPreview.dryRunOk === false && (importPreview.dryRunErrors?.length ?? 0) > 0 && (
                <div className="console-inline-notice err" role="alert">
                  {t.packsDryRunBlockedPrefix}: {importPreview.dryRunErrors?.join(" · ")}
                </div>
              )}
              {(importPreview.dryRunWarnings?.length ?? 0) > 0 && (
                <div className="console-inline-notice" role="status">
                  {importPreview.dryRunWarnings?.join(" · ")}
                </div>
              )}
              <div className="pack-counts-row">
                <span className="console-pill info">
                  {importPreview.counts.playbooks} {t.packsPlaybooksUnit}
                </span>
                <span className="console-pill info">
                  {importPreview.counts.macros} {t.packsMacrosUnit}
                </span>
                <span className="console-pill info">
                  {importPreview.counts.workflows} {t.packsWorkflowsUnit}
                </span>
                {importPreview.counts.rules > 0 && (
                  <span className="console-pill warn">
                    {importPreview.counts.rules} {t.packsRulesUnit}
                  </span>
                )}
              </div>
              <div className="tools-form-actions">
                <button
                  type="button"
                  className="console-btn ghost"
                  onClick={() => setImportPreview(null)}
                >
                  {t.packsCancelImportBtn}
                </button>
                <button
                  type="button"
                  className="console-btn primary"
                  onClick={() => void handleConfirmImport()}
                  disabled={importing || importPreview.dryRunOk === false}
                >
                  {importing ? t.packsImportingBtn : t.packsConfirmImportBtn}
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </section>
  );
};
