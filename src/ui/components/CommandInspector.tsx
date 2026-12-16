// CommandInspector — Live Streaming DSL Log, Direct DSL Injection, 21-Event Wire Log,
// Six-Clock Latency Profiler & VFS Notes/Tasks Inspector

import { Activity, FileText, Play, Radio, Terminal } from "lucide-react";
import React, { useState } from "react";
import type { TelemetrySummary } from "../../core/telemetry";
import type { OpenDiveEnvelope, OpenDiveLanguage, OpenDiveTask, VfsNote } from "../../core/types";
import { getUiCopy } from "../i18n";

interface CommandInspectorProps {
  visible: boolean;
  language?: OpenDiveLanguage;
  events: OpenDiveEnvelope[];
  dslHistory: Array<{ line: string; source: string; ts: number }>;
  telemetry: TelemetrySummary | null;
  tasks: OpenDiveTask[];
  notes: VfsNote[];
  onExecuteDsl: (lines: string[]) => void;
}

export const CommandInspector: React.FC<CommandInspectorProps> = ({
  visible,
  language,
  events,
  dslHistory,
  telemetry,
  tasks,
  notes,
  onExecuteDsl
}) => {
  const [tab, setTab] = useState<"dsl" | "wire" | "clocks" | "memory">("dsl");
  const [dslInput, setDslInput] = useState("pen1 @10 #38bdf8 4 300,200 420,240 520,180\ntext1 #38bdf8 14 310,160:Custom Inkwash Stroke!");
  const copy = getUiCopy(language);

  if (!visible) return null;

  return (
    <aside className="inspector-drawer">
      <div className="inspector-tabs">
        <button className={`inspector-tab ${tab === "dsl" ? "active" : ""}`} onClick={() => setTab("dsl")}>
          <Terminal size={11} style={{ marginRight: 4, verticalAlign: -1 }} />
          {copy.tabDsl}
        </button>
        <button className={`inspector-tab ${tab === "wire" ? "active" : ""}`} onClick={() => setTab("wire")}>
          <Radio size={11} style={{ marginRight: 4, verticalAlign: -1 }} />
          {copy.tabWire} ({events.length})
        </button>
        <button className={`inspector-tab ${tab === "clocks" ? "active" : ""}`} onClick={() => setTab("clocks")}>
          <Activity size={11} style={{ marginRight: 4, verticalAlign: -1 }} />
          {copy.tabClocks}
        </button>
        <button className={`inspector-tab ${tab === "memory" ? "active" : ""}`} onClick={() => setTab("memory")}>
          <FileText size={11} style={{ marginRight: 4, verticalAlign: -1 }} />
          {copy.tabVfs}
        </button>
      </div>

      <div className="inspector-content">
        {tab === "dsl" && (
          <>
            <div style={{ fontSize: 11, color: "#94a3b8", fontWeight: 600 }}>
              {copy.dslConsoleTitle}
            </div>
            <textarea
              value={dslInput}
              onChange={(e) => setDslInput(e.target.value)}
              rows={3}
              style={{
                width: "100%",
                padding: 8,
                borderRadius: 8,
                background: "rgba(2,6,23,0.7)",
                border: "1px solid rgba(255,255,255,0.12)",
                color: "#e2e8f0",
                fontFamily: "var(--font-mono)",
                fontSize: 11,
                resize: "vertical"
              }}
            />
            <button
              type="button"
              onClick={() => onExecuteDsl(dslInput.split("\n").filter((l) => l.trim()))}
              style={{
                padding: "6px 10px",
                borderRadius: 8,
                border: "none",
                background: "rgba(56,189,248,0.22)",
                color: "#7dd3fc",
                fontWeight: 600,
                fontSize: 11.5,
                cursor: "pointer",
                display: "inline-flex",
                alignItems: "center",
                justifyContent: "center",
                gap: 6
              }}
            >
              <Play size={12} /> {copy.runDslBatch}
            </button>

            <div style={{ fontSize: 11, color: "#94a3b8", fontWeight: 600, marginTop: 6 }}>
              {copy.liveCommandsTitle} ({dslHistory.length})
            </div>
            <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
              {dslHistory.length === 0 ? (
                <div style={{ fontSize: 11.5, color: "#64748b" }}>
                  {copy.noCommandsYet}
                </div>
              ) : (
                dslHistory
                  .slice(-40)
                  .reverse()
                  .map((item, idx) => (
                    <div
                      key={`${item.ts}_${idx}`}
                      style={{
                        padding: "5px 8px",
                        borderRadius: 7,
                        background: "rgba(255,255,255,0.04)",
                        border: "1px solid rgba(255,255,255,0.06)",
                        fontFamily: "var(--font-mono)",
                        fontSize: 11,
                        wordBreak: "break-word"
                      }}
                    >
                      <span
                        style={{
                          color: item.source === "instant" ? "#34d399" : "#38bdf8",
                          marginRight: 6,
                          fontWeight: 700
                        }}
                      >
                        [{item.source}]
                      </span>
                      <span style={{ color: "#f1f5f9" }}>{item.line}</span>
                    </div>
                  ))
              )}
            </div>
          </>
        )}

        {tab === "wire" && (
          <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
            <div style={{ fontSize: 11, color: "#94a3b8", fontWeight: 600 }}>
              {copy.wireStreamTitle}
            </div>
            {events
              .slice(-50)
              .reverse()
              .map((ev) => (
                <div
                  key={ev.id}
                  style={{
                    padding: "6px 8px",
                    borderRadius: 7,
                    background: "rgba(255,255,255,0.035)",
                    border: "1px solid rgba(255,255,255,0.07)",
                    fontFamily: "var(--font-mono)",
                    fontSize: 10.5
                  }}
                >
                  <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 2 }}>
                    <span style={{ color: ev.type.includes("nack") ? "#fb7185" : ev.type.includes("safety") ? "#fbbf24" : "#38bdf8", fontWeight: 700 }}>
                      {ev.type}
                    </span>
                    <span style={{ color: "#64748b" }}>{new Date(ev.ts).toLocaleTimeString()}</span>
                  </div>
                  <div style={{ color: "#94a3b8", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {JSON.stringify(ev.data).slice(0, 120)}
                  </div>
                </div>
              ))}
          </div>
        )}

        {tab === "clocks" && (
          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            <div style={{ fontSize: 11, color: "#94a3b8", fontWeight: 600 }}>
              {copy.clocksTitle}
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
              <MetricBox label={copy.avgLatency} value={`${telemetry?.avgTotalMs ?? 0} ms`} color="#38bdf8" />
              <MetricBox label={copy.p95Latency} value={`${telemetry?.p95TotalMs ?? 0} ms`} color="#a855f7" />
              <MetricBox label={copy.actionsPerMin} value={`${telemetry?.actionsPerMinute ?? 0}`} color="#34d399" />
              <MetricBox label={copy.videoFeed} value={`${telemetry?.currentFps ?? 30} FPS`} color="#fbbf24" />
            </div>
            <div style={{ fontSize: 11, color: "#94a3b8" }}>
              {copy.framesSentLabel}: <strong style={{ color: "#f8fafc" }}>{telemetry?.framesSent ?? 0}</strong> ·{" "}
              <strong style={{ color: "#34d399" }}>{telemetry?.framesSkippedChangeGate ?? 0}</strong> {copy.framesSkippedLabel}
            </div>
            <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
              {(telemetry?.recent ?? []).slice(-12).reverse().map((s) => (
                <div
                  key={s.commandId}
                  style={{
                    padding: "6px 8px",
                    borderRadius: 7,
                    background: "rgba(255,255,255,0.04)",
                    fontSize: 10.5,
                    fontFamily: "var(--font-mono)"
                  }}
                >
                  <div style={{ display: "flex", justifyContent: "space-between", color: "#f8fafc" }}>
                    <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", maxWidth: 210 }}>
                      {s.commandRaw}
                    </span>
                    <span style={{ color: "#38bdf8" }}>{s.totalMs}ms</span>
                  </div>
                  <div style={{ color: "#64748b", marginTop: 2 }}>
                    obs:{s.observationMs} · inf:{s.inferenceMs} · dsp:{s.dispatchMs} · fb:{s.feedbackMs}
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {tab === "memory" && (
          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            <div style={{ fontSize: 11, color: "#94a3b8", fontWeight: 600 }}>
              {copy.vfsNotesTitle} ({notes.length})
            </div>
            {notes.map((n) => (
              <div
                key={n.path}
                style={{
                  padding: 8,
                  borderRadius: 8,
                  background: "rgba(255,255,255,0.04)",
                  border: "1px solid rgba(255,255,255,0.08)"
                }}
              >
                <div style={{ fontSize: 11.5, fontWeight: 700, color: "#7dd3fc", fontFamily: "var(--font-mono)" }}>
                  {n.path}
                </div>
                <pre style={{ marginTop: 4, fontSize: 11, color: "#cbd5e1", whiteSpace: "pre-wrap", fontFamily: "var(--font-mono)" }}>
                  {n.contents}
                </pre>
              </div>
            ))}

            <div style={{ fontSize: 11, color: "#94a3b8", fontWeight: 600, marginTop: 4 }}>
              {copy.taskHistoryTitle} ({tasks.length})
            </div>
            {tasks.slice(0, 12).map((t) => (
              <div
                key={t.id}
                style={{
                  padding: "6px 8px",
                  borderRadius: 7,
                  background: "rgba(255,255,255,0.035)",
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  fontSize: 11.5
                }}
              >
                <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", maxWidth: 210 }}>
                  #{t.id} {t.title}
                </span>
                <span
                  style={{
                    fontSize: 10,
                    padding: "2px 6px",
                    borderRadius: 999,
                    background:
                      t.state === "completed"
                        ? "rgba(16,185,129,0.2)"
                        : t.state === "aborted"
                          ? "rgba(244,63,94,0.2)"
                          : "rgba(56,189,248,0.2)",
                    color:
                      t.state === "completed"
                        ? "#6ee7b7"
                        : t.state === "aborted"
                          ? "#fda4af"
                          : "#7dd3fc"
                  }}
                >
                  {t.state}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>
    </aside>
  );
};

const MetricBox: React.FC<{ label: string; value: string; color: string }> = ({ label, value, color }) => (
  <div
    style={{
      padding: 10,
      borderRadius: 10,
      background: "rgba(255,255,255,0.04)",
      border: "1px solid rgba(255,255,255,0.08)"
    }}
  >
    <div style={{ fontSize: 10.5, color: "#94a3b8" }}>{label}</div>
    <div style={{ fontSize: 16, fontWeight: 700, color, marginTop: 2, fontFamily: "var(--font-mono)" }}>
      {value}
    </div>
  </div>
);
