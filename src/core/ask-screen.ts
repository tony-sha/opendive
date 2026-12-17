// Zero-Mouse Read-Only Ask Screen Engine
// Captures a single desktop snapshot + AX text summary + sanitized clipboard context,
// queries the configured PlannerProvider with a strict read-only Markdown prompt
// (never dispatching mouse/keyboard/annotation actions), and streams the answer.

import crypto from "node:crypto";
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
  type DisplayTargetMode,
  type HistoryEntry,
  type OpenDiveLanguage,
  type OpenDiveSettings
} from "./types.js";

export interface AskIntentResult {
  isAsk: boolean;
  question: string;
  prefix?: string;
  raw: string;
}

export interface AskTurn {
  turnIndex: number;
  question: string;
  answer: string;
  timestamp: number;
  foregroundApp: string | null;
  foregroundTitle?: string | null;
  provider: string;
  privacyBlocked?: boolean;
  clipboardUsed?: boolean;
  aborted?: boolean;
}

export interface AskConversation {
  id: string;
  createdAt: number;
  updatedAt: number;
  foregroundApp: string | null;
  foregroundTitle?: string | null;
  turns: AskTurn[];
}

export interface AskConversationStoreOptions {
  maxConversations?: number;
  maxTurnsPerConversation?: number;
}

export interface AppendAskTurnInput {
  question: string;
  answer: string;
  timestamp?: number;
  foregroundApp: string | null;
  foregroundTitle?: string | null;
  provider: string;
  privacyBlocked?: boolean;
  clipboardUsed?: boolean;
  aborted?: boolean;
}

function cloneConversation(conv: AskConversation): AskConversation {
  return {
    ...conv,
    turns: conv.turns.map((t) => ({ ...t }))
  };
}

/**
 * Lightweight in-memory LRU conversation store for multi-turn Ask Screen follow-ups.
 * Retains up to `maxConversations` (default 20) and `maxTurnsPerConversation` (default 12).
 */
export class AskConversationStore {
  readonly maxConversations: number;
  readonly maxTurnsPerConversation: number;
  private readonly conversations = new Map<string, AskConversation>();

  constructor(options: AskConversationStoreOptions = {}) {
    this.maxConversations = Math.max(1, Math.floor(options.maxConversations ?? 20));
    this.maxTurnsPerConversation = Math.max(1, Math.floor(options.maxTurnsPerConversation ?? 12));
  }

  get size(): number {
    return this.conversations.size;
  }

  has(id: string): boolean {
    return this.conversations.has(id);
  }

  private touch(id: string, conv: AskConversation): void {
    this.conversations.delete(id);
    this.conversations.set(id, conv);
  }

  private evictIfNeeded(): void {
    while (this.conversations.size >= this.maxConversations) {
      const oldestKey = this.conversations.keys().next().value;
      if (oldestKey === undefined) break;
      this.conversations.delete(oldestKey);
    }
  }

  create(id?: string): AskConversation {
    const cleanId = id?.trim() || `ask_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 8)}`;
    const existing = this.conversations.get(cleanId);
    if (existing) {
      this.touch(cleanId, existing);
      return cloneConversation(existing);
    }
    this.evictIfNeeded();
    const now = Date.now();
    const conv: AskConversation = {
      id: cleanId,
      createdAt: now,
      updatedAt: now,
      foregroundApp: null,
      foregroundTitle: null,
      turns: []
    };
    this.conversations.set(cleanId, conv);
    return cloneConversation(conv);
  }

  get(id: string): AskConversation | undefined {
    const conv = this.conversations.get(id);
    if (!conv) return undefined;
    this.touch(id, conv);
    return cloneConversation(conv);
  }

  peek(id: string): AskConversation | undefined {
    const conv = this.conversations.get(id);
    return conv ? cloneConversation(conv) : undefined;
  }

