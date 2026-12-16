// OpenAI GPT-6.1 Terra Streaming Planner (Responses API + Chat Completions fallback)
// Uses official model ID `gpt-6.1-terra` (1.05M context, vision + computer use)
// Supports custom OPENAI_BASE_URL for corporate/gateway proxies.

import {
  formatProviderHttpError,
  isVisionUnsupportedError,
  joinUrlPath,
  proxyFetch
} from "./http.js";
import { isEffortParameterError, streamChatCompletionsSse } from "./openai-compat.js";
import {
  buildEffortFallbacks,
  buildOpenDiveSystemPrompt,
  extractPrunedTurnMessages,
  resolveReasoningEffort,
  type PlanRequest,
  type PlanUsage,
  type PlannerProvider
} from "./types.js";

class ResponsesEndpointFallbackError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ResponsesEndpointFallbackError";
  }
}

export function isResponsesEndpointUnsupportedError(status: number, errText: string): boolean {
  if (status === 404 || status === 405 || status === 501) return true;
  if (status !== 400) return false;
  if (isVisionUnsupportedError(status, errText)) return false;
  if (/reasoning|effort/i.test(errText) && !/responses|unknown\s*url|invalid\s*(?:path|url)|not\s*found/i.test(errText)) {
    return false;
  }
  return /unknown\s*url|invalid\s*(?:path|url)|not\s*found|unsupported|does\s*not\s*exist|unrecognized\s*request\s*url|no\s*route|responses/i.test(
    errText
  );
}

export interface OpenAITerraConfig {
  id: string;
  name: string;
  model: string;
  apiKey: string;
  baseUrl: string;
  preferResponsesApi?: boolean;
}

export class OpenAITerraProvider implements PlannerProvider {
  readonly id: string;
  readonly name: string;
  private readonly cfg: OpenAITerraConfig;

  constructor(cfg: OpenAITerraConfig) {
    this.id = cfg.id;
    this.name = cfg.name;
    this.cfg = cfg;
  }

  async *streamPlan(req: PlanRequest): AsyncIterable<string> {
    if (!this.cfg.apiKey) {
      throw new Error(
        "OPENAI_API_KEY is not set. Export OPENAI_API_KEY (and optional OPENAI_BASE_URL) or configure it in Settings."
      );
    }

    const useResponses = this.cfg.preferResponsesApi !== false;
    if (useResponses) {
      try {
        yield* this.streamViaResponsesApi(req);
        return;
      } catch (err) {
        if (!(err instanceof ResponsesEndpointFallbackError)) {
          const msg = err instanceof Error ? err.message : String(err);
          // If a third-party gateway doesn't implement /v1/responses (404/405/501 or 400 unsupported path), fall back seamlessly
          if (!/HTTP (404|405|501)/.test(msg)) {
            throw err;
          }
        }
      }
    }

    yield* streamChatCompletionsSse({
      name: this.name,
      baseUrl: this.cfg.baseUrl,
      apiKey: this.cfg.apiKey,
      model: this.cfg.model,
      maxTokens: req.maxTokens ?? 1024,
      imageDetail: req.snapshot.cropRegion || req.settings.modelSpeed !== "Fastest" ? "high" : "auto",
      req
    });
  }

