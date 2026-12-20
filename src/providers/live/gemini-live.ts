// Google Gemini Live Bidirectional Multimodal Adapter (BidiGenerateContent WebSocket)
// Supports 16kHz PCM16 audio input, <=1 FPS JPEG video frames, 24kHz audio output,
// and non-blocking delegate_desktop_task function calling.

import {
  BaseLiveWsAdapter,
  buildLiveSystemInstruction,
  DELEGATE_DESKTOP_TASK_TOOL,
  INSPECT_SCREEN_HD_TOOL,
  isRecoverableLiveError,
  normalizeAudioInput,
  parseToolCallArgs,
  sanitizeLiveErrorMessage,
  stripDataUrlPrefix,
  type LiveAudioChunkInput,
  type LiveConnectConfig,
  type LiveProviderKind,
  type LiveToolResult,
  type LiveVideoFrameInput
} from "./types.js";

export const DEFAULT_GEMINI_LIVE_MODEL = "gemini-2.5-flash-live";
export const DEFAULT_GEMINI_LIVE_BASE_URL =
  "https://generativelanguage.googleapis.com";
export const GEMINI_LIVE_MAX_VIDEO_FPS = 1;

export function deriveGeminiLiveWsUrl(baseUrl: string, apiKey: string): string {
  const cleaned = baseUrl.trim().replace(/\/+$/, "");
  const wsBase = cleaned
    .replace(/^https:\/\//i, "wss://")
    .replace(/^http:\/\//i, "ws://");

  if (wsBase.includes("BidiGenerateContent")) {
    const sep = wsBase.includes("?") ? "&" : "?";
    return `${wsBase}${sep}key=${encodeURIComponent(apiKey)}`;
  }

  return (
    `${wsBase}/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent` +
    `?key=${encodeURIComponent(apiKey)}`
  );
}

function parsePcmSampleRate(mimeType: string | undefined, fallback = 24000): number {
  if (!mimeType) return fallback;
  const match = mimeType.match(/rate=(\d+)/i);
  if (!match) return fallback;
  const parsed = Number(match[1]);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export class GeminiLiveAdapter extends BaseLiveWsAdapter {
  readonly kind: LiveProviderKind = "gemini-live";
  private setupSent = false;

  constructor(config: Partial<LiveConnectConfig> = {}) {
    super({
      ...config,
      defaultModel: DEFAULT_GEMINI_LIVE_MODEL,
      defaultBaseUrl: DEFAULT_GEMINI_LIVE_BASE_URL,
      defaultMaxVideoFps: GEMINI_LIVE_MAX_VIDEO_FPS
    });
  }

  async connect(config?: Partial<LiveConnectConfig>): Promise<void> {
    this.applyConnectOverrides(config);
    if (!this.apiKey) {
      throw new Error("GEMINI_API_KEY is not configured for gemini-live.");
    }
    if (this.isConnected()) {
      return;
    }

    this.setupSent = false;
    this.lastVideoFrameSentAt = -Infinity;
    const wsUrl = deriveGeminiLiveWsUrl(this.baseUrl, this.apiKey);

    await this.openSocket(
      wsUrl,
      {
        headers: {
          "x-goog-api-key": this.apiKey
        }
      },
      () => {
        const modelResource = this._model.startsWith("models/")
          ? this._model
          : `models/${this._model}`;
        const setupPayload = {
          setup: {
            model: modelResource,
            generationConfig: {
              responseModalities: ["AUDIO"],
              speechConfig: {
                voiceConfig: {
                  prebuiltVoiceConfig: {
                    voiceName: this.voiceName || "Aoede"
                  }
                }
              }
            },
            systemInstruction: {
              parts: [
                {
                  text: buildLiveSystemInstruction(
                    this.language,
                    this.systemInstruction
                  )
                }
              ]
            },
            tools: [
              {
                functionDeclarations: [
                  {
                    name: DELEGATE_DESKTOP_TASK_TOOL.name,
                    description: DELEGATE_DESKTOP_TASK_TOOL.description,
                    parameters: {
                      type: "OBJECT",
                      properties: {
                        instruction: {
                          type: "STRING",
                          description:
                            DELEGATE_DESKTOP_TASK_TOOL.parameters.properties.instruction
                              .description
                        },
                        urgency: {
                          type: "STRING",
                          description:
                            DELEGATE_DESKTOP_TASK_TOOL.parameters.properties.urgency
                              .description
                        }
                      },
                      required: ["instruction"]
                    }
                  },
                  {
                    name: INSPECT_SCREEN_HD_TOOL.name,
                    description: INSPECT_SCREEN_HD_TOOL.description,
                    parameters: {
                      type: "OBJECT",
                      properties: {
                        question: {
                          type: "STRING",
                          description:
                            INSPECT_SCREEN_HD_TOOL.parameters.properties.question
                              .description
                        },
                        display: {
                          type: "STRING",
                          description:
                            INSPECT_SCREEN_HD_TOOL.parameters.properties.display
                              .description
                        }
                      },
                      required: ["question"]
                    }
                  }
                ]
              }
            ],
            inputAudioTranscription: {},
            outputAudioTranscription: {}
          }
        };
        this.sendJson(setupPayload);
        this.setupSent = true;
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
    const rate = normalized.sampleRateHz || 16000;

    this.sendJson({
      realtimeInput: {
        mediaChunks: [
          {
            mimeType: `audio/pcm;rate=${rate}`,
            data: normalized.pcm16Base64
          }
        ]
      }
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

    const effectiveMaxFps = Math.min(this.maxVideoFps, GEMINI_LIVE_MAX_VIDEO_FPS);
    const now = typeof frame === "string" ? Date.now() : frame.timestamp ?? Date.now();
    if (!this.checkVideoRateLimit(effectiveMaxFps, now)) {
      return false;
    }

    const rawData = typeof frame === "string" ? frame : frame.data;
    const fallbackMime =
      typeof frame !== "string" && frame.mimeType
        ? frame.mimeType
        : mimeType ?? "image/jpeg";
    const stripped = stripDataUrlPrefix(rawData, fallbackMime);
    if (!stripped.base64) return false;

    return this.sendJson({
      realtimeInput: {
        mediaChunks: [
          {
            mimeType: stripped.mimeType,
            data: stripped.base64
          }
        ]
      }
    });
  }

  sendText(text: string): void {
    if (!this.isConnected()) {
      throw new Error("gemini-live is not connected");
    }
    const trimmed = text.trim();
    if (!trimmed) return;
    this.sendJson({
      clientContent: {
        turns: [
          {
            role: "user",
            parts: [{ text: trimmed }]
          }
        ],
        turnComplete: true
      }
    });
  }

  bargeIn(): void {
    const now = Date.now();
    this.emit({
      type: "barge_in",
      reason: "user_barge_in",
      timestamp: now
    });
    if (this.isConnected()) {
      this.sendJson({
        clientContent: {
          turns: [],
          turnComplete: false
        }
      });
    }
  }

  sendToolResult(result: LiveToolResult): void {
    if (!this.isConnected()) return;
    const responsePayload =
      typeof result.output === "string"
        ? { ok: result.ok, result: result.output }
        : { ok: result.ok, ...result.output };

    this.sendJson({
      toolResponse: {
        functionResponses: [
          {
            id: result.callId,
            name: result.name,
            response: responsePayload
          }
        ]
      }
    });
  }

  hasSentSetup(): boolean {
    return this.setupSent;
  }

  private handleServerMessage(rawText: string): void {
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(rawText) as Record<string, unknown>;
    } catch {
      return;
    }

    const now = Date.now();

    if (payload.error && typeof payload.error === "object") {
      const errObj = payload.error as Record<string, unknown>;
      const rawMsg =
        typeof errObj.message === "string" ? errObj.message : "Gemini Live error";
      const code = typeof errObj.status === "string" ? errObj.status : undefined;
      const cleanMsg = sanitizeLiveErrorMessage(rawMsg, [this.apiKey]);
      this.emit({
        type: "error",
        message: cleanMsg,
        code,
        recoverable: isRecoverableLiveError(code, cleanMsg),
        timestamp: now
      });
      return;
    }

    const serverContent = payload.serverContent as Record<string, unknown> | undefined;
    if (serverContent) {
      const turnComplete = Boolean(serverContent.turnComplete);

      if (serverContent.interrupted === true) {
        this.emit({
          type: "barge_in",
          reason: "server_interrupted",
          timestamp: now
        });
      }

      const inputTx = serverContent.inputTranscription as
        | Record<string, unknown>
        | undefined;
      if (inputTx && typeof inputTx.text === "string" && inputTx.text.trim()) {
        this.emit({
          type: "transcript",
          text: inputTx.text,
          final: turnComplete,
          role: "user",
          timestamp: now
        });
      }

      const outputTx = serverContent.outputTranscription as
        | Record<string, unknown>
        | undefined;
      if (outputTx && typeof outputTx.text === "string" && outputTx.text.trim()) {
        this.emit({
          type: "assistant_text",
          text: outputTx.text,
          final: turnComplete,
          timestamp: now
        });
      }

      const modelTurn = serverContent.modelTurn as
        | { parts?: Array<Record<string, unknown>> }
        | undefined;
      if (Array.isArray(modelTurn?.parts)) {
        for (const part of modelTurn.parts) {
          if (typeof part.text === "string" && part.text.trim()) {
            this.emit({
              type: "assistant_text",
              text: part.text,
              final: turnComplete,
              timestamp: now
            });
          }
          const inlineData = part.inlineData as
            | { mimeType?: string; data?: string }
            | undefined;
          if (
            inlineData &&
            typeof inlineData.data === "string" &&
            inlineData.data.length > 0 &&
            (!inlineData.mimeType || inlineData.mimeType.startsWith("audio/"))
          ) {
            this.emit({
              type: "audio_out",
              audioBase64: inlineData.data,
              sampleRateHz: parsePcmSampleRate(inlineData.mimeType, 24000),
              mimeType: inlineData.mimeType || "audio/pcm;rate=24000",
              timestamp: now
            });
          }
        }
      }
    }

    const toolCall = payload.toolCall as
      | { functionCalls?: Array<Record<string, unknown>> }
      | undefined;
    if (Array.isArray(toolCall?.functionCalls)) {
      for (const fn of toolCall.functionCalls) {
        const name = String(fn.name ?? DELEGATE_DESKTOP_TASK_TOOL.name);
        const callId = String(fn.id ?? `gemini_call_${now}`);
        const args = parseToolCallArgs(fn.args);
        this.emit({
          type: "tool_call",
          callId,
          name,
          args,
          timestamp: now
        });
      }
    }
  }
}
