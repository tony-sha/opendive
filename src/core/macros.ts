// Local Macros / Replayable Workflows Engine
// Handles trigger normalization (bilingual EN/ZH punctuation & whitespace insensitive),
// DSL command sanitization from completed tasks, slash-command autocomplete, hotkeys,
// schedule config normalization, and sub-millisecond macro matching.

import { parseOpenDiveLine } from "./dsl.js";
import type { CommandResult, OpenDiveMacro, OpenDiveTask } from "./types.js";

const DEFAULT_MAX_MACRO_SLEEP_MS = 1000;

export type MacroScheduleMode = "interval" | "daily";

export interface MacroScheduleConfig {
  enabled: boolean;
  mode: MacroScheduleMode;
  intervalMinutes?: number;
  dailyTime?: string; // "HH:MM" 24-hour local time, e.g. "09:30"
  notifyOnComplete?: boolean;
  lastRunAt?: number;
}

/**
 * Backward-compatible workflow extension adding slash alias, global hotkey, and schedule config.
 */
export interface MacroWorkflow extends OpenDiveMacro {
  slashAlias?: string;
  hotkey?: string;
  schedule?: MacroScheduleConfig;
}

/**
 * Normalizes a macro name or trigger phrase for exact bilingual matching
 * by lowercasing and stripping whitespace and punctuation.
 */
export function normalizeMacroTrigger(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[\p{P}\s]+/gu, "");
}

/**
 * Deduplicates and cleans a list of trigger strings while preserving readable display text.
 */
export function normalizeMacroTriggers(triggers: string[]): string[] {
  const seen = new Set<string>();
  const cleaned: string[] = [];
  for (const raw of triggers) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const norm = normalizeMacroTrigger(trimmed);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    cleaned.push(trimmed);
  }
  return cleaned;
}

/**
 * Finds the first saved macro whose name or any trigger matches the user prompt
 * after punctuation/whitespace normalization.
 */
export function matchMacroByPrompt(prompt: string, macros: OpenDiveMacro[]): OpenDiveMacro | null {
  const normPrompt = normalizeMacroTrigger(prompt);
  if (!normPrompt) return null;

  for (const macro of macros) {
    if (normalizeMacroTrigger(macro.name) === normPrompt) {
      return macro;
    }
    if (macro.triggers.some((t) => normalizeMacroTrigger(t) === normPrompt)) {
      return macro;
    }
  }
  return null;
}

/**
 * Cleans raw DSL lines into a replayable macro sequence:
 * - Drops blank lines, comments, and unparseable commands
 * - Drops loop control / clock commands (`continue`, `done`, `wait`)
 * - Drops long sleeps (> maxSleepMs), zero sleeps, leading/trailing sleeps,
 *   and consecutive redundant sleeps
 */
export function sanitizeMacroCommands(
  commands: string[],
  maxSleepMs = DEFAULT_MAX_MACRO_SLEEP_MS
): string[] {
  const filtered: Array<{ raw: string; isSleep: boolean }> = [];

  for (const rawLine of commands) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    const parsed = parseOpenDiveLine(trimmed);
    if (parsed.ignored || parsed.error || !parsed.command) {
      continue;
    }

    const cmd = parsed.command;
    if (cmd.kind === "continue" || cmd.kind === "done" || cmd.kind === "wait") {
      continue;
    }

    if (cmd.kind === "sleep") {
      if (cmd.ms <= 0 || cmd.ms > maxSleepMs) {
        continue;
      }
      // Collapse consecutive sleeps
      if (filtered.length === 0 || filtered[filtered.length - 1].isSleep) {
        continue;
      }
      filtered.push({ raw: trimmed, isSleep: true });
      continue;
    }

    filtered.push({ raw: trimmed, isSleep: false });
  }

  // Strip trailing sleep
  while (filtered.length > 0 && filtered[filtered.length - 1].isSleep) {
    filtered.pop();
  }

  return filtered.map((item) => item.raw);
}

/**
 * Extracts a clean replayable DSL sequence from executed CommandResults,
 * automatically discarding failed or invalid commands.
 */
export function sanitizeMacroCommandsFromResults(
  results: CommandResult[],
  maxSleepMs = DEFAULT_MAX_MACRO_SLEEP_MS
): string[] {
  const okLines = results.filter((r) => r.ok).map((r) => r.raw);
  return sanitizeMacroCommands(okLines, maxSleepMs);
}

