// SettingsModal — Dynamic Multi-Subscription Model Catalog, Language Switch & OpenDive Settings

import { Check, ChevronDown, ChevronRight, KeyRound, Monitor, Moon, RefreshCw, Search, ShieldAlert, ShieldCheck, Sparkles, Sun, X } from "lucide-react";
import React, { useEffect, useMemo, useState } from "react";
import {
  normalizeTheme,
  type ApprovalPolicy,
  type CursorSpeed,
  type ExecutionMode,
  type ModelSpeed,
  type OpenDiveLanguage,
  type OpenDiveSettings,
  type OpenDiveTheme,
  type ProviderKeys
} from "../../core/types";
import type {
  ProviderCatalog,
  ProviderDescriptor,
  ProviderSourceGroup,
  ProviderSourceId,
  ProviderSourceStatus
} from "../../providers/discovery";
import { getUiCopy } from "../i18n";
import { SmartRouterControl } from "./SmartRouterControl";

interface SettingsModalProps {
  open: boolean;
  settings: OpenDiveSettings;
  providers: ProviderDescriptor[];
  providerCatalog: ProviderCatalog | null;
  refreshingProviders?: boolean;
  initialAdvancedOpen?: boolean;
  onRefreshProviders: () => void;
  onUpdate: (patch: Partial<OpenDiveSettings>) => void;
  onClose: () => void;
}

const OVERLAY_COLORS = ["#38bdf8", "#a855f7", "#10b981", "#f43f5e", "#f59e0b", "#ec4899"];
const SOURCE_ORDER: ProviderSourceId[] = ["chatgpt", "claude", "agy", "deepseek", "magpie", "custom"];

type KeyVendor = keyof ProviderKeys;
const KEY_VENDORS: Array<{
  id: KeyVendor;
  labelZh: string;
  labelEn: string;
  placeholder?: string;
}> = [
  { id: "openai", labelZh: "OpenAI API Key", labelEn: "OpenAI API Key" },
  { id: "anthropic", labelZh: "Anthropic API Key", labelEn: "Anthropic API Key" },
  { id: "gemini", labelZh: "Gemini API Key", labelEn: "Gemini API Key" },
  { id: "deepseek", labelZh: "DeepSeek API Key", labelEn: "DeepSeek API Key" },
  {
    id: "dashscope",
    labelZh: "阿里云百炼 / DashScope（Qwen-Omni 实时陪伴）",
    labelEn: "DashScope / Aliyun Bailian (Qwen-Omni Live)",
    placeholder: "sk-... / sk-ws-..."
  }
];

function isHiddenLegacySpec(spec?: string): boolean {
  return Boolean(spec && /^(?:demo|fake|ollama):/i.test(spec.trim()));
}

const STATUS_STYLE: Record<ProviderSourceStatus, { bg: string; border: string; text: string; dot: string }> = {
  connected: {
    bg: "var(--od-success-bg)",
    border: "var(--od-success-border)",
    text: "var(--od-success-text)",
    dot: "#10b981"
  },
  disabled: {
    bg: "var(--od-warn-bg)",
    border: "var(--od-warn-border)",
    text: "var(--od-warn-text)",
    dot: "#f59e0b"
  },
  unconfigured: {
    bg: "var(--od-surface-subtle)",
    border: "var(--od-border)",
    text: "var(--od-text-muted)",
    dot: "#64748b"
  },
  unavailable: {
    bg: "var(--od-danger-bg)",
    border: "var(--od-danger-border)",
    text: "var(--od-danger-text)",
    dot: "#f43f5e"
  }
};

