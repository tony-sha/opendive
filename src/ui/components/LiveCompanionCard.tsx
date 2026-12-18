// LiveCompanionCard — Apple Intelligence-style Liquid Glass Live Companion Stage
// Connects to /api/live/* & /realtime/od WS events with browser manual mic capture,
// 24kHz Web Audio playback queue, instant barge-in flush, and 404 local preview fallback.

import {
  Hand,
  Info,
  Mic,
  MicOff,
  Send,
  ShieldCheck,
  Square,
  Volume2,
  VolumeX,
  Zap
} from "lucide-react";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { OpenDiveEnvelope, PlatformName } from "../../core/types";
import { UI_TEXT, type UILanguage } from "../i18n";

export function parseOutputAudioDeltaEvent(
  env: OpenDiveEnvelope,
  liveActive = false
): { audio: string; sampleRateHz: number; live: boolean } | null {
  if (env.type !== "output.audio.delta") return null;
  const d = (env.data ?? {}) as Record<string, unknown>;
  const top = env as unknown as Record<string, unknown>;
  const audio =
    typeof d.audio === "string"
      ? d.audio
      : typeof top.audio === "string"
        ? top.audio
        : "";
  if (!audio) return null;
  const live = Boolean(d.live ?? top.live ?? liveActive);
  if (!live) return null;
  const rawRate =
    typeof d.sampleRateHz === "number"
      ? d.sampleRateHz
      : typeof top.sampleRateHz === "number"
        ? top.sampleRateHz
        : 24000;
  const sampleRateHz =
    Number.isFinite(rawRate) && rawRate >= 8000 && rawRate <= 48000
      ? Math.round(rawRate)
      : 24000;
  return { audio, sampleRateHz, live };
}

export function shouldEnableWebLiveSpeaker(opts: {
  platform?: PlatformName;
  nativeAudioPlayback?: boolean;
  userOverride?: boolean | null;
}): boolean {
  if (typeof opts.userOverride === "boolean") {
    return opts.userOverride;
  }
  if (opts.nativeAudioPlayback === true) {
    return false;
  }
  return true;
}

export type LiveProviderId = "gemini-live" | "qwen-omni-realtime" | "openai-realtime" | string;

export interface LiveProviderInfo {
  id: LiveProviderId;
  label: string;
  ready: boolean;
  defaultModel?: string;
  detail?: string;
}

export type LiveSessionPhase = "idle" | "connecting" | "active" | "interrupted" | "error";
export type LiveOrbState = "standby" | "watching" | "listening" | "speaking" | "executing";

export interface LiveTranscriptItem {
  id: string;
  role: "user" | "assistant" | "delegation";
  text: string;
  final: boolean;
}

export interface LiveCompanionStatus {
  active: boolean;
  phase: LiveSessionPhase;
  provider: LiveProviderId;
  ready: boolean;
  state?: string;
  model?: string;
  micEnabled?: boolean;
  framesSent?: number;
  framesSkipped?: number;
  audioChunksSent?: number;
  pendingDelegations?: number;
  turnCount?: number;
  lastSummary?: string;
  lastError?: string;
  lastErrorCode?: string;
  lastErrorProvider?: LiveProviderId;
  lastErrorModel?: string;
  lastErrorAttempt?: number;
  lastErrorRecoverable?: boolean;
  lastErrorAt?: number;
}

export interface LiveCompanionCardProps {
  lang: UILanguage;
  platform?: PlatformName;
  nativeAudioPlayback?: boolean;
  initialProviders?: LiveProviderInfo[];
  initialStatus?: LiveCompanionStatus;
  initialTranscript?: LiveTranscriptItem[];
  initialPreviewMode?: boolean;
  onSubscribeLiveEvents?: (listener: (env: OpenDiveEnvelope) => void) => () => void;
  onSendWs?: (type: string, data?: Record<string, unknown>) => void;
}

export function getDefaultLiveProviders(lang: UILanguage): LiveProviderInfo[] {
  const t = UI_TEXT[lang];
  return [
    { id: "qwen-omni-realtime", label: t.liveChannelQwen, ready: true },
    { id: "gemini-live", label: t.liveChannelGemini, ready: true },
    { id: "openai-realtime", label: t.liveChannelOpenAI, ready: true }
  ];
}

function defaultLabelForProvider(id: string, lang: UILanguage): string {
  const t = UI_TEXT[lang];
  const lower = id.toLowerCase();
  if (lower.includes("qwen") || lower.includes("dashscope")) return t.liveChannelQwen;
  if (lower.includes("openai") || lower.includes("gpt")) return t.liveChannelOpenAI;
  if (lower.includes("gemini")) return t.liveChannelGemini;
  return id;
}

function keyVendorForLiveProvider(id: string): "gemini" | "dashscope" | "openai" {
  const lower = id.toLowerCase();
  if (lower.includes("qwen") || lower.includes("dashscope")) return "dashscope";
  if (lower.includes("openai") || lower.includes("gpt")) return "openai";
  return "gemini";
}

