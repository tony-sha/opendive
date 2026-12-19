// REST API Routes for Optional Full-Duplex Live Multimodal Companion Mode
// Endpoints:
//   GET  /api/live/providers  - Probe configured live channels (never returns plaintext keys)
//   GET  /api/live/status     - Current LiveCompanionAgent status (default OFF)
//   POST /api/live/start      - Explicitly start a live companion session
//   POST /api/live/stop       - Stop active live companion session
//   POST /api/live/barge-in   - Trigger immediate barge-in interrupt
//   POST /api/live/text       - Send a user text turn into the live session

import type http from "node:http";
import type { AppGuardrailsConfig } from "../core/app-guardrails.js";
import type {
  DesktopSnapshot,
  OpenDiveEventType,
  OpenDiveSettings
} from "../core/types.js";
import {
  DEFAULT_GEMINI_LIVE_MODEL,
  GEMINI_LIVE_MAX_VIDEO_FPS
} from "../providers/live/gemini-live.js";
import {
  LiveStartError,
  LiveCompanionAgent,
  type LiveCaptureFrameFn,
  type LiveDelegateTaskFn
} from "../providers/live/live-agent.js";
import {
  DEFAULT_OPENAI_LIVE_MODEL,
  OPENAI_LIVE_MAX_VIDEO_FPS
} from "../providers/live/openai-live.js";
import {
  DEFAULT_QWEN_OMNI_MODEL,
  QWEN_OMNI_DEFAULT_VIDEO_FPS
} from "../providers/live/qwen-omni-live.js";
import {
  sanitizeLiveErrorMessage,
  type LiveProviderKind,
  type LiveTransportAdapter,
  type LiveWebSocketFactory
} from "../providers/live/types.js";
import { readLimitedJsonBody } from "./interaction-routes.js";
import type { ReadJsonBodyFn, SendJsonFn } from "./macros-routes.js";

export interface LiveRouteSessionLike {
  getSettings?(): OpenDiveSettings;
  observe?(): Promise<DesktopSnapshot>;
  getLastSnapshot?(): DesktopSnapshot | null;
  submitPrompt?(
    prompt: string,
    source?: "text" | "voice",
    options?: { signal?: AbortSignal }
  ): Promise<{ results?: Array<{ ok?: boolean; line?: string; error?: string }> } | unknown>;
  getAppGuardrails?(): AppGuardrailsConfig | null;
  getLiveAgent?(): LiveCompanionAgent | undefined;
  emitEvent?(type: OpenDiveEventType, data: Record<string, unknown>): unknown;
}

export interface LiveProviderDescriptor {
  id: LiveProviderKind;
  label: string;
  configured: boolean;
  defaultModel: string;
  supportedModels: string[];
  maxVideoFps: number;
  sampleRateInHz: number;
  sampleRateOutHz: number;
  vadMode: "server_vad" | "semantic_vad" | "bidi_automatic";
  features: string[];
}

export interface LiveRoutesDeps {
  urlObj?: URL;
  session?: LiveRouteSessionLike;
  agent?: LiveCompanionAgent;
  adapter?: LiveTransportAdapter;
  env?: NodeJS.ProcessEnv;
  wsFactory?: LiveWebSocketFactory;
  captureFrame?: LiveCaptureFrameFn;
  onDelegateTask?: LiveDelegateTaskFn;
  hasNativeAudioClient?: () => boolean;
  readJsonBody?: ReadJsonBodyFn;
  sendJson?: SendJsonFn;
}

const VALID_LIVE_PROVIDERS = new Set<LiveProviderKind>([
  "gemini-live",
  "qwen-omni-realtime",
  "openai-realtime"
]);

/** Upper bound for waiting on provider readiness before returning `connecting`. */
const LIVE_START_HTTP_WAIT_MS = 150;

export function normalizeLiveProviderInput(raw: string): LiveProviderKind | null {
  const trimmed = raw.trim();
  const lower = trimmed.toLowerCase();
  if (VALID_LIVE_PROVIDERS.has(lower as LiveProviderKind)) {
    return lower as LiveProviderKind;
  }
  if (lower.startsWith("gemini:") || lower.startsWith("google:") || lower === "gemini") {
    return "gemini-live";
  }
  if (
    lower.startsWith("qwen:") ||
    lower.startsWith("qwen-") ||
    lower.startsWith("qwen3") ||
    lower.startsWith("dashscope:") ||
    lower === "qwen" ||
    lower === "dashscope" ||
    lower === "qwen-omni"
  ) {
    return "qwen-omni-realtime";
  }
  if (lower.startsWith("openai:") || lower === "openai") {
    return "openai-realtime";
  }
  return null;
}

