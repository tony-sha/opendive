// Model-Agnostic OpenAI-Compatible Streaming Vision Planner
// Supports: OpenAI, OpenRouter, Ollama, LM Studio, vLLM, DeepSeek, Volcengine Ark

import { formatProviderHttpError, joinUrlPath, proxyFetch } from "./http.js";
import {
  buildEffortFallbacks,
  buildOpenDiveSystemPrompt,
  extractPrunedTurnMessages,
  resolveReasoningEffort,
  type PlanRequest,
  type PlannerProvider
} from "./types.js";

export interface OpenAICompatConfig {
  id: string;
  name: string;
  baseUrl: string;
  apiKey: string;
  model: string;
  extraHeaders?: Record<string, string>;
}

export function isEffortParameterError(status: number, errText: string): boolean {
  if (status !== 400 && status !== 422) return false;
  if (/stream_options|include_usage/i.test(errText) && !/reasoning|effort/i.test(errText)) {
    return false;
  }
  return /reasoning|effort|unsupported|invalid|unknown|unrecognized/i.test(errText);
}

export function isStreamOptionsUnsupportedError(status: number, errText: string): boolean {
  if (status !== 400 && status !== 422) return false;
  if (/reasoning|effort/i.test(errText) && !/stream_options|include_usage/i.test(errText)) {
    return false;
  }
  return /stream_options|include_usage/i.test(errText);
}

export async function* streamChatCompletionsSse(opts: {
  name: string;
  baseUrl: string;
  apiKey: string;
  model: string;
  extraHeaders?: Record<string, string>;
  maxTokens?: number;
  imageDetail?: "low" | "high" | "auto";
  req: PlanRequest;
}): AsyncIterable<string> {
  const { req } = opts;
  const systemPrompt = req.systemPromptOverride?.trim()
    ? req.systemPromptOverride
    : buildOpenDiveSystemPrompt(req);
  const userContent: Array<Record<string, unknown>> = [{ type: "text", text: req.prompt }];

  if (req.snapshot.frameDataUrl && !req.snapshot.privacyBlocked) {
    userContent.push({
      type: "image_url",
      image_url: {
        url: req.snapshot.frameDataUrl,
        detail:
          opts.imageDetail ??
          (req.snapshot.cropRegion || req.settings.modelSpeed !== "Fastest" ? "high" : "auto")
      }
    });
  }

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(opts.apiKey ? { Authorization: `Bearer ${opts.apiKey}` } : {}),
    ...(opts.extraHeaders ?? {})
  };

  const endpoint = joinUrlPath(opts.baseUrl, "/chat/completions");
  const efforts = buildEffortFallbacks(resolveReasoningEffort(opts.model, req.settings.modelSpeed));

  let res: Response | null = null;
  let includeStreamUsage = true;
  for (let i = 0; i < efforts.length; i++) {
    const effort = efforts[i];
    const priorTurns = extractPrunedTurnMessages(req.conversationMessages).map((m) => ({
      role: m.role,
      content: m.text
    }));
    const body: Record<string, unknown> = {
      model: opts.model,
      stream: true,
      temperature: 0.1,
      max_tokens: req.maxTokens ?? opts.maxTokens ?? 512,
      messages: [
        { role: "system", content: systemPrompt },
        ...priorTurns,
        { role: "user", content: userContent }
      ]
    };
    if (includeStreamUsage) {
      body.stream_options = { include_usage: true };
    }
    if (effort) {
      body.reasoning_effort = effort;
    }

    const attempt = await proxyFetch(endpoint, {
      method: "POST",
      headers,
      signal: req.signal,
      body: JSON.stringify(body)
    });

    if (attempt.ok && attempt.body) {
      res = attempt;
      break;
    }

    const errText = await attempt.text().catch(() => attempt.statusText);
    if (includeStreamUsage && isStreamOptionsUnsupportedError(attempt.status, errText)) {
      includeStreamUsage = false;
      i -= 1;
      continue;
    }
    if (i < efforts.length - 1 && isEffortParameterError(attempt.status, errText)) {
      continue;
    }
    throw formatProviderHttpError(opts.name, opts.model, attempt.status, errText);
  }

  if (!res || !res.body) {
    throw new Error(`${opts.name} failed to open chat completions stream.`);
  }

  const reader = res.body.getReader();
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
      if (payload === "[DONE]") return;
      try {
        const parsed = JSON.parse(payload) as {
          choices?: Array<{ delta?: { content?: string } }>;
          usage?: {
            prompt_tokens?: number;
            completion_tokens?: number;
            input_tokens?: number;
            output_tokens?: number;
          };
        };
        if (parsed.usage && req.onUsage) {
          const inputTokens = Number(parsed.usage.prompt_tokens ?? parsed.usage.input_tokens ?? 0);
          const outputTokens = Number(parsed.usage.completion_tokens ?? parsed.usage.output_tokens ?? 0);
          if (inputTokens > 0 || outputTokens > 0) {
            req.onUsage({ inputTokens, outputTokens });
          }
        }
        const token = parsed.choices?.[0]?.delta?.content;
        if (token) yield token;
      } catch {
        // Ignore malformed SSE keepalive frames
      }
    }
  }
}

export class OpenAICompatProvider implements PlannerProvider {
  readonly id: string;
  readonly name: string;
  private readonly cfg: OpenAICompatConfig;

  constructor(cfg: OpenAICompatConfig) {
    this.id = cfg.id;
    this.name = cfg.name;
    this.cfg = cfg;
  }

  async *streamPlan(req: PlanRequest): AsyncIterable<string> {
    yield* streamChatCompletionsSse({
      name: this.name,
      baseUrl: this.cfg.baseUrl,
      apiKey: this.cfg.apiKey,
      model: this.cfg.model,
      extraHeaders: this.cfg.extraHeaders,
      maxTokens: req.maxTokens ?? 512,
      req
    });
  }
}
