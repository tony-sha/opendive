// Zero-Mouse Read-Only Ask Screen Engine
// Captures a single desktop snapshot + AX text summary + sanitized clipboard context,
// queries the configured PlannerProvider with a strict read-only Markdown prompt
// (never dispatching mouse/keyboard/annotation actions), and streams the answer.

import type { DesktopAdapter } from "../adapters/types.js";
import { DemoOpenDiveProvider } from "../providers/demo.js";
import type { PlannerProvider } from "../providers/types.js";
import { evaluateAppGuardrailDetail, type AppGuardrailsConfig } from "./app-guardrails.js";
import {
  detectSensitiveClipboard,
  formatClipboardForPrompt,
  readClipboardContext,
  type ClipboardContext,
  type ClipboardKind,
  type ReadClipboardContextOptions
} from "./clipboard-context.js";
import { checkPrivacyShield } from "./safety.js";
import {
  DEFAULT_OPENDIVE_SETTINGS,
  type DesktopSnapshot,
  type HistoryEntry,
  type OpenDiveSettings
} from "./types.js";

export interface AskIntentResult {
  isAsk: boolean;
  question: string;
  prefix?: string;
  raw: string;
}

export interface RunAskScreenOptions {
  question: string;
  adapter?: Pick<DesktopAdapter, "captureSnapshot">;
  snapshot?: DesktopSnapshot;
  provider: PlannerProvider;
  settings?: Partial<OpenDiveSettings>;
  /** Include privacy-sanitized clipboard context (defaults to true) */
  includeClipboard?: boolean;
  clipboardContext?: ClipboardContext;
  clipboardOptions?: ReadClipboardContextOptions;
  /** Optional app guardrails config to block protected/blocked apps locally */
  guardrails?: AppGuardrailsConfig | null;
  /** Optional selected text context */
  selectionText?: string;
  history?: HistoryEntry[];
  onChunk?: (chunk: string, accumulated: string) => void;
  signal?: AbortSignal;
}

export interface AskScreenResult {
  answer: string;
  durationMs: number;
  provider: string;
  foregroundApp: string | null;
  foregroundTitle?: string | null;
  clipboardUsed: boolean;
  clipboardKind?: ClipboardKind;
  clipboardRedacted?: boolean;
  privacyBlocked?: boolean;
  aborted?: boolean;
}

const ASK_PREFIX_RULES: ReadonlyArray<{ pattern: RegExp; prefix: string }> = [
  { pattern: /^\/(?:ask|问)(?:\s*[:：]\s*|\s+)([\s\S]+)$/i, prefix: "/ask" },
  { pattern: /^ask\s*[:：]\s*([\s\S]+)$/i, prefix: "ask:" },
  { pattern: /^(?:问|提问)(?:\s*[:：]\s*|\s+)([\s\S]+)$/, prefix: "问：" },
  { pattern: /^([?？])\s*([\s\S]+)$/, prefix: "?" }
];

/**
 * Detects explicit read-only Ask Screen prefixes (`? ...`, `问：...`, `/ask ...`, `ask: ...`)
 * and returns the cleaned question text.
 */
export function detectAskIntent(input: string): AskIntentResult {
  const trimmed = input.trim();
  if (!trimmed) {
    return { isAsk: false, question: "", raw: input };
  }

  for (const rule of ASK_PREFIX_RULES) {
    const match = trimmed.match(rule.pattern);
    if (!match) continue;
    const candidate = (match[2] ?? match[1] ?? "").trim();
    if (!candidate) {
      return { isAsk: false, question: trimmed, raw: input };
    }
    return {
      isAsk: true,
      question: candidate,
      prefix: rule.prefix === "?" ? match[1] : rule.prefix,
      raw: input
    };
  }

  return { isAsk: false, question: trimmed, raw: input };
}

function redactInlineSecret(text: string): string {
  const check = detectSensitiveClipboard(text);
  return check.sensitive ? "[redacted]" : text;
}

/**
 * Extracts a concise, privacy-filtered text summary from Accessibility (AX) elements
 * and visible window titles in the snapshot.
 */
