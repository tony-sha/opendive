// Three-Tier Semantic Target Resolver (inspired by Freefall)
// L1 (<5ms, 0 tokens): Multi-dimensional local AX tree fuzzy scoring
// L2 (Lightweight text-only Decider): Top-8 candidate single-choice prompt without screenshots
// L3 (Vision fallback): Signals caller to use SoM / 2x zoomed crop visual targeting

import { getElementCenter } from "./som.js";
import type { AxElement, Point } from "./types.js";

export type SemanticRoleHint =
  | "button"
  | "input"
  | "tab"
  | "link"
  | "menuitem"
  | "checkbox"
  | "close"
  | "search"
  | (string & {});

export interface ScoreBreakdown {
  textScore: number;
  synonymScore: number;
  roleScore: number;
  positionScore: number;
  visibilityScore: number;
}

export interface ScoredTargetCandidate {
  element: AxElement;
  x: number;
  y: number;
  score: number;
  breakdown: ScoreBreakdown;
}

export type SemanticDeciderDecision =
  | {
      candidateIndex?: number;
      elementId?: string;
      somId?: number;
      reason?: string;
    }
  | string
  | number
  | null
  | undefined;

export type SemanticDeciderCallback = (
  prompt: string,
  candidates: ScoredTargetCandidate[]
) => Promise<SemanticDeciderDecision> | SemanticDeciderDecision;

export interface SemanticTargetRequest {
  query: string;
  elements: AxElement[];
  roleHint?: SemanticRoleHint;
  screenWidth?: number;
  screenHeight?: number;
  windowBounds?: { x: number; y: number; width: number; height: number };
  /** Minimum L1 score to qualify for zero-token direct resolution (default 0.78) */
  highConfidenceThreshold?: number;
  /** Minimum lead margin over 2nd candidate for unambiguous L1 resolution (default 0.15) */
  minLeadMargin?: number;
  /** Minimum score for inclusion in L2 Top-K candidates (default 0.28) */
  minCandidateScore?: number;
  /** Maximum candidates forwarded to L2 text decider (default 8) */
  maxDeciderCandidates?: number;
  /** Optional lightweight text-only LLM decider callback for L2 disambiguation */
  decideWithLlm?: SemanticDeciderCallback;
}

export type TargetResolveResult =
  | {
      tier: "ax_fuzzy";
      x: number;
      y: number;
      element: AxElement;
      confidence: number;
      score: number;
      candidates: ScoredTargetCandidate[];
      elapsedMs: number;
    }
  | {
      tier: "decider";
      x: number;
      y: number;
      element: AxElement;
      confidence: number;
      prompt: string;
      candidates: ScoredTargetCandidate[];
      reason?: string;
      elapsedMs: number;
    }
  | {
      tier: "vision_fallback";
      reason: string;
      hints: string[];
      candidates: ScoredTargetCandidate[];
      prompt?: string;
      elapsedMs: number;
    };

export type ParsedSemanticTargetCommand =
  | {
      kind: "click_target";
      raw: string;
      target: string;
    }
  | {
      kind: "type_target";
      raw: string;
      target: string;
      text: string;
    };

const SYNONYM_GROUPS: ReadonlyArray<ReadonlyArray<string>> = [
  ["search", "find", "lookup", "query", "搜索", "查找", "检索", "搜"],
  ["send", "submit", "post", "reply", "发送", "提交", "回复", "发出"],
  ["close", "dismiss", "exit", "关闭", "退出"],
  ["cancel", "abort", "取消", "放弃"],
  ["ok", "confirm", "yes", "done", "apply", "save", "确定", "确认", "完成", "保存", "应用"],
  ["delete", "remove", "trash", "clear", "删除", "移除", "清空", "清除"],
  ["edit", "modify", "rename", "编辑", "修改", "重命名"],
  ["add", "new", "create", "plus", "添加", "新建", "新增", "创建"],
  ["settings", "preferences", "config", "options", "设置", "偏好", "配置", "选项"],
  ["back", "previous", "prev", "return", "返回", "上一步", "后退"],
  ["next", "continue", "forward", "下一步", "继续", "前进"],
  ["message", "chat", "composer", "消息", "聊天", "输入消息", "对话"],
  ["login", "signin", "sign in", "log in", "登录", "登入"],
  ["copy", "duplicate", "复制", "拷贝"],
  ["paste", "粘贴"],
  ["refresh", "reload", "刷新", "重新加载"],
  ["download", "export", "下载", "导出"],
  ["upload", "import", "上传", "导入"],
  ["menu", "more", "菜单", "更多"],
  ["home", "主页", "首页"],
  ["attach", "attachment", "file", "附件", "文件"],
  ["emoji", "sticker", "表情"],
  ["address", "url", "地址", "网址", "链接"]
];

