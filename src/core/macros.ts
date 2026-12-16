// Local Macros / Replayable Workflows Engine
// Handles trigger normalization (bilingual EN/ZH punctuation & whitespace insensitive),
// DSL command sanitization from completed tasks, and sub-millisecond macro matching.

import { parseOpenDiveLine } from "./dsl.js";
import type { CommandResult, OpenDiveMacro, OpenDiveTask } from "./types.js";

const DEFAULT_MAX_MACRO_SLEEP_MS = 1000;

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
 * Builds normalized macro creation parameters from a task and its command history.
 */
export function buildMacroPayloadFromTask(
  task: OpenDiveTask,
  rawCommands: string[],
  options?: {
    name?: string;
    triggers?: string[];
    description?: string;
  }
): {
  name: string;
  triggers: string[];
  commands: string[];
  description?: string;
} {
  const commands = sanitizeMacroCommands(rawCommands);
  const name = options?.name?.trim() || task.title.trim() || `Task #${task.id}`;
  const rawTriggers = options?.triggers && options.triggers.length > 0 ? options.triggers : [task.title, name];
  const triggers = normalizeMacroTriggers(rawTriggers);

  return {
    name,
    triggers: triggers.length > 0 ? triggers : [name],
    commands,
    description: options?.description?.trim() || undefined
  };
}
