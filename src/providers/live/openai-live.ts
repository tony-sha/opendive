// OpenAI Realtime Bidirectional Multimodal Adapter
// Supports server_vad real-time barge-in, change-gated input_image frame injection (<= 0.5 FPS),
// rolling image item eviction to prevent context explosion, and delegate_desktop_task tool calls.

import {
  BaseLiveWsAdapter,
  buildLiveSystemInstruction,
  computeLiveFrameHash,
  LIVE_COMPANION_TOOLS,
  normalizeAudioInput,
  parseRealtimeStyleServerEvents,
  resamplePcm16Base64,
  toImageDataUrl,
  type LiveAudioChunkInput,
  type LiveConnectConfig,
  type LiveProviderKind,
  type LiveToolResult,
  type LiveVideoFrameInput
} from "./types.js";

export const DEFAULT_OPENAI_LIVE_MODEL = "gpt-realtime";
export const DEFAULT_OPENAI_LIVE_BASE_URL = "https://api.openai.com/v1";
export const OPENAI_LIVE_MAX_VIDEO_FPS = 0.5;
export const OPENAI_LIVE_DEFAULT_MAX_IMAGE_CONTEXT = 12;

export function deriveOpenAILiveWsUrl(baseUrl: string, model: string): string {
  const cleaned = baseUrl.trim().replace(/\/+$/, "");
  const wsBase = cleaned
    .replace(/^https:\/\//i, "wss://")
    .replace(/^http:\/\//i, "ws://");
  if (wsBase.includes("/realtime")) {
    const sep = wsBase.includes("?") ? "&" : "?";
    return `${wsBase}${sep}model=${encodeURIComponent(model)}`;
  }
  return `${wsBase}/realtime?model=${encodeURIComponent(model)}`;
}

export interface OpenAILiveConfig extends LiveConnectConfig {
  /** Max rolling input_image items kept in Realtime conversation context (default 12) */
  maxImageItemsInContext?: number;
}

export class OpenAILiveAdapter extends BaseLiveWsAdapter {
  readonly kind: LiveProviderKind = "openai-realtime";
  private lastSentImageHash: string | null = null;
  private imageSeq = 0;
  private readonly sentImageItemIds: string[] = [];
  private readonly maxImageItemsInContext: number;

  constructor(config: Partial<OpenAILiveConfig> = {}) {
    super({
      ...config,
      defaultModel: DEFAULT_OPENAI_LIVE_MODEL,
      defaultBaseUrl: DEFAULT_OPENAI_LIVE_BASE_URL,
      defaultMaxVideoFps: OPENAI_LIVE_MAX_VIDEO_FPS
    });
    this.maxImageItemsInContext =
      typeof config.maxImageItemsInContext === "number" &&
      config.maxImageItemsInContext >= 1
        ? Math.floor(config.maxImageItemsInContext)
        : OPENAI_LIVE_DEFAULT_MAX_IMAGE_CONTEXT;
  }

  async connect(config?: Partial<LiveConnectConfig>): Promise<void> {
    this.applyConnectOverrides(config);
    if (!this.apiKey) {
      throw new Error("OPENAI_API_KEY is not configured for openai-realtime.");
    }
    if (this.isConnected()) {
      return;
    }

    this.lastVideoFrameSentAt = -Infinity;
    this.lastSentImageHash = null;
    this.imageSeq = 0;
    this.sentImageItemIds.length = 0;

    const wsUrl = deriveOpenAILiveWsUrl(this.baseUrl, this._model);

    await this.openSocket(
      wsUrl,
      {
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          "OpenAI-Beta": "realtime=v1"
        }
      },
      () => {
        this.sendJson({
          type: "session.update",
          session: {
            modalities: ["audio", "text"],
            ...(this.voiceName ? { voice: this.voiceName } : {}),
            instructions: buildLiveSystemInstruction(
              this.language,
              this.systemInstruction
            ),
            input_audio_format: "pcm16",
            output_audio_format: "pcm16",
            input_audio_transcription: { model: "whisper-1" },
            turn_detection: {
              type: "server_vad",
              threshold: 0.5,
              prefix_padding_ms: 250,
              silence_duration_ms: 450,
              create_response: true,
              interrupt_response: true
            },
            tools: LIVE_COMPANION_TOOLS.map((tool) => ({
              type: "function",
              name: tool.name,
              description: tool.description,
              parameters: tool.parameters
            })),
            tool_choice: "auto"
          }
        });
      },
      (rawText) => this.handleServerMessage(rawText)
    );
  }

  sendAudioChunk(
    chunk: LiveAudioChunkInput | string,
    sampleRateHz?: number
  ): void {
    if (!this.isConnected()) return;
    const normalized = normalizeAudioInput(chunk, sampleRateHz ?? 24000);
    if (!normalized.pcm16Base64) return;
    const audio = resamplePcm16Base64(normalized.pcm16Base64, normalized.sampleRateHz, 24000);
    this.sendJson({
      type: "input_audio_buffer.append",
      audio
    });
  }

  sendVideoFrame(
    frame: LiveVideoFrameInput | string,
    mimeType?: string
  ): boolean {
    if (!this.isConnected()) return false;
    if (typeof frame !== "string" && frame.privacyBlocked) {
      return false;
    }

    const rawData = typeof frame === "string" ? frame : frame.data;
    if (!rawData || !rawData.trim()) return false;

    const frameHash =
      typeof frame !== "string" && frame.frameHash
        ? frame.frameHash
        : computeLiveFrameHash(rawData);
    const isKeepalive = typeof frame !== "string" && frame.keepalive === true;

    // Change-gating: skip unchanged visual frames unless explicitly marked keepalive
    if (!isKeepalive && this.lastSentImageHash === frameHash) {
      return false;
    }

    // Hard ceiling of 0.5 FPS (min 2000ms between frames) to prevent context explosion
    const effectiveMaxFps = Math.min(this.maxVideoFps, OPENAI_LIVE_MAX_VIDEO_FPS);
    const now = typeof frame === "string" ? Date.now() : frame.timestamp ?? Date.now();
    if (!this.checkVideoRateLimit(effectiveMaxFps, now)) {
      return false;
    }

    const imageUrl = toImageDataUrl(frame, mimeType ?? "image/jpeg");

    // Evict oldest image item if rolling context limit reached
    while (this.sentImageItemIds.length >= this.maxImageItemsInContext) {
      const oldestId = this.sentImageItemIds.shift();
      if (oldestId) {
        this.sendJson({
          type: "conversation.item.delete",
          item_id: oldestId
        });
      }
    }

    this.imageSeq += 1;
    const itemId = `live_img_${this.imageSeq}`;
    const sent = this.sendJson({
      type: "conversation.item.create",
      item: {
        id: itemId,
        type: "message",
        role: "user",
        content: [
          {
            type: "input_image",
            image_url: imageUrl
          }
        ]
      }
    });

    if (sent) {
      this.lastSentImageHash = frameHash;
      this.sentImageItemIds.push(itemId);
    }
    return sent;
  }

  sendText(text: string): void {
    if (!this.isConnected()) {
      throw new Error("openai-realtime is not connected");
    }
    const trimmed = text.trim();
    if (!trimmed) return;
    this.sendJson({
      type: "conversation.item.create",
      item: {
        type: "message",
        role: "user",
        content: [
          {
            type: "input_text",
            text: trimmed
          }
        ]
      }
    });
    this.sendJson({ type: "response.create" });
  }

  bargeIn(): void {
    this.emit({
      type: "barge_in",
      reason: "user_barge_in",
      timestamp: Date.now()
    });
    if (this.isConnected()) {
      this.sendJson({ type: "response.cancel" });
      this.sendJson({ type: "input_audio_buffer.clear" });
    }
  }

  sendToolResult(result: LiveToolResult): void {
    if (!this.isConnected()) return;
    const output =
      typeof result.output === "string"
        ? result.output
        : JSON.stringify({ ok: result.ok, ...result.output });
    this.sendJson({
      type: "conversation.item.create",
      item: {
        type: "function_call_output",
        call_id: result.callId,
        output
      }
    });
    this.sendJson({ type: "response.create" });
  }

  getActiveImageContextCount(): number {
    return this.sentImageItemIds.length;
  }

  private handleServerMessage(rawText: string): void {
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(rawText) as Record<string, unknown>;
    } catch {
      return;
    }
    const events = parseRealtimeStyleServerEvents(payload, [this.apiKey]);
    for (const ev of events) {
      this.emit(ev);
    }
  }
}