const SYNONYM_TOKEN_TO_GROUP = new Map<string, number>();
for (let i = 0; i < SYNONYM_GROUPS.length; i++) {
  for (const term of SYNONYM_GROUPS[i]) {
    SYNONYM_TOKEN_TO_GROUP.set(term.toLowerCase(), i);
  }
}

const ROLE_GROUP_MAP: Record<string, Set<string>> = {
  input: new Set(["textfield", "textarea", "searchfield", "combobox", "textview", "input"]),
  button: new Set(["button", "toolbarbutton", "popupbutton", "menubutton", "submit", "pushbutton"]),
  tab: new Set(["tab", "tabgroup", "radiobutton"]),
  link: new Set(["link", "hyperlink"]),
  menuitem: new Set(["menuitem", "menu", "menubaritem"]),
  checkbox: new Set(["checkbox", "switch", "toggle"]),
  search: new Set(["searchfield", "textfield", "combobox", "button"]),
  close: new Set(["button", "toolbarbutton", "closebutton"])
};

const INTERACTIVE_ROLES = new Set([
  "textfield",
  "textarea",
  "searchfield",
  "combobox",
  "button",
  "toolbarbutton",
  "popupbutton",
  "menubutton",
  "link",
  "menuitem",
  "tab",
  "checkbox",
  "radiobutton",
  "switch"
]);

const PASSIVE_ROLES = new Set(["statictext", "group", "genericelement", "image", "scrollarea"]);

function normalizeRole(role: string): string {
  return role.trim().toLowerCase().replace(/^ax/, "");
}

function normalizeText(text: string): string {
  return text.trim().toLowerCase().replace(/\s+/g, " ");
}

function stripOuterQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

/**
 * Strips trailing/descriptive UI role words from a user query to extract core
 * semantics and infer an implicit role hint when none is explicitly passed.
 */
function analyzeQuery(rawQuery: string, explicitRoleHint?: SemanticRoleHint): {
  rawLower: string;
  coreQuery: string;
  effectiveRoleHint?: string;
  intentGroups: Set<number>;
} {
  const rawLower = normalizeText(rawQuery);
  let inferredRole: string | undefined;

  if (/(?:输入框|文本框|搜索框|地址栏|输入栏|input|textfield|textarea|searchfield|searchbox|box|field)$/i.test(rawLower)) {
    inferredRole = "input";
  } else if (/(?:按钮|键|button|btn)$/i.test(rawLower)) {
    inferredRole = "button";
  } else if (/(?:标签页|标签|选项卡|tab)$/i.test(rawLower)) {
    inferredRole = "tab";
  } else if (/(?:链接|超链接|link)$/i.test(rawLower)) {
    inferredRole = "link";
  } else if (/(?:菜单项|菜单|menu\s*item)$/i.test(rawLower)) {
    inferredRole = "menuitem";
  } else if (/(?:复选框|勾选框|开关|checkbox|switch|toggle)$/i.test(rawLower)) {
    inferredRole = "checkbox";
  }

  let coreQuery = rawLower
    .replace(/(?:输入框|文本框|搜索框|按钮|标签页|选项卡|链接|菜单项|复选框|勾选框)$/g, (m) => {
      if (m === "搜索框") return "搜索";
      return "";
    })
    .replace(/\b(?:button|btn|input|field|box|textfield|textarea|searchbox|tab|link|checkbox)\b/gi, "")
    .replace(/\s+/g, " ")
    .trim();

  if (!coreQuery) {
    coreQuery = rawLower;
  }

  const effectiveRoleHint = explicitRoleHint
    ? normalizeRole(explicitRoleHint)
    : inferredRole;

  const intentGroups = new Set<number>();
  for (const term of extractTokens(rawLower)) {
    const g = SYNONYM_TOKEN_TO_GROUP.get(term);
    if (g !== undefined) intentGroups.add(g);
  }
  for (const term of extractTokens(coreQuery)) {
    const g = SYNONYM_TOKEN_TO_GROUP.get(term);
    if (g !== undefined) intentGroups.add(g);
  }

  return { rawLower, coreQuery, effectiveRoleHint, intentGroups };
}

