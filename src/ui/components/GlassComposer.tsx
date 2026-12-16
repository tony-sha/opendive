// GlassComposer — macOS 26 Liquid Glass Floating Pill
// Mirrors Skydive/GlassComposer.swift + ComposerGlass.swift:
// - Ctrl+Space summon/minimize
// - Seamless Voice (Web Speech API) <-> Text switching
// - Execution Mode selector (Drive / Guide / Background / Dry-Run)
// - Model Speed badge (Default / Fast / Fastest)
// - Emergency Stop (Esc × 2)

import { Mic, MicOff, Send, Settings, Square, Trash2 } from "lucide-react";
import React, { useEffect, useRef, useState } from "react";
import type { ExecutionMode, PlatformName, OpenDiveSettings } from "../../core/types";
import {
  extractIncrementalUtterance,
  isEmergencyVoiceStopCommand,
  isInstantVoiceCommand,
  isMeaningfulUtterance
} from "../../core/voice-utterance";
import { getUiCopy } from "../i18n";
import { BlossomOrb, type OrbMood } from "./BlossomOrb";

interface GlassComposerProps {
  visible: boolean;
  platform?: PlatformName;
  working: boolean;
  privacyBlocked: boolean;
  hasConfirm: boolean;
  hasAnnotations: boolean;
  label: string;
  settings: OpenDiveSettings;
  onSubmit: (prompt: string, source: "text" | "voice") => void;
  onStop: () => void;
  onClearAnnotations: () => void;
  onModeChange: (mode: ExecutionMode) => void;
  onOpenSettings: () => void;
}

interface SpeechRecognitionLike {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((ev: { results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }> }) => void) | null;
  onerror: (() => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
}

