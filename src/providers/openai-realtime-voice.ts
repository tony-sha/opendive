// OpenAI Realtime API Bidirectional Voice Bridge (24kHz PCM16 Mono)
// Connects to wss://<api>/v1/realtime?model=gpt-realtime with server_vad + barge-in.
// Streams native macOS AVAudioEngine PCM chunks in, streams Realtime spoken PCM out,
// and dispatches spoken intents directly into DesktopSession (powered by gpt-6.1-terra) via tool calling.

import WebSocket from "ws";
import type { DesktopSession } from "../core/session.js";

export interface RealtimeVoiceCallbacks {
  onVoiceState(state: {
    state: "idle" | "listening" | "speaking" | "error";
    realtimeConnected: boolean;
    transcript?: string;
    message?: string;
  }): void;
  onOutputAudioDelta(base64Pcm16: string): void;
}

export function deriveRealtimeWsUrl(baseUrl: string, model: string): string {
  const cleaned = baseUrl.replace(/\/$/, "");
  const wsBase = cleaned.replace(/^https:\/\//i, "wss://").replace(/^http:\/\//i, "ws://");
  return `${wsBase}/realtime?model=${encodeURIComponent(model)}`;
}

export class OpenAIRealtimeVoiceBridge {
  private ws: WebSocket | null = null;
  private connected = false;
  private active = false;

  constructor(
    private readonly session: DesktopSession,
    private readonly callbacks: RealtimeVoiceCallbacks
  ) {}

  isConnected(): boolean {
    return this.connected;
  }

  start(language = "zh"): void {
    this.stop();
    this.active = true;

    const settings = this.session.getSettings();
    const apiKey =
      settings.providerKeys?.openai ||
      settings.customApiKey ||
      process.env.OPENAI_API_KEY ||
      "";
    const baseUrl =
      settings.providerKeys?.openai
        ? process.env.OPENAI_BASE_URL || "https://api.openai.com/v1"
        : settings.customBaseUrl || process.env.OPENAI_BASE_URL || "https://api.openai.com/v1";
    const realtimeModel = process.env.OPENAI_REALTIME_MODEL || "gpt-realtime";

    if (!apiKey) {
      this.callbacks.onVoiceState({
        state: "listening",
        realtimeConnected: false,
        message: "未配置实时语音 Key，已自动使用 macOS 本地语音识别"
      });
      return;
    }

    const wsUrl = deriveRealtimeWsUrl(baseUrl, realtimeModel);
    try {
      const ws = new WebSocket(wsUrl, {
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "OpenAI-Beta": "realtime=v1"
        },
        handshakeTimeout: 5000
      });
      this.ws = ws;

      ws.on("open", () => {
        if (!this.active) {
          ws.close();
          return;
        }
        this.connected = true;
        ws.send(
          JSON.stringify({
            type: "session.update",
            session: {
              modalities: ["audio", "text"],
              instructions:
                language.startsWith("zh")
                  ? "你是 OpenDive 桌面语音助手，请使用简洁自然的中文回复。当用户要求你操作电脑、点击、输入、打开应用或在屏幕上画图标注时，立刻调用 execute_desktop_task 工具，不要空口回复。"
                  : "You are OpenDive desktop voice assistant. Immediately invoke execute_desktop_task whenever the user asks to control or annotate their computer.",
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
              tools: [
                {
                  type: "function",
                  name: "execute_desktop_task",
                  description:
                    "Execute a desktop automation, UI click/type/scroll, or on-screen Inkwash annotation task using the live macOS visual agent.",
                  parameters: {
                    type: "object",
                    properties: {
                      instruction: {
                        type: "string",
                        description: "The concrete user instruction to execute on the Mac desktop."
                      }
                    },
                    required: ["instruction"]
                  }
                }
              ],
              tool_choice: "auto"
            }
          })
        );

        this.callbacks.onVoiceState({
          state: "listening",
          realtimeConnected: true,
          message: "实时语音通道已连接 · 请直接说话（支持随时语音打断）"
        });
      });

      ws.on("message", async (raw) => {
        try {
          const ev = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
          const type = String(ev.type ?? "");

          if (type === "response.audio.delta" && typeof ev.delta === "string") {
            this.callbacks.onOutputAudioDelta(ev.delta);
          } else if (type === "input_audio_buffer.speech_started") {
            this.callbacks.onVoiceState({
              state: "listening",
              realtimeConnected: true,
              message: "正在聆听你的语音…"
            });
          } else if (
            type === "conversation.item.input_audio_transcription.completed" &&
            typeof ev.transcript === "string"
          ) {
            this.callbacks.onVoiceState({
              state: "listening",
              realtimeConnected: true,
              transcript: ev.transcript.trim()
            });
          } else if (type === "response.function_call_arguments.done") {
            const callId = String(ev.call_id ?? "");
            const argsRaw = String(ev.arguments ?? "{}");
            let instruction = "";
            try {
              instruction = String((JSON.parse(argsRaw) as { instruction?: string }).instruction ?? "");
            } catch {
              instruction = argsRaw;
            }
            if (instruction) {
              const res = await this.session.submitPrompt(instruction, "voice");
              const okCount = res.results.filter((r) => r.ok).length;
              if (ws.readyState === WebSocket.OPEN) {
                ws.send(
                  JSON.stringify({
                    type: "conversation.item.create",
                    item: {
                      type: "function_call_output",
                      call_id: callId,
                      output: JSON.stringify({
                        ok: true,
                        executedCommands: okCount,
                        totalCommands: res.results.length
                      })
                    }
                  })
                );
                ws.send(JSON.stringify({ type: "response.create" }));
              }
            }
          }
        } catch {
          // Ignore malformed Realtime frames
        }
      });

      ws.on("error", () => {
        this.connected = false;
        if (this.active) {
          this.callbacks.onVoiceState({
            state: "listening",
            realtimeConnected: false,
            message: "实时语音通道不可用，已自动切换为 macOS 本地语音识别"
          });
        }
      });

      ws.on("close", () => {
        this.connected = false;
      });
    } catch {
      this.connected = false;
      this.callbacks.onVoiceState({
        state: "listening",
        realtimeConnected: false,
        message: "已切换为 macOS 本地语音识别"
      });
    }
  }

  appendAudio(base64Pcm16: string): void {
    if (!this.connected || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(
      JSON.stringify({
        type: "input_audio_buffer.append",
        audio: base64Pcm16
      })
    );
  }

  stop(): void {
    this.active = false;
    if (this.ws) {
      try {
        if (this.ws.readyState === WebSocket.OPEN) {
          this.ws.send(JSON.stringify({ type: "input_audio_buffer.commit" }));
        }
        this.ws.close();
      } catch {
        // Ignore close errors
      }
      this.ws = null;
    }
    this.connected = false;
  }
}
