// Aliyun DashScope Qwen-Omni-Realtime Bidirectional Multimodal Adapter
// Supports Semantic VAD, streaming PCM16 audio, continuous JPEG video frames,
// and non-blocking delegate_desktop_task tool calls.

import {
  BaseLiveWsAdapter,
  buildLiveSystemInstruction,
  LIVE_COMPANION_TOOLS,
  normalizeAudioInput,
  parseRealtimeStyleServerEvents,
  resamplePcm16Base64,
  stripDataUrlPrefix,
  type LiveAudioChunkInput,
  type LiveConnectConfig,
  type LiveProviderKind,
  type LiveToolResult,
  type LiveVideoFrameInput
} from "./types.js";

export const DEFAULT_QWEN_OMNI_MODEL = "qwen3.8-omni-flash-realtime";
export const DEFAULT_QWEN_OMNI_BASE_URL =
  "https://dashscope.aliyuncs.com/api-ws/v1/realtime";
export const QWEN_OMNI_DEFAULT_VIDEO_FPS = 1;
export const QWEN_OMNI_MAX_IMAGE_FRAME_BYTES = 240_000;

export function deriveQwenOmniWsUrl(baseUrl: string, model: string): string {
  const cleaned = baseUrl.trim().replace(/\/+$/, "");
  const wsBase = cleaned
    .replace(/^https:\/\//i, "wss://")
    .replace(/^http:\/\//i, "ws://");
  const sep = wsBase.includes("?") ? "&" : "?";
  return `${wsBase}${sep}model=${encodeURIComponent(model)}`;
}

export class QwenOmniLiveAdapter extends BaseLiveWsAdapter {
  readonly kind: LiveProviderKind = "qwen-omni-realtime";
  private sessionUpdated = false;
  private hasSentAudioChunk = false;
  private readonly emittedToolCallIds = new Set<string>();

  constructor(config: Partial<LiveConnectConfig> = {}) {
    super({
      ...config,
      defaultModel: DEFAULT_QWEN_OMNI_MODEL,
      defaultBaseUrl: DEFAULT_QWEN_OMNI_BASE_URL,
      defaultMaxVideoFps: QWEN_OMNI_DEFAULT_VIDEO_FPS
    });
  }

  protected override requiresProtocolConfirmation(): boolean {
    return true;
  }

  async connect(config?: Partial<LiveConnectConfig>): Promise<void> {
    this.applyConnectOverrides(config);
    if (!this.apiKey) {
      throw new Error(
        "DASHSCOPE_API_KEY is not configured for qwen-omni-realtime."
      );
    }
    if (this.isConnected()) {
      return;
    }

    this.lastVideoFrameSentAt = -Infinity;
    this.sessionUpdated = false;
    this.hasSentAudioChunk = false;
    this.emittedToolCallIds.clear();
    const wsUrl = deriveQwenOmniWsUrl(this.baseUrl, this._model);

    await this.openSocket(
      wsUrl,
      {
        headers: {
          Authorization: `Bearer ${this.apiKey}`
        }
      },
      () => {
        const explicitVoice = this.voiceName?.trim();
        this.sendJson({
          event_id: `qwen_init_${Date.now()}`,
          type: "session.update",
          session: {
            modalities: ["text", "audio"],
            ...(explicitVoice ? { voice: explicitVoice } : {}),
            input_audio_format: "pcm16",
            output_audio_format: "pcm16",
            input_audio_transcription: {
              model: "gummy-realtime-v1"
            },
            turn_detection: {
              type: "semantic_vad",
              eagerness: "medium",
              create_response: true,
              interrupt_response: true
            },
            instructions: buildLiveSystemInstruction(
              this.language,
              this.systemInstruction
            ),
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
    const normalized = normalizeAudioInput(chunk, sampleRateHz ?? 16000);
    if (!normalized.pcm16Base64) return;
    const audio = resamplePcm16Base64(normalized.pcm16Base64, normalized.sampleRateHz, 16000);
    this.sendJson({
      type: "input_audio_buffer.append",
      audio
    });
    this.hasSentAudioChunk = true;
  }

  sendVideoFrame(
    frame: LiveVideoFrameInput | string,
    mimeType?: string
  ): boolean {
    if (!this.isConnected()) return false;
    if (!this.sessionUpdated) {
      return false;
    }
    if (typeof frame !== "string" && frame.privacyBlocked) {
      return false;
    }

    const rawData = typeof frame === "string" ? frame : frame.data;
    const fallbackMime =
      typeof frame !== "string" && frame.mimeType
        ? frame.mimeType
        : mimeType ?? "image/jpeg";
    const stripped = stripDataUrlPrefix(rawData, fallbackMime);
    if (!stripped.base64) return false;

    let payloadObj = {
      type: "input_image_buffer.append",
      image: stripped.base64
    };
    const payloadJson = JSON.stringify(payloadObj);
    if (Buffer.byteLength(payloadJson, "utf8") > QWEN_OMNI_MAX_IMAGE_FRAME_BYTES) {
      const fallbackRaw = typeof frame !== "string" ? frame.fallbackData : undefined;
      if (fallbackRaw && fallbackRaw.trim()) {
        const strippedFallback = stripDataUrlPrefix(fallbackRaw, fallbackMime);
        if (strippedFallback.base64) {
          const fallbackPayloadObj = {
            type: "input_image_buffer.append",
            image: strippedFallback.base64
          };
          if (Buffer.byteLength(JSON.stringify(fallbackPayloadObj), "utf8") <= QWEN_OMNI_MAX_IMAGE_FRAME_BYTES) {
            payloadObj = fallbackPayloadObj;
          } else {
            return false;
          }
        } else {
          return false;
        }
      } else {
        return false;
      }
    }

    const now = typeof frame === "string" ? Date.now() : frame.timestamp ?? Date.now();
    if (!this.checkVideoRateLimit(this.maxVideoFps, now)) {
      return false;
    }

    // DashScope rejects input_image_buffer.append if no audio chunk has been sent on the connection yet.
    if (!this.hasSentAudioChunk) {
      this.sendJson({
        type: "input_audio_buffer.append",
        audio: Buffer.alloc(3200).toString("base64")
      });
      this.hasSentAudioChunk = true;
    }

    return this.sendJson(payloadObj);
  }

  sendText(text: string): void {
    if (!this.isConnected()) {
      throw new Error("qwen-omni-realtime is not connected");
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
      this.hasSentAudioChunk = false;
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

  override async close(reason = "session_closed"): Promise<void> {
    this.sessionUpdated = false;
    this.hasSentAudioChunk = false;
    this.emittedToolCallIds.clear();
    await super.close(reason);
  }

  private handleServerMessage(rawText: string): void {
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(rawText) as Record<string, unknown>;
    } catch {
      return;
    }
    const msgType = String(payload.type ?? "");
    if (msgType === "session.updated") {
      const wasUpdated = this.sessionUpdated;
      this.sessionUpdated = true;
      if (!wasUpdated) {
        this.markProtocolReady();
      }
    } else if (
      msgType === "input_audio_buffer.cleared" ||
      msgType === "input_audio_buffer.committed" ||
      msgType === "response.done"
    ) {
      this.hasSentAudioChunk = false;
    }
    const events = parseRealtimeStyleServerEvents(payload, [this.apiKey]);
    for (const ev of events) {
      if (ev.type === "tool_call") {
        if (this.emittedToolCallIds.has(ev.callId)) {
          continue;
        }
        if (this.emittedToolCallIds.size > 512) {
          this.emittedToolCallIds.clear();
        }
        this.emittedToolCallIds.add(ev.callId);
      }
      this.emit(ev);
    }
  }
}
