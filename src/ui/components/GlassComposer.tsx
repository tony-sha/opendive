// GlassComposer — macOS 26 Liquid Glass Floating Pill
// Mirrors Skydive/GlassComposer.swift + ComposerGlass.swift:
// - Ctrl+Space summon/minimize
// - Seamless Voice (Web Speech API) <-> Text switching
// - Execution Mode selector (Drive / Guide / Background / Dry-Run)
// - Model Speed badge (Default / Fast / Fastest)
// - Emergency Stop (Esc × 2)

import { Mic, MicOff, Paperclip, Send, Settings, Square, Trash2 } from "lucide-react";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ClipboardContext, ClipboardKind } from "../../core/clipboard-context";
import type { ExecutionMode, OpenDiveLanguage, OpenDiveSettings, PlatformName } from "../../core/types";
import type { PromptSuggestResponse } from "../../core/prompt-suggest";
import {
  applyManualEditToVoiceState,
  applyVoiceRefineResult,
  canApplyVoiceRefineResult,
  createVoiceHybridState,
  mergeVoiceTranscriptWithAnchor,
  type VoiceHybridState
} from "../../core/voice-hybrid";
import {
  extractIncrementalUtterance,
  isEmergencyVoiceStopCommand,
  isInstantVoiceCommand,
  isMeaningfulUtterance,
  parseVoiceConfirmDecision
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
  initialClipboard?: ClipboardContext | null;
  onSubmit: (prompt: string, source: "text" | "voice") => void;
  onApproveConfirm?: () => void;
  onCancelConfirm?: () => void;
  onStop: () => void;
  onClearAnnotations: () => void;
  onModeChange: (mode: ExecutionMode) => void;
  onOpenSettings: () => void;
}

export function formatClipboardPillLabel(
  ctx: ClipboardContext | null | undefined,
  language: OpenDiveLanguage = "zh-CN"
): string | null {
  if (!ctx || !ctx.available) return null;
  if (language === "en-US") {
    const kindMap: Record<ClipboardKind, string> = {
      error: "Error log",
      code: "Code snippet",
      url: "URL",
      text: "Text"
    };
    return `Clipboard · ${kindMap[ctx.kind]}`;
  }
  const kindMap: Record<ClipboardKind, string> = {
    error: "报错日志",
    code: "代码片段",
    url: "链接",
    text: "文本"
  };
  return `剪贴板 · ${kindMap[ctx.kind]}`;
}

