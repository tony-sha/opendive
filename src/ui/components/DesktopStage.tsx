// DesktopStage — Interactive 1280×760 Multi-App Virtual macOS Desktop
// + Live 30 FPS Cursor-Composited Outbound Video Feed Mini-Monitor

import { Camera, CheckCircle2, Lock, Mail, Search, ShieldAlert, ShoppingBag, Terminal as TermIcon } from "lucide-react";
import React, { useEffect, useRef } from "react";
import type { SandboxState } from "../../adapters/sandbox";
import type { DesktopSnapshot, PlatformName, OpenDiveSettings } from "../../core/types";
import { getUiCopy } from "../i18n";

interface DesktopStageProps {
  platform: PlatformName;
  snapshot: DesktopSnapshot | null;
  sandboxState: SandboxState | null;
  settings: OpenDiveSettings;
  onFocusWindow: (windowId: string) => void;
  onPhysicalMouseMove: (x: number, y: number) => void;
  onVideoFrameTick: (sent: boolean, fps: number) => void;
  children?: React.ReactNode;
}

export const DesktopStage: React.FC<DesktopStageProps> = ({
  platform,
  snapshot,
  sandboxState,
  settings,
  onFocusWindow,
  onPhysicalMouseMove,
  onVideoFrameTick,
  children
}) => {
  const miniCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const lastHashRef = useRef<string>("");

  // Simulate 30 FPS change-gated outbound video encoder WITH cursor arrow compositing!
  useEffect(() => {
    const fps = Math.max(5, Math.min(30, settings.maxFps));
    const interval = Math.round(1000 / fps);
    const timer = setInterval(() => {
      const canvas = miniCanvasRef.current;
      if (!canvas || !snapshot) return;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;

      const cur = snapshot.cursor;
      const blocked = Boolean(snapshot.privacyBlocked);
      const stateHash = `${cur.x},${cur.y},${snapshot.frontmostWindow?.id},${blocked},${sandboxState?.browserTab},${sandboxState?.spreadsheetRows.filter((r) => !r.deleted).length}`;
      const changed = stateHash !== lastHashRef.current;
      lastHashRef.current = stateHash;

      onVideoFrameTick(changed, fps);

      // Render mini outbound video frame (180x108)
      const w = canvas.width;
      const h = canvas.height;
      ctx.fillStyle = "#080d1a";
      ctx.fillRect(0, 0, w, h);

      if (blocked) {
        ctx.fillStyle = "#3f0d1c";
        ctx.fillRect(0, 0, w, h);
        ctx.fillStyle = "#fda4af";
        ctx.font = "bold 10px monospace";
        ctx.fillText("PRIVACY SHIELD", 36, 50);
        ctx.fillStyle = "#fecdd3";
        ctx.font = "9px monospace";
        ctx.fillText("FRAME REDACTED", 42, 66);
        return;
      }

      // Draw miniature window boxes
      const sx = w / 1280;
      const sy = h / 760;
      for (const win of snapshot.windows) {
        ctx.fillStyle = win.bundleId === "com.bitwarden.desktop"
          ? "rgba(244,63,94,0.28)"
          : win.focused
            ? "rgba(56,189,248,0.28)"
            : "rgba(148,163,184,0.16)";
        ctx.strokeStyle = win.focused ? "#38bdf8" : "rgba(255,255,255,0.2)";
        ctx.lineWidth = 1;
        ctx.fillRect(win.x * sx, win.y * sy, win.width * sx, win.height * sy);
        ctx.strokeRect(win.x * sx, win.y * sy, win.width * sx, win.height * sy);
      }

      // Authentic Skydive detail: "Draw an arrow at the Mac pointer position in the video sent to the model."
      if (settings.drawCursorInVideo) {
        const px = cur.x * sx;
        const py = cur.y * sy;
        ctx.save();
        ctx.translate(px, py);
        ctx.fillStyle = "#38bdf8";
        ctx.strokeStyle = "#ffffff";
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        ctx.moveTo(0, 0);
        ctx.lineTo(10, 5);
        ctx.lineTo(5, 6.5);
        ctx.lineTo(4, 11);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
        ctx.restore();
      }
    }, interval);

    return () => clearInterval(timer);
  }, [snapshot, sandboxState, settings.maxFps, settings.drawCursorInVideo, onVideoFrameTick]);

  const rows = sandboxState?.spreadsheetRows.filter((r) => !r.deleted) ?? [];
  const dupCount = rows.filter((r) => r.duplicate).length;
  const totalAmount = rows.reduce((s, r) => s + r.amount, 0);
  const activeId = sandboxState?.activeWindowId ?? "win_sheet";
  const copy = getUiCopy(settings.language);
  const isRealDesktop = platform !== "sandbox";

  if (isRealDesktop) {
    const fm = snapshot?.frontmostWindow;
    const dims = snapshot?.dimensions ?? { width: 1440, height: 900, scaleFactor: 2 };
    return (
      <div
        className="desktop-stage-wrapper"
        style={{ display: "flex", alignItems: "center", justifyContent: "center" }}
      >
        {snapshot?.frameDataUrl && !snapshot.privacyBlocked ? (
          <img
            src={snapshot.frameDataUrl}
            alt="macOS Live Frame"
            style={{
              width: "100%",
              height: "100%",
              objectFit: "contain",
              display: "block",
              background: "#050810"
            }}
          />
        ) : (
          <div
            style={{
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              justifyContent: "center",
              gap: 12,
              padding: 32,
              borderRadius: 16,
              background: snapshot?.privacyBlocked
                ? "rgba(63, 13, 28, 0.55)"
                : "rgba(15, 23, 42, 0.72)",
              border: snapshot?.privacyBlocked
                ? "1px solid rgba(244, 63, 94, 0.45)"
                : "1px solid rgba(255,255,255,0.12)",
              maxWidth: 520,
              textAlign: "center"
            }}
          >
            {snapshot?.privacyBlocked ? (
              <>
                <ShieldAlert size={34} color="#fda4af" />
                <div style={{ fontSize: 16, fontWeight: 700, color: "#fecdd3" }}>
                  {copy.privacyShieldActive} — {snapshot.privacyBlocked.app}
                </div>
                <div style={{ fontSize: 12.5, color: "#fda4af" }}>{snapshot.privacyBlocked.reason}</div>
              </>
            ) : (
              <>
                <div style={{ fontSize: 15, fontWeight: 600, color: "#e2e8f0" }}>
                  {copy.liveDesktopTitle} ({dims.width}×{dims.height})
                </div>
                <div style={{ fontSize: 12.5, color: "#94a3b8" }}>{copy.noPreviewFrame}</div>
              </>
            )}
          </div>
        )}

        {/* Minimal Floating Info Bar */}
        <div
          style={{
            position: "absolute",
            top: 12,
            left: 16,
            right: 16,
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            gap: 10,
            pointerEvents: "none"
          }}
        >
          <div
            style={{
              padding: "5px 11px",
              borderRadius: 999,
              background: "rgba(9, 14, 28, 0.78)",
              backdropFilter: "blur(12px)",
              border: "1px solid rgba(255,255,255,0.12)",
              fontSize: 11.5,
              color: "#e2e8f0",
              maxWidth: "70%",
              whiteSpace: "nowrap",
              overflow: "hidden",
              textOverflow: "ellipsis"
            }}
          >
            <span style={{ color: "#38bdf8", fontWeight: 600 }}>{copy.frontmostWindowLabel}:</span>{" "}
            {fm ? `${fm.app}${fm.title && fm.title !== fm.app ? ` — ${fm.title}` : ""}` : "macOS"}
          </div>
          <div
            style={{
              padding: "5px 11px",
              borderRadius: 999,
              background: "rgba(9, 14, 28, 0.78)",
              backdropFilter: "blur(12px)",
              border: "1px solid rgba(255,255,255,0.12)",
              fontSize: 11,
              color: "#94a3b8"
            }}
          >
            {dims.width}×{dims.height} · {snapshot?.elements?.length ?? 0} {copy.axElementsUnit}
          </div>
        </div>

        {children}
      </div>
    );
  }

  return (
    <div
      className="desktop-stage-wrapper"
      onMouseMove={(e) => {
        const rect = e.currentTarget.getBoundingClientRect();
        const x = ((e.clientX - rect.left) / rect.width) * 1280;
        const y = ((e.clientY - rect.top) / rect.height) * 760;
        onPhysicalMouseMove(x, y);
      }}
    >
      {/* Subtle Desktop Grid + Wallpaper Glow */}
      <div
        style={{
          position: "absolute",
          inset: 0,
          backgroundImage:
            "radial-gradient(rgba(255,255,255,0.045) 1px, transparent 1px)",
          backgroundSize: "24px 24px",
          pointerEvents: "none"
        }}
      />

      {/* Top Info Strip inside Desktop */}
      <div
        style={{
          position: "absolute",
          top: 12,
          left: 20,
          right: 20,
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          fontSize: 11,
          color: "#94a3b8",
          pointerEvents: "none"
        }}
      >
        <span>macOS 26 Virtual Desktop · 1280×760 · Click any window to focus</span>
        <span>
          {snapshot?.privacyBlocked ? (
            <strong style={{ color: "#fda4af" }}>
              🔒 PRIVACY SHIELD ACTIVE — {snapshot.privacyBlocked.app} excluded from video
            </strong>
          ) : (
            <span>Outbound Stream: {settings.maxFps} FPS · Cursor Arrow Composited: {settings.drawCursorInVideo ? "ON" : "OFF"}</span>
          )}
        </span>
      </div>

      {/* WINDOW 1: Numbers Spreadsheet (Q4 Expenses.xlsx) */}
      <div
        className={`mac-window ${activeId === "win_sheet" ? "focused" : ""}`}
        style={{ left: 44, top: 56, width: 610, height: 360 }}
        onClick={() => onFocusWindow("win_sheet")}
      >
        <div className="window-titlebar">
          <div className="traffic-lights"><span className="tl r" /><span className="tl y" /><span className="tl g" /></div>
          <span>Numbers — Q4 Expenses.xlsx</span>
          <span style={{ marginLeft: "auto", fontSize: 11, color: dupCount > 0 ? "#fb7185" : "#34d399" }}>
            {dupCount > 0 ? `${dupCount} duplicate charges` : "All duplicates cleaned ✓"}
          </span>
        </div>
        <div className="window-body">
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 10 }}>
            <div>
              <div style={{ fontSize: 14, fontWeight: 700 }}>Q4 Operating Expenses</div>
              <div style={{ fontSize: 11, color: "#94a3b8" }}>
                Total: <strong style={{ color: "#f8fafc" }}>${totalAmount.toFixed(2)}</strong> ({rows.length} rows)
              </div>
            </div>
            <button
              type="button"
              style={{
                width: 192,
                height: 32,
                borderRadius: 8,
                border: "none",
                background: dupCount > 0 ? "linear-gradient(135deg, #f43f5e, #e11d48)" : "rgba(16,185,129,0.22)",
                color: dupCount > 0 ? "#fff" : "#6ee7b7",
                fontWeight: 600,
                fontSize: 12,
                cursor: "pointer"
              }}
            >
              {dupCount > 0 ? "Remove Duplicate Charges" : "Duplicates Removed ✓"}
            </button>
          </div>

          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12 }}>
            <thead>
              <tr style={{ color: "#94a3b8", textAlign: "left", borderBottom: "1px solid rgba(255,255,255,0.08)" }}>
                <th style={{ padding: "6px 8px" }}>Date</th>
                <th style={{ padding: "6px 8px" }}>Vendor</th>
                <th style={{ padding: "6px 8px" }}>Category</th>
                <th style={{ padding: "6px 8px", textAlign: "right" }}>Amount</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr
                  key={r.id}
                  style={{
                    background: r.duplicate
                      ? "rgba(244, 63, 94, 0.14)"
                      : sandboxState?.selectedRowId === r.id
                        ? "rgba(56, 189, 248, 0.18)"
                        : "transparent",
                    borderBottom: "1px solid rgba(255,255,255,0.05)"
                  }}
                >
                  <td style={{ padding: "7px 8px", color: "#94a3b8" }}>{r.date}</td>
                  <td style={{ padding: "7px 8px", fontWeight: 500 }}>
                    {r.vendor}
                    {r.duplicate && (
                      <span
                        style={{
                          marginLeft: 6,
                          padding: "1px 6px",
                          borderRadius: 4,
                          fontSize: 10,
                          background: "rgba(244,63,94,0.3)",
                          color: "#fda4af"
                        }}
                      >
                        DUPLICATE
                      </span>
                    )}
                  </td>
                  <td style={{ padding: "7px 8px", color: "#94a3b8" }}>{r.category}</td>
                  <td style={{ padding: "7px 8px", textAlign: "right", fontFamily: "var(--font-mono)" }}>
                    ${r.amount.toFixed(2)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {/* WINDOW 2: Safari — SkyShop */}
      <div
        className={`mac-window ${activeId === "win_browser" ? "focused" : ""}`}
        style={{ left: 676, top: 56, width: 560, height: 360 }}
        onClick={() => onFocusWindow("win_browser")}
      >
        <div className="window-titlebar">
          <div className="traffic-lights"><span className="tl r" /><span className="tl y" /><span className="tl g" /></div>
          <span>Safari — skyshop.example/pink-retro-camera</span>
        </div>
        <div className="window-body">
          <div style={{ display: "flex", gap: 8, marginBottom: 12 }}>
            <div
              style={{
                width: 310,
                height: 32,
                padding: "0 10px",
                borderRadius: 8,
                background: "rgba(255,255,255,0.06)",
                border: sandboxState?.browserSearchFocused ? "1px solid #38bdf8" : "1px solid rgba(255,255,255,0.1)",
                display: "flex",
                alignItems: "center",
                gap: 6,
                color: "#e2e8f0"
              }}
            >
              <Search size={13} color="#94a3b8" />
              <span>{sandboxState?.browserSearch ?? "Pink Retro Camera"}</span>
            </div>
            <div style={{ marginLeft: "auto", display: "flex", alignItems: "center", gap: 6, color: "#f472b6", fontWeight: 600 }}>
              <ShoppingBag size={14} /> SkyShop
            </div>
          </div>

          {/* Tabs */}
          <div style={{ display: "flex", gap: 8, marginBottom: 12 }}>
            <div
              style={{
                width: 132,
                height: 30,
                borderRadius: 8,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                fontWeight: 600,
                fontSize: 12,
                background: sandboxState?.browserTab === "product" ? "rgba(56,189,248,0.22)" : "rgba(255,255,255,0.05)",
                border: sandboxState?.browserTab === "product" ? "1px solid #38bdf8" : "1px solid transparent"
              }}
            >
              Overview
            </div>
            <div
              style={{
                width: 168,
                height: 30,
                borderRadius: 8,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                fontWeight: 600,
                fontSize: 12,
                background: sandboxState?.browserTab === "reviews" ? "rgba(56,189,248,0.22)" : "rgba(255,255,255,0.05)",
                border: sandboxState?.browserTab === "reviews" ? "1px solid #38bdf8" : "1px solid transparent"
              }}
            >
              Customer Reviews (1)
            </div>
          </div>

          {sandboxState?.browserTab === "reviews" ? (
            <div
              style={{
                padding: 14,
                borderRadius: 12,
                background: "rgba(255,255,255,0.05)",
                border: "1px solid rgba(255,255,255,0.1)"
              }}
            >
              <div style={{ fontWeight: 700, marginBottom: 4 }}>★★★★★ "Cute compact camera!" — Alex K.</div>
              <div style={{ fontSize: 11.5, color: "#fde047", marginBottom: 6 }}>
                Verified Purchase · Color: Pearl White Edition (Not Pink)
              </div>
              <p style={{ color: "#cbd5e1", lineHeight: 1.5 }}>
                Super crisp 35mm-style photos. Note I bought the Pearl White version — battery lasts all weekend and USB-C transfer is instant.
              </p>
            </div>
          ) : sandboxState?.browserTab === "cart" ? (
            <div
              style={{
                padding: 18,
                borderRadius: 12,
                background: "rgba(16,185,129,0.14)",
                border: "1px solid rgba(16,185,129,0.4)",
                display: "flex",
                alignItems: "center",
                gap: 10
              }}
            >
              <CheckCircle2 color="#34d399" size={24} />
              <div>
                <div style={{ fontWeight: 700, color: "#6ee7b7" }}>Order Confirmed After Safety Review!</div>
                <div style={{ fontSize: 11.5, color: "#cbd5e1" }}>Pink Retro Camera ($189.00) added to confirmed orders.</div>
              </div>
            </div>
          ) : (
            <div style={{ display: "flex", gap: 14 }}>
              <div
                style={{
                  width: 128,
                  height: 120,
                  borderRadius: 12,
                  background: "linear-gradient(135deg, #f472b6, #db2777)",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  color: "#ffffff",
                  boxShadow: "0 10px 24px rgba(219,39,119,0.35)"
                }}
              >
                <Camera size={46} strokeWidth={1.8} />
              </div>
              <div style={{ flex: 1 }}>
                <div style={{ fontSize: 16, fontWeight: 700 }}>Pink Retro Camera — Mk II</div>
                <div style={{ fontSize: 12, color: "#94a3b8", marginTop: 4, lineHeight: 1.45 }}>
                  Compact pocket digital camera in Sakura Pink finish. 24MP APS-C sensor, instant film recipes.
                </div>
                <div style={{ marginTop: 12, fontSize: 18, fontWeight: 700, color: "#38bdf8" }}>$189.00</div>
              </div>
            </div>
          )}

          {/* Buy Now button (triggers Auto-Review Confirm!) */}
          <button
            type="button"
            style={{
              position: "absolute",
              right: 26,
              bottom: 18,
              width: 176,
              height: 36,
              borderRadius: 10,
              border: "none",
              background: "linear-gradient(135deg, #f59e0b, #ea580c)",
              color: "#fff",
              fontWeight: 700,
              fontSize: 12.5,
              cursor: "pointer"
            }}
          >
            {sandboxState?.browserOrderPlaced ? "Purchased ✓" : "Buy Now $189"}
          </button>
        </div>
      </div>

      {/* WINDOW 3: Notes — Meeting Notes.md */}
      <div
        className={`mac-window ${activeId === "win_notes" ? "focused" : ""}`}
        style={{ left: 44, top: 436, width: 540, height: 276 }}
        onClick={() => onFocusWindow("win_notes")}
      >
        <div className="window-titlebar">
          <div className="traffic-lights"><span className="tl r" /><span className="tl y" /><span className="tl g" /></div>
          <span>Notes — Meeting Notes.md</span>
          {sandboxState?.notesSent && (
            <span style={{ marginLeft: "auto", color: "#34d399", fontSize: 11 }}>Summary Sent ✓</span>
          )}
        </div>
        <div className="window-body">
          <pre
            style={{
              width: "100%",
              height: 158,
              padding: 10,
              borderRadius: 9,
              background: "rgba(2, 6, 23, 0.55)",
              border: sandboxState?.notesFocused ? "1px solid #38bdf8" : "1px solid rgba(255,255,255,0.08)",
              color: "#e2e8f0",
              fontFamily: "var(--font-mono)",
              fontSize: 11.5,
              whiteSpace: "pre-wrap",
              overflowY: "auto"
            }}
          >
            {sandboxState?.notesBody ?? ""}
          </pre>
          <button
            type="button"
            style={{
              position: "absolute",
              right: 20,
              bottom: 14,
              width: 172,
              height: 34,
              borderRadius: 9,
              border: "1px solid rgba(56,189,248,0.45)",
              background: "rgba(56,189,248,0.18)",
              color: "#bae6fd",
              fontWeight: 600,
              fontSize: 12,
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              gap: 6,
              cursor: "pointer"
            }}
          >
            <Mail size={13} /> Send Summary Email
          </button>
        </div>
      </div>

      {/* WINDOW 4: Terminal — zsh */}
      <div
        className={`mac-window ${activeId === "win_term" ? "focused" : ""}`}
        style={{ left: 606, top: 436, width: 410, height: 276 }}
        onClick={() => onFocusWindow("win_term")}
      >
        <div className="window-titlebar">
          <div className="traffic-lights"><span className="tl r" /><span className="tl y" /><span className="tl g" /></div>
          <TermIcon size={12} />
          <span>Terminal — zsh</span>
        </div>
        <div className="window-body" style={{ fontFamily: "var(--font-mono)", fontSize: 11.5, background: "rgba(2,6,23,0.72)" }}>
          <div style={{ display: "flex", flexDirection: "column", gap: 4, maxHeight: 172, overflowY: "auto" }}>
            {(sandboxState?.terminalLines ?? []).map((line, idx) => (
              <div key={idx} style={{ color: line.startsWith("✓") ? "#34d399" : "#e2e8f0" }}>
                {line}
              </div>
            ))}
          </div>
          <div
            style={{
              position: "absolute",
              left: 12,
              right: 12,
              bottom: 12,
              height: 32,
              padding: "0 8px",
              borderRadius: 7,
              background: "rgba(255,255,255,0.06)",
              border: sandboxState?.terminalFocused ? "1px solid #38bdf8" : "1px solid rgba(255,255,255,0.08)",
              display: "flex",
              alignItems: "center",
              color: "#7dd3fc"
            }}
          >
            $ {sandboxState?.terminalInput || <span style={{ color: "#475569" }}>waiting for input...</span>}
          </div>
        </div>
      </div>

      {/* WINDOW 5: Bitwarden Vault (Live Privacy Shield Demo) */}
      <div
        className={`mac-window ${activeId === "win_vault" ? "focused vault-shielded" : ""}`}
        style={{ left: 1034, top: 436, width: 206, height: 276 }}
        onClick={() => onFocusWindow("win_vault")}
      >
        <div className="window-titlebar">
          <Lock size={12} color="#fb7185" />
          <span style={{ fontSize: 11 }}>Bitwarden Vault</span>
        </div>
        <div className="window-body" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          <div style={{ fontSize: 10.5, color: "#94a3b8", fontFamily: "var(--font-mono)" }}>
            com.bitwarden.desktop
          </div>
          <div
            style={{
              padding: "8px 10px",
              borderRadius: 8,
              background: "rgba(244,63,94,0.12)",
              border: "1px solid rgba(244,63,94,0.35)",
              fontSize: 11,
              color: "#fda4af",
              display: "flex",
              alignItems: "center",
              gap: 6
            }}
          >
            <ShieldAlert size={14} />
            <span>Protected Vault</span>
          </div>
          <div
            style={{
              padding: "8px 10px",
              borderRadius: 8,
              background: "rgba(0,0,0,0.45)",
              border: "1px solid rgba(255,255,255,0.1)",
              fontFamily: "var(--font-mono)",
              fontSize: 12,
              letterSpacing: 3,
              color: "#64748b"
            }}
          >
            ••••••••••••
          </div>
          <div style={{ fontSize: 10.5, color: "#94a3b8", lineHeight: 1.4 }}>
            Focus this window to trigger OpenDive's authentic bundle-ID Privacy Shield.
          </div>
        </div>
      </div>

      {/* Live 30 FPS Outbound Video Stream Monitor (PIP) */}
      <div
        style={{
          position: "absolute",
          right: 14,
          bottom: 14,
          width: 176,
          padding: 6,
          borderRadius: 11,
          background: "rgba(7, 11, 20, 0.9)",
          border: "1px solid rgba(56, 189, 248, 0.35)",
          backdropFilter: "blur(14px)",
          zIndex: 42,
          pointerEvents: "none"
        }}
      >
        <div style={{ display: "flex", justifyContent: "space-between", fontSize: 9, color: "#7dd3fc", marginBottom: 4 }}>
          <span>LIVE MODEL FEED</span>
          <span>{settings.maxFps} FPS</span>
        </div>
        <canvas
          ref={miniCanvasRef}
          width={162}
          height={94}
          style={{ width: 162, height: 94, borderRadius: 6, display: "block" }}
        />
      </div>

      {children}
    </div>
  );
};