function extractTokens(text: string): string[] {
  const normalized = normalizeText(text);
  if (!normalized) return [];
  const tokens = new Set<string>();
  for (const word of normalized.split(/[\s\-_/:.,!?()[\]{}"']+/).filter(Boolean)) {
    tokens.add(word);
  }
  // Also extract CJK 2-char bigrams and whole CJK runs so phrases like "搜索框" match "搜索"
  const cjkRuns = normalized.match(/[\u4e00-\u9fa5]+/g) ?? [];
  for (const run of cjkRuns) {
    tokens.add(run);
    for (let i = 0; i < run.length; i++) {
      if (run.length <= 4) tokens.add(run[i]);
      if (i + 1 < run.length) tokens.add(run.slice(i, i + 2));
    }
  }
  return Array.from(tokens);
}

function computeTextSimilarity(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a === b) return 1.0;

  if (a.includes(b) || b.includes(a)) {
    const minLen = Math.min(a.length, b.length);
    const maxLen = Math.max(a.length, b.length);
    const ratio = minLen / Math.max(1, maxLen);
    return 0.64 + 0.28 * ratio;
  }

  const tokensA = new Set(extractTokens(a));
  const tokensB = new Set(extractTokens(b));
  if (tokensA.size === 0 || tokensB.size === 0) return 0;

  let overlap = 0;
  for (const tok of tokensA) {
    if (tokensB.has(tok)) overlap += 1;
  }
  if (overlap === 0) return 0;
  const dice = (2 * overlap) / (tokensA.size + tokensB.size);
  return Math.min(0.86, dice * 0.9);
}

function computeSynonymScore(
  queryAnalysis: ReturnType<typeof analyzeQuery>,
  labelLower: string
): number {
  if (!labelLower) return 0;
  const labelTokens = extractTokens(labelLower);
  const labelGroups = new Set<number>();
  for (const tok of labelTokens) {
    const g = SYNONYM_TOKEN_TO_GROUP.get(tok);
    if (g !== undefined) labelGroups.add(g);
  }
  if (queryAnalysis.intentGroups.size === 0 || labelGroups.size === 0) {
    return 0;
  }
  let shared = 0;
  for (const g of queryAnalysis.intentGroups) {
    if (labelGroups.has(g)) shared += 1;
  }
  if (shared === 0) return 0;

  const isPureLabelSynonym =
    SYNONYM_TOKEN_TO_GROUP.has(labelLower) &&
    queryAnalysis.intentGroups.has(SYNONYM_TOKEN_TO_GROUP.get(labelLower)!);
  if (isPureLabelSynonym) {
    return 0.92;
  }
  const union = new Set([...queryAnalysis.intentGroups, ...labelGroups]).size;
  return Math.min(0.88, 0.7 + 0.18 * (shared / Math.max(1, union)));
}

function computeRoleScore(role: string, effectiveRoleHint?: string): number {
  const norm = normalizeRole(role);
  if (effectiveRoleHint) {
    const targetGroup = ROLE_GROUP_MAP[effectiveRoleHint];
    if (targetGroup) {
      if (targetGroup.has(norm)) return 1.0;
      return 0.0;
    }
    if (norm === effectiveRoleHint) return 1.0;
    if (norm.includes(effectiveRoleHint) || effectiveRoleHint.includes(norm)) return 0.85;
    return 0.0;
  }
  if (INTERACTIVE_ROLES.has(norm)) return 0.78;
  if (PASSIVE_ROLES.has(norm)) return 0.25;
  return 0.5;
}

function computePositionPrior(
  queryAnalysis: ReturnType<typeof analyzeQuery>,
  center: Point,
  bounds: { x: number; y: number; width: number; height: number }
): number {
  const nx = (center.x - bounds.x) / Math.max(1, bounds.width);
  const ny = (center.y - bounds.y) / Math.max(1, bounds.height);

  const searchGroup = SYNONYM_TOKEN_TO_GROUP.get("search");
  const sendGroup = SYNONYM_TOKEN_TO_GROUP.get("send");
  const closeGroup = SYNONYM_TOKEN_TO_GROUP.get("close");
  const messageGroup = SYNONYM_TOKEN_TO_GROUP.get("message");

  // Search boxes & URL bars typically live near the top
  if (
    (searchGroup !== undefined && queryAnalysis.intentGroups.has(searchGroup)) ||
    queryAnalysis.effectiveRoleHint === "search"
  ) {
    if (ny <= 0.35) return 1.0;
    if (ny <= 0.55) return 0.65;
    return 0.35;
  }

  // Send / submit buttons typically sit toward the bottom-right
  if (sendGroup !== undefined && queryAnalysis.intentGroups.has(sendGroup)) {
    if (ny >= 0.45 && nx >= 0.45) return 1.0;
    if (ny >= 0.45 || nx >= 0.45) return 0.72;
    return 0.38;
  }

  // Message composer inputs typically sit in the lower half
  if (messageGroup !== undefined && queryAnalysis.intentGroups.has(messageGroup)) {
    if (ny >= 0.5) return 0.95;
    return 0.45;
  }

  // Close buttons typically sit near top corners
  if (closeGroup !== undefined && queryAnalysis.intentGroups.has(closeGroup)) {
    if (ny <= 0.28 && (nx <= 0.2 || nx >= 0.8)) return 1.0;
    return 0.45;
  }

  return 0.55;
}

function computeVisibilityScore(
  el: AxElement,
  center: Point,
  screenWidth: number,
  screenHeight: number
): number {
  if (el.width <= 0 || el.height <= 0) return 0;
  if (
    center.x < 0 ||
    center.y < 0 ||
    center.x > screenWidth ||
    center.y > screenHeight
  ) {
    return 0.1;
  }
  if (el.width < 6 || el.height < 6) return 0.35;
  return 1.0;
}

/**
 * Scores all visible non-secure AX elements against a semantic target request.
 */
export function scoreTargetCandidates(req: SemanticTargetRequest): ScoredTargetCandidate[] {
  const screenWidth = req.screenWidth ?? 1440;
  const screenHeight = req.screenHeight ?? 900;
  const bounds = req.windowBounds ?? { x: 0, y: 0, width: screenWidth, height: screenHeight };
  const queryAnalysis = analyzeQuery(req.query, req.roleHint);

  if (!queryAnalysis.rawLower) return [];

  const scored: ScoredTargetCandidate[] = [];
  for (const el of req.elements) {
    if (el.secure || el.width <= 0 || el.height <= 0) continue;

    const labelLower = normalizeText(el.label ?? "");
    const valueLower = normalizeText(el.value ?? "");
    const center = getElementCenter(el);

    const directLabelScore = Math.max(
      computeTextSimilarity(queryAnalysis.rawLower, labelLower),
      computeTextSimilarity(queryAnalysis.coreQuery, labelLower)
    );
    const valueTextScore = valueLower
      ? Math.max(
          computeTextSimilarity(queryAnalysis.rawLower, valueLower),
          computeTextSimilarity(queryAnalysis.coreQuery, valueLower)
        ) * 0.85
      : 0;
    const textScore = Math.max(directLabelScore, valueTextScore);
    const synonymScore = computeSynonymScore(queryAnalysis, labelLower);
    const semanticMatch = Math.max(textScore, synonymScore);

    // Require at least minimal semantic signal before awarding role/position points
    if (semanticMatch <= 0) {
      continue;
    }

    const roleScore = computeRoleScore(el.role, queryAnalysis.effectiveRoleHint);
    const positionScore = computePositionPrior(queryAnalysis, center, bounds);
    const visibilityScore = computeVisibilityScore(el, center, screenWidth, screenHeight);

    const total =
      0.63 * semanticMatch +
      0.2 * roleScore +
      0.1 * positionScore +
      0.07 * visibilityScore;

    scored.push({
      element: el,
      x: center.x,
      y: center.y,
      score: Number(Math.max(0, Math.min(1, total)).toFixed(4)),
      breakdown: {
        textScore: Number(textScore.toFixed(4)),
        synonymScore: Number(synonymScore.toFixed(4)),
        roleScore: Number(roleScore.toFixed(4)),
        positionScore: Number(positionScore.toFixed(4)),
        visibilityScore: Number(visibilityScore.toFixed(4))
      }
    });
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return (a.element.somId ?? Number.MAX_SAFE_INTEGER) - (b.element.somId ?? Number.MAX_SAFE_INTEGER);
  });
  return scored;
}