export const SettingsModal: React.FC<SettingsModalProps> = ({
  open,
  settings,
  providers,
  providerCatalog,
  refreshingProviders = false,
  initialAdvancedOpen = false,
  onRefreshProviders,
  onUpdate,
  onClose
}) => {
  const [search, setSearch] = useState("");
  const [selectedSource, setSelectedSource] = useState<ProviderSourceId | "all">("all");
  const [customSpec, setCustomSpec] = useState("");
  const [showTextOnly, setShowTextOnly] = useState(false);
  const [apiKeysOpen, setApiKeysOpen] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(initialAdvancedOpen);
  const [keyDrafts, setKeyDrafts] = useState<Partial<Record<KeyVendor, string>>>({});
  const [baseUrlDraft, setBaseUrlDraft] = useState(settings.customBaseUrl ?? "");
  const [keysNotice, setKeysNotice] = useState<string | null>(null);

  useEffect(() => {
    setBaseUrlDraft(settings.customBaseUrl ?? "");
  }, [settings.customBaseUrl, open]);

  const copy = getUiCopy(settings.language);

  const sources: ProviderSourceGroup[] = useMemo(() => {
    if (providerCatalog && providerCatalog.sources.length > 0) {
      return providerCatalog.sources;
    }
    const grouped = new Map<ProviderSourceId, ProviderDescriptor[]>(
      SOURCE_ORDER.map((id) => [id, []])
    );
    for (const p of providers) {
      if (isHiddenLegacySpec(p.spec)) continue;
      const targetId = p.sourceId && grouped.has(p.sourceId) ? p.sourceId : "magpie";
      grouped.get(targetId)!.push(p);
    }
    return SOURCE_ORDER.filter((id) => id !== "custom" || (grouped.get(id)?.length ?? 0) > 0).map(
      (id) => {
        const models = grouped.get(id) ?? [];
        return {
          id,
          label: copy.sourceNames[id],
          status: models.some((m) => m.configured) ? "connected" : "unconfigured",
          statusDetail: "",
          models
        };
      }
    );
  }, [providerCatalog, providers, copy.sourceNames]);

  const { filteredGroups, hiddenTextOnlyCount } = useMemo(() => {
    const q = search.trim().toLowerCase();
    const hiddenSpecs = new Set<string>();
    const groups = sources
      .filter((g) => selectedSource === "all" || g.id === selectedSource)
      .map((g) => {
        const models = g.models.filter((m) => {
          const isTextOnly = m.supportsVision === false;
          if (!q && !showTextOnly && isTextOnly && m.spec !== settings.provider) {
            hiddenSpecs.add(m.spec);
            return false;
          }
          if (!q) return true;
          return (
            m.spec.toLowerCase().includes(q) ||
            m.label.toLowerCase().includes(q) ||
            (m.modelId ?? "").toLowerCase().includes(q) ||
            (m.ownedBy ?? "").toLowerCase().includes(q) ||
            g.label.toLowerCase().includes(q)
          );
        });
        return { ...g, models };
      })
      .filter((g) => g.models.length > 0 || selectedSource === g.id);
    return { filteredGroups: groups, hiddenTextOnlyCount: hiddenSpecs.size };
  }, [sources, selectedSource, search, showTextOnly, settings.provider]);

  if (!open) return null;

  const totalModels = providerCatalog?.totalModels ?? providers.length;
  const fetchedTimeLabel = providerCatalog?.fetchedAt
    ? new Date(providerCatalog.fetchedAt).toLocaleTimeString()
    : "--";

  const isActiveSpec = (spec: string) => settings.provider === spec;

  const activeSourceMeta =
    selectedSource !== "all" ? sources.find((s) => s.id === selectedSource) : undefined;

  const currentFallback = settings.fallbackProvider ?? "";
  const fallbackOptions: Array<{ spec: string; label: string }> = providers
    .filter(
      (p) =>
        !isHiddenLegacySpec(p.spec) &&
        (p.supportsVision !== false || p.spec === currentFallback)
    )
    .map((p) => ({
      spec: p.spec,
      label: `${p.label}${p.supportsVision === false ? ` [${copy.textOnlyBadge}]` : ""} ${p.configured ? "✓" : copy.keyNeededBadge}`
    }));
  if (
    currentFallback &&
    !isHiddenLegacySpec(currentFallback) &&
    !fallbackOptions.some((o) => o.spec === currentFallback)
  ) {
    fallbackOptions.unshift({
      spec: currentFallback,
      label: `${currentFallback} (${copy.configuredFallbackBadge})`
    });
  }
  const isZh = settings.language !== "en-US";
  const configuredKeys = settings.configuredProviderKeys ?? {};

  const handleSaveApiKeys = () => {
    const patchKeys: Record<string, string> = {};
    for (const k of ["openai", "anthropic", "gemini", "deepseek", "dashscope", "custom"] as KeyVendor[]) {
      const val = keyDrafts[k]?.trim();
      if (val) {
        patchKeys[k] = val;
      }
    }
    const patch: Partial<OpenDiveSettings> = {
      customBaseUrl: baseUrlDraft.trim()
    };
    if (Object.keys(patchKeys).length > 0) {
      patch.providerKeys = patchKeys;
    }
    onUpdate(patch);
    setKeyDrafts({});
    setKeysNotice(copy.keysSavedNotice);
    setTimeout(() => setKeysNotice(null), 3200);
    setTimeout(() => onRefreshProviders(), 180);
  };

  const handleClearVendorKey = (vendor: KeyVendor) => {
    const patch: Partial<OpenDiveSettings> = {
      providerKeys: { [vendor]: null as unknown as string }
    };
    if (vendor === "custom") {
      patch.customApiKey = "";
    }
    onUpdate(patch);
    setKeyDrafts((prev) => ({ ...prev, [vendor]: "" }));
    setTimeout(() => onRefreshProviders(), 180);
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-panel" onClick={(e) => e.stopPropagation()}>
        {/* Header */}
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 14 }}>
          <div>
            <h2 style={{ fontSize: 18, fontWeight: 700, color: "var(--od-text)" }}>{copy.settingsTitle}</h2>
            <p style={{ fontSize: 11.5, color: "var(--od-text-muted)", marginTop: 2 }}>{copy.settingsSubtitle}</p>
          </div>
          <button className="menubar-btn" onClick={onClose} aria-label={copy.closeSettingsLabel}>
            <X size={14} />
          </button>
        </div>

        <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
          {/* Section 1: Theme & Language */}
          <SectionCard title={copy.sectionLanguage}>
            <Field label={copy.themeLabel} hint={copy.themeHint}>
              <div className="theme-segmented" role="radiogroup" aria-label={copy.themeLabel}>
                {(
                  [
                    { value: "light", label: copy.themeLight, Icon: Sun },
                    { value: "dark", label: copy.themeDark, Icon: Moon },
                    { value: "system", label: copy.themeSystem, Icon: Monitor }
                  ] as Array<{ value: OpenDiveTheme; label: string; Icon: typeof Sun }>
                ).map(({ value, label, Icon }) => {
                  const active = normalizeTheme(settings.theme, "light") === value;
                  return (
                    <button
                      key={value}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      className={`theme-seg-btn ${active ? "active" : ""}`}
                      onClick={() => onUpdate({ theme: value })}
                    >
                      <Icon size={13} />
                      <span>{label}</span>
                    </button>
                  );
                })}
              </div>
            </Field>

            <Field label={copy.languageLabel} hint={copy.languageHint}>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
                {(
                  [
                    { value: "zh-CN", label: copy.langZh },
                    { value: "en-US", label: copy.langEn }
                  ] as Array<{ value: OpenDiveLanguage; label: string }>
                ).map((opt) => {
                  const active = (settings.language ?? "zh-CN") === opt.value;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      onClick={() => onUpdate({ language: opt.value })}
                      style={{
                        padding: "8px 10px",
                        borderRadius: 9,
                        border: active ? "1px solid var(--od-accent)" : "1px solid var(--od-border-strong)",
                        background: active ? "var(--od-accent-bg)" : "var(--od-surface-subtle)",
                        color: active ? "var(--od-accent-text)" : "var(--od-text-subtle)",
                        fontSize: 12.5,
                        fontWeight: 600,
                        cursor: "pointer"
                      }}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            </Field>
          </SectionCard>

          {/* Section 2: Dynamic Multi-Subscription Model Directory */}
          <SectionCard title={copy.sectionModels}>
            {/* Active model + Refresh row */}
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
              <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                <Sparkles size={13} color="var(--od-accent)" />
                <span style={{ fontSize: 12, fontWeight: 600, color: "var(--od-text-subtle)" }}>
                  {copy.activeModelLabel}:
                </span>
                <code
                  style={{
                    fontSize: 11.5,
                    color: "#7dd3fc",
                    background: "rgba(56,189,248,0.14)",
                    padding: "2px 7px",
                    borderRadius: 6,
                    fontFamily: "var(--font-mono)",
                    wordBreak: "break-all"
                  }}
                >
                  {settings.provider}
                </code>
              </div>

              <button
                type="button"
                className="menubar-btn active"
                onClick={onRefreshProviders}
                disabled={refreshingProviders}
                style={{ opacity: refreshingProviders ? 0.7 : 1 }}
              >
                <RefreshCw size={12} className={refreshingProviders ? "spin-icon" : ""} />
                {refreshingProviders ? copy.refreshingModels : copy.refreshModels}
              </button>
            </div>

            {/* Meta summary & Search */}
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
              <div style={{ position: "relative", flex: 1, minWidth: 200 }}>
                <Search
                  size={13}
                  color="#64748b"
                  style={{ position: "absolute", left: 10, top: "50%", transform: "translateY(-50%)" }}
                />
                <input
                  type="text"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder={copy.searchModelsPlaceholder}
                  style={{ ...selectStyle, paddingLeft: 30 }}
                />
              </div>
              <div style={{ fontSize: 11, color: "var(--od-text-muted)", whiteSpace: "nowrap" }}>
                {copy.fetchedAtPrefix} {fetchedTimeLabel} · <strong style={{ color: "var(--od-text)" }}>{totalModels}</strong>{" "}
                {copy.totalModelsUnit}
              </div>
            </div>

            {/* 5 Subscription / Source Status Strip */}
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: 8 }}>
              {sources.map((src) => {
                const st = STATUS_STYLE[src.status];
                const isSelected = selectedSource === src.id;
                const displayName = copy.sourceNames[src.id] ?? src.label;
                return (
                  <button
                    key={src.id}
                    type="button"
                    title={src.statusDetail}
                    onClick={() => setSelectedSource((prev) => (prev === src.id ? "all" : src.id))}
                    style={{
                      textAlign: "left",
                      padding: "7px 9px",
                      borderRadius: 9,
                      border: isSelected ? "1px solid var(--od-accent)" : `1px solid ${st.border}`,
                      background: isSelected ? "var(--od-accent-bg)" : st.bg,
                      cursor: "pointer",
                      display: "flex",
                      flexDirection: "column",
                      gap: 3
                    }}
                  >
                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                      <span style={{ fontSize: 11.5, fontWeight: 700, color: "var(--od-text)" }}>{displayName}</span>
                      <span
                        style={{
                          fontSize: 10,
                          color: st.text,
                          display: "inline-flex",
                          alignItems: "center",
                          gap: 4,
                          fontWeight: 600
                        }}
                      >
                        <span
                          style={{
                            width: 6,
                            height: 6,
                            borderRadius: "50%",
                            background: st.dot
                          }}
                        />
                        {copy.statusNames[src.status]}
                      </span>
                    </div>
                    <div
                      style={{
                        fontSize: 10,
                        color: "var(--od-text-muted)",
                        whiteSpace: "nowrap",
                        overflow: "hidden",
                        textOverflow: "ellipsis"
                      }}
                    >
                      {src.models.length} {copy.modelsCountUnit}
                      {src.statusDetail ? ` · ${src.statusDetail}` : ""}
                    </div>
                  </button>
                );
              })}
            </div>

            {/* Active source banner / text-only toggle */}
            {(activeSourceMeta || hiddenTextOnlyCount > 0 || showTextOnly) && (
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 8,
                  padding: "6px 10px",
                  borderRadius: 8,
                  background: "var(--od-surface-subtle)",
                  fontSize: 11,
                  color: "var(--od-text-subtle)",
                  flexWrap: "wrap"
                }}
              >
                <span>
                  {activeSourceMeta
                    ? activeSourceMeta.statusDetail
                    : `${hiddenTextOnlyCount} ${copy.textOnlyHiddenHint}`}
                </span>
                <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                  {(hiddenTextOnlyCount > 0 || showTextOnly) && (
                    <button
                      type="button"
                      onClick={() => setShowTextOnly((v) => !v)}
                      style={{
                        background: "none",
                        border: "none",
                        color: showTextOnly ? "var(--od-warn-text)" : "var(--od-text-muted)",
                        cursor: "pointer",
                        fontSize: 11,
                        fontWeight: 600,
                        whiteSpace: "nowrap"
                      }}
                    >
                      {showTextOnly ? copy.hideTextOnlyLabel : copy.showTextOnlyLabel}
                    </button>
                  )}
                  {activeSourceMeta && (
                    <button
                      type="button"
                      onClick={() => setSelectedSource("all")}
                      style={{
                        background: "none",
                        border: "none",
                        color: "#38bdf8",
                        cursor: "pointer",
                        fontSize: 11,
                        fontWeight: 600,
                        whiteSpace: "nowrap"
                      }}
                    >
                      {copy.sourceFilterAll}
                    </button>
                  )}
                </div>
              </div>
            )}

            {/* Grouped Quick <optgroup> Select */}
            <select
              aria-label={copy.modelSelectorAriaLabel}
              value={settings.provider}
              onChange={(e) => onUpdate({ provider: e.target.value })}
              style={selectStyle}
            >
              {!filteredGroups.some((g) => g.models.some((m) => m.spec === settings.provider)) && (
                <option value={settings.provider}>{settings.provider} ✓</option>
              )}
              {filteredGroups.map((group) => (
                <optgroup
                  key={group.id}
                  label={`${copy.sourceNames[group.id] ?? group.label} (${copy.statusNames[group.status]} · ${group.models.length})`}
                >
                  {group.models.map((m) => (
                    <option key={`${group.id}:${m.spec}`} value={m.spec}>
                      {m.label}
                      {m.supportsVision === false ? ` [${copy.textOnlyBadge}]` : ""}
                      {m.configured ? " ✓" : ""}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>

            {/* Grouped Clickable Model Cards */}
            <div
              style={{
                maxHeight: 210,
                overflowY: "auto",
                display: "flex",
                flexDirection: "column",
                gap: 8,
                paddingRight: 2
              }}
            >
              {filteredGroups.length === 0 || filteredGroups.every((g) => g.models.length === 0) ? (
                <div style={{ fontSize: 11.5, color: "#64748b", padding: "10px 4px" }}>
                  {activeSourceMeta?.statusDetail || copy.noMatchingModels}
                </div>
              ) : (
                filteredGroups.map((group) =>
                  group.models.length === 0 ? null : (
                    <div key={group.id} style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                      <div
                        style={{
                          fontSize: 10.5,
                          fontWeight: 700,
                          color: "var(--od-text-muted)",
                          textTransform: "uppercase",
                          letterSpacing: "0.03em",
                          display: "flex",
                          justifyContent: "space-between"
                        }}
                      >
                        <span>{copy.sourceNames[group.id] ?? group.label}</span>
                        <span>{group.models.length}</span>
                      </div>
                      {group.models.map((m) => {
                        const active = isActiveSpec(m.spec);
                        const noVision = m.supportsVision === false;
                        return (
                          <button
                            key={`${group.id}:${m.spec}`}
                            type="button"
                            onClick={() => onUpdate({ provider: m.spec })}
                            style={{
                              display: "flex",
                              alignItems: "center",
                              justifyContent: "space-between",
                              gap: 8,
                              padding: "6px 9px",
                              borderRadius: 8,
                              border: active
                                ? "1px solid var(--od-accent-border)"
                                : "1px solid var(--od-border)",
                              background: active ? "var(--od-accent-bg)" : "var(--od-surface-subtle)",
                              color: "var(--od-text)",
                              cursor: "pointer",
                              textAlign: "left",
                              opacity: noVision ? 0.78 : 1
                            }}
                          >
                            <div style={{ minWidth: 0, flex: 1 }}>
                              <div
                                style={{
                                  fontSize: 12,
                                  fontWeight: active ? 700 : 500,
                                  display: "flex",
                                  alignItems: "center",
                                  gap: 6,
                                  minWidth: 0
                                }}
                              >
                                <span
                                  style={{
                                    whiteSpace: "nowrap",
                                    overflow: "hidden",
                                    textOverflow: "ellipsis"
                                  }}
                                >
                                  {m.label}
                                </span>
                                {noVision && (
                                  <span
                                    style={{
                                      fontSize: 9.5,
                                      fontWeight: 600,
                                      padding: "1px 5px",
                                      borderRadius: 4,
                                      background: "rgba(245,158,11,0.16)",
                                      border: "1px solid rgba(245,158,11,0.35)",
                                      color: "#fcd34d",
                                      flexShrink: 0
                                    }}
                                  >
                                    {copy.textOnlyBadge}
                                  </span>
                                )}
                              </div>
                              <div
                                style={{
                                  fontSize: 10.5,
                                  color: "#64748b",
                                  fontFamily: "var(--font-mono)",
                                  whiteSpace: "nowrap",
                                  overflow: "hidden",
                                  textOverflow: "ellipsis"
                                }}
                              >
                                {m.spec}
                                {m.contextWindow ? ` · ${Math.round(m.contextWindow / 1000)}K` : ""}
                              </div>
                            </div>
                            {active && <Check size={14} color="#38bdf8" style={{ flexShrink: 0 }} />}
                          </button>
                        );
                      })}
                    </div>
                  )
                )
              )}
            </div>

            {/* Smart Model Routing Toggle & Strategy */}
            <SmartRouterControl
              lang={settings.language ?? "zh-CN"}
              variant="settings"
            />

            {/* Collapsible Multi-Vendor API Keys & Custom Gateway Panel */}
            <div
              style={{
                borderRadius: 10,
                background: "var(--od-surface-subtle)",
                border: "1px solid var(--od-border)",
                overflow: "hidden"
              }}
            >
              <button
                type="button"
                onClick={() => setApiKeysOpen((v) => !v)}
                style={{
                  width: "100%",
                  padding: "8px 10px",
                  background: "transparent",
                  border: "none",
                  color: "var(--od-text-secondary)",
                  fontSize: 12,
                  fontWeight: 600,
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  cursor: "pointer"
                }}
              >
                <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                  <KeyRound size={13} color="var(--od-accent)" />
                  {copy.apiKeysToggleLabel}
                </span>
                {apiKeysOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
              </button>

              {apiKeysOpen && (
                <div style={{ padding: "2px 10px 10px 10px", display: "flex", flexDirection: "column", gap: 10 }}>
                  <div style={{ fontSize: 11, color: "var(--od-text-muted)" }}>{copy.apiKeysHint}</div>

                  <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
                    {KEY_VENDORS.map((v) => {
                      const isSet = Boolean(configuredKeys[v.id]);
                      return (
                        <div key={v.id} style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                            <span style={{ fontSize: 11.5, fontWeight: 600, color: "var(--od-text-subtle)" }}>
                              {isZh ? v.labelZh : v.labelEn}
                            </span>
                            <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                              <span
                                style={{
                                  fontSize: 10,
                                  fontWeight: 600,
                                  padding: "1px 6px",
                                  borderRadius: 999,
                                  background: isSet ? "var(--od-success-bg)" : "var(--od-surface-subtle)",
                                  color: isSet ? "var(--od-success-text)" : "var(--od-text-muted)"
                                }}
                              >
                                {isSet ? copy.keyConfiguredBadge : copy.keyNotConfiguredBadge}
                              </span>
                              {isSet && (
                                <button
                                  type="button"
                                  onClick={() => handleClearVendorKey(v.id)}
                                  style={{
                                    background: "none",
                                    border: "none",
                                    color: "var(--od-danger-text)",
                                    fontSize: 10,
                                    cursor: "pointer",
                                    padding: 0
                                  }}
                                >
                                  {copy.clearKeyBtn}
                                </button>
                              )}
                            </div>
                          </div>
                          <input
                            type="password"
                            autoComplete="off"
                            value={keyDrafts[v.id] ?? ""}
                            onChange={(e) => setKeyDrafts((prev) => ({ ...prev, [v.id]: e.target.value }))}
                            placeholder={isSet ? copy.keyInputPlaceholder : v.placeholder ?? "sk-..."}
                            style={{ ...selectStyle, fontSize: 11.5, padding: "6px 8px" }}
                          />
                        </div>
                      );
                    })}
                  </div>

                  <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
                    <Field label={copy.apiBaseLabel} hint={copy.apiBaseHint}>
                      <input
                        type="text"
                        value={baseUrlDraft}
                        onChange={(e) => setBaseUrlDraft(e.target.value)}
                        placeholder={copy.apiBasePlaceholder}
                        style={{ ...selectStyle, fontSize: 11.5, padding: "6px 8px" }}
                      />
                    </Field>

                    <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                        <span style={{ fontSize: 12, fontWeight: 600, color: "var(--od-text-subtle)" }}>
                          {copy.customGatewayKeyLabel}
                        </span>
                        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                          <span
                            style={{
                              fontSize: 10,
                              fontWeight: 600,
                              padding: "1px 6px",
                              borderRadius: 999,
                              background: configuredKeys.custom
                                ? "var(--od-success-bg)"
                                : "var(--od-surface-subtle)",
                              color: configuredKeys.custom ? "var(--od-success-text)" : "var(--od-text-muted)"
                            }}
                          >
                            {configuredKeys.custom ? copy.keyConfiguredBadge : copy.keyNotConfiguredBadge}
                          </span>
                          {configuredKeys.custom && (
                            <button
                              type="button"
                              onClick={() => handleClearVendorKey("custom")}
                              style={{
                                background: "none",
                                border: "none",
                                color: "var(--od-danger-text)",
                                fontSize: 10,
                                cursor: "pointer",
                                padding: 0
                              }}
                            >
                              {copy.clearKeyBtn}
                            </button>
                          )}
                        </div>
                      </div>
                      <input
                        type="password"
                        autoComplete="off"
                        value={keyDrafts.custom ?? ""}
                        onChange={(e) => setKeyDrafts((prev) => ({ ...prev, custom: e.target.value }))}
                        placeholder={copy.apiKeyPlaceholder}
                        style={{ ...selectStyle, fontSize: 11.5, padding: "6px 8px" }}
                      />
                    </div>
                  </div>

                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                    <span style={{ fontSize: 11, color: "#6ee7b7" }}>{keysNotice ?? ""}</span>
                    <button
                      type="button"
                      className="menubar-btn active"
                      onClick={handleSaveApiKeys}
                    >
                      {copy.saveKeysAndRefresh}
                    </button>
                  </div>
                </div>
              )}
            </div>

            {/* Custom Spec Entry */}
            <div style={{ display: "flex", gap: 6 }}>
              <input
                type="text"
                value={customSpec}
                onChange={(e) => setCustomSpec(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && customSpec.trim()) {
                    e.preventDefault();
                    onUpdate({ provider: customSpec.trim() });
                    setCustomSpec("");
                  }
                }}
                placeholder={copy.customSpecPlaceholder}
                style={{ ...selectStyle, flex: 1, fontFamily: "var(--font-mono)", fontSize: 11.5 }}
              />
              <button
                type="button"
                className="menubar-btn active"
                onClick={() => {
                  if (!customSpec.trim()) return;
                  onUpdate({ provider: customSpec.trim() });
                  setCustomSpec("");
                }}
              >
                {copy.applyCustomSpec}
              </button>
            </div>
          </SectionCard>

          {/* Section 3: Voice & Control */}
          <SectionCard title={copy.sectionVoiceControl}>
            <ToggleRow
              label={copy.toggleContinuousVoice}
              checked={Boolean(settings.continuousVoice)}
              onChange={(v) => onUpdate({ continuousVoice: v })}
            />
            <ToggleRow
              label={copy.toggleAutoRefineVoice}
              checked={settings.autoRefineVoice !== false}
              onChange={(v) => onUpdate({ autoRefineVoice: v })}
            />
            <ToggleRow
              label={copy.toggleVoiceAutoSend}
              checked={Boolean(settings.voiceAutoSend)}
              onChange={(v) => onUpdate({ voiceAutoSend: v })}
            />

            <Field
              label={copy.executionModeLabel}
              hint={copy.executionModeHints[settings.mode] ?? copy.executionModeHint}
            >
              <div style={{ display: "grid", gridTemplateColumns: "repeat(4, 1fr)", gap: 6 }}>
                {(["drive", "guide", "background", "dry-run"] as ExecutionMode[]).map((m) => (
                  <button
                    key={m}
                    type="button"
                    onClick={() => onUpdate({ mode: m })}
                    style={{
                      padding: "7px 6px",
                      borderRadius: 8,
                      border: settings.mode === m ? "1px solid var(--od-accent)" : "1px solid var(--od-border-strong)",
                      background: settings.mode === m ? "var(--od-accent-bg)" : "var(--od-surface-subtle)",
                      color: settings.mode === m ? "var(--od-accent-text)" : "var(--od-text)",
                      fontSize: 11.5,
                      fontWeight: 600,
                      cursor: "pointer"
                    }}
                  >
                    {copy.executionModeLabels[m]}
                  </button>
                ))}
              </div>
            </Field>

            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
              <Field label={copy.modelSpeedLabel} hint={copy.modelSpeedHint}>
                <select
                  value={settings.modelSpeed}
                  onChange={(e) => onUpdate({ modelSpeed: e.target.value as ModelSpeed })}
                  style={selectStyle}
                >
                  <option value="Default">{copy.modelSpeedLabels.Default}</option>
                  <option value="Fast">{copy.modelSpeedLabels.Fast}</option>
                  <option value="Fastest">{copy.modelSpeedLabels.Fastest}</option>
                </select>
              </Field>

              <Field label={copy.cursorSpeedLabel}>
                <select
                  value={settings.cursorSpeed}
                  onChange={(e) => onUpdate({ cursorSpeed: e.target.value as CursorSpeed })}
                  style={selectStyle}
                >
                  <option value="Slow">{copy.cursorSpeedLabels.Slow}</option>
                  <option value="Default">{copy.cursorSpeedLabels.Default}</option>
                  <option value="Fast">{copy.cursorSpeedLabels.Fast}</option>
                  <option value="Instant">{copy.cursorSpeedLabels.Instant}</option>
                </select>
              </Field>
            </div>
          </SectionCard>

          {/* Collapsible Section 4: Advanced Settings */}
          <div
            style={{
              borderRadius: 12,
              background: "var(--od-surface-subtle)",
              border: "1px solid var(--od-border)",
              overflow: "hidden"
            }}
          >
            <button
              type="button"
              onClick={() => setAdvancedOpen((v) => !v)}
              style={{
                width: "100%",
                padding: "10px 12px",
                background: "transparent",
                border: "none",
                color: "var(--od-text-subtle)",
                fontSize: 12.5,
                fontWeight: 600,
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                cursor: "pointer"
              }}
            >
              <span>{copy.advancedSettings}</span>
              {advancedOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
            </button>

            {advancedOpen && (
              <div style={{ padding: "0 12px 12px 12px", display: "flex", flexDirection: "column", gap: 12 }}>
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
                  <Field label={`${copy.maxTurnsLabel}: ${settings.maxTurns ?? 8}`}>
                    <input
                      type="range"
                      min={1}
                      max={20}
                      step={1}
                      value={settings.maxTurns ?? 8}
                      onChange={(e) => onUpdate({ maxTurns: Number(e.target.value) })}
                      style={{ width: "100%" }}
                    />
                  </Field>

                  <Field label={`${copy.maxFpsLabel}: ${settings.maxFps} FPS`}>
                    <input
                      type="range"
                      min={5}
                      max={30}
                      step={5}
                      value={settings.maxFps}
                      onChange={(e) => onUpdate({ maxFps: Number(e.target.value) })}
                      style={{ width: "100%" }}
                    />
                  </Field>
                </div>

                <Field label={copy.overlayColorLabel}>
                  <div style={{ display: "flex", gap: 10 }}>
                    {OVERLAY_COLORS.map((c) => (
                      <button
                        key={c}
                        type="button"
                        onClick={() => onUpdate({ overlayColor: c })}
                        style={{
                          width: 24,
                          height: 24,
                          borderRadius: "50%",
                          background: c,
                          border: settings.overlayColor === c ? "2px solid #fff" : "2px solid transparent",
                          boxShadow: settings.overlayColor === c ? `0 0 10px ${c}` : "none",
                          cursor: "pointer"
                        }}
                      />
                    ))}
                  </div>
                </Field>

                <ToggleRow
                  label={copy.togglePrivacyShield}
                  checked={settings.privacyShield}
                  onChange={(v) => onUpdate({ privacyShield: v })}
                />
                <ToggleRow
                  label={
                    isZh
                      ? "快慢双模型自动升级破局"
                      : "Fast + Smart Dual-Model Auto Escalation"
                  }
                  hint={
                    isZh
                      ? "连续失败、画面停滞或空输出时，自动借调强模型破局"
                      : "Escalate 1 turn to Smart Fallback when primary stalls, fails twice, or returns empty output"
                  }
                  checked={settings.autoEscalate ?? true}
                  onChange={(v) => onUpdate({ autoEscalate: v })}
                />
                <Field
                  label={isZh ? "强模型兜底" : "Smart Fallback Model"}
                  hint={
                    isZh
                      ? "卡顿破局时临时切换的强模型（需与主模型不同）"
                      : "Used automatically when Auto-Escalate triggers (must differ from primary provider)"
                  }
                >
                  <select
                    value={currentFallback}
                    disabled={!(settings.autoEscalate ?? true)}
                    onChange={(e) => onUpdate({ fallbackProvider: e.target.value || undefined })}
                    style={{
                      ...selectStyle,
                      opacity: (settings.autoEscalate ?? true) ? 1 : 0.55
                    }}
                  >
                    <option value="">{isZh ? "未设置（自动或关闭）" : "None (Disabled)"}</option>
                    {fallbackOptions.map((opt) => (
                      <option key={opt.spec} value={opt.spec}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </Field>

                <Field label={copy.approvalPolicyLabel}>
                  <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                    {(
                      [
                        {
                          value: "always_ask" as ApprovalPolicy,
                          title: copy.approvalPolicyAlwaysAskTitle,
                          desc: copy.approvalPolicyAlwaysAskDesc,
                          Icon: ShieldCheck,
                          isFullAccess: false
                        },
                        {
                          value: "smart_risk" as ApprovalPolicy,
                          title: copy.approvalPolicySmartRiskTitle,
                          desc: copy.approvalPolicySmartRiskDesc,
                          Icon: Sparkles,
                          isFullAccess: false
                        },
                        {
                          value: "full_access" as ApprovalPolicy,
                          title: copy.approvalPolicyFullAccessTitle,
                          desc: copy.approvalPolicyFullAccessDesc,
                          Icon: ShieldAlert,
                          isFullAccess: true
                        }
                      ] as const
                    ).map((opt) => {
                      const activePolicy: ApprovalPolicy =
                        settings.approvalPolicy ??
                        (settings.autoReview === false ? "full_access" : "smart_risk");
                      const selected = activePolicy === opt.value;
                      const accent = opt.isFullAccess ? "var(--od-warn-text)" : "var(--od-accent)";
                      const bg = selected
                        ? opt.isFullAccess
                          ? "var(--od-warn-bg)"
                          : "var(--od-accent-bg)"
                        : opt.isFullAccess
                          ? "var(--od-warn-bg)"
                          : "var(--od-surface-subtle)";
                      const border = selected
                        ? opt.isFullAccess
                          ? "var(--od-warn-border)"
                          : "var(--od-accent-border)"
                        : opt.isFullAccess
                          ? "var(--od-warn-border)"
                          : "var(--od-border)";
                      const IconComp = opt.Icon;
                      return (
                        <button
                          key={opt.value}
                          type="button"
                          onClick={() =>
                            onUpdate({
                              approvalPolicy: opt.value,
                              autoReview: opt.value !== "full_access"
                            })
                          }
                          style={{
                            display: "flex",
                            alignItems: "center",
                            gap: 12,
                            width: "100%",
                            textAlign: "left",
                            padding: "10px 12px",
                            borderRadius: 10,
                            background: bg,
                            border: `1px solid ${border}`,
                            cursor: "pointer",
                            transition: "all 0.15s ease"
                          }}
                        >
                          <div
                            style={{
                              width: 30,
                              height: 30,
                              borderRadius: 8,
                              display: "flex",
                              alignItems: "center",
                              justifyContent: "center",
                              background: opt.isFullAccess
                                ? "var(--od-warn-bg)"
                                : "var(--od-surface-hover)",
                              color: opt.isFullAccess ? "var(--od-warn-text)" : selected ? "var(--od-accent)" : "var(--od-text-subtle)",
                              flexShrink: 0
                            }}
                          >
                            <IconComp size={15} />
                          </div>
                          <div style={{ flex: 1, minWidth: 0 }}>
                            <div
                              style={{
                                fontSize: 12.5,
                                fontWeight: 700,
                                color: opt.isFullAccess ? "var(--od-warn-text)" : "var(--od-text)",
                                lineHeight: 1.3
                              }}
                            >
                              {opt.title}
                            </div>
                            <div
                              style={{
                                fontSize: 11,
                                color: opt.isFullAccess ? "var(--od-warn-text)" : "var(--od-text-muted)",
                                marginTop: 2,
                                lineHeight: 1.35
                              }}
                            >
                              {opt.desc}
                            </div>
                          </div>
                          <div
                            style={{
                              width: 20,
                              display: "flex",
                              alignItems: "center",
                              justifyContent: "center",
                              color: accent,
                              flexShrink: 0
                            }}
                          >
                            {selected ? <Check size={15} strokeWidth={2.6} /> : null}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </Field>
                <ToggleRow
                  label={
                    isZh
                      ? "视觉元素编号标注"
                      : "Set-of-Mark #N Element Badges"
                  }
                  hint={
                    isZh
                      ? "在可交互控件上绘制编号框，大幅提升点击精准度"
                      : "Overlay numbered grounding badges on interactive UI elements for higher click accuracy"
                  }
                  checked={settings.somEnabled ?? true}
                  onChange={(v) => onUpdate({ somEnabled: v })}
                />
                <ToggleRow
                  label={
                    isZh
                      ? "前景窗口智能裁剪放大"
                      : "Focus Window Crop"
                  }
                  hint={
                    isZh
                      ? "聚焦裁剪当前前台窗口以提升小字识别与推理速度"
                      : "Crop visual capture to the focused foreground window to speed up inference and reduce noise"
                  }
                  checked={settings.focusWindowCrop ?? true}
                  onChange={(v) => onUpdate({ focusWindowCrop: v })}
                />
                <ToggleRow
                  label={copy.toggleDrawCursor}
                  checked={settings.drawCursorInVideo}
                  onChange={(v) => onUpdate({ drawCursorInVideo: v })}
                />
                <ToggleRow
                  label={copy.toggleIncludeSecondaryDisplays}
                  checked={Boolean(settings.includeSecondaryDisplays)}
                  onChange={(v) => onUpdate({ includeSecondaryDisplays: v })}
                />
                <ToggleRow
                  label={copy.toggleSpeakReplies}
                  checked={settings.speakReplies}
                  onChange={(v) => onUpdate({ speakReplies: v })}
                />
                <ToggleRow
                  label={copy.toggleShowCommands}
                  checked={settings.showCommands}
                  onChange={(v) => onUpdate({ showCommands: v })}
                />
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};

const selectStyle: React.CSSProperties = {
  width: "100%",
  padding: "8px 10px",
  borderRadius: 9,
  background: "var(--od-surface-input)",
  border: "1px solid var(--od-border-strong)",
  color: "var(--od-text)",
  fontSize: 12.5
};

const SectionCard: React.FC<{ title: string; children: React.ReactNode }> = ({
  title,
  children
}) => (
  <div
    style={{
      padding: 12,
      borderRadius: 12,
      background: "var(--od-surface-subtle)",
      border: "1px solid var(--od-border)",
      display: "flex",
      flexDirection: "column",
      gap: 10
    }}
  >
    <div style={{ fontSize: 11.5, fontWeight: 700, color: "var(--od-accent-text)", letterSpacing: "0.02em" }}>
      {title}
    </div>
    {children}
  </div>
);

const Field: React.FC<{ label: string; hint?: string; children: React.ReactNode }> = ({
  label,
  hint,
  children
}) => (
  <div>
    <div style={{ fontSize: 12, fontWeight: 600, color: "var(--od-text)", marginBottom: 5 }}>{label}</div>
    {children}
    {hint && <div style={{ fontSize: 11, color: "var(--od-text-muted)", marginTop: 4 }}>{hint}</div>}
  </div>
);

const SectionTitle: React.FC<{ title: string }> = ({ title }) => (
  <div
    style={{
      fontSize: 11,
      fontWeight: 700,
      letterSpacing: "0.04em",
      textTransform: "uppercase",
      color: "var(--od-accent-text)",
      borderTop: "1px solid var(--od-border)",
      paddingTop: 10,
      marginTop: 2
    }}
  >
    {title}
  </div>
);

const ToggleRow: React.FC<{
  label: string;
  hint?: string;
  checked: boolean;
  onChange: (v: boolean) => void;
}> = ({ label, hint, checked, onChange }) => (
  <label
    style={{
      display: "flex",
      alignItems: "center",
      justifyContent: "space-between",
      gap: 10,
      padding: "8px 10px",
      borderRadius: 10,
      background: "var(--od-surface-subtle)",
      color: "var(--od-text)",
      fontSize: 12.5,
      cursor: "pointer"
    }}
  >
    <div>
      <div>{label}</div>
      {hint && <div style={{ fontSize: 11, color: "var(--od-text-muted)", marginTop: 2 }}>{hint}</div>}
    </div>
    <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
  </label>
);
