// Lightweight Local Scheduled Macro Runner
// Polls on a 30-second interval with idempotent deduplication & re-entrancy guards
// for `interval` (every N minutes) and `daily` (HH:MM once per day) macro workflows.
// Supports injectable execution callbacks and safe argv-based macOS notifications.

import { execFile as nodeExecFile } from "node:child_process";
import { promisify } from "node:util";
import type { MacroScheduleMode, MacroWorkflow } from "./macros.js";
import type { MacroRunResult } from "./types.js";

const defaultExecFile = promisify(nodeExecFile);

export const DEFAULT_SCHEDULER_TICK_MS = 30_000;
export const DEFAULT_NOTIFY_TIMEOUT_MS = 2500;
const DAILY_TRIGGER_GRACE_WINDOW_MS = 5 * 60_000;

export type SchedulerExecFileFn = (
  file: string,
  args: readonly string[],
  options?: { timeout?: number; maxBuffer?: number }
) => Promise<{ stdout: string; stderr?: string }>;

export interface MacroScheduleStatusItem {
  id: string;
  name: string;
  enabled: boolean;
  mode: MacroScheduleMode;
  intervalMinutes?: number;
  dailyTime?: string;
  hotkey?: string;
  slashAlias?: string;
  notifyOnComplete: boolean;
  lastRunAt?: number;
  nextRunAt: number | null;
  running: boolean;
  lastError?: string;
}

export interface MacroSchedulerStatus {
  running: boolean;
  tickIntervalMs: number;
  lastTickAt: number | null;
  totalRuns: number;
  activeRuns: string[];
  schedules: MacroScheduleStatusItem[];
}

export interface MacroSchedulerTickResult {
  tickAt: number;
  checked: number;
  triggered: string[];
  skipped: string[];
  errors: Array<{ id: string; error: string }>;
}

export interface TriggerMacroResult {
  ok: boolean;
  macroId: string;
  skipped?: boolean;
  error?: string;
  result?: MacroRunResult | void;
}

export interface MacroSchedulerOptions {
  listMacros: () => MacroWorkflow[];
  onExecute: (macro: MacroWorkflow) => Promise<MacroRunResult | void>;
  onUpdateLastRun?: (macroId: string, lastRunAt: number) => void;
  notify?: (title: string, message: string) => Promise<void>;
  execFile?: SchedulerExecFileFn;
  now?: () => number;
  tickIntervalMs?: number;
  platform?: NodeJS.Platform;
}

/**
 * Static JXA script for macOS Notification Center alerts.
 * Title and message arrive strictly via `argv` after `--` to eliminate AppleScript injection.
 */
const JXA_NOTIFY_SCRIPT = `
function run(argv) {
  var app = Application.currentApplication();
  app.includeStandardAdditions = true;
  var title = String(argv[0] || "OpenDive");
  var body = String(argv[1] || "");
  app.displayNotification(body, { withTitle: title });
}
`.trim();

/**
 * Sends a macOS notification safely using static JXA + `argv` parameter passing.
 */
export async function sendMacOSNotification(
  title: string,
  message: string,
  options?: {
    execFile?: SchedulerExecFileFn;
    timeoutMs?: number;
    platform?: NodeJS.Platform;
  }
): Promise<{ ok: boolean; error?: string }> {
  const effectivePlatform = options?.platform ?? (options?.execFile ? "darwin" : process.platform);
  if (effectivePlatform !== "darwin") {
    return { ok: false, error: "macOS notifications require darwin" };
  }

  const execFileFn = options?.execFile ?? defaultExecFile;
  const timeoutMs =
    typeof options?.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? Math.round(options.timeoutMs)
      : DEFAULT_NOTIFY_TIMEOUT_MS;

  try {
    await execFileFn(
      "osascript",
      ["-l", "JavaScript", "-e", JXA_NOTIFY_SCRIPT, "--", String(title), String(message)],
      { timeout: timeoutMs, maxBuffer: 256 * 1024 }
    );
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err)
    };
  }
}