function encodeFloat32ResampledToPcm16Base64(
  input: Float32Array,
  fromRate: number,
  toRate = 16000
): string {
  const ratio = fromRate / toRate;
  const outLength = Math.max(1, Math.floor(input.length / ratio));
  const buf = new ArrayBuffer(outLength * 2);
  const view = new DataView(buf);
  for (let i = 0; i < outLength; i += 1) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const s0 = input[idx] ?? 0;
    const s1 = idx + 1 < input.length ? input[idx + 1] : s0;
    const sample = Math.max(-1, Math.min(1, s0 + (s1 - s0) * frac));
    view.setInt16(i * 2, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
  }
  const bytes = new Uint8Array(buf);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

export function normalizeLiveProviders(raw: unknown, lang: UILanguage): LiveProviderInfo[] {
  const obj = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const list = Array.isArray(raw)
    ? raw
    : Array.isArray(obj.providers)
      ? obj.providers
      : [];

  if (list.length === 0) {
    return getDefaultLiveProviders(lang);
  }

  const parsed: LiveProviderInfo[] = [];
  for (const item of list) {
    if (typeof item === "string") {
      parsed.push({ id: item, label: defaultLabelForProvider(item, lang), ready: true });
      continue;
    }
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const id = String(rec.id ?? rec.provider ?? rec.name ?? "").trim();
    if (!id) continue;
    const ready =
      typeof rec.ready === "boolean"
        ? rec.ready
        : typeof rec.configured === "boolean"
          ? rec.configured
          : typeof rec.hasKey === "boolean"
            ? rec.hasKey
            : Boolean(rec.available ?? true);
    parsed.push({
      id,
      label: defaultLabelForProvider(id, lang),
      ready,
      defaultModel: typeof rec.defaultModel === "string" ? rec.defaultModel : undefined,
      detail: typeof rec.detail === "string" ? rec.detail : typeof rec.reason === "string" ? rec.reason : undefined
    });
  }
  return parsed.length > 0 ? parsed : getDefaultLiveProviders(lang);
}

export function sanitizeLiveErrorForDisplay(raw: string, maxLength = 480): string {
  return raw
    .replace(/[\u0000-\u001F\u007F-\u009F]+/g, " ")
    .replace(
      /\b((?:https?|wss?):\/\/)([^\s"'<>]+)/gi,
      (_match, scheme: string, rest: string) => {
        const cut = rest.search(/[?#]/);
        const base = cut === -1 ? rest : rest.slice(0, cut);
        const at = base.lastIndexOf("@");
        return `${scheme}${at >= 0 ? base.slice(at + 1) : base}`;
      }
    )
    .replace(/([?&][A-Za-z0-9_.\-[\]]+=)[^&\s"'<>]+/g, "$1<redacted>")
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1<redacted>")
    .replace(/((?:x-goog-api-key|x-api-key|api_?key|authorization|access_token|refresh_token|client_secret|secret|password|pwd|credential)\s*[:=]\s*)[^\s,;]+/gi, "$1<redacted>")
    .replace(/\b(sk-[A-Za-z0-9_-]{8,}|AIza[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{12,})\b/g, "<redacted>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength);
}

export function normalizeLiveStatus(raw: unknown, fallbackProvider = "gemini-live"): LiveCompanionStatus {
  const obj = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const inner =
    obj.status && typeof obj.status === "object" && !Array.isArray(obj.status)
      ? (obj.status as Record<string, unknown>)
      : obj;

  const rawState = String(inner.state ?? inner.phase ?? "").toLowerCase();
  const active =
    typeof inner.active === "boolean"
      ? inner.active
      : rawState === "active" ||
        rawState === "running" ||
        rawState === "connected" ||
        rawState === "listening" ||
        rawState === "speaking";

  const lastError =
    typeof inner.lastError === "string" && inner.lastError.trim()
      ? sanitizeLiveErrorForDisplay(inner.lastError)
      : undefined;

  const phase: LiveSessionPhase = !active
    ? lastError || rawState === "error"
      ? "error"
      : "idle"
    : rawState === "connecting"
      ? "connecting"
      : rawState === "error" ||
          (lastError !== undefined && inner.lastErrorRecoverable === false)
        ? "error"
        : rawState.includes("interrupt") || rawState.includes("barge")
          ? "interrupted"
          : "active";

  const provider = String(inner.provider ?? fallbackProvider).trim() || fallbackProvider;
  const lastSummary =
    typeof inner.lastSummary === "string"
      ? inner.lastSummary
      : typeof inner.lastAssistantText === "string"
        ? inner.lastAssistantText
        : typeof inner.lastTranscript === "string"
          ? inner.lastTranscript
          : undefined;

  return {
    active,
    phase,
    provider,
    state: rawState || undefined,
    ready:
      typeof inner.ready === "boolean"
        ? inner.ready
        : active && rawState !== "connecting" && rawState !== "error",
    model: typeof inner.model === "string" ? inner.model : undefined,
    micEnabled: typeof inner.micEnabled === "boolean" ? inner.micEnabled : false,
    framesSent: typeof inner.framesSent === "number" ? inner.framesSent : undefined,
    framesSkipped: typeof inner.framesSkipped === "number" ? inner.framesSkipped : undefined,
    audioChunksSent: typeof inner.audioChunksSent === "number" ? inner.audioChunksSent : undefined,
    pendingDelegations:
      typeof inner.pendingDelegations === "number" ? inner.pendingDelegations : undefined,
    turnCount: typeof inner.turnCount === "number" ? inner.turnCount : undefined,
    lastSummary,
    lastError,
    lastErrorCode:
      typeof inner.lastErrorCode === "string" && inner.lastErrorCode.trim()
        ? sanitizeLiveErrorForDisplay(inner.lastErrorCode, 80)
        : undefined,
    lastErrorProvider:
      typeof inner.lastErrorProvider === "string" && inner.lastErrorProvider.trim()
        ? inner.lastErrorProvider
        : undefined,
    lastErrorModel:
      typeof inner.lastErrorModel === "string" && inner.lastErrorModel.trim()
        ? sanitizeLiveErrorForDisplay(inner.lastErrorModel, 120)
        : undefined,
    lastErrorAttempt:
      typeof inner.lastErrorAttempt === "number" ? inner.lastErrorAttempt : undefined,
    lastErrorRecoverable:
      typeof inner.lastErrorRecoverable === "boolean" ? inner.lastErrorRecoverable : undefined,
    lastErrorAt: typeof inner.lastErrorAt === "number" ? inner.lastErrorAt : undefined
  };
}

export const LiveCompanionCard: React.FC<LiveCompanionCardProps> = ({
  lang,
  platform,
  nativeAudioPlayback,
  initialProviders,
  initialStatus,
  initialTranscript,
  initialPreviewMode = false,
  onSubscribeLiveEvents,
  onSendWs
}) => {
  const t = UI_TEXT[lang];
  const [providers, setProviders] = useState<LiveProviderInfo[]>(
    () => initialProviders ?? getDefaultLiveProviders(lang)
  );
  const [selectedProvider, setSelectedProvider] = useState<LiveProviderId>(
    () => initialStatus?.provider ?? initialProviders?.[0]?.id ?? "gemini-live"
  );
  const [status, setStatus] = useState<LiveCompanionStatus>(
    () =>
      initialStatus ?? {
        active: false,
        phase: "idle",
        provider: "gemini-live",
        ready: true
      }
  );
  const [localPreview, setLocalPreview] = useState(initialPreviewMode);
  const [busy, setBusy] = useState<"start" | "barge-in" | "stop" | "text" | null>(null);
  const [liveTextInput, setLiveTextInput] = useState("");
  const [inlineKeyDraft, setInlineKeyDraft] = useState("");
  const [savingInlineKey, setSavingInlineKey] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const [showDiagnostics, setShowDiagnostics] = useState(false);
  const [transcript, setTranscript] = useState<LiveTranscriptItem[]>(() => initialTranscript ?? []);
  const [webMicActive, setWebMicActive] = useState(false);
  const [nativeAudioActive, setNativeAudioActive] = useState(() => Boolean(nativeAudioPlayback));
  const userSpeakerOverrideRef = useRef<boolean | null>(null);
  const [speakerEnabled, setSpeakerEnabled] = useState(() =>
    shouldEnableWebLiveSpeaker({
      platform,
      nativeAudioPlayback,
      userOverride: null
    })
  );
  const [isSpeakingAudio, setIsSpeakingAudio] = useState(false);

  const streamContainerRef = useRef<HTMLDivElement | null>(null);
  const userSelectedProviderRef = useRef(Boolean(initialStatus?.provider || initialProviders));
  const selectedProviderRef = useRef(selectedProvider);
  selectedProviderRef.current = selectedProvider;
  const liveRequestSeqRef = useRef(0);
  const speakerEnabledRef = useRef(speakerEnabled);
  speakerEnabledRef.current = speakerEnabled;
  const liveActiveRef = useRef(status.active);
  liveActiveRef.current = status.active;

  // Web Audio playback state (24kHz PCM16LE queue)
  const playAudioCtxRef = useRef<AudioContext | null>(null);
  const nextPlayTimeRef = useRef(0);
  const activeAudioNodesRef = useRef<Set<AudioBufferSourceNode>>(new Set());
  const playbackGenerationRef = useRef(0);

  // Browser microphone capture refs (zero implicit mic)
  const micStreamRef = useRef<MediaStream | null>(null);
  const captureAudioCtxRef = useRef<AudioContext | null>(null);
  const captureProcessorRef = useRef<ScriptProcessorNode | null>(null);
  const captureSourceRef = useRef<MediaStreamAudioSourceNode | null>(null);

  const showNotice = useCallback((msg: string) => {
    setNotice(msg);
    setTimeout(() => {
      setNotice((prev) => (prev === msg ? null : prev));
    }, 3000);
  }, []);

  const flushWebAudioPlayback = useCallback(() => {
    playbackGenerationRef.current += 1;
    for (const src of activeAudioNodesRef.current) {
      try {
        src.stop();
        src.disconnect();
      } catch {
        // Ignore already stopped sources
      }
    }
    activeAudioNodesRef.current.clear();
    if (playAudioCtxRef.current) {
      nextPlayTimeRef.current = playAudioCtxRef.current.currentTime;
    } else {
      nextPlayTimeRef.current = 0;
    }
    setIsSpeakingAudio(false);
  }, []);

  const primePlaybackAudioContext = useCallback(() => {
    if (!speakerEnabledRef.current || typeof window === "undefined") return;
    const Ctx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctx) return;
    if (!playAudioCtxRef.current) {
      playAudioCtxRef.current = new Ctx();
    }
    if (playAudioCtxRef.current.state === "suspended") {
      void playAudioCtxRef.current.resume().catch(() => {});
    }
  }, []);

  useEffect(() => {
    if (typeof nativeAudioPlayback === "boolean") {
      setNativeAudioActive(nativeAudioPlayback);
    }
  }, [nativeAudioPlayback]);

  useEffect(() => {
    if (userSpeakerOverrideRef.current !== null) return;
    const nextEnabled = shouldEnableWebLiveSpeaker({
      platform,
      nativeAudioPlayback: nativeAudioActive,
      userOverride: null
    });
    setSpeakerEnabled(nextEnabled);
    if (!nextEnabled) {
      flushWebAudioPlayback();
    }
  }, [flushWebAudioPlayback, nativeAudioActive, platform]);

  const enqueuePcm16Playback = useCallback((b64: string, sampleRateHz = 24000) => {
    if (!speakerEnabledRef.current || typeof window === "undefined") return;
    const Ctx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctx) return;
    if (!playAudioCtxRef.current) {
      playAudioCtxRef.current = new Ctx();
    }
    const ctx = playAudioCtxRef.current;
    let raw: string;
    try {
      raw = atob(b64);
    } catch {
      return;
    }
    const sampleCount = Math.floor(raw.length / 2);
    if (sampleCount < 1) return;
    const rate =
      Number.isFinite(sampleRateHz) && sampleRateHz >= 8000 && sampleRateHz <= 48000
        ? Math.round(sampleRateHz)
        : 24000;
    const buf = ctx.createBuffer(1, sampleCount, rate);
    const ch = buf.getChannelData(0);
    for (let i = 0; i < sampleCount; i += 1) {
      const lo = raw.charCodeAt(i * 2);
      const hi = raw.charCodeAt(i * 2 + 1);
      const val = (hi << 8) | lo;
      const signed = val >= 0x8000 ? val - 0x10000 : val;
      ch[i] = signed / 32768;
    }
    const gen = playbackGenerationRef.current;
    const scheduleChunk = () => {
      if (playbackGenerationRef.current !== gen || !speakerEnabledRef.current) return;
      const source = ctx.createBufferSource();
      source.buffer = buf;
      source.connect(ctx.destination);
      const startAt = Math.max(ctx.currentTime + 0.01, nextPlayTimeRef.current);
      nextPlayTimeRef.current = startAt + buf.duration;
      activeAudioNodesRef.current.add(source);
      setIsSpeakingAudio(true);
      source.onended = () => {
        activeAudioNodesRef.current.delete(source);
        if (activeAudioNodesRef.current.size === 0) {
          setIsSpeakingAudio(false);
        }
      };
      source.start(startAt);
    };

    if (ctx.state === "suspended") {
      void ctx
        .resume()
        .then(() => {
          scheduleChunk();
        })
        .catch(() => {});
      return;
    }
    scheduleChunk();
  }, []);

  const stopWebMic = useCallback(
    (notifyBackend = true) => {
      if (captureProcessorRef.current) {
        try {
          captureProcessorRef.current.disconnect();
        } catch {
          // Ignore
        }
        captureProcessorRef.current = null;
      }
      if (captureSourceRef.current) {
        try {
          captureSourceRef.current.disconnect();
        } catch {
          // Ignore
        }
        captureSourceRef.current = null;
      }
      if (micStreamRef.current) {
        for (const track of micStreamRef.current.getTracks()) {
          track.stop();
        }
        micStreamRef.current = null;
      }
      if (captureAudioCtxRef.current) {
        void captureAudioCtxRef.current.close().catch(() => {});
        captureAudioCtxRef.current = null;
      }
      setWebMicActive(false);
      if (notifyBackend) {
        onSendWs?.("input.audio.stop", {});
        void fetch("/api/live/mic", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ enabled: false })
        }).catch(() => {});
      }
    },
    [onSendWs]
  );

  const startWebMic = useCallback(async () => {
    if (
      !status.active ||
      webMicActive ||
      status.phase === "connecting" ||
      status.phase === "error" ||
      status.state === "connecting" ||
      status.state === "error" ||
      typeof navigator === "undefined"
    ) {
      return;
    }
    primePlaybackAudioContext();
    if (!navigator.mediaDevices?.getUserMedia) {
      showNotice("Browser audio input unavailable");
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true
        }
      });
      micStreamRef.current = stream;
      const Ctx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      const audioCtx = new Ctx();
      captureAudioCtxRef.current = audioCtx;
      const source = audioCtx.createMediaStreamSource(stream);
      captureSourceRef.current = source;
      const processor = audioCtx.createScriptProcessor(4096, 1, 1);
      captureProcessorRef.current = processor;

      onSendWs?.("input.audio.start", {
        language: lang,
        sampleRateHz: 16000
      });
      await fetch("/api/live/mic", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: true })
      }).catch(() => {});

      processor.onaudioprocess = (ev) => {
        if (!micStreamRef.current) return;
        const input = ev.inputBuffer.getChannelData(0);
        const b64 = encodeFloat32ResampledToPcm16Base64(input, audioCtx.sampleRate, 16000);
        if (!b64) return;
        if (onSendWs) {
          onSendWs("input.audio.append", { audio: b64, sampleRateHz: 16000 });
        } else {
          void fetch("/api/live/audio", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ audio: b64, sampleRateHz: 16000 })
          }).catch(() => {});
        }
      };

      source.connect(processor);
      processor.connect(audioCtx.destination);
      setWebMicActive(true);
    } catch (err) {
      stopWebMic(false);
      showNotice(err instanceof Error ? err.message : t.actionFailed);
    }
  }, [lang, onSendWs, primePlaybackAudioContext, showNotice, status.active, stopWebMic, t.actionFailed, webMicActive]);

  useEffect(() => {
    return () => {
      stopWebMic(false);
      flushWebAudioPlayback();
    };
  }, [flushWebAudioPlayback, stopWebMic]);

  const appendTranscriptMessage = useCallback(
    (role: LiveTranscriptItem["role"], text: string, final: boolean) => {
      const cleaned = text.trim();
      if (!cleaned) return;
      setTranscript((prev) => {
        if (role !== "delegation" && prev.length > 0) {
          const last = prev[prev.length - 1];
          if (last.role === role && !last.final) {
            const nextText = final ? cleaned : `${last.text}${text}`;
            const updated = [...prev];
            updated[updated.length - 1] = {
              ...last,
              text: nextText,
              final
            };
            return updated.slice(-40);
          }
        }
        return [
          ...prev.slice(-39),
          { id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, role, text: cleaned, final }
        ];
      });
    },
    []
  );

  useEffect(() => {
    if (streamContainerRef.current) {
      streamContainerRef.current.scrollTop = streamContainerRef.current.scrollHeight;
    }
  }, [transcript]);

  const loadLiveState = useCallback(async () => {
    const requestSeq = liveRequestSeqRef.current;
    try {
      const [provRes, statRes] = await Promise.all([
        fetch("/api/live/providers").catch(() => null),
        fetch("/api/live/status").catch(() => null)
      ]);

      const prov404 = !provRes || provRes.status === 404;
      const stat404 = !statRes || statRes.status === 404;

      if (prov404 && stat404) {
        if (requestSeq !== liveRequestSeqRef.current) return;
        setLocalPreview(true);
        setProviders(getDefaultLiveProviders(lang));
        return;
      }

      if (requestSeq !== liveRequestSeqRef.current) return;
      setLocalPreview(false);
      let nextProviders = getDefaultLiveProviders(lang);
      if (provRes && provRes.ok) {
        const pj = (await provRes.json().catch(() => null)) as unknown;
        if (requestSeq !== liveRequestSeqRef.current) return;
        nextProviders = normalizeLiveProviders(pj, lang);
        setProviders(nextProviders);
      }

      if (statRes && statRes.ok) {
        const sj = (await statRes.json().catch(() => null)) as Record<string, unknown> | null;
        if (requestSeq !== liveRequestSeqRef.current) return;
        if (sj && typeof sj.nativeAudioPlayback === "boolean") {
          setNativeAudioActive(sj.nativeAudioPlayback);
        }
        const preferredProvider =
          nextProviders.find((p) => p.ready)?.id ?? nextProviders[0]?.id ?? "gemini-live";
        const normalizedStatus = normalizeLiveStatus(sj, preferredProvider);
        setStatus(normalizedStatus);
        if (normalizedStatus.active && normalizedStatus.provider) {
          setSelectedProvider(normalizedStatus.provider);
        } else if (
          nextProviders.length > 0 &&
          (!userSelectedProviderRef.current ||
            !nextProviders.some((p) => p.id === selectedProviderRef.current))
        ) {
          setSelectedProvider(preferredProvider);
        }
      }
    } catch {
      if (requestSeq !== liveRequestSeqRef.current) return;
      setLocalPreview(true);
      setProviders(getDefaultLiveProviders(lang));
    }
  }, [lang]);

  useEffect(() => {
    if (!initialProviders && !initialStatus) {
      void loadLiveState();
    }
  }, [initialProviders, initialStatus, loadLiveState]);

  useEffect(() => {
    if (!onSubscribeLiveEvents) return;
    return onSubscribeLiveEvents((env) => {
      const d = (env.data ?? {}) as Record<string, unknown>;
      if (typeof d.nativeAudioPlayback === "boolean") {
        setNativeAudioActive(d.nativeAudioPlayback);
      }
      if (env.type === "output.audio.delta") {
        const parsed = parseOutputAudioDeltaEvent(env, liveActiveRef.current);
        if (parsed) {
          enqueuePcm16Playback(parsed.audio, parsed.sampleRateHz);
        }
        return;
      }
      if (env.type === "live.assistant_text") {
        const txt = typeof d.text === "string" ? d.text : "";
        const isFinal = d.final !== false;
        appendTranscriptMessage("assistant", txt, isFinal);
        setStatus((prev) => normalizeLiveStatus(d, prev.provider));
        return;
      }
      if (env.type === "live.transcript") {
        const txt = typeof d.text === "string" ? d.text : "";
        const isFinal = d.final !== false;
        appendTranscriptMessage("user", txt, isFinal);
        return;
      }
      if (env.type === "live.delegated") {
        const name = typeof d.name === "string" ? d.name : "delegate_desktop_task";
        const args = (d.args ?? {}) as Record<string, unknown>;
        if (name === "inspect_screen_hd") {
          const q = typeof args.question === "string" ? args.question : "";
          appendTranscriptMessage(
            "delegation",
            q ? `${t.liveInspectingPrefix}: ${q}` : t.liveInspectingPrefix,
            true
          );
        } else {
          const inst = typeof args.instruction === "string" ? args.instruction : name;
          appendTranscriptMessage("delegation", `${t.liveDelegatedPrefix}: ${inst}`, true);
        }
        return;
      }
      if (env.type === "live.tool_completed") {
        const name = typeof d.name === "string" ? d.name : "delegate_desktop_task";
        const summary = typeof d.summary === "string" ? d.summary.trim() : "";
        const prefix =
          name === "inspect_screen_hd" ? t.liveInspectDonePrefix : t.liveDelegatedDonePrefix;
        const clipped = summary.length > 96 ? `${summary.slice(0, 95)}…` : summary;
        appendTranscriptMessage("delegation", clipped ? `${prefix} · ${clipped}` : prefix, true);
        setStatus((prev) => normalizeLiveStatus(d, prev.provider));
        return;
      }
      if (env.type === "live.stopped") {
        stopWebMic(false);
        flushWebAudioPlayback();
        setStatus((prev) => ({
          ...normalizeLiveStatus(d, prev.provider),
          active: false,
          micEnabled: false
        }));
        return;
      }
      if (env.type === "live.state") {
        const eventType = typeof d.eventType === "string" ? d.eventType : "";
        if (eventType === "barge_in" || d.bargeIn === true) {
          flushWebAudioPlayback();
        }
        setStatus((prev) => normalizeLiveStatus(d, prev.provider));
      }
    });
  }, [
    appendTranscriptMessage,
    enqueuePcm16Playback,
    flushWebAudioPlayback,
    onSubscribeLiveEvents,
    stopWebMic,
    t.liveDelegatedDonePrefix,
    t.liveDelegatedPrefix,
    t.liveInspectDonePrefix,
    t.liveInspectingPrefix
  ]);

  const currentProviderInfo = useMemo(
    () => providers.find((p) => p.id === (status.active ? status.provider : selectedProvider)),
    [providers, selectedProvider, status.active, status.provider]
  );

  const sendTextMessage = async (rawText: string) => {
    const text = rawText.trim();
    if (
      !text ||
      !status.active ||
      status.phase === "connecting" ||
      status.phase === "error" ||
      status.state === "connecting" ||
      status.state === "error"
    ) {
      return;
    }
    const requestSeq = liveRequestSeqRef.current;
    primePlaybackAudioContext();
    setBusy("text");
    appendTranscriptMessage("user", text, true);
    try {
      const res = await fetch("/api/live/text", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text })
      });
      if (requestSeq !== liveRequestSeqRef.current) return;
      if (res.status === 404) {
        setLocalPreview(true);
        setLiveTextInput("");
        showNotice(t.liveTextSentNotice);
        return;
      }
      if (res.ok) {
        const json = (await res.json().catch(() => null)) as unknown;
        if (requestSeq !== liveRequestSeqRef.current) return;
        const next = normalizeLiveStatus(json, status.provider);
        setStatus(next);
        setLiveTextInput("");
      } else {
        const errJson = (await res.json().catch(() => null)) as { error?: string } | null;
        showNotice(errJson?.error ?? `HTTP ${res.status}`);
      }
    } catch {
      if (requestSeq !== liveRequestSeqRef.current) return;
      showNotice(t.actionFailed);
    } finally {
      if (requestSeq === liveRequestSeqRef.current) {
        setBusy(null);
      }
    }
  };

  const handleStart = async () => {
    const requestSeq = ++liveRequestSeqRef.current;
    primePlaybackAudioContext();
    setBusy("start");
    try {
      const res = await fetch("/api/live/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider: selectedProvider, language: lang, manualStart: true })
      });
      if (requestSeq !== liveRequestSeqRef.current) return;
      if (res.status === 404) {
        setLocalPreview(true);
        setStatus({
          active: true,
          phase: "active",
          provider: selectedProvider,
          ready: true,
          micEnabled: false
        });
        showNotice(t.livePreviewStartedNotice);
        return;
      }
      if (res.ok) {
        const json = (await res.json().catch(() => null)) as unknown;
        if (requestSeq !== liveRequestSeqRef.current) return;
        const next = normalizeLiveStatus(json, selectedProvider);
        setStatus(next);
        setLocalPreview(false);
        if (next.active) {
          setTranscript([]);
        }
      } else {
        const errJson = (await res.json().catch(() => null)) as {
          error?: string;
          status?: unknown;
        } | null;
        if (requestSeq !== liveRequestSeqRef.current) return;
        const errorMessage =
          typeof errJson?.error === "string" && errJson.error.trim()
            ? sanitizeLiveErrorForDisplay(errJson.error)
            : `HTTP ${res.status}`;
        if (errJson?.status) {
          const base = normalizeLiveStatus(errJson.status, selectedProvider);
          setStatus({
            ...base,
            active: false,
            phase: base.lastError ? "error" : "idle",
            micEnabled: false,
            lastError: base.lastError ?? errorMessage,
            lastErrorProvider: base.lastErrorProvider ?? selectedProvider,
            lastErrorRecoverable: base.lastErrorRecoverable ?? false
          });
        } else {
          setStatus((prev) => ({
            ...prev,
            active: false,
            phase: "error",
            ready: false,
            micEnabled: false,
            lastError: errorMessage,
            lastErrorProvider: prev.provider,
            lastErrorModel: prev.model,
            lastErrorRecoverable: false,
            lastErrorAt: Date.now()
          }));
        }
        showNotice(errJson?.error ?? `HTTP ${res.status}`);
      }
    } catch {
      if (requestSeq !== liveRequestSeqRef.current) return;
      if (localPreview) {
        setStatus({ active: true, phase: "active", provider: selectedProvider, ready: true, micEnabled: false });
        showNotice(t.livePreviewStartedNotice);
      } else {
        const message = sanitizeLiveErrorForDisplay(t.actionFailed);
        setStatus((prev) => ({
          ...prev,
          active: false,
          phase: "error",
          ready: false,
          micEnabled: false,
          lastError: message,
          lastErrorProvider: prev.provider,
          lastErrorModel: prev.model,
          lastErrorRecoverable: false,
          lastErrorAt: Date.now()
        }));
        showNotice(message);
      }
    } finally {
      if (requestSeq === liveRequestSeqRef.current) {
        setBusy(null);
      }
    }
  };

  const handleBargeIn = async () => {
    const requestSeq = liveRequestSeqRef.current;
    flushWebAudioPlayback();
    setBusy("barge-in");
    try {
      const res = await fetch("/api/live/barge-in", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider: status.provider })
      });
      if (requestSeq !== liveRequestSeqRef.current) return;
      if (res.status === 404) {
        setLocalPreview(true);
        setStatus((prev) => ({ ...prev, active: true, phase: "active" }));
        showNotice(t.livePreviewBargeInNotice);
        return;
      }
      if (res.ok) {
        const json = (await res.json().catch(() => null)) as unknown;
        if (requestSeq !== liveRequestSeqRef.current) return;
        const next = normalizeLiveStatus(json, status.provider);
        setStatus(next);
        showNotice(t.livePreviewBargeInNotice);
      } else {
        const errJson = (await res.json().catch(() => null)) as { error?: string } | null;
        showNotice(errJson?.error ?? `HTTP ${res.status}`);
      }
    } catch {
      if (requestSeq !== liveRequestSeqRef.current) return;
      showNotice(t.livePreviewBargeInNotice);
    } finally {
      if (requestSeq === liveRequestSeqRef.current) {
        setBusy(null);
      }
    }
  };

  const handleStop = async () => {
    const requestSeq = ++liveRequestSeqRef.current;
    stopWebMic(false);
    flushWebAudioPlayback();
    setBusy("stop");
    const clearStatusError = (prev: LiveCompanionStatus): LiveCompanionStatus => ({
      ...prev,
      active: false,
      phase: "idle",
      ready: false,
      micEnabled: false,
      lastError: undefined,
      lastErrorCode: undefined,
      lastErrorProvider: undefined,
      lastErrorModel: undefined,
      lastErrorAttempt: undefined,
      lastErrorRecoverable: undefined,
      lastErrorAt: undefined
    });
    try {
      const res = await fetch("/api/live/stop", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider: status.provider })
      });
      if (requestSeq !== liveRequestSeqRef.current) return;
      if (res.status === 404) {
        setLocalPreview(true);
      }
      setStatus(clearStatusError);
      showNotice(t.liveStoppedNotice);
    } catch {
      if (requestSeq !== liveRequestSeqRef.current) return;
      setStatus(clearStatusError);
      showNotice(t.liveStoppedNotice);
    } finally {
      if (requestSeq === liveRequestSeqRef.current) {
        setBusy(null);
      }
    }
  };

  const handleSaveInlineKey = async (e: React.FormEvent) => {
    e.preventDefault();
    const keyVal = inlineKeyDraft.trim();
    if (!keyVal) return;
    const vendor = keyVendorForLiveProvider(selectedProvider);
    setSavingInlineKey(true);
    try {
      const res = await fetch("/api/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ providerKeys: { [vendor]: keyVal } })
      });
      if (!res.ok) {
        const errJson = (await res.json().catch(() => null)) as { error?: string } | null;
        showNotice(errJson?.error ?? `HTTP ${res.status}`);
        return;
      }
      setInlineKeyDraft("");
      showNotice(t.liveKeySavedNotice);
      await loadLiveState();
    } catch (err) {
      showNotice(err instanceof Error ? err.message : t.actionFailed);
    } finally {
      setSavingInlineKey(false);
    }
  };

  const isListening = Boolean(webMicActive || status.micEnabled);
  const isExecuting = (status.pendingDelegations ?? 0) > 0;
  const isConnecting =
    status.active && (status.phase === "connecting" || status.state === "connecting");
  const orbState: LiveOrbState = !status.active || isConnecting
    ? "standby"
    : isExecuting
      ? "executing"
      : isSpeakingAudio
        ? "speaking"
        : isListening
          ? "listening"
          : "watching";

  const stageLabel = isConnecting
    ? t.liveConnectingState
    : isExecuting
    ? `⚡ ${t.liveStageExecuting}`
    : isSpeakingAudio
      ? `🔊 ${t.liveStageSpeaking}`
      : isListening
        ? `🎙 ${t.liveStageListening}`
        : `👁 ${t.liveStageWatching}`;

  return (
    <section className={`console-card live-companion-card ${status.active ? "active" : ""}`}>
      {/* Hero / Stage Top Bar */}
      <div className="live-hero-row">
        <div className="live-hero-left">
          <div className={`live-orb state-${orbState}`} aria-hidden="true">
            <span className="live-orb-core" />
            <span className="live-orb-ring" />
          </div>

          <div className="live-hero-meta">
            <div className="live-title-row">
              <h2 className="console-card-title">{t.liveTitle}</h2>
              <span className="live-beta-badge">{t.liveBetaBadge}</span>
              {status.active ? (
                <span className="console-pill info">
                  {currentProviderInfo?.label ?? defaultLabelForProvider(status.provider, lang)} · {stageLabel}
                </span>
              ) : (
                <span className="live-manual-pill">
                  <ShieldCheck size={11} />
                  <span>{t.liveManualOnlyNote}</span>
                </span>
              )}
              {localPreview && <span className="console-pill warn">{t.livePreviewBadge}</span>}
            </div>

            {!status.active ? (
              <>
                <p className="console-card-subtitle">{t.liveSubtitle}</p>
                <div className="live-channel-pills" role="radiogroup" aria-label={t.liveChannelLabel}>
                  {providers.map((prov) => {
                    const selected = selectedProvider === prov.id;
                    return (
                      <button
                        key={prov.id}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        className={`live-channel-pill ${selected ? "selected" : ""}`}
                        disabled={busy !== null}
                        onClick={() => {
                          userSelectedProviderRef.current = true;
                          setSelectedProvider(prov.id);
                        }}
                        title={prov.ready ? t.liveChannelReady : t.liveChannelStandby}
                      >
                        <span className={`live-channel-dot ${prov.ready ? "ready" : "standby"}`} />
                        <span>{prov.label}</span>
                      </button>
                    );
                  })}
                </div>
              </>
            ) : (
              notice && <span className="live-status-hint">{notice}</span>
            )}
          </div>
        </div>

        <div className="live-companion-actions">
          {!status.active ? (
            <button
              type="button"
              className="console-btn live-start-hero-btn"
              onClick={() => void handleStart()}
              disabled={busy !== null}
            >
              <Mic size={13} />
              {busy === "start" ? t.liveStartingBtn : t.liveStartBtn}
            </button>
          ) : (
            <>
              <button
                type="button"
                className={`live-diag-toggle ${showDiagnostics ? "open" : ""}`}
                onClick={() => setShowDiagnostics((v) => !v)}
                aria-label={t.liveDiagnosticsTitle}
                title={t.liveDiagnosticsTitle}
              >
                <Info size={13} />
              </button>
              <button
                type="button"
                className="console-btn live-barge-btn"
                onClick={() => void handleBargeIn()}
                disabled={busy !== null}
              >
                <Hand size={13} />
                {t.liveBargeInBtn}
              </button>
              <button
                type="button"
                className="console-btn live-stop-btn"
                onClick={() => void handleStop()}
                disabled={busy !== null}
                title={t.liveStopShortcutHint}
              >
                <Square size={12} />
                {t.liveStopBtn}
              </button>
            </>
          )}
        </div>
      </div>

      {/* Inline API Key prompt when selected channel is not yet configured */}
      {!status.active && currentProviderInfo && !currentProviderInfo.ready && !localPreview && (
        <div
          className="live-inline-key-box"
          style={{
            marginTop: 10,
            padding: "8px 10px",
            borderRadius: 10,
            background: "var(--od-warn-bg)",
            border: "1px solid var(--od-warn-border)",
            display: "flex",
            flexDirection: "column",
            gap: 6
          }}
        >
          <span className="live-status-hint" style={{ color: "var(--od-warn-text)" }}>
            {t.liveMissingKeyHint}
          </span>
          <form onSubmit={(e) => void handleSaveInlineKey(e)} style={{ display: "flex", gap: 8 }}>
            <input
              type="password"
              autoComplete="off"
              className="guardrail-input"
              value={inlineKeyDraft}
              onChange={(e) => setInlineKeyDraft(e.target.value)}
              placeholder={
                keyVendorForLiveProvider(selectedProvider) === "dashscope"
                  ? t.liveKeyPlaceholderQwen
                  : keyVendorForLiveProvider(selectedProvider) === "openai"
                    ? t.liveKeyPlaceholderOpenAI
                    : t.liveKeyPlaceholderGemini
              }
              disabled={savingInlineKey}
            />
            <button
              type="submit"
              className="console-btn primary"
              disabled={savingInlineKey || !inlineKeyDraft.trim()}
            >
              {savingInlineKey ? t.liveSavingKeyBtn : t.liveSaveKeyBtn}
            </button>
          </form>
        </div>
      )}

      {status.lastError && (
        <div
          className="live-error-box"
          role="alert"
          style={{
            marginTop: 10,
            padding: "8px 10px",
            borderRadius: 10,
            background: "var(--od-danger-bg, var(--od-warn-bg))",
            border: "1px solid var(--od-danger-border, var(--od-warn-border))",
            display: "flex",
            flexDirection: "column",
            gap: 6
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <span className="live-error-title" style={{ fontWeight: 600 }}>
              {status.lastErrorRecoverable
                ? t.liveConnectionWarningTitle
                : t.liveConnectionFailedTitle}
            </span>
            {status.lastErrorCode && (
              <span className="live-error-code">{status.lastErrorCode}</span>
            )}
          </div>
          {(status.lastErrorProvider || status.lastErrorModel || status.lastErrorAttempt) && (
            <div className="live-error-meta" style={{ fontSize: 12, opacity: 0.82 }}>
              {[
                status.lastErrorProvider,
                status.lastErrorModel,
                status.lastErrorAttempt
                  ? `${t.liveAttemptLabel} ${status.lastErrorAttempt}`
                  : undefined
              ]
                .filter(Boolean)
                .join(" · ")}
            </div>
          )}
          <div className="live-error-message">{status.lastError}</div>
          {!status.active && (
            <div>
              <button
                type="button"
                className="console-btn live-retry-btn"
                onClick={() => void handleStart()}
                disabled={busy !== null}
              >
                {busy === "start" ? t.liveStartingBtn : t.liveRetryBtn}
              </button>
            </div>
          )}
        </div>
      )}

      {!status.active && notice && (
        <div className="live-status-hint" style={{ marginTop: 8 }}>
          {notice}
        </div>
      )}

      {/* Collapsible Diagnostics Metrics Strip */}
      {status.active && showDiagnostics && (
        <div className="live-diag-strip">
          <span>
            {t.liveDiagFramesLabel}: {status.framesSent ?? 0}
          </span>
          <span>
            {t.liveDiagSkippedLabel}: {status.framesSkipped ?? 0}
          </span>
          <span>
            {t.liveDiagAudioLabel}: {status.audioChunksSent ?? 0}
          </span>
        </div>
      )}

      {/* Immersive Live Transcript Stream + Starter Chips */}
      {status.active && (
        <>
          <div
            ref={streamContainerRef}
            className="live-transcript-stream"
            aria-label={t.liveReplyLabel}
          >
            {transcript.length === 0 ? (
              status.lastSummary ? (
                <div className="live-msg-row assistant">
                  <div className="live-msg-bubble">{status.lastSummary}</div>
                </div>
              ) : (
                <div className="live-starter-chips">
                  {[t.liveStarter1, t.liveStarter2, t.liveStarter3].map((starter) => (
                    <button
                      key={starter}
                      type="button"
                      className="live-starter-chip"
                      disabled={busy !== null || isConnecting || status.phase === "error"}
                      onClick={() => void sendTextMessage(starter)}
                    >
                      {starter}
                    </button>
                  ))}
                </div>
              )
            ) : (
              transcript.map((item) =>
                item.role === "delegation" ? (
                  <div key={item.id} className="live-msg-row delegation">
                    <span className="live-msg-delegation-pill">
                      <Zap size={11} />
                      <span>{item.text}</span>
                    </span>
                  </div>
                ) : (
                  <div key={item.id} className={`live-msg-row ${item.role}`}>
                    <div className="live-msg-bubble">{item.text}</div>
                  </div>
                )
              )
            )}
          </div>

          {/* Tactile Bottom Control & Input Bar */}
          <form
            className="live-tactile-bar"
            onSubmit={(e) => {
              e.preventDefault();
              void sendTextMessage(liveTextInput);
            }}
          >
            <button
              type="button"
              className={`live-tactile-icon-btn ${webMicActive ? "mic-on" : ""}`}
              disabled={isConnecting || status.phase === "error"}
              onClick={() => {
                if (webMicActive) stopWebMic(true);
                else void startWebMic();
              }}
              title={webMicActive ? t.liveMicStopTitle : t.liveMicStartTitle}
              aria-label={webMicActive ? t.liveMicStopTitle : t.liveMicStartTitle}
            >
              {webMicActive ? <Mic size={14} /> : <MicOff size={14} />}
            </button>

            {(() => {
              const isNativeHandled = nativeAudioActive && !speakerEnabled;
              const speakerTitle = speakerEnabled
                ? t.liveSpeakerOnTitle
                : isNativeHandled
                  ? t.liveSpeakerNativeHandledTitle
                  : t.liveSpeakerOffTitle;
              return (
                <>
                  <button
                    type="button"
                    className={`live-tactile-icon-btn ${
                      speakerEnabled ? "speaker-on" : isNativeHandled ? "speaker-native" : ""
                    }`}
                    onClick={() => {
                      const next = !speakerEnabled;
                      userSpeakerOverrideRef.current = next;
                      speakerEnabledRef.current = next;
                      setSpeakerEnabled(next);
                      if (next) {
                        primePlaybackAudioContext();
                      } else {
                        flushWebAudioPlayback();
                      }
                    }}
                    title={speakerTitle}
                    aria-label={speakerTitle}
                  >
                    {speakerEnabled ? <Volume2 size={14} /> : <VolumeX size={14} />}
                  </button>
                  {isNativeHandled && (
                    <span className="live-native-audio-pill" title={speakerTitle}>
                      {t.liveSpeakerNativeShortBadge}
                    </span>
                  )}
                </>
              );
            })()}

            <input
              type="text"
              className="live-tactile-input"
              value={liveTextInput}
              onChange={(e) => setLiveTextInput(e.target.value)}
              placeholder={t.liveTextPlaceholder}
              disabled={busy !== null || isConnecting || status.phase === "error"}
            />

            <button
              type="submit"
              className="console-btn primary"
              style={{ borderRadius: 999, padding: "5px 12px" }}
              disabled={busy !== null || isConnecting || status.phase === "error" || !liveTextInput.trim()}
            >
              <Send size={12} />
              <span>{t.liveSendTextBtn}</span>
            </button>
          </form>
        </>
      )}
    </section>
  );
};
