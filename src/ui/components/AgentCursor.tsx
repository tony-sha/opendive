// AgentCursor — Spring-Interpolated Angled OpenDive Cursor
// Mirrors Skydive/AgentCursorView.swift & AngledCursorView

import React, { useEffect, useRef, useState } from "react";
import type { CursorSpeed, ExecutionMode, Point } from "../../core/types";

interface AgentCursorProps {
  target: Point;
  working: boolean;
  mode: ExecutionMode;
  speed: CursorSpeed;
  label: string;
  color: string;
  lastClickAt?: number;
}

export const AgentCursor: React.FC<AgentCursorProps> = ({
  target,
  working,
  mode,
  speed,
  label,
  color,
  lastClickAt
}) => {
  const [pos, setPos] = useState<Point>(target);
  const [tilt, setTilt] = useState(0);
  const [rippleKey, setRippleKey] = useState(0);
  const currentRef = useRef<Point>(target);
  const targetRef = useRef<Point>(target);

  targetRef.current = target;

  useEffect(() => {
    if (lastClickAt) setRippleKey((k) => k + 1);
  }, [lastClickAt]);

  useEffect(() => {
    let raf = 0;
    const stiffness =
      speed === "Instant" ? 0.65 : speed === "Fast" ? 0.28 : speed === "Default" ? 0.16 : 0.09;

    const tick = () => {
      const cur = currentRef.current;
      const dst = targetRef.current;
      const dx = dst.x - cur.x;
      const dy = dst.y - cur.y;

      if (Math.hypot(dx, dy) > 0.35) {
        const nx = cur.x + dx * stiffness;
        const ny = cur.y + dy * stiffness;
        currentRef.current = { x: nx, y: ny };
        setPos({ x: nx, y: ny });
        setTilt(Math.max(-18, Math.min(18, dx * 0.12)));
      } else {
        setTilt(0);
      }
      raf = requestAnimationFrame(tick);
    };

    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [speed]);

  const badgeText =
    mode === "guide"
      ? "Guide"
      : mode === "dry-run"
        ? "Dry-Run"
        : working
          ? label.slice(0, 26)
          : "OpenDive";

  return (
    <div
      style={{
        position: "absolute",
        left: pos.x,
        top: pos.y,
        pointerEvents: "none",
        zIndex: 55,
        transform: `translate(-3px, -3px)`
      }}
    >
      {/* Click Ripple */}
      {rippleKey > 0 && (
        <div
          key={rippleKey}
          style={{
            position: "absolute",
            left: -18,
            top: -18,
            width: 36,
            height: 36,
            borderRadius: "50%",
            border: `2px solid ${color}`,
            boxShadow: `0 0 18px ${color}`,
            animation: "opendiveRipple 0.45s ease-out forwards"
          }}
        />
      )}

      {/* Angled Agent Cursor SVG */}
      <svg
        width="28"
        height="28"
        viewBox="0 0 28 28"
        style={{
          transform: `rotate(${tilt}deg)`,
          filter: `drop-shadow(0 4px 10px rgba(0,0,0,0.6)) drop-shadow(0 0 8px ${color}88)`,
          transition: "transform 80ms ease-out"
        }}
      >
        <defs>
          <linearGradient id="opendiveCursorGrad" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0%" stopColor="#ffffff" />
            <stop offset="55%" stopColor={color} />
            <stop offset="100%" stopColor="#6366f1" />
          </linearGradient>
        </defs>
        <path
          d="M4 3 L23 12.5 L14.5 15 L11.5 23.5 Z"
          fill="url(#opendiveCursorGrad)"
          stroke="#0f172a"
          strokeWidth="1.6"
          strokeLinejoin="round"
        />
      </svg>

      {/* Companion Status Pill */}
      <div
        style={{
          position: "absolute",
          left: 18,
          top: 18,
          padding: "3px 8px",
          borderRadius: 999,
          fontSize: 10.5,
          fontWeight: 600,
          whiteSpace: "nowrap",
          background: "rgba(15, 23, 42, 0.88)",
          border: `1px solid ${color}99`,
          color: "#f8fafc",
          boxShadow: "0 6px 16px rgba(0,0,0,0.45)",
          backdropFilter: "blur(12px)"
        }}
      >
        {badgeText}
      </div>

      <style>{`
        @keyframes opendiveRipple {
          0% { transform: scale(0.4); opacity: 1; }
          100% { transform: scale(2.1); opacity: 0; }
        }
      `}</style>
    </div>
  );
};