const sessionLiveAgents = new WeakMap<object, LiveCompanionAgent>();
let fallbackLiveAgent: LiveCompanionAgent | null = null;

function defaultSendJson(
  res: http.ServerResponse,
  status: number,
  data: unknown
): void {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data));
}

async function safeReadBody(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  readJsonBody: ReadJsonBodyFn,
  sendJson: SendJsonFn
): Promise<Record<string, unknown> | null> {
  try {
    return await readJsonBody(req);
  } catch (err) {
    const statusCode = (err as { statusCode?: number })?.statusCode;
    if (statusCode === 413) {
      res.setHeader("Connection", "close");
      sendJson(res, 413, { error: "Payload Too Large" });
      return null;
    }
    sendJson(res, 400, { error: "Invalid JSON request body" });
    return null;
  }
}

function isOpenAiDirectEndpoint(rawUrl?: string): boolean {
  const trimmed = rawUrl?.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.hostname.toLowerCase() === "api.openai.com";
  } catch {
    return false;
  }
}

function resolveProviderApiKey(
  provider: LiveProviderKind,
  settings: Partial<OpenDiveSettings> | undefined,
  env: NodeJS.ProcessEnv
): string {
  const keys = (settings?.providerKeys ?? {}) as Record<string, string | undefined>;
  switch (provider) {
    case "gemini-live":
      return (
        keys.gemini?.trim() ||
        env.GEMINI_API_KEY?.trim() ||
        env.GOOGLE_API_KEY?.trim() ||
        ""
      );
    case "qwen-omni-realtime":
      return (
        keys.dashscope?.trim() ||
        keys.qwen?.trim() ||
        env.DASHSCOPE_API_KEY?.trim() ||
        env.QWEN_API_KEY?.trim() ||
        ""
      );
    case "openai-realtime": {
      if (keys.openai?.trim()) {
        return keys.openai.trim();
      }
      const envKey = env.OPENAI_API_KEY?.trim() || "";
      if (!envKey) return "";
      const explicitRealtimeBase = env.OPENAI_REALTIME_BASE_URL?.trim();
      if (explicitRealtimeBase) {
        return envKey;
      }
      const envBase = env.OPENAI_BASE_URL?.trim();
      if (envBase && !isOpenAiDirectEndpoint(envBase)) {
        // Localhost or third-party HTTP proxies (e.g. Magpie 127.0.0.1:3425/v1) do not support OpenAI Realtime WS.
        return "";
      }
      return envKey;
    }
  }
}

function resolveProviderBaseUrl(
  provider: LiveProviderKind,
  _settings: Partial<OpenDiveSettings> | undefined,
  env: NodeJS.ProcessEnv
): string | undefined {
  switch (provider) {
    case "gemini-live":
      return env.GEMINI_LIVE_BASE_URL?.trim() || undefined;
    case "qwen-omni-realtime":
      return env.DASHSCOPE_REALTIME_BASE_URL?.trim() || undefined;
    case "openai-realtime": {
      const explicitRealtimeBase = env.OPENAI_REALTIME_BASE_URL?.trim();
      if (explicitRealtimeBase) {
        return explicitRealtimeBase;
      }
      const envBase = env.OPENAI_BASE_URL?.trim();
      if (envBase && isOpenAiDirectEndpoint(envBase)) {
        return envBase;
      }
      return undefined;
    }
  }
}