function parseDailyTime(dailyTime?: string): { hour: number; minute: number } | null {
  if (typeof dailyTime !== "string") return null;
  const m = dailyTime.trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const hour = Number(m[1]);
  const minute = Number(m[2]);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
  return { hour, minute };
}

function formatLocalDateKey(ms: number): string {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function getScheduledTimestampForDay(nowMs: number, hour: number, minute: number, dayOffset = 0): number {
  const d = new Date(nowMs);
  return new Date(
    d.getFullYear(),
    d.getMonth(),
    d.getDate() + dayOffset,
    hour,
    minute,
    0,
    0
  ).getTime();
}

/**
 * Computes the next scheduled epoch millisecond for an enabled MacroWorkflow, or null if disabled/invalid.
 */
export function computeNextRunAt(
  macro: MacroWorkflow,
  nowMs: number,
  effectiveLastRunAt?: number
): number | null {
  const schedule = macro.schedule;
  if (!schedule || !schedule.enabled) return null;

  const lastRun = effectiveLastRunAt ?? schedule.lastRunAt ?? macro.lastRunAt;
  if (schedule.mode === "interval") {
    const mins = schedule.intervalMinutes;
    if (typeof mins !== "number" || !Number.isFinite(mins) || mins < 1) return null;
    const intervalMs = mins * 60_000;
    const anchor = lastRun ?? macro.updatedAt ?? macro.createdAt ?? nowMs;
    const candidate = anchor + intervalMs;
    return candidate <= nowMs ? nowMs : candidate;
  }

  if (schedule.mode === "daily") {
    const parsed = parseDailyTime(schedule.dailyTime);
    if (!parsed) return null;
    const todayTs = getScheduledTimestampForDay(nowMs, parsed.hour, parsed.minute, 0);
    const alreadyRanToday = lastRun !== undefined && lastRun >= todayTs;
    if (!alreadyRanToday && nowMs < todayTs + DAILY_TRIGGER_GRACE_WINDOW_MS) {
      return Math.max(nowMs, todayTs);
    }
    return getScheduledTimestampForDay(nowMs, parsed.hour, parsed.minute, 1);
  }

  return null;
}

export class MacroScheduler {
  private readonly listMacros: () => MacroWorkflow[];
  private readonly onExecute: (macro: MacroWorkflow) => Promise<MacroRunResult | void>;
  private readonly onUpdateLastRun?: (macroId: string, lastRunAt: number) => void;
  private readonly notifyFn: (title: string, message: string) => Promise<void>;
  private readonly nowFn: () => number;
  private readonly tickIntervalMs: number;

  private timer: ReturnType<typeof setInterval> | null = null;
  private lastTickAt: number | null = null;
  private totalRuns = 0;

  private readonly runningMacroIds = new Set<string>();
  private readonly lastRunAtById = new Map<string, number>();
  private readonly lastDailySlotById = new Map<string, string>();
  private readonly lastErrorById = new Map<string, string>();

  constructor(options: MacroSchedulerOptions) {
    this.listMacros = options.listMacros;
    this.onExecute = options.onExecute;
    this.onUpdateLastRun = options.onUpdateLastRun;
    this.nowFn = options.now ?? (() => Date.now());
    this.tickIntervalMs =
      typeof options.tickIntervalMs === "number" &&
      Number.isFinite(options.tickIntervalMs) &&
      options.tickIntervalMs >= 100
        ? Math.round(options.tickIntervalMs)
        : DEFAULT_SCHEDULER_TICK_MS;
    this.notifyFn =
      options.notify ??
      (async (title: string, message: string) => {
        await sendMacOSNotification(title, message, {
          execFile: options.execFile,
          platform: options.platform
        });
      });
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, this.tickIntervalMs);
    if (typeof this.timer.unref === "function") {
      this.timer.unref();
    }
  }

  stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
  }

  isRunning(): boolean {
    return this.timer !== null;
  }

  private getEffectiveLastRunAt(macro: MacroWorkflow): number | undefined {
    const tracked = this.lastRunAtById.get(macro.id);
    const stored = macro.schedule?.lastRunAt;
    const candidates = [tracked, stored].filter(
      (val): val is number => typeof val === "number" && Number.isFinite(val) && val > 0
    );
    if (candidates.length === 0) return undefined;
    return Math.max(...candidates);
  }

  private isDue(macro: MacroWorkflow, nowMs: number): { due: boolean; dailySlot?: string } {
    const schedule = macro.schedule;
    if (!schedule || !schedule.enabled) return { due: false };
    if (this.runningMacroIds.has(macro.id)) return { due: false };

    const lastRun = this.getEffectiveLastRunAt(macro);

    if (schedule.mode === "interval") {
      const mins = schedule.intervalMinutes;
      if (typeof mins !== "number" || !Number.isFinite(mins) || mins < 1) {
        return { due: false };
      }
      const intervalMs = mins * 60_000;
      const anchor = lastRun ?? macro.updatedAt ?? macro.createdAt ?? nowMs;
      return { due: nowMs - anchor >= intervalMs };
    }

    if (schedule.mode === "daily") {
      const parsed = parseDailyTime(schedule.dailyTime);
      if (!parsed) return { due: false };
      const scheduledTodayMs = getScheduledTimestampForDay(nowMs, parsed.hour, parsed.minute, 0);
      if (nowMs < scheduledTodayMs || nowMs - scheduledTodayMs >= DAILY_TRIGGER_GRACE_WINDOW_MS) {
        return { due: false };
      }
      const slot = `${formatLocalDateKey(nowMs)}@${String(parsed.hour).padStart(2, "0")}:${String(parsed.minute).padStart(2, "0")}`;
      if (this.lastDailySlotById.get(macro.id) === slot) {
        return { due: false };
      }
      if (lastRun !== undefined && lastRun >= scheduledTodayMs) {
        return { due: false };
      }
      return { due: true, dailySlot: slot };
    }

    return { due: false };
  }

  private async executeMacroInternal(
    macro: MacroWorkflow,
    startedAt: number,
    dailySlot?: string
  ): Promise<TriggerMacroResult> {
    if (this.runningMacroIds.has(macro.id)) {
      return {
        ok: false,
        macroId: macro.id,
        skipped: true,
        error: `Macro "${macro.name}" is already running`
      };
    }

    // Lock and record idempotency markers synchronously before awaiting execution
    // so concurrent ticks cannot double-trigger the same macro.
    this.runningMacroIds.add(macro.id);
    this.lastRunAtById.set(macro.id, startedAt);
    if (dailySlot) {
      this.lastDailySlotById.set(macro.id, dailySlot);
    }
    try {
      this.onUpdateLastRun?.(macro.id, startedAt);
    } catch {
      // Non-fatal metadata update failure
    }

    try {
      const result = await this.onExecute(macro);
      this.totalRuns += 1;
      this.lastErrorById.delete(macro.id);

      if (macro.schedule?.notifyOnComplete) {
        const summary =
          result && typeof result === "object" && "okCount" in result && Array.isArray(result.results)
            ? `Completed (${result.okCount}/${result.results.length} steps)`
            : "Scheduled macro completed";
        try {
          await this.notifyFn(`OpenDive · ${macro.name}`, summary);
        } catch {
          // Notification failures never abort scheduler state
        }
      }

      return {
        ok: true,
        macroId: macro.id,
        result
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.lastErrorById.set(macro.id, msg);
      return {
        ok: false,
        macroId: macro.id,
        error: msg
      };
    } finally {
      this.runningMacroIds.delete(macro.id);
    }
  }

  /**
   * Evaluates all scheduled macros once at the current timestamp and runs due entries.
   */
  async tick(): Promise<MacroSchedulerTickResult> {
    const tickAt = this.nowFn();
    this.lastTickAt = tickAt;

    const macros = this.listMacros();
    const triggered: string[] = [];
    const skipped: string[] = [];
    const errors: Array<{ id: string; error: string }> = [];

    for (const macro of macros) {
      if (!macro.schedule?.enabled) continue;
      const check = this.isDue(macro, tickAt);
      if (!check.due) {
        skipped.push(macro.id);
        continue;
      }

      const execRes = await this.executeMacroInternal(macro, tickAt, check.dailySlot);
      if (execRes.ok) {
        triggered.push(macro.id);
      } else if (execRes.skipped) {
        skipped.push(macro.id);
      } else {
        errors.push({ id: macro.id, error: execRes.error ?? "Execution failed" });
      }
    }

    return {
      tickAt,
      checked: macros.filter((m) => Boolean(m.schedule?.enabled)).length,
      triggered,
      skipped,
      errors
    };
  }

  /**
   * Immediately executes a macro by ID if it is not already running.
   */
  async triggerNow(macroId: string): Promise<TriggerMacroResult> {
    const macro = this.listMacros().find((m) => m.id === macroId);
    if (!macro) {
      return {
        ok: false,
        macroId,
        error: `Macro not found: ${macroId}`
      };
    }
    const nowMs = this.nowFn();
    let dailySlot: string | undefined;
    if (macro.schedule?.mode === "daily") {
      const parsed = parseDailyTime(macro.schedule.dailyTime);
      if (parsed) {
        const scheduledTodayMs = getScheduledTimestampForDay(nowMs, parsed.hour, parsed.minute, 0);
        if (nowMs >= scheduledTodayMs && nowMs - scheduledTodayMs < DAILY_TRIGGER_GRACE_WINDOW_MS) {
          dailySlot = `${formatLocalDateKey(nowMs)}@${String(parsed.hour).padStart(2, "0")}:${String(parsed.minute).padStart(2, "0")}`;
        }
      }
    }
    return this.executeMacroInternal(macro, nowMs, dailySlot);
  }

  /**
   * Returns current scheduler state and per-macro schedule metadata.
   */
  getStatus(): MacroSchedulerStatus {
    const nowMs = this.nowFn();
    const macros = this.listMacros();
    const schedules: MacroScheduleStatusItem[] = [];

    for (const macro of macros) {
      if (!macro.schedule && !macro.hotkey && !macro.slashAlias) continue;
      const lastRunAt = this.getEffectiveLastRunAt(macro);
      const schedule = macro.schedule;
      schedules.push({
        id: macro.id,
        name: macro.name,
        enabled: Boolean(schedule?.enabled),
        mode: schedule?.mode ?? "interval",
        ...(schedule?.intervalMinutes !== undefined ? { intervalMinutes: schedule.intervalMinutes } : {}),
        ...(schedule?.dailyTime !== undefined ? { dailyTime: schedule.dailyTime } : {}),
        ...(macro.hotkey ? { hotkey: macro.hotkey } : {}),
        ...(macro.slashAlias ? { slashAlias: macro.slashAlias } : {}),
        notifyOnComplete: Boolean(schedule?.notifyOnComplete),
        ...(lastRunAt !== undefined ? { lastRunAt } : {}),
        nextRunAt: computeNextRunAt(macro, nowMs, lastRunAt),
        running: this.runningMacroIds.has(macro.id),
        ...(this.lastErrorById.has(macro.id) ? { lastError: this.lastErrorById.get(macro.id) } : {})
      });
    }

    return {
      running: this.isRunning(),
      tickIntervalMs: this.tickIntervalMs,
      lastTickAt: this.lastTickAt,
      totalRuns: this.totalRuns,
      activeRuns: [...this.runningMacroIds],
      schedules
    };
  }
}