  appendTurn(conversationId: string | undefined, input: AppendAskTurnInput): AskConversation {
    let conv = conversationId ? this.conversations.get(conversationId) : undefined;
    const now = input.timestamp ?? Date.now();

    if (!conv) {
      this.evictIfNeeded();
      const newId = `ask_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 8)}`;
      conv = {
        id: newId,
        createdAt: now,
        updatedAt: now,
        foregroundApp: input.foregroundApp,
        foregroundTitle: input.foregroundTitle ?? null,
        turns: []
      };
    }

    const lastIndex = conv.turns[conv.turns.length - 1]?.turnIndex ?? 0;
    const turn: AskTurn = {
      turnIndex: lastIndex + 1,
      question: input.question,
      answer: input.answer,
      timestamp: now,
      foregroundApp: input.foregroundApp,
      foregroundTitle: input.foregroundTitle ?? null,
      provider: input.provider,
      ...(input.privacyBlocked ? { privacyBlocked: true } : {}),
      ...(input.clipboardUsed ? { clipboardUsed: true } : {}),
      ...(input.aborted ? { aborted: true } : {})
    };

    conv.turns.push(turn);
    if (conv.turns.length > this.maxTurnsPerConversation) {
      conv.turns = conv.turns.slice(-this.maxTurnsPerConversation);
    }
    conv.updatedAt = now;
    conv.foregroundApp = input.foregroundApp;
    conv.foregroundTitle = input.foregroundTitle ?? null;

    this.touch(conv.id, conv);
    return cloneConversation(conv);
  }

  delete(id: string): boolean {
    return this.conversations.delete(id);
  }

  list(): AskConversation[] {
    return Array.from(this.conversations.values())
      .map(cloneConversation)
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  clear(): void {
    this.conversations.clear();
  }
}

export const defaultAskConversationStore = new AskConversationStore();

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
  /** Optional multi-turn Ask Screen conversation ID to continue */
  conversationId?: string;
  /** Optional conversation store override (defaults to shared in-memory LRU store) */
  conversationStore?: AskConversationStore;
  /** Optional explicit prior turns override */
  priorTurns?: AskTurn[];
  /** Optional targeted display (`active` | `builtin` | `external` | `all`) */
  displayTarget?: DisplayTargetMode;
  onChunk?: (chunk: string, accumulated: string) => void;
  signal?: AbortSignal;
}

const VALID_DISPLAY_TARGETS = new Set<DisplayTargetMode>([
  "active",
  "builtin",
  "external",
  "all"
]);

export function normalizeDisplayTarget(raw: unknown): DisplayTargetMode | undefined {
  if (typeof raw !== "string") return undefined;
  const lower = raw.trim().toLowerCase();
  if (lower === "built-in" || lower === "internal" || lower === "laptop") {
    return "builtin";
  }
  return VALID_DISPLAY_TARGETS.has(lower as DisplayTargetMode)
    ? (lower as DisplayTargetMode)
    : undefined;
}

/**
 * Infers which physical display a user is asking about from natural language.
 */
export function inferDisplayTargetFromQuestion(question: string): DisplayTargetMode | undefined {
  const q = question.trim();
  if (!q) return undefined;
  if (
    /笔记本(?:电脑)?(?:屏幕|屏)|内置(?:屏幕|屏)|自带(?:屏幕|屏)|电脑自带|macbook\s*(?:screen|display)|laptop\s*(?:screen|display)|built[- ]?in\s*(?:screen|display)/i.test(
      q
    )
  ) {
    return "builtin";
  }
  if (
    /外接(?:副)?(?:屏幕|屏|显示屏|显示器)|主显示器|大屏|external\s*(?:monitor|screen|display)/i.test(
      q
    )
  ) {
    return "external";
  }
  if (
    /副屏|另一(?:块|个)(?:屏幕|屏)|其余(?:屏幕|屏)|所有屏幕|全部屏幕|两(?:块|个)屏|多屏|other\s*screen|secondary\s*(?:screen|display)|all\s*(?:screens|displays)/i.test(
      q
    )
  ) {
    return "all";
  }
  return undefined;
}

