// Lightweight AI Voice Semantic Refinement Engine
// Handles spoken self-corrections ("我想做A，不不不，还是B吧" -> "我想做B"),
// filler-word removal, punctuation, and homophone/proper-noun fixes while
// strictly respecting manual user edits and falling back cleanly offline.

import { getCachedProviderCatalog, resolveProvider } from "../providers/index.js";
import type { PlannerProvider } from "../providers/types.js";
import { detectSensitiveClipboard } from "./clipboard-context.js";
import { sanitizeHistoryText, type HistoryDatabase } from "./history-db.js";
import {
  DEFAULT_OPENDIVE_SETTINGS,
  type DesktopSnapshot,
  type OpenDiveLanguage,
  type OpenDiveSettings
} from "./types.js";

export interface RefineVoiceTextOptions {
  text: string;
  foregroundApp?: string | null;
  language?: OpenDiveLanguage;
  userEdited?: boolean;
  pinnedTerms?: string[];
  settings?: Partial<OpenDiveSettings>;
  historyDb?: Pick<HistoryDatabase, "listTasks"> & { isIncognito?: () => boolean };
  provider?: PlannerProvider;
  providerResolver?: (spec: string, settings?: OpenDiveSettings) => PlannerProvider;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface RefineVoiceTextResult {
  refinedText: string;
  changed: boolean;
  latencyMs: number;
  provider: string;
  fallbackReason?: string;
}

const DEFAULT_REFINE_TIMEOUT_MS = 4000;

/**
 * Builds the system prompt for lightweight voice semantic refinement (plain text only,
 * never injecting OpenDive desktop control DSL instructions).
 */
export function buildVoiceRefineSystemPrompt(params: {
  foregroundApp?: string | null;
  language: OpenDiveLanguage;
  vocab?: string[];
  userEdited?: boolean;
  pinnedTerms?: string[];
}): string {
  const isEnglish = params.language === "en-US";
  const pinned = (params.pinnedTerms ?? []).map((s) => s.trim()).filter(Boolean);

  const rules = isEnglish
    ? [
        "You are a voice-to-text semantic refinement assistant.",
        "Clean up the speech-to-text command below and output ONLY ONE clean final line of plain text (no explanations, no quotes, no expansion, NEVER output OpenDive DSL commands such as done, move, click, or text):",
        "1. Spoken self-correction: if the speaker changes their mind mid-sentence (e.g., 'open Slack, no wait, open Feishu', 'do A, actually no, do B'), keep ONLY the final intended action ('open Feishu', 'do B').",
        "2. Remove fillers & fix punctuation: remove filler words ('um', 'uh', 'like', 'you know') and restore natural punctuation.",
        "3. Homophone & proper-noun fixes: fix obvious ASR typos using Foreground App and Recent Terms context. NEVER alter meaning or revert manually corrected terms."
      ]
    : [
        "你是一个语音识别语义整理助手。",
        "请对下方语音识别指令做轻量实时语义整理，只输出最终一句干净纯文本（严禁加解释、不加引号、不扩写、严禁输出 done/move/click/text 等任何 OpenDive DSL 指令）：",
        "1. 口语自我纠偏：识别并清理说话中途改口的内容，例如「我想做A，不不不，还是B吧」→「我想做B」、「给张三发，不对不对，给李四发123」→「给李四发123」、「查明天天气，算了查后天的」→「查后天天气」；",
        "2. 去口语赘词与补标点：去掉无意义的「嗯、啊、那个、就是、然后」等口头禅并整理标点；",
        "3. 同音错别字修正：结合当前前台 App 与近期常用词表修正同音错字。严禁改变原意，若用户已手动改词，绝不改回错别字。"
      ];

  const lines = [
    ...rules,
    params.foregroundApp ? `Foreground App: ${params.foregroundApp}` : "",
    params.vocab && params.vocab.length > 0
      ? `Recent frequent phrases/terms: ${params.vocab.join(" | ")}`
      : "",
    params.userEdited
      ? "Note: The user manually edited part of this text; preserve user-edited wording faithfully."
      : "",
    pinned.length > 0 ? `Preserve these user-confirmed terms exactly: ${pinned.join(", ")}` : ""
  ];

  return lines.filter(Boolean).join("\n");
}

/**
 * Builds the strict semantic-refinement prompt covering:
 * 1) Spoken self-corrections ("A，不不不，还是B吧" -> "B")
 * 2) Filler-word removal & punctuation
 * 3) Homophone/proper-noun fixes respecting user-edited terms
 */
export function buildVoiceRefinePrompt(params: {
  text: string;
  foregroundApp?: string | null;
  language: OpenDiveLanguage;
  vocab?: string[];
  userEdited?: boolean;
  pinnedTerms?: string[];
}): string {
  return [
    buildVoiceRefineSystemPrompt(params),
    `Input text: ${params.text}`
  ].join("\n");
}

/**
 * Lightweight local deterministic fallback for spoken self-correction & filler removal
 * when no LLM provider is configured or the network request times out.
 */
export function applyLocalVoiceSelfCorrection(rawText: string): string {
  let text = rawText.trim();
  if (!text) return "";

  // Strip leading spoken fillers
  text = text.replace(/^(?:嗯+|啊+|呃+|那个+|就是说?|然后)[，,、\s]+/g, "").trim();

  // Pattern 1: "我想做A，不不不，还是B吧" -> "我想做B"
  // Handles shared clause prefix + object replacement ("我想做" + "A" -> "还是B吧")
  const softSwapMatch = text.match(
    /^(.+?)[，,、\s]*(?:不不不+|不对不对|不是不是|哎呀不对|等一下)[，,、\s]*(?:还是|改成|换成)(.+)$/
  );
  if (softSwapMatch) {
    const left = softSwapMatch[1].trim();
    let right = softSwapMatch[2].trim().replace(/[吧呀呢啊]+$/u, "").trim();
    if (right) {
      // If right looks like an object/noun phrase while left starts with a verb clause
      const prefixMatch = left.match(/^(我想做|我要做|帮我做|我想|我要|帮我|打开|发给|给|去|查|看)/);
      if (prefixMatch && !right.startsWith(prefixMatch[1]) && right.length <= 16) {
        return `${prefixMatch[1]}${right}`;
      }
      return right;
    }
  }

  // Pattern 2: Full clause self-correction ("给张三发，不对不对，给李四发123" -> "给李四发123")
  const clauseSwapMatch = text.match(
    /^.+?[，,、\s]+(?:不对不对|不对|算了算了|算了|不是|重说|重新说|no\s+wait|actually\s+no|wait\s+no|scratch\s+that)[，,、\s]*(.+)$/i
  );
  if (clauseSwapMatch) {
    const right = clauseSwapMatch[1].trim().replace(/^(?:还是|改|换)/, (m) => (m === "还是" ? "" : m));
    if (right) {
      return right.replace(/[吧呀呢啊]+$/u, "").trim() || right;
    }
  }

  return text;
}

/**
 * Extracts a compact, secret-redacted vocabulary list from recent SQLite history tasks
 * so the refiner recognizes user's frequent app/contact/project proper nouns.
 */
export function collectRedactedHistoryVocab(
  historyDb?: Pick<HistoryDatabase, "listTasks"> & { isIncognito?: () => boolean },
  limit = 16,
  incognito = false
): string[] {
  if (!historyDb || incognito || historyDb.isIncognito?.()) return [];
  try {
    const { tasks } = historyDb.listTasks({ limit: 30, offset: 0 });
    const seen = new Set<string>();
    const vocab: string[] = [];
    for (const task of tasks) {
      const raw = (task.instruction ?? "").trim();
      if (!raw || raw.startsWith("[Macro]")) continue;
      if (detectSensitiveClipboard(raw).sensitive) continue;
      const clean = sanitizeHistoryText(raw).slice(0, 48).trim();
      if (!clean || clean.includes("<redacted>")) continue;
      const key = clean.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      vocab.push(clean);
      if (vocab.length >= limit) break;
    }
    return vocab;
  } catch {
    return [];
  }
}

export function extractRefinedTextFromOutput(rawOutput: string, originalText: string): string {
  const cleaned = rawOutput
    .replace(/\r\n/g, "\n")
    .trim()
    .replace(/^```[\w-]*\n?/i, "")
    .replace(/\n?```$/i, "")
    .trim();

  if (!cleaned) return originalText;

  const lines = cleaned
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);

  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (/^done\s+/i.test(line)) {
      const candidate = line.replace(/^done\s+/i, "").trim();
      if (candidate) return stripWrappingQuotes(candidate);
    }
  }

  const singleLine = lines.join(" ").trim();
  if (!singleLine) return originalText;
  if (singleLine.length > Math.max(80, originalText.length * 2.5)) {
    return originalText;
  }
  return stripWrappingQuotes(singleLine);
}

