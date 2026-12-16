// Anthropic Claude Multimodal Streaming Vision Planner (Direct Fetch SSE, Zero SDK)

import { formatProviderHttpError, joinUrlPath, proxyFetch } from "./http.js";
import {
  buildOpenDiveSystemPrompt,
  extractPrunedTurnMessages,
  type PlanRequest,
  type PlannerProvider
} from "./types.js";

export class AnthropicProvider implements PlannerProvider {
  readonly id: string;
  readonly name: string;
  private readonly model: string;
  private readonly apiKey: string;
  private readonly baseUrl: string;

  constructor(model: string, apiKey: string, baseUrl = "https://api.anthropic.com/v1") {
    this.model = model;
    this.apiKey = apiKey;
    this.baseUrl = baseUrl.replace(/\/$/, "");
    this.id = `anthropic:${model}`;
    this.name = `Anthropic (${model})`;
  }

  async *streamPlan(req: PlanRequest): AsyncIterable<string> {
    if (!this.apiKey) throw new Error("ANTHROPIC_API_KEY is not configured.");
    const systemPrompt = req.systemPromptOverride?.trim()
      ? req.systemPromptOverride
      : buildOpenDiveSystemPrompt(req);
    const content: Array<Record<string, unknown>> = [];

    if (req.snapshot.frameDataUrl && !req.snapshot.privacyBlocked) {
      const m = req.snapshot.frameDataUrl.match(/^data:(image\/[a-zA-Z+]+);base64,(.+)$/);
      if (m) {
        content.push({
          type: "image",
          source: { type: "base64", media_type: m[1], data: m[2] }
        });
      }
    }
    content.push({ type: "text", text: req.prompt });

    const priorTurns = extractPrunedTurnMessages(req.conversationMessages).map((m) => ({
      role: m.role,
      content: m.text
    }));

    const res = await proxyFetch(joinUrlPath(this.baseUrl, "/messages"), {
      method: "POST",
      signal: req.signal,
      headers: {
        "Content-Type": "application/json",
        "x-api-key": this.apiKey,
        "anthropic-version": "2023-06-01"
      },
      body: JSON.stringify({
        model: this.model,
        max_tokens: req.maxTokens ?? 512,
        stream: true,
        system: systemPrompt,
        messages: [...priorTurns, { role: "user", content }]
      })
    });

    if (!res.ok || !res.body) {
      const errText = await res.text().catch(() => res.statusText);
      throw formatProviderHttpError("Anthropic", this.model, res.status, errText);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let sseBuf = "";
    let inputTokens = 0;
    let outputTokens = 0;

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      sseBuf += decoder.decode(value, { stream: true });
      const lines = sseBuf.split("\n");
      sseBuf = lines.pop() ?? "";
      for (const raw of lines) {
        if (!raw.startsWith("data:")) continue;
        try {
          const ev = JSON.parse(raw.slice(5).trim()) as {
            type?: string;
            delta?: { type?: string; text?: string };
            message?: { usage?: { input_tokens?: number; output_tokens?: number } };
            usage?: { input_tokens?: number; output_tokens?: number };
          };
          if (ev.type === "message_start" && ev.message?.usage) {
            if (typeof ev.message.usage.input_tokens === "number") {
              inputTokens = Math.max(inputTokens, ev.message.usage.input_tokens);
            }
            if (typeof ev.message.usage.output_tokens === "number") {
              outputTokens = Math.max(outputTokens, ev.message.usage.output_tokens);
            }
          } else if (ev.type === "message_delta" && ev.usage) {
            if (typeof ev.usage.input_tokens === "number") {
              inputTokens = Math.max(inputTokens, ev.usage.input_tokens);
            }
            if (typeof ev.usage.output_tokens === "number") {
              outputTokens = Math.max(outputTokens, ev.usage.output_tokens);
            }
          } else if (ev.type === "content_block_delta" && ev.delta?.text) {
            yield ev.delta.text;
          }
        } catch {
          // Ignore non-JSON lines
        }
      }
    }

    if (req.onUsage && (inputTokens > 0 || outputTokens > 0)) {
      req.onUsage({ inputTokens, outputTokens });
    }
  }
}
