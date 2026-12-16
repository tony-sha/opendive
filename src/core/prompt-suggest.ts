// Smart Prompt Prediction & Inline Ghost-Text Autocomplete (Zero-Screenshot, <20ms)
// Combines SQLite task history frequency/recency, 0ms local macros, frontmost window context,
// and built-in bilingual desktop templates for `GET /api/suggest` and Tab completion.

import { matchSlashMacros, normalizeSlashAlias, type MacroWorkflow } from "./macros.js";
import type { HistoryTaskRecord, OpenDiveLanguage, OpenDiveMacro } from "./types.js";

export type SuggestSource = "history" | "macro" | "template" | "context" | "none";

export interface SuggestCandidate {
  suggestion: string;
  fullText: string;
  source: Exclude<SuggestSource, "none">;
  reason: string;
}

export interface PromptSuggestInput {
  q?: string;
  lang?: OpenDiveLanguage | string;
  app?: string;
  title?: string;
  historyTasks?: HistoryTaskRecord[];
  macros?: Array<OpenDiveMacro & { slashAlias?: string }>;
  now?: number;
}

export interface PromptSuggestResponse {
  suggestion: string;
  fullText: string;
  source: SuggestSource;
  reason: string;
  candidates: SuggestCandidate[];
}

type AppCategory = "messaging" | "browser" | "dev" | "finder" | "general";

interface ScoredCandidate {
  fullText: string;
  source: Exclude<SuggestSource, "none">;
  reason: string;
  score: number;
}

const BUILTIN_TEMPLATES_ZH: ReadonlyArray<{ text: string; category?: AppCategory }> = [
  { text: "帮我总结当前聊天重点", category: "messaging" },
  { text: "标注当前窗口的主要操作区", category: "general" },
  { text: "帮我总结当前网页要点", category: "browser" },
  { text: "解释当前屏幕里的报错信息", category: "dev" },
  { text: "标注当前窗口按钮", category: "dev" },
  { text: "整理当前文件夹", category: "finder" },
  { text: "打开飞书", category: "general" },
  { text: "打开系统设置", category: "general" },
  { text: "打开 github.com", category: "browser" },
  { text: "向下滚动", category: "general" },
  { text: "向上滚动", category: "general" },
  { text: "清除标注", category: "general" },
  { text: "搜索 ", category: "general" }
];

const BUILTIN_TEMPLATES_EN: ReadonlyArray<{ text: string; category?: AppCategory }> = [
  { text: "Summarize the key points in this chat", category: "messaging" },
  { text: "Annotate the main controls in this window", category: "general" },
  { text: "Summarize this webpage", category: "browser" },
  { text: "Explain the error shown on screen", category: "dev" },
  { text: "Annotate the buttons in this window", category: "dev" },
  { text: "Organize the current folder", category: "finder" },
  { text: "Open github.com", category: "browser" },
  { text: "Open System Settings", category: "general" },
  { text: "Scroll down", category: "general" },
  { text: "Scroll up", category: "general" },
  { text: "Clear annotations", category: "general" }
];

export function detectAppCategory(app?: string, title?: string): AppCategory {
  const combined = `${app ?? ""} ${title ?? ""}`.toLowerCase();
  if (!combined.trim()) return "general";
  if (
    /lark|feishu|飞书|wechat|微信|slack|discord|telegram|mail|邮件|gmail|outlook|messages|信息|dingtalk|钉钉|wecom|企业微信|whatsapp/.test(
      combined
    )
  ) {
    return "messaging";
  }
  if (/chrome|safari|arc|edge|firefox|brave|browser|浏览器/.test(combined)) {
    return "browser";
  }
  if (/terminal|iterm|warp|alacritty|kitty|ghostty|code|vscode|cursor|xcode|intellij|webstorm/.test(combined)) {
    return "dev";
  }
  if (/finder|访达/.test(combined)) {
    return "finder";
  }
  return "general";
}