export interface AskScreenResult {
  conversationId: string;
  turnCount: number;
  turns: AskTurn[];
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

function formatAskConversationHistory(turns: AskTurn[]): string {
  const usable = turns.filter((t) => !t.privacyBlocked && (t.question.trim() || t.answer.trim()));
  if (usable.length === 0) return "";

  const lines: string[] = ["## Conversation History (Previous Ask Turns)"];
  for (const t of usable) {
    const q = redactInlineSecret(t.question.trim().slice(0, 400));
    const a = redactInlineSecret(t.answer.trim().slice(0, 1200));
    lines.push(`### Turn ${t.turnIndex}`);
    lines.push(`User: ${q}`);
    lines.push(`Assistant: ${a}`);
  }
  return lines.join("\n");
}

function turnsToHistoryEntries(turns: AskTurn[], conversationId: string): HistoryEntry[] {
  const entries: HistoryEntry[] = [];
  let cursor = 0;
  for (const t of turns) {
    if (t.privacyBlocked) continue;
    entries.push({
      cursor: ++cursor,
      runId: conversationId,
      timestamp: t.timestamp,
      role: "user",
      text: t.question
    });
    entries.push({
      cursor: ++cursor,
      runId: conversationId,
      timestamp: t.timestamp,
      role: "assistant",
      text: t.answer,
      model: t.provider
    });
  }
  return entries;
}

/**
 * Condenses an Ask Screen conversation's latest Q&A context and optional user intent
 * into an actionable natural-language desktop execution prompt (for DesktopSession.submitPrompt).
 */
export function buildActionPromptFromAsk(
  conversation: Pick<AskConversation, "turns" | "foregroundApp" | "foregroundTitle">,
  followUpInstruction?: string,
  lang: OpenDiveLanguage = "zh-CN"
): string {
  const turns = conversation.turns ?? [];
  const followUp = followUpInstruction?.trim() ?? "";

  if (turns.length === 0 && !followUp) {
    throw new Error("Ask conversation has no turns to convert into an action");
  }

  const latest = turns[turns.length - 1];
  if (latest?.privacyBlocked) {
    throw new Error("Privacy Shield blocked the latest Ask turn; cannot convert to desktop action");
  }

  const isEnglish = lang === "en-US";
  const appLabel = latest?.foregroundApp ?? conversation.foregroundApp ?? null;
  const titleLabel = latest?.foregroundTitle ?? conversation.foregroundTitle ?? null;
  const contextTarget = appLabel
    ? titleLabel
      ? `${appLabel} (${titleLabel})`
      : appLabel
    : isEnglish
      ? "current desktop screen"
      : "当前桌面窗口";

  const usableTurns = turns.filter((t) => !t.privacyBlocked);
  const earlierTurns = usableTurns.slice(Math.max(0, usableTurns.length - 3), -1);

  const compactAnswer = latest
    ? redactInlineSecret(
        latest.answer
          .replace(/\n{3,}/g, "\n\n")
          .trim()
          .slice(0, 1200)
      )
    : "";
  const compactQuestion = latest ? redactInlineSecret(latest.question.trim().slice(0, 300)) : "";

  if (isEnglish) {
    const lines: string[] = [
      `Based on the prior Ask Screen analysis in ${contextTarget}, perform the desktop action below:`
    ];
    if (earlierTurns.length > 0) {
      lines.push(
        `Prior context: ${earlierTurns
          .map((t) => `Q: ${redactInlineSecret(t.question.trim().slice(0, 120))}`)
          .join(" | ")}`
      );
    }
    if (compactQuestion) {
      lines.push(`- Question: ${compactQuestion}`);
    }
    if (compactAnswer) {
      lines.push(`- Findings & Suggested Steps:\n${compactAnswer}`);
    }
    lines.push(
      `- Action Goal: ${
        followUp || "Execute the recommended fix or action directly on the active screen."
      }`
    );
    return lines.join("\n");
  }

  const lines: string[] = [
    `基于刚才在「${contextTarget}」中的屏幕问答上下文，请直接在当前桌面执行以下操作：`
  ];
  if (earlierTurns.length > 0) {
    lines.push(
      `前置追问摘要：${earlierTurns
        .map((t) => `问：${redactInlineSecret(t.question.trim().slice(0, 120))}`)
        .join(" | ")}`
    );
  }
  if (compactQuestion) {
    lines.push(`- 刚才的问题：${compactQuestion}`);
  }
  if (compactAnswer) {
    lines.push(`- 分析结论与建议方案：\n${compactAnswer}`);
  }
  lines.push(
    `- 执行目标：${followUp || "请根据上述分析结论，直接在当前界面完成对应操作并验证结果。"}`
  );
  return lines.join("\n");
}

function buildDemoAskAnswer(params: {
  question: string;
  snapshot: DesktopSnapshot;
  settings: OpenDiveSettings;
  clipboardContext?: ClipboardContext;
  selectionText?: string;
  priorTurns?: AskTurn[];
}): string {
  const { question, snapshot, settings, clipboardContext, selectionText, priorTurns } = params;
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

  const usablePrior = (priorTurns ?? []).filter((t) => !t.privacyBlocked);
  if (usablePrior.length > 0) {
    const prev = usablePrior[usablePrior.length - 1];
    parts.push(
      isEnglish
        ? `- **Follow-up Context (Turn ${usablePrior.length + 1})**: Continuing from "${prev.question.slice(0, 80)}"`
        : `- **连续追问（第 ${usablePrior.length + 1} 轮）**：衔接上一轮「${prev.question.slice(0, 80)}」`
    );
  }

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

  const store = opts.conversationStore ?? defaultAskConversationStore;
  const existingConv = opts.conversationId ? store.get(opts.conversationId) : undefined;
  const priorTurns = opts.priorTurns ?? existingConv?.turns ?? [];

  if (opts.signal?.aborted) {
    return {
      conversationId: existingConv?.id ?? opts.conversationId ?? "",
      turnCount: priorTurns.length,
      turns: priorTurns,
      answer: "",
      durationMs: 0,
      provider: opts.provider.id,
      foregroundApp: opts.snapshot?.frontmostWindow?.app ?? null,
      foregroundTitle: opts.snapshot?.frontmostWindow?.title ?? null,
      clipboardUsed: false,
      aborted: true
    };
  }

  const effectiveDisplayTarget =
    normalizeDisplayTarget(opts.displayTarget) ?? inferDisplayTargetFromQuestion(cleanQuestion);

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
      focusWindowCrop:
        effectiveDisplayTarget && effectiveDisplayTarget !== "active"
          ? false
          : mergedSettings.focusWindowCrop ?? true,
      ...(effectiveDisplayTarget ? { displayTarget: effectiveDisplayTarget } : {}),
      ...(effectiveDisplayTarget === "all" ? { includeSecondaryDisplays: true } : {})
    });
  } else {
    throw new Error("runAskScreen requires either `snapshot` or `adapter`");
  }

  if (opts.signal?.aborted) {
    return {
      conversationId: existingConv?.id ?? opts.conversationId ?? "",
      turnCount: priorTurns.length,
      turns: priorTurns,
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
    const updatedConv = store.appendTurn(existingConv?.id, {
      question: cleanQuestion,
      answer: blockedAnswer,
      foregroundApp: snapshot.frontmostWindow?.app ?? null,
      foregroundTitle: null,
      provider: "local:privacy-shield",
      privacyBlocked: true,
      clipboardUsed: false
    });
    return {
      conversationId: updatedConv.id,
      turnCount: updatedConv.turns.length,
      turns: updatedConv.turns,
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

  const historyBlock = formatAskConversationHistory(priorTurns);
  const userPromptParts = [
    "[ASK_SCREEN_READ_ONLY_MODE]",
    ...(clipboardContext?.available ? [formatClipboardForPrompt(clipboardContext)] : []),
    ...(safeSelection ? [`## Selected Text Context\n\`\`\`\n${safeSelection}\n\`\`\``] : []),
    ...(historyBlock ? [historyBlock] : []),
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
        selectionText: opts.selectionText,
        priorTurns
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
      const mergedHistory: HistoryEntry[] = [
        ...(opts.history ?? []),
        ...turnsToHistoryEntries(priorTurns, existingConv?.id ?? "ask-session")
      ];
      for await (const chunk of opts.provider.streamPlan({
        prompt: userPrompt,
        systemPromptOverride: askSystemPrompt,
        maxTokens: 1200,
        snapshot,
        settings: requestSettings,
        history: mergedHistory,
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

  const cleanAnswer = sanitizeAskAnswer(accumulated);
  const shouldPersistTurn = !aborted || cleanAnswer.length > 0;
  const savedConv = shouldPersistTurn
    ? store.appendTurn(existingConv?.id, {
        question: cleanQuestion,
        answer: cleanAnswer,
        foregroundApp: snapshot.frontmostWindow?.app ?? null,
        foregroundTitle: snapshot.frontmostWindow?.title ?? null,
        provider: opts.provider.id,
        privacyBlocked: Boolean(snapshot.privacyBlocked),
        clipboardUsed,
        ...(aborted ? { aborted: true } : {})
      })
    : existingConv;

  const finalConversationId = savedConv?.id ?? existingConv?.id ?? opts.conversationId ?? "";
  const finalTurns = savedConv?.turns ?? priorTurns;

  return {
    conversationId: finalConversationId,
    turnCount: finalTurns.length,
    turns: finalTurns,
    answer: cleanAnswer,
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
