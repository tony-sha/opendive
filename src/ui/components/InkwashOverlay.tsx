// InkwashOverlay — GPU-Style Canvas Ink Strokes, Highlighter, PlatterGlassView Labels,
// Hover-to-Dismiss `×`, and Radial Confirmation Ring (`confirm MILLISECONDS X,Y`)

import React, { useEffect, useRef, useState } from "react";
import type { ConfirmPrompt, GlassAnnotation, InkStroke } from "../../core/types";

interface InkwashOverlayProps {
  width: number;
  height: number;
  strokes: InkStroke[];
  annotations: GlassAnnotation[];
  pendingConfirm: ConfirmPrompt | null;
  onDismissAnnotation: (id: string) => void;
  onConfirmApprove: () => void;
  onConfirmCancel: () => void;
}

export const InkwashOverlay: React.FC<InkwashOverlayProps> = ({
  width,
  height,
  strokes,
  annotations,
  pendingConfirm,
  onDismissAnnotation,
  onConfirmApprove,
  onConfirmCancel
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [confirmProgress, setConfirmProgress] = useState(1);

  // Animate Inkwash strokes smoothly at 60 FPS
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const dpr = window.devicePixelRatio || 1;
    canvas.width = width * dpr;
    canvas.height = height * dpr;
    ctx.scale(dpr, dpr);

    let raf = 0;
    const render = () => {
      const now = Date.now();
      ctx.clearRect(0, 0, width, height);
      let stillAnimating = false;

      for (const stroke of strokes) {
        if (stroke.points.length === 0) continue;
        const durationMs = Math.max(180, Math.min(900, 1400 / Math.max(1, stroke.speed)));
        const progress = Math.min(1, (now - stroke.createdAt) / durationMs);
        if (progress < 1) stillAnimating = true;

        const maxIdx = Math.max(1, Math.floor(stroke.points.length * progress));
        const pts = stroke.points.slice(0, maxIdx);

        ctx.save();
        ctx.lineCap = "round";
        ctx.lineJoin = "round";

        if (stroke.tool === "highlighter") {
          ctx.globalAlpha = 0.34;
          ctx.strokeStyle = stroke.color;
          ctx.lineWidth = stroke.width;
        } else {
          ctx.globalAlpha = 0.94;
          ctx.strokeStyle = stroke.color;
          ctx.lineWidth = stroke.width;
          ctx.shadowColor = stroke.color;
          ctx.shadowBlur = 10;
        }

        ctx.beginPath();
        ctx.moveTo(pts[0].x, pts[0].y);
        if (pts.length === 1) {
          ctx.lineTo(pts[0].x + 0.5, pts[0].y + 0.5);
        } else {
          for (let i = 1; i < pts.length - 1; i++) {
            const xc = (pts[i].x + pts[i + 1].x) / 2;
            const yc = (pts[i].y + pts[i + 1].y) / 2;
            ctx.quadraticCurveTo(pts[i].x, pts[i].y, xc, yc);
          }
          const last = pts[pts.length - 1];
          ctx.lineTo(last.x, last.y);
        }
        ctx.stroke();
        ctx.restore();
      }

      if (stillAnimating) {
        raf = requestAnimationFrame(render);
      }
    };

    render();
    return () => cancelAnimationFrame(raf);
  }, [strokes, width, height]);

  // Countdown ring animation for `confirm MILLISECONDS X,Y`
  useEffect(() => {
    if (!pendingConfirm) return;
    let raf = 0;
    const tick = () => {
      const elapsed = Date.now() - pendingConfirm.startedAt;
      const frac = Math.max(0, 1 - elapsed / pendingConfirm.durationMs);
      setConfirmProgress(frac);
      if (frac > 0) raf = requestAnimationFrame(tick);
    };
    tick();
    return () => cancelAnimationFrame(raf);
  }, [pendingConfirm]);

  return (
    <div
      style={{
        position: "absolute",
        inset: 0,
        pointerEvents: "none",
        zIndex: 45
      }}
    >
      {/* Inkwash Stroke Layer */}
      <canvas
        ref={canvasRef}
        style={{ width, height, position: "absolute", inset: 0, pointerEvents: "none" }}
      />

      {/* PlatterGlassView Frosted Text Annotations */}
      {annotations.map((ann) => (
        <div
          key={ann.id}
          className="glass-annotation-card"
          style={{
            left: Math.min(width - 280, Math.max(12, ann.x)),
            top: Math.min(height - 70, Math.max(12, ann.y)),
            borderColor: ann.color,
            fontSize: ann.size
          }}
        >
          <button
            className="glass-annotation-dismiss"
            onClick={() => onDismissAnnotation(ann.id)}
            title="Erase this drawing"
            aria-label="Erase this drawing"
          >
            ×
          </button>
          <span style={{ color: "#f8fafc" }}>{ann.text}</span>
        </div>
      ))}

      {/* Confirm Review Ring (confirm MILLISECONDS X,Y) */}
      {pendingConfirm && (
        <div
          style={{
            position: "absolute",
            left: Math.min(width - 280, Math.max(24, pendingConfirm.x - 130)),
            top: Math.min(height - 150, Math.max(24, pendingConfirm.y - 115)),
            width: 268,
            padding: "12px 14px",
            borderRadius: 16,
            background: "rgba(15, 23, 42, 0.94)",
            backdropFilter: "blur(22px)",
            border: "1.5px solid rgba(245, 158, 11, 0.85)",
            boxShadow: "0 18px 42px rgba(0,0,0,0.65), 0 0 28px rgba(245, 158, 11, 0.25)",
            pointerEvents: "auto",
            zIndex: 60
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 8 }}>
            <svg width="32" height="32" viewBox="0 0 36 36">
              <circle cx="18" cy="18" r="15" fill="none" stroke="rgba(255,255,255,0.12)" strokeWidth="3" />
              <circle
                cx="18"
                cy="18"
                r="15"
                fill="none"
                stroke="#f59e0b"
                strokeWidth="3"
                strokeDasharray={94.25}
                strokeDashoffset={94.25 * (1 - confirmProgress)}
                transform="rotate(-90 18 18)"
              />
            </svg>
            <div style={{ flex: 1 }}>
              <div style={{ fontSize: 11, fontWeight: 700, color: "#fbbf24", textTransform: "uppercase" }}>
                Safety Review Required
              </div>
              <div style={{ fontSize: 12.5, color: "#f8fafc", marginTop: 2 }}>
                {pendingConfirm.reason}
              </div>
            </div>
          </div>
          <div style={{ display: "flex", gap: 8 }}>
            <button
              onClick={onConfirmApprove}
              style={{
                flex: 1,
                padding: "6px 10px",
                borderRadius: 9,
                border: "none",
                background: "linear-gradient(135deg, #f59e0b, #ea580c)",
                color: "#fff",
                fontWeight: 600,
                fontSize: 12,
                cursor: "pointer"
              }}
            >
              Allow Once
            </button>
            <button
              onClick={onConfirmCancel}
              style={{
                flex: 1,
                padding: "6px 10px",
                borderRadius: 9,
                border: "1px solid rgba(255,255,255,0.18)",
                background: "rgba(255,255,255,0.08)",
                color: "#e2e8f0",
                fontWeight: 600,
                fontSize: 12,
                cursor: "pointer"
              }}
            >
              Cancel (Esc)
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