function getContextSuggestions(category: AppCategory, isEnglish: boolean): ScoredCandidate[] {
  if (isEnglish) {
    switch (category) {
      case "messaging":
        return [
          {
            fullText: "Summarize the key points in this chat",
            source: "context",
            reason: "Tailored for messaging app",
            score: 120
          },
          {
            fullText: "Annotate the main controls in this window",
            source: "context",
            reason: "Visual guide for current window",
            score: 105
          }
        ];
      case "browser":
        return [
          {
            fullText: "Summarize this webpage",
            source: "context",
            reason: "Tailored for browser tab",
            score: 120
          },
          {
            fullText: "Open github.com",
            source: "context",
            reason: "Quick browser jump",
            score: 102
          }
        ];
      case "dev":
        return [
          {
            fullText: "Explain the error shown on screen",
            source: "context",
            reason: "Tailored for terminal / IDE",
            score: 120
          },
          {
            fullText: "Annotate the buttons in this window",
            source: "context",
            reason: "Visual guide for current window",
            score: 104
          }
        ];
      case "finder":
        return [
          {
            fullText: "Organize the current folder",
            source: "context",
            reason: "Tailored for Finder",
            score: 120
          },
          {
            fullText: "Annotate the main controls in this window",
            source: "context",
            reason: "Visual guide for current window",
            score: 102
          }
        ];
      default:
        return [
          {
            fullText: "Annotate the main controls in this window",
            source: "context",
            reason: "Quick screen guidance",
            score: 95
          },
          {
            fullText: "Open github.com",
            source: "context",
            reason: "0ms fast-path action",
            score: 88
          }
        ];
    }
  }

  switch (category) {
    case "messaging":
      return [
        {
          fullText: "帮我总结当前聊天重点",
          source: "context",
          reason: "结合当前聊天/邮件窗口推荐",
          score: 120
        },
        {
          fullText: "标注当前窗口的主要操作区",
          source: "context",
          reason: "当前窗口操作指引",
          score: 105
        }
      ];
    case "browser":
      return [
        {
          fullText: "帮我总结当前网页要点",
          source: "context",
          reason: "结合当前浏览器页面推荐",
          score: 120
        },
        {
          fullText: "打开 github.com",
          source: "context",
          reason: "零截图极速直达",
          score: 102
        }
      ];
    case "dev":
      return [
        {
          fullText: "解释当前屏幕里的报错信息",
          source: "context",
          reason: "结合当前终端 / IDE 推荐",
          score: 120
        },
        {
          fullText: "标注当前窗口按钮",
          source: "context",
          reason: "当前窗口控件标注",
          score: 104
        }
      ];
    case "finder":
      return [
        {
          fullText: "整理当前文件夹",
          source: "context",
          reason: "结合访达当前目录推荐",
          score: 120
        },
        {
          fullText: "标注当前窗口的主要操作区",
          source: "context",
          reason: "当前窗口操作指引",
          score: 102
        }
      ];
    default:
      return [
        {
          fullText: "标注当前窗口的主要操作区",
          source: "context",
          reason: "当前桌面屏幕引导",
          score: 95
        },
        {
          fullText: "打开 github.com",
          source: "context",
          reason: "零截图极速直达",
          score: 88
        }
      ];
  }
}

function buildHistoryStats(
  tasks: HistoryTaskRecord[],
  now: number
): Array<{ text: string; count: number; latestAt: number; completed: boolean }> {
  const map = new Map<
    string,
    { text: string; count: number; latestAt: number; completed: boolean }
  >();
  for (const t of tasks) {
    const trimmed = t.instruction.trim();
    if (!trimmed || trimmed.startsWith("[Macro]")) continue;
    const key = trimmed.toLowerCase();
    const existing = map.get(key);
    const ts = t.startedAt || now;
    if (!existing) {
      map.set(key, {
        text: trimmed,
        count: 1,
        latestAt: ts,
        completed: t.status === "completed"
      });
    } else {
      existing.count += 1;
      if (ts > existing.latestAt) {
        existing.latestAt = ts;
        existing.text = trimmed;
      }
      if (t.status === "completed") existing.completed = true;
    }
  }
  return Array.from(map.values());
}

function historyMatchesCategory(text: string, category: AppCategory): boolean {
  const lower = text.toLowerCase();
  if (category === "messaging") {
    return /飞书|lark|微信|wechat|slack|消息|回复|聊天|邮件|mail/.test(lower);
  }
  if (category === "browser") {
    return /http|github|网页|浏览器|标签|google|baidu|chrome|safari/.test(lower);
  }
  if (category === "dev") {
    return /报错|error|终端|terminal|代码|code|编译|构建|git/.test(lower);
  }
  if (category === "finder") {
    return /文件|目录|finder|访达|整理/.test(lower);
  }
  return false;
}

function dedupeAndSortCandidates(
  items: ScoredCandidate[],
  rawQuery: string
): SuggestCandidate[] {
  const seen = new Set<string>();
  const sorted = [...items].sort((a, b) => b.score - a.score);
  const out: SuggestCandidate[] = [];
  for (const item of sorted) {
    const key = item.fullText.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const suffix =
      rawQuery.length > 0 && key.startsWith(rawQuery.toLowerCase())
        ? item.fullText.slice(rawQuery.length)
        : item.fullText;
    out.push({
      suggestion: suffix,
      fullText: item.fullText,
      source: item.source,
      reason: item.reason
    });
    if (out.length >= 3) break;
  }
  return out;
}

