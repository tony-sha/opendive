// BlossomOrb — 60 FPS Luminous Multi-Petal Orb
// Inspired by Skydive.app's BlossomMetalSurface.swift & DockPetalMask.png

import React, { useEffect, useRef } from "react";

export type OrbMood = "idle" | "listening" | "working" | "confirm" | "shield";

interface BlossomOrbProps {
  mood: OrbMood;
  size?: number;
  audioLevel?: number; // 0..1
  onClick?: () => void;
}

export const BlossomOrb: React.FC<BlossomOrbProps> = ({
  mood,
  size = 38,
  audioLevel = 0,
  onClick
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const moodRef = useRef(mood);
  const levelRef = useRef(audioLevel);

  moodRef.current = mood;
  levelRef.current = audioLevel;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const dpr = window.devicePixelRatio || 1;
    canvas.width = size * dpr;
    canvas.height = size * dpr;
    ctx.scale(dpr, dpr);

    let raf = 0;
    const start = performance.now();

    const palettes: Record<OrbMood, [string, string, string]> = {
      idle: ["#38bdf8", "#818cf8", "#22d3ee"],
      listening: ["#34d399", "#38bdf8", "#a7f3d0"],
      working: ["#38bdf8", "#c084fc", "#f472b6"],
      confirm: ["#f59e0b", "#fbbf24", "#fb7185"],
      shield: ["#f43f5e", "#fb7185", "#fda4af"]
    };

    const draw = (now: number) => {
      const t = (now - start) / 1000;
      const currentMood = moodRef.current;
      const lvl = levelRef.current;
      const [c1, c2, c3] = palettes[currentMood];

      ctx.clearRect(0, 0, size, size);
      const cx = size / 2;
      const cy = size / 2;
      const speed = currentMood === "working" ? 2.6 : currentMood === "listening" ? 1.8 : 0.7;
      const breath = 1 + Math.sin(t * 2.2) * 0.05 + lvl * 0.16;

      // Ambient outer bloom
      const glow = ctx.createRadialGradient(cx, cy, size * 0.06, cx, cy, size * 0.48);
      glow.addColorStop(0, c1 + "cc");
      glow.addColorStop(0.55, c2 + "44");
      glow.addColorStop(1, "transparent");
      ctx.fillStyle = glow;
      ctx.beginPath();
      ctx.arc(cx, cy, size * 0.48, 0, Math.PI * 2);
      ctx.fill();

      // 6 rotating translucent blossom petals
      ctx.save();
      ctx.translate(cx, cy);
      ctx.globalCompositeOperation = "lighter";
      const petalCount = 6;
      for (let i = 0; i < petalCount; i++) {
        const angle = (i / petalCount) * Math.PI * 2 + t * speed;
        const px = Math.cos(angle) * (size * 0.13) * breath;
        const py = Math.sin(angle) * (size * 0.13) * breath;
        const r = size * (0.17 + 0.025 * Math.sin(t * 3 + i)) * breath;

        const g = ctx.createRadialGradient(px, py, 1, px, py, r);
        g.addColorStop(0, (i % 2 === 0 ? c1 : c2) + "cc");
        g.addColorStop(0.65, c3 + "55");
        g.addColorStop(1, "transparent");
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.arc(px, py, r, 0, Math.PI * 2);
        ctx.fill();
      }

      // Luminous core pearl
      const core = ctx.createRadialGradient(-2, -2, 1, 0, 0, size * 0.17);
      core.addColorStop(0, "#ffffff");
      core.addColorStop(0.5, c1);
      core.addColorStop(1, "transparent");
      ctx.fillStyle = core;
      ctx.beginPath();
      ctx.arc(0, 0, size * 0.17, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();

      raf = requestAnimationFrame(draw);
    };

    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, [size]);

  return (
    <canvas
      ref={canvasRef}
      onClick={onClick}
      style={{
        width: size,
        height: size,
        cursor: onClick ? "pointer" : "default",
        flexShrink: 0,
        borderRadius: "50%"
      }}
      title="OpenDive Blossom Orb"
    />
  );
};