export function composePromptWithClipboard(
  prompt: string,
  ctx: ClipboardContext | null | undefined,
  attach: boolean
): string {
  const clean = prompt.trim();
  if (!attach || !ctx || !ctx.available) return clean;
  return [
    clean,
    "",
    `## Sanitized Clipboard Context (kind=${ctx.kind}, chars=${ctx.charCount}${ctx.truncated ? ", truncated" : ""})`,
    "```",
    ctx.text,
    "```"
  ].join("\n");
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
  initialClipboard = null,
  onSubmit,
  onApproveConfirm,
  onCancelConfirm,
  onStop,
  onClearAnnotations,
  onModeChange,
  onOpenSettings
}) => {
  const [text, setText] = useState("");
  const [listening, setListening] = useState(false);
  const [refiningVoice, setRefiningVoice] = useState(false);
  const [audioLevel, setAudioLevel] = useState(0);
  const [historyItems, setHistoryItems] = useState<string[]>([]);
  const [historyIndex, setHistoryIndex] = useState(-1);
  const [ghostFullText, setGhostFullText] = useState("");
  const [ghostDismissed, setGhostDismissed] = useState(false);
  const [clipboardCtx, setClipboardCtx] = useState<ClipboardContext | null>(() => initialClipboard);
  const [attachClipboard, setAttachClipboard] = useState(false);
  const [voiceNotice, setVoiceNotice] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const textRef = useRef("");
  textRef.current = text;
  const draftRef = useRef("");
  const voiceHybridRef = useRef<VoiceHybridState>(createVoiceHybridState(""));
  const refineDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const voiceNoticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const preRefineUndoRef = useRef<{ before: string; after: string } | null>(null);
  const historyItemsRef = useRef<string[]>([]);
  historyItemsRef.current = historyItems;
  const hasConfirmRef = useRef(hasConfirm);
  hasConfirmRef.current = hasConfirm;
  const recogRef = useRef<SpeechRecognitionLike | null>(null);
  const committedLenRef = useRef(0);
  const manualStopRef = useRef(true);
  const pauseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastSubmittedRef = useRef<{ text: string; at: number }>({ text: "", at: 0 });
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const copy = getUiCopy(settings.language);

  const loadPromptHistory = useCallback(async () => {
    try {
      const res = await fetch("/api/history?limit=50");
      if (!res.ok) return;
      const data = (await res.json()) as { tasks?: Array<{ instruction?: string }> };
      if (!Array.isArray(data.tasks)) return;
      const seen = new Set<string>();
      const unique: string[] = [];
      for (const task of data.tasks) {
        const cleaned = String(task.instruction ?? "").trim();
        if (!cleaned || cleaned.startsWith("[Macro]")) continue;
        const key = cleaned.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        unique.push(cleaned);
      }
      setHistoryItems(unique);
    } catch {
      // Non-fatal history fetch error
    }
  }, []);

  const recordPromptToHistory = useCallback((prompt: string) => {
    const cleaned = prompt.trim();
    if (!cleaned) return;
    setHistoryItems((prev) => {
      const lower = cleaned.toLowerCase();
      return [cleaned, ...prev.filter((item) => item.toLowerCase() !== lower)].slice(0, 50);
    });
    setHistoryIndex(-1);
    draftRef.current = "";
  }, []);

  const loadClipboardContext = useCallback(async () => {
    if (initialClipboard) return;
    try {
      const res = await fetch("/api/context/clipboard");
      if (!res.ok) {
        setClipboardCtx(null);
        setAttachClipboard(false);
        return;
      }
      const data = (await res.json()) as ClipboardContext;
      if (data && data.available) {
        setClipboardCtx(data);
      } else {
        setClipboardCtx(null);
        setAttachClipboard(false);
      }
    } catch {
      // Silently ignore unavailable / offline clipboard endpoint
    }
  }, [initialClipboard]);

  useEffect(() => {
    if (visible) {
      inputRef.current?.focus();
      void loadPromptHistory();
      void loadClipboardContext();
    }
  }, [visible, loadPromptHistory, loadClipboardContext]);

  // 0ms local prefix match + debounced 120ms /api/suggest ghost completion
  useEffect(() => {
    if (!visible || listening || ghostDismissed) {
      if (ghostDismissed || listening) setGhostFullText("");
      return;
    }

    const q = text;
    if (q.trim().length > 0) {
      const lower = q.toLowerCase();
      const localHit = historyItemsRef.current.find(
        (h) => h.toLowerCase().startsWith(lower) && h.length > q.length
      );
      setGhostFullText(localHit ?? "");
    }

    let cancelled = false;
    const timer = setTimeout(async () => {
      try {
        const params = new URLSearchParams({
          q,
          lang: settings.language
        });
        const res = await fetch(`/api/suggest?${params.toString()}`);
        if (!res.ok || cancelled) return;
        const data = (await res.json()) as PromptSuggestResponse;
        if (cancelled) return;
        if (data.fullText && (q.trim().length === 0 || data.fullText.toLowerCase().startsWith(q.toLowerCase()))) {
          setGhostFullText(data.fullText);
        } else if (q.trim().length === 0) {
          setGhostFullText("");
        }
      } catch {
        // Keep local match on network hiccup
      }
    }, q.trim().length === 0 ? 30 : 120);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [visible, text, listening, ghostDismissed, settings.language]);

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

  const clearRefineDebounce = () => {
    if (refineDebounceRef.current) {
      clearTimeout(refineDebounceRef.current);
      refineDebounceRef.current = null;
    }
  };

  const triggerAutoVoiceRefine = useCallback(async (snapshotText: string, snapshotRevision: number) => {
    const trimmed = snapshotText.trim();
    if (!trimmed || settingsRef.current.autoRefineVoice === false) return;
    setRefiningVoice(true);
    try {
      const res = await fetch("/api/voice/refine", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          text: snapshotText,
          language: settingsRef.current.language,
          userEdited: voiceHybridRef.current.userEdited
        })
      });
      if (!res.ok) return;
      const data = (await res.json()) as { refinedText?: string; changed?: boolean };
      const refined = typeof data.refinedText === "string" ? data.refinedText.trim() : "";
      if (!refined || refined === snapshotText) return;
      if (
        !canApplyVoiceRefineResult(
          voiceHybridRef.current,
          snapshotText,
          snapshotRevision,
          textRef.current
        )
      ) {
        return;
      }
      preRefineUndoRef.current = { before: snapshotText, after: refined };
      voiceHybridRef.current = applyVoiceRefineResult(voiceHybridRef.current, refined);
      setText(refined);
    } catch {
      // Non-fatal semantic refine fallback
    } finally {
      setRefiningVoice(false);
    }
  }, []);

  const scheduleVoiceRefineOnPause = useCallback(() => {
    clearRefineDebounce();
    if (settingsRef.current.autoRefineVoice === false) return;
    const snapText = textRef.current;
    const snapRev = voiceHybridRef.current.editRevision;
    if (!snapText.trim()) return;
    refineDebounceRef.current = setTimeout(() => {
      void triggerAutoVoiceRefine(snapText, snapRev);
    }, 800);
  }, [triggerAutoVoiceRefine]);

  useEffect(() => {
    return () => {
      manualStopRef.current = true;
      clearPauseTimer();
      clearRefineDebounce();
      if (voiceNoticeTimerRef.current) {
        clearTimeout(voiceNoticeTimerRef.current);
      }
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
    clearRefineDebounce();
    try {
      recogRef.current?.stop();
    } catch {
      // Ignore stop errors
    }
    recogRef.current = null;
    committedLenRef.current = 0;
    setListening(false);
    if (textRef.current.trim() && settingsRef.current.autoRefineVoice !== false) {
      void triggerAutoVoiceRefine(textRef.current, voiceHybridRef.current.editRevision);
    }
  };

  const commitContinuousUtterance = (rawDelta: string, fullTranscriptLen: number) => {
    clearPauseTimer();
    committedLenRef.current = fullTranscriptLen;
    if (hasConfirmRef.current) {
      const decision = parseVoiceConfirmDecision(rawDelta);
      setText("");
      if (decision === "approve") {
        onApproveConfirm?.();
      } else if (decision === "cancel") {
        onCancelConfirm?.();
      }
      return;
    }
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
    recordPromptToHistory(rawDelta);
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
      const msg = getUiCopy(settingsRef.current.language).voiceUnsupportedNotice;
      setVoiceNotice(msg);
      if (voiceNoticeTimerRef.current) {
        clearTimeout(voiceNoticeTimerRef.current);
      }
      voiceNoticeTimerRef.current = setTimeout(() => {
        setVoiceNotice((prev) => (prev === msg ? null : prev));
      }, 3200);
      return;
    }
    const isContinuous = Boolean(settingsRef.current.continuousVoice);
    manualStopRef.current = false;
    committedLenRef.current = 0;
    voiceHybridRef.current = createVoiceHybridState(textRef.current);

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
        if (hasConfirmRef.current) {
          const decision = parseVoiceConfirmDecision(transcript);
          if (decision === "approve") {
            setText("");
            setListening(false);
            onApproveConfirm?.();
            return;
          }
          if (decision === "cancel") {
            setText("");
            setListening(false);
            onCancelConfirm?.();
            return;
          }
          if (isFinal) setText("");
          return;
        }
        const merged = mergeVoiceTranscriptWithAnchor(voiceHybridRef.current, transcript);
        voiceHybridRef.current = merged.nextState;
        const nextText = merged.composedText;
        textRef.current = nextText;
        setText(nextText);
        if (isFinal) {
          clearRefineDebounce();
          setListening(false);
          if (nextText.trim() && settingsRef.current.autoRefineVoice !== false) {
            void triggerAutoVoiceRefine(nextText, voiceHybridRef.current.editRevision);
          }
        } else {
          scheduleVoiceRefineOnPause();
        }
        return;
      }

      const { delta, nextCommittedLength } = extractIncrementalUtterance(
        transcript,
        committedLenRef.current
      );
      if (!delta) return;

      if (hasConfirmRef.current) {
        const decision = parseVoiceConfirmDecision(delta);
        clearPauseTimer();
        if (decision === "approve") {
          committedLenRef.current = nextCommittedLength;
          setText("");
          onApproveConfirm?.();
          return;
        }
        if (decision === "cancel") {
          committedLenRef.current = nextCommittedLength;
          setText("");
          onCancelConfirm?.();
          return;
        }
        if (isFinal) {
          committedLenRef.current = nextCommittedLength;
        }
        return;
      }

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
    clearRefineDebounce();
    const submitted = text.trim();
    const finalPrompt = composePromptWithClipboard(submitted, clipboardCtx, attachClipboard);
    recordPromptToHistory(submitted);
    onSubmit(finalPrompt, "text");
    voiceHybridRef.current = createVoiceHybridState("");
    preRefineUndoRef.current = null;
    setAttachClipboard(false);
    setText("");
    setGhostFullText("");
  };

  const ghostSuffix = useMemo(() => {
    if (!ghostFullText || listening || ghostDismissed) return "";
    if (text.length === 0) return ghostFullText;
    if (
      ghostFullText.toLowerCase().startsWith(text.toLowerCase()) &&
      ghostFullText.length > text.length
    ) {
      return ghostFullText.slice(text.length);
    }
    return "";
  }, [ghostFullText, text, listening, ghostDismissed]);

  const moveCaretToEnd = (nextLen: number) => {
    requestAnimationFrame(() => {
      inputRef.current?.setSelectionRange(nextLen, nextLen);
    });
  };

  const handleInputKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    // Strictly protect IME composition (Chinese/Japanese/Korean)
    if (e.nativeEvent.isComposing || e.keyCode === 229) {
      return;
    }

    if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key.toLowerCase() === "z") {
      const undoEntry = preRefineUndoRef.current;
      if (undoEntry && text === undoEntry.after) {
        e.preventDefault();
        preRefineUndoRef.current = null;
        voiceHybridRef.current = applyManualEditToVoiceState(voiceHybridRef.current, undoEntry.before);
        setText(undoEntry.before);
        moveCaretToEnd(undoEntry.before.length);
        return;
      }
    }

    if (e.key === "Tab" && ghostFullText && !listening && !ghostDismissed) {
      e.preventDefault();
      setText(ghostFullText);
      setGhostFullText("");
      setHistoryIndex(-1);
      moveCaretToEnd(ghostFullText.length);
      return;
    }

    if (e.key === "Escape" && ghostFullText && text.length > 0) {
      e.preventDefault();
      e.stopPropagation();
      setGhostDismissed(true);
      setGhostFullText("");
      return;
    }

    if (e.key === "ArrowUp") {
      if (text.trim().length === 0 || historyIndex >= 0) {
        if (historyItems.length === 0) return;
        e.preventDefault();
        if (historyIndex === -1) {
          draftRef.current = text;
        }
        const nextIdx = Math.min(historyItems.length - 1, historyIndex + 1);
        const val = historyItems[nextIdx] ?? "";
        setHistoryIndex(nextIdx);
        setGhostFullText("");
        setGhostDismissed(true);
        setText(val);
        moveCaretToEnd(val.length);
      }
      return;
    }

    if (e.key === "ArrowDown" && historyIndex >= 0) {
      e.preventDefault();
      const nextIdx = historyIndex - 1;
      setHistoryIndex(nextIdx);
      setGhostFullText("");
      const nextVal = nextIdx < 0 ? draftRef.current : (historyItems[nextIdx] ?? "");
      setText(nextVal);
      moveCaretToEnd(nextVal.length);
    }
  };

  const modes: ExecutionMode[] = ["drive", "guide", "background", "dry-run"];

  const showQuickChips = platform === "sandbox" && !working && !hasConfirm && !text.trim();
  const clipboardLabel = formatClipboardPillLabel(clipboardCtx, settings.language);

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

      {/* Privacy-Sanitized Clipboard Context Toggle Pill */}
      {clipboardLabel && !working && (
        <div className="composer-context-row">
          <button
            type="button"
            className={`composer-clipboard-badge ${attachClipboard ? "attached" : ""}`}
            onClick={() => setAttachClipboard((v) => !v)}
            aria-pressed={attachClipboard}
            title={`${copy.clipboardAttachHint}${clipboardCtx?.available && clipboardCtx.preview ? ` — ${clipboardCtx.preview}` : ""}`}
          >
            <Paperclip size={11} />
            <span>{clipboardLabel}</span>
            {attachClipboard && (
              <span className="composer-clipboard-state">{copy.clipboardAttachedLabel}</span>
            )}
          </button>
        </div>
      )}

      {/* Main Liquid Glass Floating Pill */}
      <form className={`glass-pill ${working ? "working" : ""}`} onSubmit={handleFormSubmit}>
        <BlossomOrb mood={orbMood} size={40} audioLevel={audioLevel} onClick={toggleVoice} />

        <div style={{ flex: 1, display: "flex", flexDirection: "column", minWidth: 0 }}>
          <div style={{ position: "relative", display: "flex", alignItems: "center", width: "100%" }}>
            {ghostSuffix && (
              <div className="composer-ghost-layer" aria-hidden="true">
                <span style={{ color: "transparent", whiteSpace: "pre" }}>{text}</span>
                <span className="composer-ghost-suffix">{ghostSuffix}</span>
              </div>
            )}
            <input
              ref={inputRef}
              className="composer-input"
              value={text}
              onFocus={() => void loadClipboardContext()}
              onChange={(e) => {
                const nextVal = e.target.value;
                voiceHybridRef.current = applyManualEditToVoiceState(voiceHybridRef.current, nextVal);
                clearRefineDebounce();
                setText(nextVal);
                setHistoryIndex(-1);
                setGhostDismissed(false);
              }}
              onKeyDown={handleInputKeyDown}
              placeholder={
                listening
                  ? settings.continuousVoice
                    ? copy.continuousListeningPlaceholder
                    : copy.listeningPlaceholder
                  : ghostSuffix
                    ? ""
                    : copy.composerPlaceholder
              }
            />
            {ghostSuffix && (
              <span className="composer-tab-badge">⇥ Tab</span>
            )}
          </div>
          <div
            style={{
              fontSize: 10.5,
              color: voiceNotice ? "var(--od-warn-text)" : refiningVoice ? "var(--od-accent-text)" : "var(--od-text-muted)",
              whiteSpace: "nowrap",
              overflow: "hidden",
              textOverflow: "ellipsis"
            }}
          >
            {voiceNotice ?? (refiningVoice ? copy.voiceRefiningLabel : label)}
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
          {copy.executionModeLabels[settings.mode]}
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