export const GlassComposer: React.FC<GlassComposerProps> = ({
  visible,
  platform = "sandbox",
  working,
  privacyBlocked,
  hasConfirm,
  hasAnnotations,
  label,
  settings,
  onSubmit,
  onStop,
  onClearAnnotations,
  onModeChange,
  onOpenSettings
}) => {
  const [text, setText] = useState("");
  const [listening, setListening] = useState(false);
  const [audioLevel, setAudioLevel] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const recogRef = useRef<SpeechRecognitionLike | null>(null);
  const committedLenRef = useRef(0);
  const manualStopRef = useRef(false);
  const pauseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastSubmittedRef = useRef<{ text: string; at: number }>({ text: "", at: 0 });
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const copy = getUiCopy(settings.language);

  useEffect(() => {
    if (visible) {
      inputRef.current?.focus();
    }
  }, [visible]);

  useEffect(() => {
    if (!listening) {
      setAudioLevel(0);
      return;
    }
    const timer = setInterval(() => {
      setAudioLevel(0.25 + Math.random() * 0.65);
    }, 90);
    return () => clearInterval(timer);
  }, [listening]);

  const clearPauseTimer = () => {
    if (pauseTimerRef.current) {
      clearTimeout(pauseTimerRef.current);
      pauseTimerRef.current = null;
    }
  };

  useEffect(() => {
    return () => {
      manualStopRef.current = true;
      clearPauseTimer();
      try {
        recogRef.current?.stop();
      } catch {
        // Ignore cleanup stop errors
      }
    };
  }, []);

  const stopVoiceSession = () => {
    manualStopRef.current = true;
    clearPauseTimer();
    try {
      recogRef.current?.stop();
    } catch {
      // Ignore stop errors
    }
    recogRef.current = null;
    committedLenRef.current = 0;
    setListening(false);
  };

  const commitContinuousUtterance = (rawDelta: string, fullTranscriptLen: number) => {
    clearPauseTimer();
    committedLenRef.current = fullTranscriptLen;
    if (isEmergencyVoiceStopCommand(rawDelta)) {
      setText("");
      onStop();
      return;
    }
    if (!isMeaningfulUtterance(rawDelta)) {
      setText("");
      return;
    }
    const now = Date.now();
    if (
      lastSubmittedRef.current.text === rawDelta &&
      now - lastSubmittedRef.current.at < 1500
    ) {
      setText("");
      return;
    }
    lastSubmittedRef.current = { text: rawDelta, at: now };
    onSubmit(rawDelta, "voice");
    setText("");
  };

  const startVoiceSession = () => {
    const win = window as unknown as {
      SpeechRecognition?: new () => SpeechRecognitionLike;
      webkitSpeechRecognition?: new () => SpeechRecognitionLike;
    };
    const Ctor = win.SpeechRecognition || win.webkitSpeechRecognition;
    if (!Ctor) {
      setText("Remove the duplicate charges");
      return;
    }
    const isContinuous = Boolean(settingsRef.current.continuousVoice);
    manualStopRef.current = false;
    committedLenRef.current = 0;

    const recog = new Ctor();
    recog.continuous = isContinuous;
    recog.interimResults = true;
    recog.lang = settingsRef.current.language === "en-US" ? "en-US" : "zh-CN";
    recog.onresult = (ev) => {
      let transcript = "";
      let isFinal = false;
      for (let i = 0; i < ev.results.length; i++) {
        transcript += ev.results[i][0].transcript;
        if (ev.results[i].isFinal) isFinal = true;
      }

      if (!isContinuous) {
        setText(transcript);
        if (isFinal && isMeaningfulUtterance(transcript)) {
          onSubmit(transcript.trim(), "voice");
          setText("");
          setListening(false);
        }
        return;
      }

      const { delta, nextCommittedLength } = extractIncrementalUtterance(
        transcript,
        committedLenRef.current
      );
      if (!delta) return;

      setText(delta);
      clearPauseTimer();

      if (isEmergencyVoiceStopCommand(delta) || isInstantVoiceCommand(delta)) {
        commitContinuousUtterance(delta, nextCommittedLength);
        return;
      }

      if (isFinal) {
        commitContinuousUtterance(delta, nextCommittedLength);
        return;
      }

      pauseTimerRef.current = setTimeout(() => {
        commitContinuousUtterance(delta, nextCommittedLength);
      }, 820);
    };
    recog.onerror = () => {
      clearPauseTimer();
      if (!isContinuous || manualStopRef.current) {
        setListening(false);
      }
    };
    recog.onend = () => {
      clearPauseTimer();
      if (settingsRef.current.continuousVoice && !manualStopRef.current) {
        committedLenRef.current = 0;
        setTimeout(() => {
          if (!manualStopRef.current && settingsRef.current.continuousVoice) {
            startVoiceSession();
          }
        }, 150);
      } else {
        setListening(false);
      }
    };
    recogRef.current = recog;
    setListening(true);
    try {
      recog.start();
    } catch {
      setListening(false);
    }
  };

  const toggleVoice = () => {
    if (listening) {
      stopVoiceSession();
      return;
    }
    startVoiceSession();
  };

  if (!visible) return null;

  const orbMood: OrbMood = privacyBlocked
    ? "shield"
    : hasConfirm
      ? "confirm"
      : working
        ? "working"
        : listening
          ? "listening"
          : "idle";

  const handleFormSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!text.trim()) return;
    onSubmit(text.trim(), "text");
    setText("");
  };

  const modes: ExecutionMode[] = ["drive", "guide", "background", "dry-run"];

  const showQuickChips = platform === "sandbox" && !working && !hasConfirm && !text.trim();

  return (
    <div className="glass-composer-dock">
      {/* Compact single-row demo chips in sandbox idle mode only */}
      {showQuickChips && (
        <div className="quick-chips" style={{ flexWrap: "nowrap", overflowX: "auto" }}>
          {copy.quickScenarios.slice(0, 4).map((s) => (
            <button
              key={s.label}
              type="button"
              className="quick-chip"
              onClick={() => onSubmit(s.prompt, "text")}
            >
              {s.label}
            </button>
          ))}
        </div>
      )}

      {/* Main Liquid Glass Floating Pill */}
      <form className={`glass-pill ${working ? "working" : ""}`} onSubmit={handleFormSubmit}>
        <BlossomOrb mood={orbMood} size={40} audioLevel={audioLevel} onClick={toggleVoice} />

        <div style={{ flex: 1, display: "flex", flexDirection: "column", minWidth: 0 }}>
          <input
            ref={inputRef}
            className="composer-input"
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder={
              listening
                ? settings.continuousVoice
                  ? copy.continuousListeningPlaceholder
                  : copy.listeningPlaceholder
                : copy.composerPlaceholder
            }
          />
          <div style={{ fontSize: 10.5, color: "#94a3b8", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
            {label}
          </div>
        </div>

        {/* Mode Cycle Button */}
        <button
          type="button"
          className="pill-btn"
          title={copy.cycleModeTitle}
          onClick={() => {
            const next = modes[(modes.indexOf(settings.mode) + 1) % modes.length];
            onModeChange(next);
          }}
        >
          <span
            style={{
              width: 7,
              height: 7,
              borderRadius: "50%",
              background:
                settings.mode === "drive"
                  ? "#38bdf8"
                  : settings.mode === "guide"
                    ? "#a855f7"
                    : settings.mode === "background"
                      ? "#10b981"
                      : "#f59e0b"
            }}
          />
          {settings.mode.toUpperCase()}
        </button>

        {/* Clear Annotations */}
        {hasAnnotations && (
          <button
            type="button"
            className="pill-btn"
            onClick={onClearAnnotations}
            title={copy.clearAnnotationsTitle}
          >
            <Trash2 size={13} />
          </button>
        )}

        {/* Voice Toggle */}
        <button
          type="button"
          className={`pill-btn ${listening ? "mic-active" : ""}`}
          onClick={toggleVoice}
          title={listening && settings.continuousVoice ? copy.continuousVoiceTitle : copy.voiceTitle}
        >
          {listening ? <MicOff size={14} /> : <Mic size={14} />}
          {listening && settings.continuousVoice && (
            <span style={{ fontSize: 10, fontWeight: 700 }}>{copy.continuousVoiceBadge}</span>
          )}
        </button>

        {/* Stop / Send */}
        {working ? (
          <button
            type="button"
            className="pill-btn stop-btn"
            onClick={onStop}
            title={copy.stopTitle}
          >
            <Square size={12} fill="currentColor" />
            {copy.stopButton}
          </button>
        ) : (
          <button type="submit" className="pill-btn send-btn" title={copy.sendTitle}>
            <Send size={13} />
          </button>
        )}

        <button
          type="button"
          className="pill-btn"
          onClick={onOpenSettings}
          title={copy.settingsBtnTitle}
        >
          <Settings size={14} />
        </button>
      </form>
    </div>
  );
};