/**
 * Generates an ultra-compact text-only single-choice prompt (no screenshots)
 * containing at most Top-K candidates for L2 disambiguation.
 */
export function buildDeciderPrompt(
  query: string,
  candidates: ScoredTargetCandidate[],
  roleHint?: SemanticRoleHint,
  maxCandidates = 8
): string {
  const top = candidates.slice(0, Math.max(1, maxCandidates));
  const hintLine = roleHint ? ` (role: ${roleHint})` : "";
  const lines = [
    `Pick the single UI element matching "${query.trim()}"${hintLine}.`,
    `Reply ONLY with the candidate number 1..${top.length}, or NONE if no element matches.`,
    ...top.map((c, idx) => {
      const idTag = c.element.somId !== undefined ? `#${c.element.somId}` : c.element.id;
      const valSnippet = c.element.value ? ` val="${c.element.value.slice(0, 24)}"` : "";
      return `[${idx + 1}] ${idTag} [${c.element.role}] "${c.element.label}"${valSnippet} @ (${c.x},${c.y})`;
    })
  ];
  return lines.join("\n");
}

function parseDeciderChoice(
  decision: SemanticDeciderDecision,
  candidates: ScoredTargetCandidate[]
): { candidate: ScoredTargetCandidate; reason?: string } | null {
  if (decision === null || decision === undefined) return null;

  if (typeof decision === "number") {
    if (Number.isInteger(decision) && decision >= 1 && decision <= candidates.length) {
      return { candidate: candidates[decision - 1] };
    }
    return null;
  }

  if (typeof decision === "string") {
    const trimmed = decision.trim();
    if (!trimmed || /^(?:none|null|no|n\/a|无)$/i.test(trimmed)) return null;

    // Match "[2]" or "2" or "choice: 2"
    const idxMatch = /^(?:\[)?(\d+)(?:\])?$/.exec(trimmed) ?? /(?:choice|index|option)\s*[:=#]?\s*(\d+)/i.exec(trimmed);
    if (idxMatch) {
      const idx = Number(idxMatch[1]);
      if (idx >= 1 && idx <= candidates.length) {
        return { candidate: candidates[idx - 1] };
      }
    }

    // Match "#somId"
    const somMatch = /^#(\d+)$/.exec(trimmed);
    if (somMatch) {
      const somId = Number(somMatch[1]);
      const found = candidates.find((c) => c.element.somId === somId);
      if (found) return { candidate: found };
    }

    // Match element id
    const byId = candidates.find((c) => c.element.id === trimmed);
    if (byId) return { candidate: byId };
    return null;
  }

  if (typeof decision === "object") {
    if (
      typeof decision.candidateIndex === "number" &&
      decision.candidateIndex >= 1 &&
      decision.candidateIndex <= candidates.length
    ) {
      return { candidate: candidates[decision.candidateIndex - 1], reason: decision.reason };
    }
    if (typeof decision.somId === "number") {
      const found = candidates.find((c) => c.element.somId === decision.somId);
      if (found) return { candidate: found, reason: decision.reason };
    }
    if (typeof decision.elementId === "string") {
      const found = candidates.find((c) => c.element.id === decision.elementId);
      if (found) return { candidate: found, reason: decision.reason };
    }
  }

  return null;
}

/**
 * Synchronous L1-only semantic target check (<5ms, 0 LLM tokens).
 * Returns resolved result when confidence and lead margin meet thresholds;
 * otherwise returns null so the caller can escalate to L2/L3.
 */
export function resolveSemanticTargetL1(
  req: SemanticTargetRequest
): Extract<TargetResolveResult, { tier: "ax_fuzzy" }> | null {
  const startedAt = performance.now();
  const threshold = req.highConfidenceThreshold ?? 0.78;
  const minLeadMargin = req.minLeadMargin ?? 0.15;
  const scored = scoreTargetCandidates(req);
  if (scored.length === 0) return null;

  const top = scored[0];
  const second = scored[1];
  const leadMargin = second ? top.score - second.score : top.score;

  if (top.score >= threshold && leadMargin >= minLeadMargin) {
    return {
      tier: "ax_fuzzy",
      x: top.x,
      y: top.y,
      element: top.element,
      confidence: top.score,
      score: top.score,
      candidates: scored,
      elapsedMs: Number((performance.now() - startedAt).toFixed(3))
    };
  }
  return null;
}

/**
 * Runs the full three-tier semantic target resolution pipeline:
 * - L1: Fast zero-token local AX fuzzy scoring
 * - L2: Lightweight text-only Decider over Top-8 candidates
 * - L3: Vision fallback guidance (SoM / 2x zoom crop)
 */
export async function resolveSemanticTarget(
  req: SemanticTargetRequest
): Promise<TargetResolveResult> {
  const startedAt = performance.now();
  const threshold = req.highConfidenceThreshold ?? 0.78;
  const minLeadMargin = req.minLeadMargin ?? 0.15;
  const minCandidateScore = req.minCandidateScore ?? 0.28;
  const maxDeciderCandidates = req.maxDeciderCandidates ?? 8;

  const scored = scoreTargetCandidates(req);
  const top = scored[0];
  const second = scored[1];
  const leadMargin = second ? top.score - second.score : top?.score ?? 0;

  // L1: Direct high-confidence match
  if (top && top.score >= threshold && leadMargin >= minLeadMargin) {
    return {
      tier: "ax_fuzzy",
      x: top.x,
      y: top.y,
      element: top.element,
      confidence: top.score,
      score: top.score,
      candidates: scored,
      elapsedMs: Number((performance.now() - startedAt).toFixed(3))
    };
  }

  // Filter viable candidates for L2 text Decider
  const viable = scored
    .filter((c) => c.score >= minCandidateScore)
    .slice(0, maxDeciderCandidates);

  if (viable.length > 0) {
    const prompt = buildDeciderPrompt(req.query, viable, req.roleHint, maxDeciderCandidates);
    if (req.decideWithLlm) {
      const rawDecision = await req.decideWithLlm(prompt, viable);
      const parsed = parseDeciderChoice(rawDecision, viable);
      if (parsed) {
        return {
          tier: "decider",
          x: parsed.candidate.x,
          y: parsed.candidate.y,
          element: parsed.candidate.element,
          confidence: Math.max(0.75, parsed.candidate.score),
          prompt,
          candidates: viable,
          reason: parsed.reason,
          elapsedMs: Number((performance.now() - startedAt).toFixed(3))
        };
      }
    }

    // L3 fallback after L2 ambiguity / no decider selection
    return {
      tier: "vision_fallback",
      reason: req.decideWithLlm
        ? `L2 text decider did not select a unique candidate for "${req.query}"`
        : `L1 match for "${req.query}" is ambiguous or below threshold (${top ? top.score.toFixed(2) : "0.00"}) and no L2 decider was configured`,
      hints: ["use_som", "zoom_crop_2x"],
      candidates: viable,
      prompt,
      elapsedMs: Number((performance.now() - startedAt).toFixed(3))
    };
  }

  // L3 fallback when no AX candidate matched at all
  return {
    tier: "vision_fallback",
    reason: `No AX elements matched semantic target "${req.query}"`,
    hints: ["use_som", "zoom_crop_2x", "visual_grounding"],
    candidates: [],
    elapsedMs: Number((performance.now() - startedAt).toFixed(3))
  };
}

/**
 * Parses new semantic targeting DSL primitives:
 * - `click_target <desc>`
 * - `type_target <desc> :: <text>`
 */
export function parseSemanticTargetCommand(rawLine: string): ParsedSemanticTargetCommand | null {
  const line = rawLine.trim();
  if (!line || line.startsWith("#") || line.startsWith("//")) return null;

  const clickMatch = /^click_target\s+(.+)$/i.exec(line);
  if (clickMatch) {
    const target = stripOuterQuotes(clickMatch[1]);
    if (!target) return null;
    return {
      kind: "click_target",
      raw: line,
      target
    };
  }

  const typeMatch = /^type_target\s+(.+?)\s*::\s*(.*)$/i.exec(line);
  if (typeMatch) {
    const target = stripOuterQuotes(typeMatch[1]);
    if (!target) return null;
    const text = typeMatch[2];
    return {
      kind: "type_target",
      raw: line,
      target,
      text
    };
  }

  return null;
}