/**
 * Normalizes a `/alias` string by trimming whitespace and stripping any leading `/`.
 */
export function normalizeSlashAlias(alias?: string | null): string | undefined {
  if (typeof alias !== "string") return undefined;
  const cleaned = alias.trim().replace(/^\/+/, "").trim();
  return cleaned || undefined;
}

/**
 * Normalizes a shortcut string (e.g. `Control+Shift+1`).
 */
export function normalizeMacroHotkey(hotkey?: string | null): string | undefined {
  if (typeof hotkey !== "string") return undefined;
  const cleaned = hotkey.trim();
  return cleaned || undefined;
}

/**
 * Validates and normalizes a macro schedule payload.
 */
export function validateAndNormalizeMacroSchedule(
  input: unknown
): { ok: true; schedule: MacroScheduleConfig } | { ok: false; error: string } {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, error: "Schedule configuration must be an object" };
  }

  const raw = input as Record<string, unknown>;
  const mode = raw.mode;
  if (mode !== "interval" && mode !== "daily") {
    return { ok: false, error: 'Schedule mode must be "interval" or "daily"' };
  }

  const enabled = typeof raw.enabled === "boolean" ? raw.enabled : true;
  const notifyOnComplete =
    typeof raw.notifyOnComplete === "boolean" ? raw.notifyOnComplete : undefined;
  const lastRunAt =
    typeof raw.lastRunAt === "number" && Number.isFinite(raw.lastRunAt) && raw.lastRunAt >= 0
      ? raw.lastRunAt
      : undefined;

  if (mode === "interval") {
    const intervalMinutes = Number(raw.intervalMinutes);
    if (!Number.isFinite(intervalMinutes) || intervalMinutes < 1) {
      return { ok: false, error: "intervalMinutes must be a finite number >= 1" };
    }
    return {
      ok: true,
      schedule: {
        enabled,
        mode: "interval",
        intervalMinutes: Math.round(intervalMinutes),
        ...(notifyOnComplete !== undefined ? { notifyOnComplete } : {}),
        ...(lastRunAt !== undefined ? { lastRunAt } : {})
      }
    };
  }

  const rawDaily = typeof raw.dailyTime === "string" ? raw.dailyTime.trim() : "";
  const timeMatch = rawDaily.match(/^(\d{1,2}):(\d{2})$/);
  if (!timeMatch) {
    return { ok: false, error: 'dailyTime must be in "HH:MM" 24-hour format (e.g. "09:30")' };
  }
  const hh = Number(timeMatch[1]);
  const mm = Number(timeMatch[2]);
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59) {
    return { ok: false, error: 'dailyTime hour must be 00-23 and minute must be 00-59' };
  }
  const dailyTime = `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;

  return {
    ok: true,
    schedule: {
      enabled,
      mode: "daily",
      dailyTime,
      ...(notifyOnComplete !== undefined ? { notifyOnComplete } : {}),
      ...(lastRunAt !== undefined ? { lastRunAt } : {})
    }
  };
}

function scoreSubsequence(needle: string, haystack: string): number {
  if (!needle || !haystack || needle.length > haystack.length) return 0;
  let ni = 0;
  let firstIdx = -1;
  let lastIdx = -1;
  for (let hi = 0; hi < haystack.length && ni < needle.length; hi++) {
    if (haystack[hi] === needle[ni]) {
      if (firstIdx === -1) firstIdx = hi;
      lastIdx = hi;
      ni += 1;
    }
  }
  if (ni !== needle.length) return 0;
  const spanPenalty = Math.max(0, lastIdx - firstIdx + 1 - needle.length);
  const startPenalty = Math.min(10, firstIdx);
  return Math.max(10, 35 - Math.min(20, spanPenalty) - startPenalty);
}

function scoreCandidateMatch(rawNeedle: string, normNeedle: string, candidate: string): number {
  const rawCand = candidate.trim().toLowerCase();
  const normCand = normalizeMacroTrigger(candidate);
  if (!rawCand && !normCand) return 0;

  let best = 0;
  const pairs: Array<[string, string]> = [];
  if (rawNeedle && rawCand) pairs.push([rawNeedle, rawCand]);
  if (normNeedle && normCand) pairs.push([normNeedle, normCand]);

  for (const [needle, cand] of pairs) {
    if (cand === needle) {
      best = Math.max(best, 100);
      continue;
    }
    if (cand.startsWith(needle)) {
      const closeness = Math.round((needle.length / cand.length) * 10);
      best = Math.max(best, 80 + closeness);
      continue;
    }
    const tokens = cand.split(/[\s\-_:/]+/).filter(Boolean);
    if (tokens.some((tok) => tok.startsWith(needle))) {
      best = Math.max(best, 72);
      continue;
    }
    const subIdx = cand.indexOf(needle);
    if (subIdx !== -1) {
      best = Math.max(best, 55 - Math.min(15, subIdx));
      continue;
    }
    const subseq = scoreSubsequence(needle, cand);
    if (subseq > 0) {
      best = Math.max(best, subseq);
    }
  }
  return best;
}

/**
 * Matches and ranks macros for `/` or `/prefix` slash-command autocomplete across
 * `slashAlias`, `name`, and `triggers` with fuzzy prefix/subsequence scoring.
 */
export function matchSlashMacros(query: string, macros: MacroWorkflow[]): MacroWorkflow[] {
  const trimmed = String(query ?? "").trim();
  const stripped = trimmed.startsWith("/") ? trimmed.slice(1).trim() : trimmed;
  const rawNeedle = stripped.toLowerCase();
  const normNeedle = normalizeMacroTrigger(stripped);

  if (!rawNeedle && !normNeedle) {
    return [...macros].sort((a, b) => {
      const aHasAlias = normalizeSlashAlias(a.slashAlias) ? 1 : 0;
      const bHasAlias = normalizeSlashAlias(b.slashAlias) ? 1 : 0;
      if (aHasAlias !== bHasAlias) return bHasAlias - aHasAlias;
      if (a.runCount !== b.runCount) return b.runCount - a.runCount;
      if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt;
      return a.name.localeCompare(b.name);
    });
  }

  const scored: Array<{ macro: MacroWorkflow; score: number }> = [];
  for (const macro of macros) {
    let bestScore = 0;

    const alias = normalizeSlashAlias(macro.slashAlias);
    if (alias) {
      const aliasScore = scoreCandidateMatch(rawNeedle, normNeedle, alias);
      if (aliasScore > 0) {
        bestScore = Math.max(bestScore, aliasScore + 25);
      }
    }

    const nameScore = scoreCandidateMatch(rawNeedle, normNeedle, macro.name);
    if (nameScore > 0) {
      bestScore = Math.max(bestScore, nameScore + 12);
    }

    for (const trigger of macro.triggers) {
      const trigScore = scoreCandidateMatch(rawNeedle, normNeedle, trigger);
      if (trigScore > 0) {
        bestScore = Math.max(bestScore, trigScore);
      }
    }

    if (bestScore > 0) {
      scored.push({ macro, score: bestScore });
    }
  }

  scored.sort((a, b) => {
    if (a.score !== b.score) return b.score - a.score;
    if (a.macro.runCount !== b.macro.runCount) return b.macro.runCount - a.macro.runCount;
    if (a.macro.updatedAt !== b.macro.updatedAt) return b.macro.updatedAt - a.macro.updatedAt;
    return a.macro.name.localeCompare(b.macro.name);
  });

  return scored.map((item) => item.macro);
}

/**
 * Builds normalized macro creation parameters from a task and its command history.
 */
export function buildMacroPayloadFromTask(
  task: OpenDiveTask,
  rawCommands: string[],
  options?: {
    name?: string;
    triggers?: string[];
    description?: string;
    slashAlias?: string;
    hotkey?: string;
    schedule?: MacroScheduleConfig;
  }
): {
  name: string;
  triggers: string[];
  commands: string[];
  description?: string;
  slashAlias?: string;
  hotkey?: string;
  schedule?: MacroScheduleConfig;
} {
  const commands = sanitizeMacroCommands(rawCommands);
  const name = options?.name?.trim() || task.title.trim() || `Task #${task.id}`;
  const rawTriggers = options?.triggers && options.triggers.length > 0 ? options.triggers : [task.title, name];
  const triggers = normalizeMacroTriggers(rawTriggers);
  const slashAlias = normalizeSlashAlias(options?.slashAlias);
  const hotkey = normalizeMacroHotkey(options?.hotkey);

  return {
    name,
    triggers: triggers.length > 0 ? triggers : [name],
    commands,
    description: options?.description?.trim() || undefined,
    ...(slashAlias ? { slashAlias } : {}),
    ...(hotkey ? { hotkey } : {}),
    ...(options?.schedule ? { schedule: options.schedule } : {})
  };
}