export function summarizeAxText(snapshot: DesktopSnapshot, maxElements = 50): string {
  if (snapshot.privacyBlocked) {
    return `(Privacy Shield active for ${snapshot.privacyBlocked.app}: screen content withheld)`;
  }

  const lines: string[] = [];
  if (snapshot.frontmostWindow) {
    lines.push(
      `Frontmost Window: ${snapshot.frontmostWindow.app}${
        snapshot.frontmostWindow.bundleId ? ` (${snapshot.frontmostWindow.bundleId})` : ""
      } — "${snapshot.frontmostWindow.title}"`
    );
  }

  const extraWindows = snapshot.windows
    .filter((w) => !w.focused && !w.isPrivateOrIncognito && !w.hasSecureInput && w.title.trim())
    .slice(0, 5);
  if (extraWindows.length > 0) {
    lines.push(
      `Other Windows: ${extraWindows.map((w) => `${w.app} ("${w.title}")`).join("; ")}`
    );
  }

  const textItems: string[] = [];
  for (const el of snapshot.elements) {
    if (textItems.length >= maxElements) break;
    if (el.secure) continue;
    const label = el.label?.trim() ?? "";
    const rawVal = typeof el.value === "string" ? el.value.trim() : "";
    const safeVal = rawVal ? redactInlineSecret(rawVal.slice(0, 200)) : "";
    if (!label && !safeVal) continue;
    const valuePart = safeVal && safeVal !== label ? ` value="${safeVal}"` : "";
    textItems.push(`- [${el.role}] "${label}"${valuePart}`);
  }

  if (textItems.length > 0) {
    lines.push("Visible AX Elements:");
    lines.push(...textItems);
  } else {
    lines.push("Visible AX Elements: (none extracted)");
  }

  return lines.join("\n");
}

/**
 * Builds the strict read-only Ask Screen system prompt (never emits mouse/keyboard DSL).
 */
export function buildAskScreenSystemPrompt(params: {
  snapshot: DesktopSnapshot;
  settings: OpenDiveSettings;
  clipboardContext?: ClipboardContext;
  selectionText?: string;
}): string {
  const { snapshot, settings, clipboardContext, selectionText } = params;
  const isEnglish = settings.language === "en-US";
  const axSummary = summarizeAxText(snapshot);
  const clipboardBlock =
    clipboardContext && clipboardContext.available ? formatClipboardForPrompt(clipboardContext) : "";
  const safeSelection = selectionText?.trim()
    ? !detectSensitiveClipboard(selectionText).sensitive
      ? selectionText.trim().slice(0, 1500)
      : "[redacted sensitive selection]"
    : "";

  const langRule = isEnglish
    ? "Answer in clear, concise, copy-ready English Markdown."
    : "请使用简洁、结构化、可直接复制的简体中文 Markdown 回答（保留必要的英文报错原文或命令）。";

  const sections = [
    "You are OpenDive Ask Screen — a strictly READ-ONLY screen Q&A assistant.",
    "STRICT RULE: NEVER output OpenDive mouse, keyboard, click, move, type, press, drag, scroll, pen1, text1, open, continue, or done DSL commands.",
    "You must ONLY answer the user's question based on the visible screen snapshot, Accessibility text summary, and optional sanitized context.",
    "Keep the answer concise, structured (bullet points or short code blocks when helpful), accurate, and directly copyable. Do not invent unseen details.",
    langRule,
    "",
    "## Screen Context",
    `Screen: ${snapshot.dimensions.width}x${snapshot.dimensions.height}`,
    axSummary
  ];

  if (safeSelection) {
    sections.push("", "## Selected Text Context", "```", safeSelection, "```");
  }
  if (clipboardBlock) {
    sections.push("", clipboardBlock);
  }

  return sections.join("\n");
}