export function probeLiveProviders(
  settings?: Partial<OpenDiveSettings>,
  env: NodeJS.ProcessEnv = process.env
): LiveProviderDescriptor[] {
  return [
    {
      id: "gemini-live",
      label: "Google Gemini Live (BidiGenerateContent)",
      configured: Boolean(resolveProviderApiKey("gemini-live", settings, env)),
      defaultModel: env.GEMINI_LIVE_MODEL?.trim() || DEFAULT_GEMINI_LIVE_MODEL,
      supportedModels: ["gemini-2.5-flash-live", "gemini-4-live"],
      maxVideoFps: GEMINI_LIVE_MAX_VIDEO_FPS,
      sampleRateInHz: 16000,
      sampleRateOutHz: 24000,
      vadMode: "bidi_automatic",
      features: ["pcm16_16k_in", "pcm16_24k_out", "jpeg_1fps", "delegate_desktop_task"]
    },
    {
      id: "qwen-omni-realtime",
      label: "Qwen-Omni-Realtime (DashScope)",
      configured: Boolean(resolveProviderApiKey("qwen-omni-realtime", settings, env)),
      defaultModel: env.QWEN_OMNI_MODEL?.trim() || DEFAULT_QWEN_OMNI_MODEL,
      supportedModels: ["qwen3.8-omni-flash-realtime", "qwen-omni-turbo-realtime"],
      maxVideoFps: QWEN_OMNI_DEFAULT_VIDEO_FPS,
      sampleRateInHz: 16000,
      sampleRateOutHz: 24000,
      vadMode: "semantic_vad",
      features: ["semantic_vad", "pcm16_16k_in", "pcm16_24k_out", "continuous_video", "delegate_desktop_task"]
    },
    {
      id: "openai-realtime",
      label: "OpenAI Realtime (gpt-realtime)",
      configured: Boolean(resolveProviderApiKey("openai-realtime", settings, env)),
      defaultModel: env.OPENAI_REALTIME_MODEL?.trim() || DEFAULT_OPENAI_LIVE_MODEL,
      supportedModels: ["gpt-realtime", "gpt-4o-realtime-preview"],
      maxVideoFps: OPENAI_LIVE_MAX_VIDEO_FPS,
      sampleRateInHz: 24000,
      sampleRateOutHz: 24000,
      vadMode: "server_vad",
      features: ["server_vad", "barge_in", "change_gated_input_image_0_5fps", "delegate_desktop_task"]
    }
  ];
}

function summarizeSessionPromptResult(raw: unknown): string {
  if (!raw || typeof raw !== "object") {
    return "Background desktop task completed.";
  }
  const results = (raw as { results?: Array<{ ok?: boolean; line?: string; error?: string }> })
    .results;
  if (!Array.isArray(results)) {
    return "Background desktop task completed.";
  }
  const okCount = results.filter((r) => r?.ok).length;
  return `Executed ${okCount}/${results.length} desktop command(s).`;
}

export function resolveLiveCompanionAgent(
  deps: LiveRoutesDeps
): LiveCompanionAgent {
  if (deps.agent) {
    return deps.agent;
  }
  const sessionAgent = deps.session?.getLiveAgent?.();
  if (sessionAgent) {
    return sessionAgent;
  }

  const createAgentForDeps = (): LiveCompanionAgent => {
    const captureFrame: LiveCaptureFrameFn | undefined =
      deps.captureFrame ??
      (deps.session?.getLastSnapshot || deps.session?.observe
        ? async () => {
            const snap =
              deps.session?.getLastSnapshot?.() ??
              (deps.session?.observe ? await deps.session.observe() : null);
            return snap ?? null;
          }
        : undefined);

    const onDelegateTask: LiveDelegateTaskFn | undefined =
      deps.onDelegateTask ??
      (deps.session?.submitPrompt
        ? async (instruction, context) => {
            const res = await deps.session!.submitPrompt!(instruction, "voice", {
              signal: context.signal
            });
            return { summary: summarizeSessionPromptResult(res) };
          }
        : undefined);

    return new LiveCompanionAgent({
      captureFrame,
      onDelegateTask,
      wsFactory: deps.wsFactory,
      getAppGuardrails: () => deps.session?.getAppGuardrails?.() ?? null
    });
  };

  if (deps.session) {
    let existing = sessionLiveAgents.get(deps.session);
    if (!existing) {
      existing = createAgentForDeps();
      sessionLiveAgents.set(deps.session, existing);
    }
    return existing;
  }

  if (!fallbackLiveAgent) {
    fallbackLiveAgent = createAgentForDeps();
  }
  return fallbackLiveAgent;
}