export function suggestPrompts(input: PromptSuggestInput): PromptSuggestResponse {
  const rawQ = input.q ?? "";
  const trimmedQ = rawQ.trim();
  const qLower = rawQ.toLowerCase();
  const isEnglish = input.lang === "en-US";
  const now = input.now ?? Date.now();
  const category = detectAppCategory(input.app, input.title);
  const historyStats = buildHistoryStats(input.historyTasks ?? [], now);
  const macros = input.macros ?? [];

  const pool: ScoredCandidate[] = [];

  if (trimmedQ.length > 0) {
    // 1. Prefix match on SQLite task history (frequency + recency weighted)
    for (const h of historyStats) {
      if (h.text.toLowerCase().startsWith(qLower) && h.text.length > rawQ.length) {
        const ageHours = Math.max(0, (now - h.latestAt) / 3_600_000);
        const recencyBoost = Math.max(0, 40 - ageHours * 1.5);
        const freqBoost = Math.min(80, h.count * 22);
        const statusBoost = h.completed ? 12 : 0;
        const ctxBoost = historyMatchesCategory(h.text, category) ? 16 : 0;
        pool.push({
          fullText: h.text,
          source: "history",
          reason: isEnglish
            ? `From history (${h.count}×)`
            : `历史高频指令 (${h.count} 次)`,
          score: 200 + freqBoost + recencyBoost + statusBoost + ctxBoost
        });
      }
    }

    // 2. Prefix match on saved 0ms local macros, slashAliases & triggers
    for (const m of macros) {
      const alias = m.slashAlias ? normalizeSlashAlias(m.slashAlias) : "";
      if (alias) {
        const slashText = `/${alias}`;
        if (slashText.toLowerCase().startsWith(qLower) && slashText.length > rawQ.length) {
          pool.push({
            fullText: slashText,
            source: "macro",
            reason: isEnglish ? `0ms Macro: ${m.name}` : `0ms 本地宏：${m.name}`,
            score: (trimmedQ.startsWith("/") ? 225 : 190) + Math.min(40, (m.runCount ?? 0) * 10)
          });
        }
      }
      const candidatesForMacro = [m.name, ...(m.triggers ?? [])];
      for (const cand of candidatesForMacro) {
        const text = cand.trim();
        if (text.toLowerCase().startsWith(qLower) && text.length > rawQ.length) {
          pool.push({
            fullText: text,
            source: "macro",
            reason: isEnglish ? `0ms Macro: ${m.name}` : `0ms 本地宏：${m.name}`,
            score: 185 + Math.min(40, (m.runCount ?? 0) * 10)
          });
        }
      }
    }

    if (trimmedQ.startsWith("/")) {
      const slashMatched = matchSlashMacros(trimmedQ, macros as MacroWorkflow[]);
      for (let idx = 0; idx < slashMatched.length; idx++) {
        const m = slashMatched[idx];
        const alias = m.slashAlias ? normalizeSlashAlias(m.slashAlias) : "";
        const fullText = alias ? `/${alias}` : (m.triggers?.[0] ?? m.name).trim();
        if (fullText && fullText.length > rawQ.length) {
          pool.push({
            fullText,
            source: "macro",
            reason: isEnglish ? `0ms Macro: ${m.name}` : `0ms 本地宏：${m.name}`,
            score: 215 - idx * 5 + Math.min(40, (m.runCount ?? 0) * 10)
          });
        }
      }
    }

    // 3. Prefix match on built-in bilingual desktop templates
    const templates = isEnglish ? BUILTIN_TEMPLATES_EN : BUILTIN_TEMPLATES_ZH;
    for (const tpl of templates) {
      if (tpl.text.toLowerCase().startsWith(qLower) && tpl.text.length > rawQ.length) {
        const ctxBoost = tpl.category && tpl.category === category ? 24 : 0;
        pool.push({
          fullText: tpl.text,
          source: "template",
          reason: isEnglish ? "Suggested command" : "常用指令模板",
          score: 110 + ctxBoost
        });
      }
    }

    const candidates = dedupeAndSortCandidates(pool, rawQ);
    if (candidates.length === 0) {
      return {
        suggestion: "",
        fullText: "",
        source: "none",
        reason: "",
        candidates: []
      };
    }
    return {
      suggestion: candidates[0].suggestion,
      fullText: candidates[0].fullText,
      source: candidates[0].source,
      reason: candidates[0].reason,
      candidates
    };
  }

  // Empty input: "Guess what the user wants to ask" based on frontmost app + history + macros
  for (const ctxItem of getContextSuggestions(category, isEnglish)) {
    pool.push(ctxItem);
  }

  for (const h of historyStats) {
    const ageHours = Math.max(0, (now - h.latestAt) / 3_600_000);
    const recencyBoost = Math.max(0, 30 - ageHours * 1.2);
    const freqBoost = Math.min(55, h.count * 16);
    const ctxBoost = historyMatchesCategory(h.text, category) ? 35 : 0;
    pool.push({
      fullText: h.text,
      source: "history",
      reason: isEnglish
        ? `Recent history (${h.count}×)`
        : `最近常发指令 (${h.count} 次)`,
      score: 75 + freqBoost + recencyBoost + ctxBoost
    });
  }

  for (const m of macros) {
    const label = (m.triggers?.[0] ?? m.name).trim();
    if (label) {
      pool.push({
        fullText: label,
        source: "macro",
        reason: isEnglish ? `0ms Macro: ${m.name}` : `0ms 本地宏：${m.name}`,
        score: 80 + Math.min(35, (m.runCount ?? 0) * 10)
      });
    }
  }

  const candidates = dedupeAndSortCandidates(pool, "");
  if (candidates.length === 0) {
    return {
      suggestion: "",
      fullText: "",
      source: "none",
      reason: "",
      candidates: []
    };
  }
  return {
    suggestion: candidates[0].suggestion,
    fullText: candidates[0].fullText,
    source: candidates[0].source,
    reason: candidates[0].reason,
    candidates
  };
}
