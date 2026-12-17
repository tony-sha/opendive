// PermissionsPanel — 4-Item macOS Privacy Permissions Checkup Card
// Collapses to a sleek 1-line green banner when all 4 permissions are granted,
// and expands with one-click whitelisted "Open Settings" buttons whenever any item is missing.

import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  ExternalLink,
  Mic,
  Monitor,
  RefreshCw,
  ShieldCheck,
  Volume2
} from "lucide-react";
import React, { useState } from "react";
import type {
  PermissionItem,
  PermissionKey,
  PermissionsStateResponse,
  PermissionStatus
} from "../../server/permissions";
import { UI_TEXT, type UILanguage } from "../i18n";

interface PermissionsPanelProps {
  lang: UILanguage;
  data: PermissionsStateResponse | null;
  loading: boolean;
  openingKey: PermissionKey | null;
  forceExpanded?: boolean;
  onCollapse?: () => void;
  onRefresh: () => void;
  onOpenPermission: (key: PermissionKey) => void;
}

function getPermissionIcon(key: PermissionKey) {
  switch (key) {
    case "screenRecording":
      return <Monitor size={15} />;
    case "accessibility":
      return <ShieldCheck size={15} />;
    case "microphone":
      return <Mic size={15} />;
    case "speechRecognition":
      return <Volume2 size={15} />;
  }
}

function getStatusLabel(status: PermissionStatus, t: (typeof UI_TEXT)[UILanguage]): string {
  switch (status) {
    case "granted":
      return t.permStatusGranted;
    case "denied":
      return t.permStatusDenied;
    case "not_determined":
      return t.permStatusNotDetermined;
    default:
      return t.permStatusUnknown;
  }
}

export const PermissionsPanel: React.FC<PermissionsPanelProps> = ({
  lang,
  data,
  loading,
  openingKey,
  forceExpanded = false,
  onCollapse,
  onRefresh,
  onOpenPermission
}) => {
  const [expandedWhenReady, setExpandedWhenReady] = useState(false);
  const t = UI_TEXT[lang];

  if (data && !data.supported) {
    return (
      <section className="console-card perms-compact-bar non-mac">
        <div className="perms-compact-left">
          <ShieldCheck size={16} color="var(--od-text-muted)" />
          <div>
            <div style={{ fontSize: 13, fontWeight: 600, color: "var(--od-text)" }}>{t.permsNonMacTitle}</div>
            <div style={{ fontSize: 11.5, color: "var(--od-text-muted)" }}>{t.permsNonMacDesc}</div>
          </div>
        </div>
        <span className="console-pill muted">{t.permsSourceNonMac}</span>
      </section>
    );
  }

  // All 4 granted -> compact single-line status bar unless user explicitly expands
  if (data?.allGranted && !expandedWhenReady && !forceExpanded) {
    return (
      <section className="console-card perms-compact-bar ready">
        <div className="perms-compact-left">
          <CheckCircle2 size={16} color="#10b981" />
          <span className="perms-ready-title">{t.permsAllReady}</span>
          <span className="console-pill success">4 / 4</span>
          {data.reportedBy && <span className="perms-source-note">{t.permsSourceNative}</span>}
        </div>
        <div className="perms-compact-actions">
          <button
            type="button"
            className="console-btn ghost"
            onClick={onRefresh}
            disabled={loading}
            title={t.recheck}
          >
            <RefreshCw size={12} className={loading ? "spin" : ""} />
            {t.recheck}
          </button>
          <button
            type="button"
            className="console-btn ghost"
            onClick={() => setExpandedWhenReady(true)}
          >
            <ChevronDown size={13} />
            {t.permsDetails}
          </button>
        </div>
      </section>
    );
  }

  const sourceLabel =
    data?.source === "native_app"
      ? t.permsSourceNative
      : data?.source === "server_probe"
        ? t.permsSourceProbe
        : t.permsSourcePending;

  const items: PermissionItem[] = data?.permissions ?? [];

  return (
    <section className="console-card perms-card">
      <div className="console-card-header">
        <div>
          <div className="console-card-title-row">
            {data?.allGranted ? (
              <CheckCircle2 size={16} color="#10b981" />
            ) : (
              <AlertTriangle size={16} color="#f59e0b" />
            )}
            <h2 className="console-card-title">{t.permsTitle}</h2>
            {data && (
              <span className={`console-pill ${data.allGranted ? "success" : "warn"}`}>
                {data.permissions.filter((p) => p.status === "granted").length} / 4
              </span>
            )}
          </div>
          <p className="console-card-subtitle">
            {t.permsSubtitle} · {sourceLabel}
          </p>
        </div>

        <div className="perms-compact-actions">
          <button
            type="button"
            className="console-btn"
            onClick={onRefresh}
            disabled={loading}
          >
            <RefreshCw size={12} className={loading ? "spin" : ""} />
            {t.recheck}
          </button>
          {data?.allGranted && (
            <button
              type="button"
              className="console-btn ghost"
              onClick={() => {
                setExpandedWhenReady(false);
                onCollapse?.();
              }}
            >
              <ChevronUp size={13} />
              {t.permsCollapse}
            </button>
          )}
        </div>
      </div>

      <div className="perms-grid">
        {items.map((item) => {
          const isGranted = item.status === "granted";
          const isOpening = openingKey === item.key;
          return (
            <div
              key={item.key}
              className={`perm-item ${isGranted ? "granted" : item.critical ? "critical-missing" : "missing"}`}
            >
              <div className="perm-item-top">
                <div className="perm-item-title-group">
                  <span className={`perm-icon-wrap ${isGranted ? "granted" : "missing"}`}>
                    {getPermissionIcon(item.key)}
                  </span>
                  <div>
                    <div className="perm-item-name">
                      {item.name[lang]}
                      <span className={`perm-kind-tag ${item.critical ? "critical" : "optional"}`}>
                        {item.critical ? t.permBadgeRequired : t.permBadgeVoice}
                      </span>
                    </div>
                  </div>
                </div>

                <span className={`perm-status-pill ${item.status}`}>
                  {getStatusLabel(item.status, t)}
                </span>
              </div>

              <p className="perm-item-desc">{item.description[lang]}</p>

              <div className="perm-item-footer">
                <button
                  type="button"
                  className={`console-btn ${isGranted ? "ghost" : "primary"}`}
                  onClick={() => onOpenPermission(item.key)}
                  disabled={isOpening}
                >
                  <ExternalLink size={12} />
                  {isOpening
                    ? t.permOpening
                    : isGranted
                      ? t.permViewSettings
                      : t.permOpenSettings}
                </button>
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
};