export async function handleLiveRoutesRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  deps: LiveRoutesDeps = {}
): Promise<boolean> {
  const urlObj =
    deps.urlObj ?? new URL(req.url || "/", "http://127.0.0.1");
  const pathname = urlObj.pathname;
  const method = (req.method || "GET").toUpperCase();
  const readJsonBody = deps.readJsonBody ?? readLimitedJsonBody;
  const sendJson = deps.sendJson ?? defaultSendJson;
  const env = deps.env ?? process.env;
  const settings = deps.session?.getSettings?.();

  if (pathname === "/api/live/providers" && method === "GET") {
    const providers = probeLiveProviders(settings, env);
    sendJson(res, 200, { providers });
    return true;
  }

  if (pathname === "/api/live/status" && method === "GET") {
    const agent = resolveLiveCompanionAgent(deps);
    sendJson(res, 200, {
      ...agent.getStatus(),
      nativeAudioPlayback: deps.hasNativeAudioClient?.() ?? false
    });
    return true;
  }

  if (pathname === "/api/live/start" && method === "POST") {
    const body = await safeReadBody(req, res, readJsonBody, sendJson);
    if (!body) return true;

    const providers = probeLiveProviders(settings, env);
    let requestedProvider: LiveProviderKind | undefined;
    const rawProviderInput = body.provider !== undefined ? body.provider : body.liveProvider;
    if (rawProviderInput !== undefined) {
      const normalized =
        typeof rawProviderInput === "string" ? normalizeLiveProviderInput(rawProviderInput) : null;
      if (!normalized) {
        sendJson(res, 400, {
          ok: false,
          error:
            "Invalid 'provider'. Expected one of: gemini-live, qwen-omni-realtime, openai-realtime"
        });
        return true;
      }
      requestedProvider = normalized;
    } else {
      requestedProvider = providers.find((p) => p.configured)?.id;
      if (!requestedProvider) {
        sendJson(res, 400, {
          ok: false,
          error:
            "No live provider API key is configured. Set GEMINI_API_KEY, DASHSCOPE_API_KEY, or OPENAI_API_KEY."
        });
        return true;
      }
    }

    const apiKey = resolveProviderApiKey(requestedProvider, settings, env);
    if (!apiKey && !deps.adapter) {
      sendJson(res, 400, {
        ok: false,
        error: `API key is not configured for ${requestedProvider}`
      });
      return true;
    }

    const agent = resolveLiveCompanionAgent(deps);
    const emitLiveState = (): boolean => {
      const nativeAudioPlayback = deps.hasNativeAudioClient?.() ?? false;
      deps.session?.emitEvent?.("live.state", {
        ...agent.getStatus(),
        nativeAudioPlayback
      });
      return nativeAudioPlayback;
    };
    const startPromise = agent.start({
      provider: requestedProvider,
      apiKey: apiKey || undefined,
      model: typeof body.model === "string" && body.model.trim() ? body.model.trim() : undefined,
      baseUrl: resolveProviderBaseUrl(requestedProvider, settings, env),
      language:
        typeof body.language === "string" && body.language.trim()
          ? body.language.trim()
          : settings?.language ?? "zh-CN",
      systemInstruction:
        typeof body.systemInstruction === "string"
          ? body.systemInstruction
          : undefined,
      voiceName:
        typeof body.voiceName === "string" && body.voiceName.trim()
          ? body.voiceName.trim()
          : undefined,
      maxVideoFps:
        typeof body.maxVideoFps === "number" && body.maxVideoFps > 0
          ? body.maxVideoFps
          : undefined,
      micEnabled: body.micEnabled === true,
      wsFactory: deps.wsFactory,
      adapter: deps.adapter
    });
    const outcomePromise = startPromise.then(
      (status) => ({ ok: true as const, status }),
      (error: unknown) => ({ ok: false as const, error })
    );
    let waitTimer: ReturnType<typeof setTimeout> | undefined;
    const outcome = await Promise.race([
      outcomePromise,
      new Promise<null>((resolve) => {
        waitTimer = setTimeout(() => resolve(null), LIVE_START_HTTP_WAIT_MS);
      })
    ]);
    if (waitTimer) clearTimeout(waitTimer);

    if (outcome === null) {
      const connectingStatus = agent.getStatus();
      const nativeAudioPlayback = emitLiveState();
      sendJson(res, 200, {
        ok: true,
        status: { ...connectingStatus, nativeAudioPlayback }
      });
      void outcomePromise.then((settled) => {
        if (!settled.ok) return;
        const current = agent.getStatus();
        if (
          current.serverInstanceId === settled.status.serverInstanceId &&
          current.sessionGeneration === settled.status.sessionGeneration
        ) {
          emitLiveState();
        }
      });
      return true;
    }

    if (!outcome.ok) {
      const current = agent.getStatus();
      const failureStatus =
        outcome.error instanceof LiveStartError ? outcome.error.status : current;
      const failureIsCurrent =
        current.serverInstanceId === failureStatus.serverInstanceId &&
        current.sessionGeneration === failureStatus.sessionGeneration;
      const cleanErr = sanitizeLiveErrorMessage(
        outcome.error instanceof Error ? outcome.error.message : String(outcome.error),
        [apiKey]
      );
      const nativeAudioPlayback = deps.hasNativeAudioClient?.() ?? false;
      if (failureIsCurrent) {
        emitLiveState();
      }
      sendJson(res, 502, {
        ok: false,
        error: cleanErr,
        status: { ...failureStatus, nativeAudioPlayback }
      });
      return true;
    }
    const currentAfterStart = agent.getStatus();
    const startIsCurrent =
      currentAfterStart.serverInstanceId === outcome.status.serverInstanceId &&
      currentAfterStart.sessionGeneration === outcome.status.sessionGeneration;
    const nativeAudioPlayback = deps.hasNativeAudioClient?.() ?? false;
    if (startIsCurrent) {
      emitLiveState();
    }
    sendJson(res, 200, {
      ok: true,
      status: { ...outcome.status, nativeAudioPlayback }
    });
    return true;
  }

  if (pathname === "/api/live/stop" && method === "POST") {
    const agent = resolveLiveCompanionAgent(deps);
    const status = await agent.stop("stopped_via_api");
    const nativeAudioPlayback = deps.hasNativeAudioClient?.() ?? false;
    const current = agent.getStatus();
    const stopStillOwnsSession =
      current.serverInstanceId === status.serverInstanceId &&
      current.sessionGeneration === status.sessionGeneration;
    if (stopStillOwnsSession) {
      deps.session?.emitEvent?.("live.stopped", { ...status, active: false, nativeAudioPlayback });
      deps.session?.emitEvent?.("live.state", { ...status, nativeAudioPlayback });
    }
    sendJson(res, 200, { ok: true, status: { ...status, nativeAudioPlayback } });
    return true;
  }

  if (pathname === "/api/live/barge-in" && method === "POST") {
    const agent = resolveLiveCompanionAgent(deps);
    if (!agent.getStatus().active) {
      sendJson(res, 409, {
        ok: false,
        error: "Live companion session is not active",
        status: agent.getStatus()
      });
      return true;
    }
    await agent.bargeIn();
    const status = agent.getStatus();
    const nativeAudioPlayback = deps.hasNativeAudioClient?.() ?? false;
    deps.session?.emitEvent?.("live.state", { ...status, bargeIn: true, nativeAudioPlayback });
    sendJson(res, 200, { ok: true, status: { ...status, nativeAudioPlayback } });
    return true;
  }

  if (pathname === "/api/live/text" && method === "POST") {
    const body = await safeReadBody(req, res, readJsonBody, sendJson);
    if (!body) return true;

    const text = typeof body.text === "string" ? body.text.trim() : "";
    if (!text) {
      sendJson(res, 400, {
        ok: false,
        error: "Non-empty 'text' field is required"
      });
      return true;
    }

    const agent = resolveLiveCompanionAgent(deps);
    const current = agent.getStatus();
    if (!current.active || current.state !== "connected") {
      sendJson(res, 409, {
        ok: false,
        error: "Live companion session is not connected",
        status: current
      });
      return true;
    }

    try {
      await agent.sendText(text);
      sendJson(res, 200, { ok: true, status: agent.getStatus() });
    } catch (err) {
      const apiKey = current.provider
        ? resolveProviderApiKey(current.provider, settings, env)
        : "";
      const cleanErr = sanitizeLiveErrorMessage(
        err instanceof Error ? err.message : String(err),
        apiKey ? [apiKey] : []
      );
      sendJson(res, 400, { ok: false, error: cleanErr, status: agent.getStatus() });
    }
    return true;
  }

  if (pathname === "/api/live/mic" && method === "POST") {
    const body = await safeReadBody(req, res, readJsonBody, sendJson);
    if (!body) return true;

    if (typeof body.enabled !== "boolean") {
      sendJson(res, 400, {
        ok: false,
        error: "Boolean 'enabled' field is required"
      });
      return true;
    }

    const agent = resolveLiveCompanionAgent(deps);
    const current = agent.getStatus();
    const payloadInstanceId =
      typeof body.serverInstanceId === "string" ? body.serverInstanceId.trim() : "";
    if (
      (typeof body.sessionGeneration === "number" &&
        body.sessionGeneration !== current.sessionGeneration) ||
      (payloadInstanceId && payloadInstanceId !== current.serverInstanceId)
    ) {
      sendJson(res, 409, {
        ok: false,
        error: "Live session has changed",
        status: current
      });
      return true;
    }
    if (!current.active) {
      sendJson(res, 409, {
        ok: false,
        error: "Live companion session is not active",
        status: current
      });
      return true;
    }

    const status = agent.setMicEnabled(body.enabled);
    const nativeAudioPlayback = deps.hasNativeAudioClient?.() ?? false;
    deps.session?.emitEvent?.("live.state", {
      ...status,
      nativeAudioPlayback,
      eventType: body.enabled ? "mic_started" : "mic_stopped"
    });
    sendJson(res, 200, { ok: true, status: { ...status, nativeAudioPlayback } });
    return true;
  }

  if (pathname === "/api/live/audio" && method === "POST") {
    const body = await safeReadBody(req, res, readJsonBody, sendJson);
    if (!body) return true;

    const rawAudio =
      typeof body.audio === "string"
        ? body.audio.trim()
        : typeof body.pcm16Base64 === "string"
          ? body.pcm16Base64.trim()
          : "";
    if (!rawAudio || !/^[A-Za-z0-9+/=]+$/.test(rawAudio) || Buffer.from(rawAudio, "base64").length < 2) {
      sendJson(res, 400, {
        ok: false,
        error: "Valid non-empty base64 PCM16 'audio' field is required"
      });
      return true;
    }

    let sampleRateHz = 24000;
    if (body.sampleRateHz !== undefined) {
      if (
        typeof body.sampleRateHz !== "number" ||
        !Number.isFinite(body.sampleRateHz) ||
        body.sampleRateHz < 8000 ||
        body.sampleRateHz > 48000
      ) {
        sendJson(res, 400, {
          ok: false,
          error: "Field 'sampleRateHz' must be a number between 8000 and 48000"
        });
        return true;
      }
      sampleRateHz = Math.round(body.sampleRateHz);
    }

    const agent = resolveLiveCompanionAgent(deps);
    const current = agent.getStatus();
    const payloadInstanceId =
      typeof body.serverInstanceId === "string" ? body.serverInstanceId.trim() : "";
    if (
      (typeof body.sessionGeneration === "number" &&
        body.sessionGeneration !== current.sessionGeneration) ||
      (payloadInstanceId && payloadInstanceId !== current.serverInstanceId)
    ) {
      sendJson(res, 409, {
        ok: false,
        error: "Live session has changed",
        status: current
      });
      return true;
    }
    if (!current.active || current.state !== "connected") {
      sendJson(res, 409, {
        ok: false,
        error: "Live companion session is not connected",
        status: current
      });
      return true;
    }
    if (!current.micEnabled) {
      sendJson(res, 409, {
        ok: false,
        error: "Live companion microphone is not enabled",
        status: current
      });
      return true;
    }

    const accepted = agent.pushAudioChunk(
      { pcm16Base64: rawAudio, sampleRateHz },
      sampleRateHz
    );
    sendJson(res, accepted ? 200 : 409, {
      ok: accepted,
      accepted,
      sampleRateHz,
      status: agent.getStatus()
    });
    return true;
  }

  return false;
}

/**
 * Creates a bound HTTP handler for Live Companion routes.
 */
export function createLiveRoutesRouter(deps: LiveRoutesDeps = {}) {
  return (req: http.IncomingMessage, res: http.ServerResponse, urlObj?: URL) =>
    handleLiveRoutesRequest(req, res, urlObj ? { ...deps, urlObj } : deps);
}