  private async *streamViaResponsesApi(req: PlanRequest): AsyncIterable<string> {
    const systemPrompt = req.systemPromptOverride?.trim()
      ? req.systemPromptOverride
      : buildOpenDiveSystemPrompt(req);
    const contentParts: Array<Record<string, unknown>> = [
      { type: "input_text", text: req.prompt }
    ];

    if (req.snapshot.frameDataUrl && !req.snapshot.privacyBlocked) {
      contentParts.push({
        type: "input_image",
        image_url: req.snapshot.frameDataUrl,
        detail: req.snapshot.cropRegion || req.settings.modelSpeed !== "Fastest" ? "high" : "auto"
      });
    }

    const endpoint = joinUrlPath(this.cfg.baseUrl, "/responses");
    const efforts = buildEffortFallbacks(
      resolveReasoningEffort(this.cfg.model, req.settings.modelSpeed) ?? "low"
    );

    let res: Response | null = null;
    for (let i = 0; i < efforts.length; i++) {
      const effort = efforts[i];
      const priorInput = extractPrunedTurnMessages(req.conversationMessages).map((m) => ({
        role: m.role,
        content: [
          {
            type: m.role === "assistant" ? "output_text" : "input_text",
            text: m.text
          }
        ]
      }));
      const body: Record<string, unknown> = {
        model: this.cfg.model,
        stream: true,
        instructions: systemPrompt,
        max_output_tokens: req.maxTokens ?? 1024,
        input: [
          ...priorInput,
          {
            role: "user",
            content: contentParts
          }
        ]
      };
      if (effort) {
        body.reasoning = { effort };
      }

      const attempt = await proxyFetch(endpoint, {
        method: "POST",
        signal: req.signal,
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.cfg.apiKey}`
        },
        body: JSON.stringify(body)
      });

      if (attempt.ok && attempt.body) {
        res = attempt;
        break;
      }

      const errText = await attempt.text().catch(() => attempt.statusText);
      if (isVisionUnsupportedError(attempt.status, errText)) {
        throw formatProviderHttpError("OpenAI Responses API", this.cfg.model, attempt.status, errText);
      }
      if (isResponsesEndpointUnsupportedError(attempt.status, errText)) {
        throw new ResponsesEndpointFallbackError(
          `OpenAI Responses API HTTP ${attempt.status}: ${errText.slice(0, 240)}`
        );
      }
      if (i < efforts.length - 1 && isEffortParameterError(attempt.status, errText)) {
        continue;
      }
      throw formatProviderHttpError("OpenAI Responses API", this.cfg.model, attempt.status, errText);
    }

    if (!res || !res.body) {
      throw new Error("OpenAI Responses API failed to open stream.");
    }

    yield* parseResponsesSseStream(res.body, req.onUsage);
  }
}

export async function* parseResponsesSseStream(
  body: ReadableStream<Uint8Array>,
  onUsage?: (usage: PlanUsage) => void
): AsyncIterable<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let sseBuf = "";

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    sseBuf += decoder.decode(value, { stream: true });
    const lines = sseBuf.split("\n");
    sseBuf = lines.pop() ?? "";

    for (const raw of lines) {
      const trimmed = raw.trim();
      if (!trimmed.startsWith("data:")) continue;
      const payload = trimmed.slice(5).trim();
      if (!payload || payload === "[DONE]") continue;
      try {
        const ev = JSON.parse(payload) as {
          type?: string;
          delta?: string;
          text?: string;
          error?: { message?: string };
          usage?: {
            input_tokens?: number;
            output_tokens?: number;
            prompt_tokens?: number;
            completion_tokens?: number;
          };
          response?: {
            usage?: {
              input_tokens?: number;
              output_tokens?: number;
              prompt_tokens?: number;
              completion_tokens?: number;
            };
          };
        };
        if (ev.type === "response.output_text.delta" && typeof ev.delta === "string") {
          yield ev.delta;
        } else if (ev.type === "response.completed" || ev.type === "response.done") {
          const usage = ev.response?.usage ?? ev.usage;
          if (usage && onUsage) {
            const inputTokens = Number(usage.input_tokens ?? usage.prompt_tokens ?? 0);
            const outputTokens = Number(usage.output_tokens ?? usage.completion_tokens ?? 0);
            if (inputTokens > 0 || outputTokens > 0) {
              onUsage({ inputTokens, outputTokens });
            }
          }
        } else if (ev.type === "error" && ev.error?.message) {
          throw new Error(`OpenAI Realtime/Responses error: ${ev.error.message}`);
        }
      } catch (err) {
        if (err instanceof Error && err.message.startsWith("OpenAI Realtime/Responses error:")) {
          throw err;
        }
      }
    }
  }
}
