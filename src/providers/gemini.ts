// Google Gemini Multimodal Streaming Vision Planner (Direct Fetch SSE, Zero SDK)

import { formatProviderHttpError, joinUrlPath, proxyFetch } from "./http.js";
import { buildOpenDiveSystemPrompt, type PlanRequest, type PlannerProvider } from "./types.js";

export class GeminiProvider implements PlannerProvider {
  readonly id: string;
  readonly name: string;
  private readonly model: string;
  private readonly apiKey: string;
  private readonly baseUrl: string;

  constructor(
    model: string,
    apiKey: string,
    baseUrl = "https://generativelanguage.googleapis.com/v1beta"
  ) {
    this.model = model;
    this.apiKey = apiKey;
    this.baseUrl = baseUrl.replace(/\/$/, "");
    this.id = `gemini:${model}`;
    this.name = `Gemini (${model})`;
  }

  async *streamPlan(req: PlanRequest): AsyncIterable<string> {
    if (!this.apiKey) throw new Error("GEMINI_API_KEY is not configured.");
    const systemPrompt = buildOpenDiveSystemPrompt(req);
    const parts: Array<Record<string, unknown>> = [{ text: req.prompt }];

    if (req.snapshot.frameDataUrl && !req.snapshot.privacyBlocked) {
      const m = req.snapshot.frameDataUrl.match(/^data:(image\/[a-zA-Z+]+);base64,(.+)$/);
      if (m) {
        parts.unshift({ inline_data: { mime_type: m[1], data: m[2] } });
      }
    }

    const endpoint = joinUrlPath(
      this.baseUrl,
      `/models/${encodeURIComponent(this.model)}:streamGenerateContent`
    );
    const sep = endpoint.includes("?") ? "&" : "?";
    const url = `${endpoint}${sep}alt=sse&key=${encodeURIComponent(this.apiKey)}`;
    const res = await proxyFetch(url, {
      method: "POST",
      signal: req.signal,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        system_instruction: { parts: [{ text: systemPrompt }] },
        contents: [{ role: "user", parts }],
        generationConfig: { temperature: 0.1, maxOutputTokens: 512 }
      })
    });

    if (!res.ok || !res.body) {
      const errText = await res.text().catch(() => res.statusText);
      throw formatProviderHttpError("Gemini", this.model, res.status, errText);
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
        if (!raw.startsWith("data:")) continue;
        try {
          const ev = JSON.parse(raw.slice(5).trim()) as {
            candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
          };
          const text = ev.candidates?.[0]?.content?.parts?.[0]?.text;
          if (text) yield text;
        } catch {
          // Ignore keepalives
        }
      }
    }
  }
}
