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
import {
  type BrowserAudioContextLike,
  LiveStatusOrderTracker,
  WebMicController
} from "./live-session-state";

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
  serverInstanceId?: string;
  serverStartedAt?: number;
  sessionGeneration?: number;
  statusRevision?: number;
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
  wsConnected?: boolean;
  initialProviders?: LiveProviderInfo[];
  initialStatus?: LiveCompanionStatus;
  initialTranscript?: LiveTranscriptItem[];
  initialPreviewMode?: boolean;
  onSubscribeLiveEvents?: (listener: (env: OpenDiveEnvelope) => void) => () => void;
  onSendWs?: (type: string, data?: Record<string, unknown>) => void;
}

export function hasLiveSessionGenerationChanged(
  previous: Pick<LiveCompanionStatus, "serverInstanceId" | "sessionGeneration"> &
    Partial<LiveCompanionStatus>,
  next: Pick<LiveCompanionStatus, "serverInstanceId" | "sessionGeneration"> &
    Partial<LiveCompanionStatus>
): boolean {
  const instanceChanged =
    previous.serverInstanceId !== next.serverInstanceId &&
    (previous.serverInstanceId !== undefined || next.serverInstanceId !== undefined);
  const generationChanged =
    previous.sessionGeneration !== next.sessionGeneration &&
    (previous.sessionGeneration !== undefined || next.sessionGeneration !== undefined);
  return instanceChanged || generationChanged;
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
    serverInstanceId:
      typeof inner.serverInstanceId === "string" && inner.serverInstanceId.trim()
        ? inner.serverInstanceId.trim()
        : undefined,
    serverStartedAt:
      typeof inner.serverStartedAt === "number" &&
      Number.isFinite(inner.serverStartedAt)
        ? inner.serverStartedAt
        : undefined,
    sessionGeneration:
      typeof inner.sessionGeneration === "number" &&
      Number.isFinite(inner.sessionGeneration)
        ? inner.sessionGeneration
        : undefined,
    statusRevision:
      typeof inner.statusRevision === "number" && Number.isFinite(inner.statusRevision)
        ? inner.statusRevision
        : undefined,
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

export class LiveStatusCoordinator {
  private readonly tracker = new LiveStatusOrderTracker();
  private current: LiveCompanionStatus | null = null;

  constructor(private readonly fallbackProvider = "gemini-live") {}

  get status(): LiveCompanionStatus | null {
    return this.current;
  }

  seed(status: LiveCompanionStatus): LiveCompanionStatus {
    this.tracker.accept(status);
    this.current = status;
    return status;
  }

  beginStart(): void {
    this.tracker.clearStopBarrier();
  }

  beginStop(): void {
    this.tracker.beginStop();
  }

  resolveStop(): void {
    this.tracker.clearStopBarrier();
  }

  apply(
    raw: unknown,
    opts: {
      fallbackProvider?: string;
      forceInactive?: boolean;
      status?: LiveCompanionStatus;
    } = {}
  ): LiveCompanionStatus | null {
    const normalized =
      opts.status ??
      normalizeLiveStatus(raw, opts.fallbackProvider ?? this.fallbackProvider);
    const next = opts.forceInactive
      ? {
          ...normalized,
          active: false,
          ready: false,
          micEnabled: false,
          phase:
            normalized.lastError || normalized.phase === "error"
              ? ("error" as const)
              : ("idle" as const)
        }
      : normalized;
    if (!this.tracker.accept(next)) {
      return null;
    }
    this.current = next;
    return next;
  }

  applyLocal(status: LiveCompanionStatus): LiveCompanionStatus {
    this.current = status;
    return status;
  }
}

export const LiveCompanionCard: React.FC<LiveCompanionCardProps> = ({
  lang,
  platform,
  nativeAudioPlayback,
  wsConnected,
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
  const liveAudioReadyRef = useRef(
    status.active &&
      status.phase !== "error" &&
      status.phase !== "connecting" &&
      status.state !== "error" &&
      status.state !== "connecting"
  );
  const statusRef = useRef(status);
  const statusCoordinatorRef = useRef<LiveStatusCoordinator | null>(null);
  if (!statusCoordinatorRef.current) {
    statusCoordinatorRef.current = new LiveStatusCoordinator(status.provider);
    statusCoordinatorRef.current.seed(status);
  }

  // Web Audio playback state (24kHz PCM16LE queue)
  const playAudioCtxRef = useRef<AudioContext | null>(null);
  const nextPlayTimeRef = useRef(0);
  const activeAudioNodesRef = useRef<Set<AudioBufferSourceNode>>(new Set());
  const playbackGenerationRef = useRef(0);

  const showNotice = useCallback((msg: string) => {
    setNotice(msg);
    setTimeout(() => {
      setNotice((prev) => (prev === msg ? null : prev));
    }, 3000);
  }, []);
  const showNoticeRef = useRef(showNotice);
  showNoticeRef.current = showNotice;
  const onSendWsRef = useRef(onSendWs);
  onSendWsRef.current = onSendWs;
  const wsConnectedRef = useRef(wsConnected);
  wsConnectedRef.current = wsConnected;
  const setWebMicActiveRef = useRef(setWebMicActive);
  setWebMicActiveRef.current = setWebMicActive;

  const micControllerRef = useRef<WebMicController | null>(null);
  if (!micControllerRef.current) {
    micControllerRef.current = new WebMicController({
      getUserMedia: (constraints) => {
        if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
          return Promise.reject(new Error("Browser audio input unavailable"));
        }
        return navigator.mediaDevices.getUserMedia(constraints);
      },
      createAudioContext: () => {
        if (typeof window === "undefined") {
          throw new Error("AudioContext unavailable");
        }
        const Ctx =
          window.AudioContext ||
          (window as unknown as { webkitAudioContext?: typeof AudioContext })
            .webkitAudioContext;
        if (!Ctx) throw new Error("AudioContext unavailable");
        return new Ctx() as unknown as BrowserAudioContextLike;
      },
      sendWs: (type, data) => onSendWsRef.current?.(type, data),
      fetch: (input, init) => fetch(input, init),
      onActiveChange: (active) => setWebMicActiveRef.current(active),
      onNotice: (msg) => showNoticeRef.current(msg)
    });
  }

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

  const disposeWebAudioPlayback = useCallback(() => {
    flushWebAudioPlayback();
    const context = playAudioCtxRef.current;
    playAudioCtxRef.current = null;
    if (context) {
      try {
        void Promise.resolve(context.close()).catch(() => {});
      } catch {
        // Ignore already closed contexts
      }
    }
  }, [flushWebAudioPlayback]);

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

  const applyStatusSnapshot = useCallback(
    (next: LiveCompanionStatus) => {
      const previous = statusRef.current;
      statusRef.current = next;
      liveActiveRef.current =
        next.active && next.phase !== "error" && next.state !== "error";
      liveAudioReadyRef.current =
        next.active &&
        next.phase !== "error" &&
        next.phase !== "connecting" &&
        next.state !== "error" &&
        next.state !== "connecting";
      const terminalOrInactive =
        !next.active || next.phase === "error" || next.state === "error";
      const connecting =
        next.phase === "connecting" || next.state === "connecting";
      const ownershipChanged = hasLiveSessionGenerationChanged(previous, next);
      if (ownershipChanged) {
        // A connected replacement session must retire every resource owned by
        // the previous generation before any new audio or mic callback runs.
        micControllerRef.current?.invalidate({ notifyBackend: false });
        disposeWebAudioPlayback();
      } else if (terminalOrInactive) {
        micControllerRef.current?.invalidate({ notifyBackend: false });
        disposeWebAudioPlayback();
      } else if (connecting) {
        micControllerRef.current?.invalidate({ notifyBackend: false });
        flushWebAudioPlayback();
      }
      if (ownershipChanged || (next.active && !previous.active)) {
        setTranscript([]);
      }
      setStatus(next);
    },
    [disposeWebAudioPlayback, flushWebAudioPlayback]
  );

  const applyServerStatus = useCallback(
    (
      raw: unknown,
      opts?: {
        fallbackProvider?: string;
        forceInactive?: boolean;
        status?: LiveCompanionStatus;
      }
    ): LiveCompanionStatus | null => {
      const coordinator = statusCoordinatorRef.current;
      if (!coordinator) return null;
      const next = coordinator.apply(raw, opts);
      if (!next) return null;
      applyStatusSnapshot(next);
      return next;
    },
    [applyStatusSnapshot]
  );

  const applyLocalStatus = useCallback(
    (next: LiveCompanionStatus): LiveCompanionStatus => {
      statusCoordinatorRef.current?.applyLocal(next);
      applyStatusSnapshot(next);
      return next;
    },
    [applyStatusSnapshot]
  );

  const stopWebMic = useCallback((notifyBackend = true) => {
    micControllerRef.current?.invalidate({ notifyBackend });
  }, []);

  const startWebMic = useCallback(async () => {
    const current = statusRef.current;
    if (
      !current.active ||
      !liveAudioReadyRef.current ||
      current.phase === "connecting" ||
      current.phase === "error" ||
      current.state === "connecting" ||
      current.state === "error" ||
      typeof navigator === "undefined" ||
      wsConnectedRef.current === false
    ) {
      return;
    }
    primePlaybackAudioContext();
    await micControllerRef.current?.start({
      language: lang,
      sessionGeneration: current.sessionGeneration
    });
  }, [lang, primePlaybackAudioContext]);

  useEffect(() => {
    return () => {
      micControllerRef.current?.invalidate({ notifyBackend: false });
      disposeWebAudioPlayback();
    };
  }, [disposeWebAudioPlayback]);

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
        const preferredProvider =
          nextProviders.find((p) => p.ready)?.id ?? nextProviders[0]?.id ?? "gemini-live";
        const accepted = applyServerStatus(sj, { fallbackProvider: preferredProvider });
        if (accepted) {
          if (sj && typeof sj.nativeAudioPlayback === "boolean") {
            setNativeAudioActive(sj.nativeAudioPlayback);
          }
          if (accepted.active && accepted.provider) {
            setSelectedProvider(accepted.provider);
          } else if (
            nextProviders.length > 0 &&
            (!userSelectedProviderRef.current ||
              !nextProviders.some((p) => p.id === selectedProviderRef.current))
          ) {
            setSelectedProvider(preferredProvider);
          }
        }
      }
    } catch {
      if (requestSeq !== liveRequestSeqRef.current) return;
      setLocalPreview(true);
      setProviders(getDefaultLiveProviders(lang));
    }
  }, [applyServerStatus, lang]);

  useEffect(() => {
    if (!initialProviders && !initialStatus) {
      void loadLiveState();
    }
  }, [initialProviders, initialStatus, loadLiveState]);

  const sawWsConnectedRef = useRef(false);
  const reloadLiveOnReconnectRef = useRef(false);
  useEffect(() => {
    if (wsConnected === undefined) return;
    if (wsConnected === false) {
      micControllerRef.current?.invalidate({ notifyBackend: false });
      disposeWebAudioPlayback();
      liveActiveRef.current = false;
      liveAudioReadyRef.current = false;
      if (sawWsConnectedRef.current) {
        reloadLiveOnReconnectRef.current = true;
      }
      return;
    }
    const shouldReload =
      sawWsConnectedRef.current && reloadLiveOnReconnectRef.current;
    sawWsConnectedRef.current = true;
    reloadLiveOnReconnectRef.current = false;
    if (shouldReload) {
      void loadLiveState();
    } else {
      const current = statusRef.current;
      liveActiveRef.current =
        current.active && current.phase !== "error" && current.state !== "error";
      liveAudioReadyRef.current =
        current.active &&
        current.phase !== "error" &&
        current.phase !== "connecting" &&
        current.state !== "error" &&
        current.state !== "connecting";
    }
  }, [disposeWebAudioPlayback, loadLiveState, wsConnected]);

  useEffect(() => {
    if (!onSubscribeLiveEvents) return;
    return onSubscribeLiveEvents((env) => {
      const d = (env.data ?? {}) as Record<string, unknown>;
      const hasOrdering =
        (typeof d.serverInstanceId === "string" && d.serverInstanceId.trim() !== "") ||
        typeof d.sessionGeneration === "number" ||
        typeof d.statusRevision === "number";
      if (typeof d.nativeAudioPlayback === "boolean") {
        setNativeAudioActive(d.nativeAudioPlayback);
      }
      if (env.type === "output.audio.delta") {
        if (!liveAudioReadyRef.current) return;
        const current = statusRef.current;
        const payloadInstance =
          typeof d.serverInstanceId === "string" ? d.serverInstanceId.trim() : "";
        const payloadGeneration =
          typeof d.sessionGeneration === "number" ? d.sessionGeneration : undefined;
        if (
          payloadInstance &&
          current.serverInstanceId &&
          payloadInstance !== current.serverInstanceId
        ) {
          return;
        }
        if (
          payloadGeneration !== undefined &&
          current.sessionGeneration !== undefined &&
          payloadGeneration !== current.sessionGeneration
        ) {
          return;
        }
        const parsed = parseOutputAudioDeltaEvent(
          env,
          liveActiveRef.current && liveAudioReadyRef.current
        );
        if (parsed) {
          enqueuePcm16Playback(parsed.audio, parsed.sampleRateHz);
        }
        return;
      }
      if (env.type === "live.assistant_text") {
        const txt = typeof d.text === "string" ? d.text : "";
        const isFinal = d.final !== false;
        if (hasOrdering) {
          const accepted = applyServerStatus(d, {
            fallbackProvider: statusRef.current.provider
          });
          if (!accepted) return;
        }
        appendTranscriptMessage("assistant", txt, isFinal);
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
        if (hasOrdering) {
          const accepted = applyServerStatus(d, {
            fallbackProvider: statusRef.current.provider
          });
          if (!accepted) return;
        }
        appendTranscriptMessage("delegation", clipped ? `${prefix} · ${clipped}` : prefix, true);
        return;
      }
      if (env.type === "live.stopped") {
        applyServerStatus(d, {
          fallbackProvider: statusRef.current.provider,
          forceInactive: true
        });
        return;
      }
      if (env.type === "live.state") {
        const accepted = applyServerStatus(d, {
          fallbackProvider: statusRef.current.provider
        });
        if (!accepted) return;
        const eventType = typeof d.eventType === "string" ? d.eventType : "";
        if (eventType === "barge_in" || d.bargeIn === true) {
          flushWebAudioPlayback();
        }
      }
    });
  }, [
    appendTranscriptMessage,
    applyServerStatus,
    enqueuePcm16Playback,
    flushWebAudioPlayback,
    onSubscribeLiveEvents,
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
        applyServerStatus(json, { fallbackProvider: statusRef.current.provider });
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
    liveRequestSeqRef.current += 1;
    const requestSeq = liveRequestSeqRef.current;
    statusCoordinatorRef.current?.beginStart();
    micControllerRef.current?.invalidate({ notifyBackend: false });
    disposeWebAudioPlayback();
    liveActiveRef.current = false;
    liveAudioReadyRef.current = false;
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
        applyLocalStatus({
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
        setLocalPreview(false);
        applyServerStatus(json, { fallbackProvider: selectedProvider });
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
          applyServerStatus(null, {
            status: {
            ...base,
            active: false,
              ready: false,
              phase: "error",
            micEnabled: false,
            lastError: base.lastError ?? errorMessage,
            lastErrorProvider: base.lastErrorProvider ?? selectedProvider,
              lastErrorRecoverable: base.lastErrorRecoverable ?? false,
              lastErrorAt: base.lastErrorAt ?? Date.now()
            }
          });
        } else {
          if (!statusRef.current.active) {
            const prev = statusRef.current;
            applyLocalStatus({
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
            });
          }
        }
        showNotice(errJson?.error ?? `HTTP ${res.status}`);
      }
    } catch {
      if (requestSeq !== liveRequestSeqRef.current) return;
      if (localPreview) {
        applyLocalStatus({
          active: true,
          phase: "active",
          provider: selectedProvider,
          ready: true,
          micEnabled: false
        });
        showNotice(t.livePreviewStartedNotice);
      } else {
        const message = sanitizeLiveErrorForDisplay(t.actionFailed);
        if (!statusRef.current.active) {
          const prev = statusRef.current;
          applyLocalStatus({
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
          });
        }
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
        applyLocalStatus({ ...statusRef.current, active: true, phase: "active" });
        showNotice(t.livePreviewBargeInNotice);
        return;
      }
      if (res.ok) {
        const json = (await res.json().catch(() => null)) as unknown;
        if (requestSeq !== liveRequestSeqRef.current) return;
        applyServerStatus(json, { fallbackProvider: statusRef.current.provider });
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
    liveRequestSeqRef.current += 1;
    const requestSeq = liveRequestSeqRef.current;
    statusCoordinatorRef.current?.beginStop();
    stopWebMic(false);
    disposeWebAudioPlayback();
    liveActiveRef.current = false;
    liveAudioReadyRef.current = false;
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
    const localStopped = clearStatusError(statusRef.current);
    applyLocalStatus(localStopped);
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
      const json = (await res.json().catch(() => null)) as unknown;
      if (json && typeof json === "object" && "status" in json) {
        applyServerStatus(json, { forceInactive: true });
      } else {
        statusCoordinatorRef.current?.resolveStop();
      }
      showNotice(t.liveStoppedNotice);
    } catch {
      if (requestSeq !== liveRequestSeqRef.current) return;
      statusCoordinatorRef.current?.resolveStop();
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