function stripWrappingQuotes(text: string): string {
  if (
    (text.startsWith('"') && text.endsWith('"') && text.length >= 2) ||
    (text.startsWith("'") && text.endsWith("'") && text.length >= 2) ||
    (text.startsWith("「") && text.endsWith("」") && text.length >= 2)
  ) {
    return text.slice(1, -1).trim();
  }
  return text;
}

export function selectFastRefineProviderSpec(settings: OpenDiveSettings): string {
  const primary = settings.provider?.trim();
  if (primary && !primary.startsWith("demo:") && !primary.startsWith("fake:")) {
    return primary;
  }
  const catalog = getCachedProviderCatalog();
  if (catalog?.models?.length) {
    const configured = catalog.models.filter((m) => m.configured && !m.spec.startsWith("demo:"));
    const preferred =
      configured.find((m) => /flash|mini|fast|chat|haiku|terra/i.test(m.spec)) ?? configured[0];
    if (preferred) return preferred.spec;
  }
  return primary || "demo:opendive";
}

function createTextOnlySnapshot(foregroundApp?: string | null): DesktopSnapshot {
  return {
    timestamp: Date.now(),
    dimensions: { width: 1440, height: 900, scaleFactor: 2 },
    cursor: { x: 0, y: 0 },
    frontmostWindow: foregroundApp
      ? {
          id: "active",
          app: foregroundApp,
          title: "",
          x: 0,
          y: 0,
          width: 1440,
          height: 900,
          focused: true
        }
      : null,
    windows: [],
    elements: [],
    frameSeq: 0,
    cursorComposited: false
  };
}