const STANDALONE_DSL_LINE_PATTERN =
  /^(?:move\s+(?:#\d+|[+-]?\d+,[+-]?\d+)(?:\s+@\d+)?|click(?:\s+(?:left|right|double|middle))?(?:\s+(?:#\d+|\d+,\d+))?|(?:mouse)?(?:down|up)\s+(?:left|right|middle)(?:\s+\d+,\d+)?|drag\s+(?:#\d+|\d+,\d+)\s+(?:#\d+|\d+,\d+)(?:\s+@\d+)?|scroll\s+-?\d+(?:,-?\d+)?|release|sleep\s+\d+|wait\s+\d+(?:\.\d+)?|confirm(?:\s+\d+\s+\d+,\d+(?:\s+.*)?|\s+cancel|_cancel)?|pen\d*\s+@\d+.*|bg\s+(?:move|down|up|toggle)\b.*|text1\s+(?:[#a-z0-9]+\s+)*\d+,\d+:.*|annotations\.clear|erase\s+\S+(?:\s+@\d+)?|selection\s+(?:copy|cut|paste)(?:\s+\d+,\d+)?|note\.write\s+\S+:.*|label\s+.*|speak\s+.*|continue(?:\s+.*)?|done)$/i;

/**
 * Strips accidental standalone OpenDive DSL lines outside Markdown code fences
 * while preserving normal prose, fenced code blocks, and any text after a `done ` prefix.
 */
export function sanitizeAskAnswer(raw: string): string {
  const lines = raw.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  let inFence = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith("```")) {
      inFence = !inFence;
      out.push(line);
      continue;
    }
    if (!inFence && trimmed) {
      const donePayloadMatch = trimmed.match(/^done\s+(.+)$/i);
      if (donePayloadMatch) {
        const extracted = donePayloadMatch[1].trim();
        if (extracted && !STANDALONE_DSL_LINE_PATTERN.test(extracted)) {
          out.push(extracted);
        }
        continue;
      }
      if (STANDALONE_DSL_LINE_PATTERN.test(trimmed)) {
        continue;
      }
    }
    out.push(line);
  }

  return out.join("\n").trim();
}

function buildDemoAskAnswer(params: {
  question: string;
  snapshot: DesktopSnapshot;
  settings: OpenDiveSettings;
  clipboardContext?: ClipboardContext;
  selectionText?: string;
}): string {
  const { question, snapshot, settings, clipboardContext, selectionText } = params;
  const isEnglish = settings.language === "en-US";
  const win = snapshot.frontmostWindow;

  if (snapshot.privacyBlocked) {
    return isEnglish
      ? `**Privacy Shield Active**\n\n- Frontmost app: \`${snapshot.privacyBlocked.app}\`\n- Reason: ${snapshot.privacyBlocked.reason}\n- Screen content was withheld in read-only mode.`
      : `**隐私保护已拦截**\n\n- 当前前台应用：\`${snapshot.privacyBlocked.app}\`\n- 原因：${snapshot.privacyBlocked.reason}\n- 只读问屏已自动屏蔽屏幕内容。`;
  }

  const visibleLabels = snapshot.elements
    .filter((e) => !e.secure && (e.label?.trim() || e.value?.trim()))
    .slice(0, 8)
    .map((e) => {
      const label = e.label?.trim() || e.role;
      const val = e.value?.trim() ? ` (${redactInlineSecret(e.value.trim().slice(0, 80))})` : "";
      return `- \`[${e.role}]\` ${label}${val}`;
    });

  const parts: string[] = isEnglish
    ? [
        `### Screen Summary (${win ? `${win.app} — ${win.title}` : "Desktop"})`,
        `- **Question**: ${question}`
      ]
    : [
        `### 屏幕只读解答（${win ? `${win.app} — ${win.title}` : "桌面"}）`,
        `- **问题**：${question}`
      ];

  if (visibleLabels.length > 0) {
    parts.push(
      isEnglish ? "\n**Visible UI Elements**" : "\n**当前界面可见元素**",
      ...visibleLabels
    );
  }

  if (selectionText?.trim() && !detectSensitiveClipboard(selectionText).sensitive) {
    parts.push(
      isEnglish ? "\n**Selected Context**" : "\n**选中文本上下文**",
      `> ${selectionText.trim().slice(0, 240)}`
    );
  }

  if (clipboardContext?.available) {
    parts.push(
      isEnglish
        ? `\n**Clipboard (${clipboardContext.kind})**`
        : `\n**剪贴板参考（${clipboardContext.kind}）**`,
      "```",
      clipboardContext.preview,
      "```"
    );
  }

  return parts.join("\n");
}

function isAbortError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return err.name === "AbortError" || /abort/i.test(err.message);
}

/**
 * Executes a zero-mouse, read-only Ask Screen query against the current desktop frame.
 */
export async function runAskScreen(opts: RunAskScreenOptions): Promise<AskScreenResult> {
  const tStart = performance.now();
  const intent = detectAskIntent(opts.question);
  const cleanQuestion = intent.isAsk ? intent.question : opts.question.trim();
  if (!cleanQuestion) {
    throw new Error("Ask Screen question cannot be empty");
  }

  const mergedSettings: OpenDiveSettings = {
    ...DEFAULT_OPENDIVE_SETTINGS,
    ...opts.settings
  };

  if (opts.signal?.aborted) {
    return {
      answer: "",
      durationMs: 0,
      provider: opts.provider.id,
      foregroundApp: opts.snapshot?.frontmostWindow?.app ?? null,
      foregroundTitle: opts.snapshot?.frontmostWindow?.title ?? null,
      clipboardUsed: false,
      aborted: true
    };
  }

  let snapshot: DesktopSnapshot;
  if (opts.snapshot) {
    snapshot = {
      ...opts.snapshot,
      windows: [...opts.snapshot.windows],
      elements: [...opts.snapshot.elements]
    };
  } else if (opts.adapter) {
    snapshot = await opts.adapter.captureSnapshot(false, {
      maxImageEdge: 1440,
      jpegQuality: 0.72,
      somEnabled: false,
      focusWindowCrop: mergedSettings.focusWindowCrop ?? true
    });
  } else {
    throw new Error("runAskScreen requires either `snapshot` or `adapter`");
  }

  if (opts.signal?.aborted) {
    return {
      answer: "",
      durationMs: Math.round((performance.now() - tStart) * 10) / 10,
      provider: opts.provider.id,
      foregroundApp: snapshot.frontmostWindow?.app ?? null,
      foregroundTitle: snapshot.frontmostWindow?.title ?? null,
      clipboardUsed: false,
      aborted: true
    };
  }

  // Enforce Privacy Shield and blockedApps guardrail before anything touches clipboard or provider
  const privacy = checkPrivacyShield(snapshot.frontmostWindow, mergedSettings.privacyShield);
  const guardrail =
    !privacy.blocked && opts.guardrails
      ? evaluateAppGuardrailDetail(
          {
            appName: snapshot.frontmostWindow?.app,
            bundleId: snapshot.frontmostWindow?.bundleId,
            windowTitle: snapshot.frontmostWindow?.title
          },
          opts.guardrails
        )
      : null;
  if (privacy.blocked && !snapshot.privacyBlocked) {
    snapshot.privacyBlocked = {
      reason: privacy.reason ?? "Privacy Shield active",
      app: privacy.app ?? "Unknown",
      bundleId: privacy.bundleId
    };
  } else if (guardrail?.decision === "block" && !snapshot.privacyBlocked) {
    snapshot.privacyBlocked = {
      reason: guardrail.reason ?? "Blocked by app guardrail",
      app: snapshot.frontmostWindow?.app ?? "Unknown",
      bundleId: snapshot.frontmostWindow?.bundleId
    };
  }
  if (snapshot.privacyBlocked) {
    snapshot.frameDataUrl = undefined;
    snapshot.elements = [];
    snapshot.cropRegion = undefined;
    const blockedAnswer = buildDemoAskAnswer({
      question: cleanQuestion,
      snapshot,
      settings: mergedSettings
    });
    opts.onChunk?.(blockedAnswer, blockedAnswer);
    return {
      answer: blockedAnswer,
      durationMs: Math.round((performance.now() - tStart) * 10) / 10,
      provider: "local:privacy-shield",
      foregroundApp: snapshot.frontmostWindow?.app ?? null,
      foregroundTitle: null,
      clipboardUsed: false,
      clipboardRedacted: true,
      privacyBlocked: true
    };
  }

  let clipboardContext: ClipboardContext | undefined = opts.clipboardContext;
  if (!clipboardContext && opts.includeClipboard !== false && !snapshot.privacyBlocked) {
    clipboardContext = await readClipboardContext({
      ...opts.clipboardOptions,
      frontmostWindow: snapshot.frontmostWindow,
      privacyShield: mergedSettings.privacyShield
    });
  }

  const clipboardUsed = Boolean(clipboardContext && clipboardContext.available);
  const clipboardKind = clipboardContext?.available ? clipboardContext.kind : undefined;
  const clipboardRedacted = clipboardContext ? !clipboardContext.available && clipboardContext.redacted : false;

  const askSystemPrompt = buildAskScreenSystemPrompt({
    snapshot,
    settings: mergedSettings,
    clipboardContext,
    selectionText: opts.selectionText
  });

  const safeSelection = opts.selectionText?.trim()
    ? !detectSensitiveClipboard(opts.selectionText).sensitive
      ? opts.selectionText.trim().slice(0, 1500)
      : "[redacted sensitive selection]"
    : "";

  const userPromptParts = [
    "[ASK_SCREEN_READ_ONLY_MODE]",
    ...(clipboardContext?.available ? [formatClipboardForPrompt(clipboardContext)] : []),
    ...(safeSelection ? [`## Selected Text Context\n\`\`\`\n${safeSelection}\n\`\`\``] : []),
    `## User Question\n${cleanQuestion}`
  ];
  const userPrompt = userPromptParts.join("\n\n");

  const internalAbort = new AbortController();
  const onExternalAbort = () => internalAbort.abort(opts.signal?.reason);
  opts.signal?.addEventListener("abort", onExternalAbort, { once: true });

  let accumulated = "";
  let aborted = false;

  try {
    if (opts.provider instanceof DemoOpenDiveProvider) {
      const demoAnswer = buildDemoAskAnswer({
        question: cleanQuestion,
        snapshot,
        settings: mergedSettings,
        clipboardContext,
        selectionText: opts.selectionText
      });
      const lines = demoAnswer.split("\n");
      for (let i = 0; i < lines.length; i++) {
        if (internalAbort.signal.aborted) {
          aborted = true;
          break;
        }
        const piece = i < lines.length - 1 ? `${lines[i]}\n` : lines[i];
        accumulated += piece;
        opts.onChunk?.(piece, accumulated);
        await new Promise((r) => setTimeout(r, 8));
      }
    } else {
      const requestSettings: OpenDiveSettings = {
        ...mergedSettings,
        mode: "dry-run"
      };
      for await (const chunk of opts.provider.streamPlan({
        prompt: userPrompt,
        systemPromptOverride: askSystemPrompt,
        maxTokens: 1200,
        snapshot,
        settings: requestSettings,
        history: opts.history ?? [],
        signal: internalAbort.signal
      })) {
        if (internalAbort.signal.aborted) {
          aborted = true;
          break;
        }
        if (!chunk) continue;
        accumulated += chunk;
        opts.onChunk?.(chunk, accumulated);
        if (internalAbort.signal.aborted) {
          aborted = true;
          break;
        }
      }
    }
  } catch (err) {
    if (internalAbort.signal.aborted || isAbortError(err)) {
      aborted = true;
    } else {
      throw err;
    }
  } finally {
    opts.signal?.removeEventListener("abort", onExternalAbort);
    if (!internalAbort.signal.aborted) {
      internalAbort.abort();
    }
  }

  return {
    answer: sanitizeAskAnswer(accumulated),
    durationMs: Math.round((performance.now() - tStart) * 10) / 10,
    provider: opts.provider.id,
    foregroundApp: snapshot.frontmostWindow?.app ?? null,
    foregroundTitle: snapshot.frontmostWindow?.title ?? null,
    clipboardUsed,
    clipboardKind,
    clipboardRedacted,
    privacyBlocked: Boolean(snapshot.privacyBlocked),
    ...(aborted ? { aborted: true } : {})
  };
}