/**
 * Lightly refines a voice-dictated command/text using a fast LLM (4s timeout),
 * falling back cleanly to deterministic spoken self-correction rules if offline/demo.
 */
export async function refineVoiceText(
  opts: RefineVoiceTextOptions
): Promise<RefineVoiceTextResult> {
  const tStart = performance.now();
  const original = opts.text.trim();
  if (!original) {
    return {
      refinedText: "",
      changed: false,
      latencyMs: 0,
      provider: "none"
    };
  }

  const mergedSettings: OpenDiveSettings = {
    ...DEFAULT_OPENDIVE_SETTINGS,
    ...opts.settings,
    ...(opts.language ? { language: opts.language } : {}),
    mode: "guide",
    modelSpeed: "Fastest"
  };

  const providerSpec = opts.provider?.id ?? selectFastRefineProviderSpec(mergedSettings);
  if (providerSpec.startsWith("demo:") || providerSpec.startsWith("fake:")) {
    const localRefined = applyLocalVoiceSelfCorrection(original);
    return {
      refinedText: localRefined,
      changed: localRefined !== original,
      latencyMs: Math.round((performance.now() - tStart) * 10) / 10,
      provider: providerSpec,
      fallbackReason: "demo_provider"
    };
  }

  const resolver =
    opts.providerResolver ?? ((spec, st) => resolveProvider(spec, process.env, st));
  let provider: PlannerProvider;
  try {
    provider = opts.provider ?? resolver(providerSpec, mergedSettings);
  } catch (err) {
    const localRefined = applyLocalVoiceSelfCorrection(original);
    return {
      refinedText: localRefined,
      changed: localRefined !== original,
      latencyMs: Math.round((performance.now() - tStart) * 10) / 10,
      provider: providerSpec,
      fallbackReason: err instanceof Error ? err.message : String(err)
    };
  }

  const isIncognito = Boolean(mergedSettings.incognitoMode || opts.historyDb?.isIncognito?.());
  const vocab = isIncognito ? [] : collectRedactedHistoryVocab(opts.historyDb, 16, isIncognito);
  const systemPrompt = buildVoiceRefineSystemPrompt({
    foregroundApp: opts.foregroundApp,
    language: mergedSettings.language,
    vocab,
    userEdited: opts.userEdited,
    pinnedTerms: opts.pinnedTerms
  });

  const timeoutMs = Math.max(500, opts.timeoutMs ?? DEFAULT_REFINE_TIMEOUT_MS);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("Voice refine timeout")), timeoutMs);
  const onParentAbort = () => controller.abort(opts.signal?.reason);
  opts.signal?.addEventListener("abort", onParentAbort, { once: true });

  try {
    let accumulated = "";
    for await (const chunk of provider.streamPlan({
      prompt: `Input text: ${original}`,
      systemPromptOverride: systemPrompt,
      maxTokens: 512,
      snapshot: createTextOnlySnapshot(opts.foregroundApp),
      settings: mergedSettings,
      history: [],
      signal: controller.signal
    })) {
      accumulated += chunk;
      if (accumulated.length > 512) break;
    }
    const refined = extractRefinedTextFromOutput(accumulated, original) || original;
    return {
      refinedText: refined,
      changed: refined !== original,
      latencyMs: Math.round((performance.now() - tStart) * 10) / 10,
      provider: provider.id
    };
  } catch (err) {
    const localRefined = applyLocalVoiceSelfCorrection(original);
    return {
      refinedText: localRefined,
      changed: localRefined !== original,
      latencyMs: Math.round((performance.now() - tStart) * 10) / 10,
      provider: providerSpec,
      fallbackReason: err instanceof Error ? err.message : String(err)
    };
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onParentAbort);
  }
}
