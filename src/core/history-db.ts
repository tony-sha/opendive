// Zero-Dependency Local SQLite Task History & Cross-Session Memory
// Uses Node 22+ built-in `node:sqlite` (DatabaseSync) via dynamic probe with
// graceful fallback to same-schema local JSONL storage when unavailable.
// Enforces 0600 file permissions and strict secret/key redaction.

import { execFile as nodeExecFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { sanitizeStatusText } from "../providers/http.js";
import { resolveSafeTmpDir } from "./tmpdir.js";
import type {
  AccelHits,
  ExecutionMode,
  HistoryStepChannel,
  HistorySummaryStats,
  HistoryTaskRecord,
  HistoryTaskStatus,
  HistoryTaskStepRecord
} from "./types.js";

const DEFAULT_MAX_HISTORY_TASKS = 500;
export const MAX_STEP_THUMBNAIL_BYTES = 35 * 1024;
const execFileAsync = promisify(nodeExecFile);

export interface HistoryDbOptions {
  dbPath?: string | null;
  persistPath?: string | null;
  maxTasks?: number;
  forceJsonl?: boolean;
  incognito?: boolean;
  env?: NodeJS.ProcessEnv;
}

export interface HistoryTaskRecordWithUsage extends HistoryTaskRecord {
  inputTokens: number;
  outputTokens: number;
  estimatedCostUsd: number;
  incognito: boolean;
}

export interface HistoryTaskStepRecordWithThumbnail extends HistoryTaskStepRecord {
  thumbnailDataUrl: string | null;
}

export interface HistorySummaryStatsWithUsage extends HistorySummaryStats {
  totalInputTokens: number;
  totalOutputTokens: number;
  totalEstimatedCostUsd: number;
}

export interface AccelRatios {
  instant: number;
  axDirect: number;
  visionFallback: number;
}

export interface ProviderBenchmarkStat {
  provider: string;
  taskCount: number;
  completedCount: number;
  failedCount: number;
  cancelledCount: number;
  runningCount: number;
  successRate: number;
  avgDurationMs: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalTokens: number;
  totalEstimatedCostUsd: number;
  accelInstant: number;
  accelAx: number;
  accelVision: number;
  accelTotal: number;
  accelRatios: AccelRatios;
}

export interface ChannelLatencyStat {
  steps: number;
  avgLatencyMs: number;
}

export interface ChannelBenchmarkStats {
  playbook: ChannelLatencyStat;
  ax: ChannelLatencyStat;
  browser: ChannelLatencyStat;
  vision: ChannelLatencyStat;
  instant: ChannelLatencyStat;
  ax_direct: ChannelLatencyStat;
  macro: ChannelLatencyStat;
}

export interface ModelBenchmarkStats {
  totalTasks: number;
  completedTasks: number;
  overallSuccessRate: number;
  avgDurationMs: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalTokens: number;
  totalEstimatedCostUsd: number;
  accelRatios: AccelRatios;
  channels: ChannelBenchmarkStats;
  providers: ProviderBenchmarkStat[];
}

export interface RecentTaskMemory {
  id: string;
  instruction: string;
  summary: string | null;
  finishedAt: number;
}

function sanitizeNonNegativeInt(val?: number | null): number {
  if (typeof val !== "number" || !Number.isFinite(val) || val <= 0) return 0;
  return Math.round(val);
}

function sanitizeNonNegativeCost(val?: number | null): number {
  if (typeof val !== "number" || !Number.isFinite(val) || val <= 0) return 0;
  return Math.round(val * 1_000_000) / 1_000_000;
}

function roundRatio(num: number, denom: number): number {
  if (!Number.isFinite(num) || !Number.isFinite(denom) || denom <= 0) return 0;
  return Math.round((num / denom) * 10_000) / 10_000;
}

function computeAccelRatios(instant: number, ax: number, vision: number): AccelRatios {
  const total = instant + ax + vision;
  if (total <= 0) {
    return { instant: 0, axDirect: 0, visionFallback: 0 };
  }
  return {
    instant: roundRatio(instant, total),
    axDirect: roundRatio(ax, total),
    visionFallback: roundRatio(vision, total)
  };
}

export function sanitizeThumbnailDataUrl(raw?: string | null): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || !trimmed.startsWith("data:image/")) return null;
  if (Buffer.byteLength(trimmed, "utf8") > MAX_STEP_THUMBNAIL_BYTES) {
    return null;
  }
  return trimmed;
}

/**
 * Downsamples a screenshot data URL to <= MAX_STEP_THUMBNAIL_BYTES (~320px JPEG)
 * using macOS `sips` (or an injectable downsampler) before writing to SQLite.
 */
export async function downsampleThumbnailDataUrl(
  raw?: string | null,
  options?: {
    maxBytes?: number;
    maxWidth?: number;
    platform?: NodeJS.Platform;
    execFile?: (
      file: string,
      args: readonly string[],
      opts?: { timeout?: number }
    ) => Promise<{ stdout?: string; stderr?: string }>;
  }
): Promise<string | null> {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || !trimmed.startsWith("data:image/")) return null;

  const maxBytes = options?.maxBytes ?? MAX_STEP_THUMBNAIL_BYTES;
  if (Buffer.byteLength(trimmed, "utf8") <= maxBytes) {
    return trimmed;
  }

  const platform = options?.platform ?? process.platform;
  if (platform !== "darwin") {
    return null;
  }

  const match = trimmed.match(/^data:image\/([a-zA-Z0-9+.-]+);base64,(.+)$/);
  if (!match) return null;

  const ext = match[1].toLowerCase() === "png" ? "png" : "jpg";
  const tmpDir = resolveSafeTmpDir();
  const stamp = `${process.pid}_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
  const inPath = path.join(tmpDir, `opendive_thumb_in_${stamp}.${ext}`);
  const outPath = path.join(tmpDir, `opendive_thumb_out_${stamp}.jpg`);
  const execFn = options?.execFile ?? execFileAsync;

  try {
    fs.writeFileSync(inPath, Buffer.from(match[2], "base64"), { mode: 0o600 });
    const widths = [options?.maxWidth ?? 320, 240];
    const qualities = ["45", "32"];
    for (let i = 0; i < widths.length; i++) {
      await execFn(
        "sips",
        [
          "--resampleWidth",
          String(widths[i]),
          "-s",
          "format",
          "jpeg",
          "-s",
          "formatOptions",
          qualities[i],
          inPath,
          "--out",
          outPath
        ],
        { timeout: 3000 }
      );
      if (fs.existsSync(outPath)) {
        const outUrl = `data:image/jpeg;base64,${fs.readFileSync(outPath).toString("base64")}`;
        if (Buffer.byteLength(outUrl, "utf8") <= maxBytes) {
          return outUrl;
        }
      }
    }
    return null;
  } catch {
    return null;
  } finally {
    try {
      if (fs.existsSync(inPath)) fs.unlinkSync(inPath);
    } catch {}
    try {
      if (fs.existsSync(outPath)) fs.unlinkSync(outPath);
    } catch {}
  }
}

function escapeLikePattern(keyword: string): string {
  return keyword.replace(/[\\%_]/g, "\\$&");
}

export function sanitizeHistoryText(raw: string): string {
  return sanitizeStatusText(raw).replace(
    /\b(password|passphrase|secret_key|api_key|private_key|access_token|refresh_token)\s*[:=]\s*[^\s,;]+/gi,
    "$1=<redacted>"
  );
}

function sanitizeOptionalText(raw?: string | null): string | null {
  if (raw === undefined || raw === null) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return sanitizeHistoryText(trimmed);
}

export function resolveHistoryDbPath(options?: {
  dbPath?: string | null;
  persistPath?: string | null;
  env?: NodeJS.ProcessEnv;
}): string {
  const env = options?.env ?? process.env;
  if (options?.dbPath) {
    return options.dbPath;
  }
  const envDb = env.OPENDIVE_HISTORY_DB?.trim();
  if (envDb) {
    return path.resolve(envDb);
  }
  const envDataDir = env.OPENDIVE_DATA_DIR?.trim();
  if (envDataDir) {
    return path.join(path.resolve(envDataDir), "history.sqlite3");
  }
  if (options?.persistPath) {
    return path.join(path.dirname(path.resolve(options.persistPath)), "history.sqlite3");
  }
  if (options?.persistPath === null) {
    return ":memory:";
  }
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library/Application Support/OpenDive/history.sqlite3");
  }
  return path.join(os.homedir(), ".opendive", "history.sqlite3");
}

function tryLoadNodeSqlite(forceJsonl = false): typeof import("node:sqlite") | null {
  if (forceJsonl || process.env.OPENDIVE_HISTORY_FORCE_JSONL === "1") {
    return null;
  }
  try {
    const req = createRequire(import.meta.url);
    const mod = req("node:sqlite") as typeof import("node:sqlite");
    if (mod && typeof mod.DatabaseSync === "function") {
      return mod;
    }
    return null;
  } catch {
    return null;
  }
}

function ensureSecureDirAndFileMode(filePath: string): void {
  if (!filePath || filePath === ":memory:") return;
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    if (fs.existsSync(filePath)) {
      fs.chmodSync(filePath, 0o600);
    }
  } catch {
    // Non-fatal filesystem permission enforcement error
  }
}

function parseDslCommandsJson(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

interface SqliteTaskRow {
  id: string;
  instruction: string;
  mode: string;
  provider: string;
  status: string;
  started_at: number;
  finished_at: number | null;
  duration_ms: number | null;
  turns: number;
  accel_instant: number;
  accel_ax: number;
  accel_vision: number;
  summary: string | null;
  error: string | null;
  dsl_commands_json: string;
  input_tokens?: number;
  output_tokens?: number;
  estimated_cost_usd?: number;
  incognito?: number;
}

interface SqliteStepRow {
  id: number;
  task_id: string;
  step_index: number;
  command: string;
  channel: string;
  latency_ms: number;
  ok: number;
  detail: string | null;
  created_at: number;
  thumbnail_data_url?: string | null;
}

interface JsonlLine {
  kind: "task" | "step" | "delete" | "clear";
  task?: HistoryTaskRecordWithUsage;
  step?: HistoryTaskStepRecordWithThumbnail;
  taskId?: string;
}

export class HistoryDatabase {
  readonly dbPath: string;
  readonly backend: "sqlite" | "jsonl";
  private readonly maxTasks: number;
  private incognito: boolean;
  private readonly incognitoTaskIds = new Set<string>();
  private sqliteDb: import("node:sqlite").DatabaseSync | null = null;

  // JSONL fallback state (used only when node:sqlite is unavailable)
  private readonly jsonlPath: string | null = null;
  private memTasks: HistoryTaskRecordWithUsage[] = [];
  private memSteps: HistoryTaskStepRecordWithThumbnail[] = [];
  private nextStepId = 1;

  constructor(options: HistoryDbOptions = {}) {
    this.dbPath = resolveHistoryDbPath(options);
    this.maxTasks = Math.max(1, options.maxTasks ?? DEFAULT_MAX_HISTORY_TASKS);
    this.incognito = Boolean(options.incognito);

    const sqliteMod = tryLoadNodeSqlite(options.forceJsonl);
    if (sqliteMod) {
      if (this.dbPath !== ":memory:") {
        fs.mkdirSync(path.dirname(this.dbPath), { recursive: true, mode: 0o700 });
      }
      this.sqliteDb = new sqliteMod.DatabaseSync(this.dbPath);
      this.backend = "sqlite";
      this.initSqliteSchema();
      ensureSecureDirAndFileMode(this.dbPath);
    } else {
      this.backend = "jsonl";
      if (this.dbPath !== ":memory:") {
        this.jsonlPath = this.dbPath.endsWith(".jsonl") ? this.dbPath : `${this.dbPath}.jsonl`;
        this.loadJsonl();
        ensureSecureDirAndFileMode(this.jsonlPath);
      }
    }
  }

  isIncognito(): boolean {
    return this.incognito;
  }

  setIncognito(enabled: boolean): void {
    this.incognito = Boolean(enabled);
  }

  private ensureSqliteColumn(table: string, column: string, definition: string): void {
    const db = this.sqliteDb!;
    const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === column)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  }

  private initSqliteSchema(): void {
    const db = this.sqliteDb!;
    db.exec(`
      PRAGMA foreign_keys = ON;
      PRAGMA journal_mode = DELETE;

      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        instruction TEXT NOT NULL,
        mode TEXT NOT NULL,
        provider TEXT NOT NULL,
        status TEXT NOT NULL,
        started_at INTEGER NOT NULL,
        finished_at INTEGER,
        duration_ms REAL,
        turns INTEGER NOT NULL DEFAULT 0,
        accel_instant INTEGER NOT NULL DEFAULT 0,
        accel_ax INTEGER NOT NULL DEFAULT 0,
        accel_vision INTEGER NOT NULL DEFAULT 0,
        summary TEXT,
        error TEXT,
        dsl_commands_json TEXT NOT NULL DEFAULT '[]',
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        estimated_cost_usd REAL NOT NULL DEFAULT 0,
        incognito INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS task_steps (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id TEXT NOT NULL,
        step_index INTEGER NOT NULL,
        command TEXT NOT NULL,
        channel TEXT NOT NULL,
        latency_ms REAL NOT NULL,
        ok INTEGER NOT NULL,
        detail TEXT,
        created_at INTEGER NOT NULL,
        thumbnail_data_url TEXT,
        FOREIGN KEY(task_id) REFERENCES tasks(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_tasks_started_at ON tasks(started_at DESC);
      CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
      CREATE INDEX IF NOT EXISTS idx_task_steps_task_id ON task_steps(task_id, step_index);
    `);

    // Idempotent column migrations for existing pre-v0.3 databases
    this.ensureSqliteColumn("tasks", "input_tokens", "INTEGER NOT NULL DEFAULT 0");
    this.ensureSqliteColumn("tasks", "output_tokens", "INTEGER NOT NULL DEFAULT 0");
    this.ensureSqliteColumn("tasks", "estimated_cost_usd", "REAL NOT NULL DEFAULT 0");
    this.ensureSqliteColumn("tasks", "incognito", "INTEGER NOT NULL DEFAULT 0");
    this.ensureSqliteColumn("task_steps", "thumbnail_data_url", "TEXT");
  }

  private normalizeJsonlTask(raw: HistoryTaskRecord & Partial<HistoryTaskRecordWithUsage>): HistoryTaskRecordWithUsage {
    return {
      ...raw,
      dslCommands: Array.isArray(raw.dslCommands) ? [...raw.dslCommands] : [],
      inputTokens: sanitizeNonNegativeInt(raw.inputTokens),
      outputTokens: sanitizeNonNegativeInt(raw.outputTokens),
      estimatedCostUsd: sanitizeNonNegativeCost(raw.estimatedCostUsd),
      incognito: Boolean(raw.incognito)
    };
  }

  private normalizeJsonlStep(raw: HistoryTaskStepRecord & Partial<HistoryTaskStepRecordWithThumbnail>): HistoryTaskStepRecordWithThumbnail {
    return {
      ...raw,
      thumbnailDataUrl: sanitizeThumbnailDataUrl(raw.thumbnailDataUrl)
    };
  }

  private loadJsonl(): void {
    if (!this.jsonlPath || !fs.existsSync(this.jsonlPath)) return;
    try {
      const lines = fs.readFileSync(this.jsonlPath, "utf8").split(/\r?\n/).filter(Boolean);
      const taskMap = new Map<string, HistoryTaskRecordWithUsage>();
      let steps: HistoryTaskStepRecordWithThumbnail[] = [];
      let maxId = 0;

      for (const line of lines) {
        try {
          const entry = JSON.parse(line) as JsonlLine;
          if (entry.kind === "task" && entry.task) {
            taskMap.set(entry.task.id, this.normalizeJsonlTask(entry.task));
          } else if (entry.kind === "step" && entry.step) {
            steps.push(this.normalizeJsonlStep(entry.step));
            if (entry.step.id > maxId) maxId = entry.step.id;
          } else if (entry.kind === "delete" && entry.taskId) {
            taskMap.delete(entry.taskId);
            steps = steps.filter((s) => s.taskId !== entry.taskId);
          } else if (entry.kind === "clear") {
            taskMap.clear();
            steps = [];
          }
        } catch {
          // Skip malformed lines
        }
      }

      this.memTasks = Array.from(taskMap.values()).sort((a, b) => b.startedAt - a.startedAt);
      this.memSteps = steps;
      this.nextStepId = maxId + 1;
    } catch {
      this.memTasks = [];
      this.memSteps = [];
    }
  }

  private rewriteJsonl(): void {
    if (!this.jsonlPath) return;
    try {
      fs.mkdirSync(path.dirname(this.jsonlPath), { recursive: true, mode: 0o700 });
      const lines: string[] = [];
      for (const t of this.memTasks) {
        lines.push(JSON.stringify({ kind: "task", task: t } satisfies JsonlLine));
      }
      for (const s of this.memSteps) {
        lines.push(JSON.stringify({ kind: "step", step: s } satisfies JsonlLine));
      }
      fs.writeFileSync(this.jsonlPath, lines.length ? lines.join("\n") + "\n" : "", {
        encoding: "utf8",
        mode: 0o600
      });
      fs.chmodSync(this.jsonlPath, 0o600);
    } catch {
      // Non-fatal fallback persistence error
    }
  }

  private appendJsonlLine(entry: JsonlLine): void {
    if (!this.jsonlPath) return;
    try {
      fs.mkdirSync(path.dirname(this.jsonlPath), { recursive: true, mode: 0o700 });
      fs.appendFileSync(this.jsonlPath, JSON.stringify(entry) + "\n", {
        encoding: "utf8",
        mode: 0o600
      });
      fs.chmodSync(this.jsonlPath, 0o600);
    } catch {
      // Non-fatal fallback persistence error
    }
  }

  private mapTaskRow(row: SqliteTaskRow): HistoryTaskRecordWithUsage {
    return {
      id: row.id,
      instruction: row.instruction,
      mode: row.mode as ExecutionMode,
      provider: row.provider,
      status: row.status as HistoryTaskStatus,
      startedAt: row.started_at,
      finishedAt: row.finished_at,
      durationMs: row.duration_ms,
      turns: row.turns,
      accelInstant: row.accel_instant,
      accelAx: row.accel_ax,
      accelVision: row.accel_vision,
      summary: row.summary,
      error: row.error,
      dslCommands: parseDslCommandsJson(row.dsl_commands_json),
      inputTokens: sanitizeNonNegativeInt(row.input_tokens),
      outputTokens: sanitizeNonNegativeInt(row.output_tokens),
      estimatedCostUsd: sanitizeNonNegativeCost(row.estimated_cost_usd),
      incognito: Boolean(row.incognito)
    };
  }

  private mapStepRow(row: SqliteStepRow): HistoryTaskStepRecordWithThumbnail {
    return {
      id: row.id,
      taskId: row.task_id,
      stepIndex: row.step_index,
      command: row.command,
      channel: row.channel as HistoryStepChannel,
      latencyMs: row.latency_ms,
      ok: Boolean(row.ok),
      detail: row.detail,
      createdAt: row.created_at,
      thumbnailDataUrl: row.thumbnail_data_url ?? null
    };
  }

  startTask(input: {
    instruction: string;
    mode: ExecutionMode;
    provider: string;
    startedAt?: number;
    inputTokens?: number;
    outputTokens?: number;
    estimatedCostUsd?: number;
    incognito?: boolean;
  }): string {
    const isIncognito = this.incognito || Boolean(input.incognito);
    if (isIncognito) {
      const incogId = `incog_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
      this.incognitoTaskIds.add(incogId);
      return incogId;
    }

    const id = `hist_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
    const startedAt = input.startedAt ?? Date.now();
    const cleanInstruction = sanitizeHistoryText(input.instruction.trim()).slice(0, 1000);
    const cleanProvider = sanitizeHistoryText(input.provider.trim());
    const inputTokens = sanitizeNonNegativeInt(input.inputTokens);
    const outputTokens = sanitizeNonNegativeInt(input.outputTokens);
    const estimatedCostUsd = sanitizeNonNegativeCost(input.estimatedCostUsd);

    if (this.sqliteDb) {
      this.sqliteDb
        .prepare(
          `INSERT INTO tasks (
            id, instruction, mode, provider, status, started_at,
            finished_at, duration_ms, turns, accel_instant, accel_ax, accel_vision,
            summary, error, dsl_commands_json, input_tokens, output_tokens, estimated_cost_usd, incognito
          ) VALUES (?, ?, ?, ?, 'running', ?, NULL, NULL, 0, 0, 0, 0, NULL, NULL, '[]', ?, ?, ?, 0)`
        )
        .run(
          id,
          cleanInstruction,
          input.mode,
          cleanProvider,
          startedAt,
          inputTokens,
          outputTokens,
          estimatedCostUsd
        );
      this.enforceRetentionSqlite();
      ensureSecureDirAndFileMode(this.dbPath);
    } else {
      const record: HistoryTaskRecordWithUsage = {
        id,
        instruction: cleanInstruction,
        mode: input.mode,
        provider: cleanProvider,
        status: "running",
        startedAt,
        finishedAt: null,
        durationMs: null,
        turns: 0,
        accelInstant: 0,
        accelAx: 0,
        accelVision: 0,
        summary: null,
        error: null,
        dslCommands: [],
        inputTokens,
        outputTokens,
        estimatedCostUsd,
        incognito: false
      };
      this.memTasks.unshift(record);
      this.enforceRetentionJsonl();
      this.appendJsonlLine({ kind: "task", task: record });
    }
    return id;
  }

  recordStep(input: {
    taskId: string;
    stepIndex: number;
    command: string;
    channel: HistoryStepChannel;
    latencyMs: number;
    ok: boolean;
    detail?: string | null;
    createdAt?: number;
    thumbnailDataUrl?: string | null;
    incognito?: boolean;
  }): void {
    if (this.incognito || input.incognito || this.incognitoTaskIds.has(input.taskId)) {
      return;
    }

    const createdAt = input.createdAt ?? Date.now();
    const cleanCommand = sanitizeHistoryText(input.command);
    const cleanDetail = sanitizeOptionalText(input.detail);
    const cleanThumbnail = sanitizeThumbnailDataUrl(input.thumbnailDataUrl);

    if (this.sqliteDb) {
      this.sqliteDb
        .prepare(
          `INSERT INTO task_steps (
            task_id, step_index, command, channel, latency_ms, ok, detail, created_at, thumbnail_data_url
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          input.taskId,
          input.stepIndex,
          cleanCommand,
          input.channel,
          Math.round(input.latencyMs * 10) / 10,
          input.ok ? 1 : 0,
          cleanDetail,
          createdAt,
          cleanThumbnail
        );
    } else {
      const step: HistoryTaskStepRecordWithThumbnail = {
        id: this.nextStepId++,
        taskId: input.taskId,
        stepIndex: input.stepIndex,
        command: cleanCommand,
        channel: input.channel,
        latencyMs: Math.round(input.latencyMs * 10) / 10,
        ok: input.ok,
        detail: cleanDetail,
        createdAt,
        thumbnailDataUrl: cleanThumbnail
      };
      this.memSteps.push(step);
      this.appendJsonlLine({ kind: "step", step });
    }
  }

  finishTask(input: {
    id: string;
    status: Exclude<HistoryTaskStatus, "running">;
    finishedAt?: number;
    durationMs?: number;
    turns?: number;
    accelHits?: AccelHits;
    summary?: string | null;
    error?: string | null;
    dslCommands?: string[];
    inputTokens?: number;
    outputTokens?: number;
    estimatedCostUsd?: number;
    incognito?: boolean;
  }): void {
    if (this.incognito || input.incognito || this.incognitoTaskIds.has(input.id)) {
      this.incognitoTaskIds.delete(input.id);
      return;
    }

    const finishedAt = input.finishedAt ?? Date.now();
    const cleanSummary = sanitizeOptionalText(input.summary);
    const cleanError = sanitizeOptionalText(input.error);
    const cleanCommands = (input.dslCommands ?? []).map((c) => sanitizeHistoryText(c));
    const commandsJson = JSON.stringify(cleanCommands);
    const accelInstant = input.accelHits?.instant ?? 0;
    const accelAx = input.accelHits?.axDirect ?? 0;
    const accelVision = input.accelHits?.visionFallback ?? 0;
    const turns = input.turns ?? 0;

    if (this.sqliteDb) {
      const existing = this.sqliteDb
        .prepare("SELECT started_at, input_tokens, output_tokens, estimated_cost_usd FROM tasks WHERE id = ?")
        .get(input.id) as
        | {
            started_at: number;
            input_tokens: number;
            output_tokens: number;
            estimated_cost_usd: number;
          }
        | undefined;
      const durationMs =
        input.durationMs ?? (existing ? Math.max(0, finishedAt - existing.started_at) : 0);
      const inputTokens =
        input.inputTokens !== undefined
          ? sanitizeNonNegativeInt(input.inputTokens)
          : sanitizeNonNegativeInt(existing?.input_tokens);
      const outputTokens =
        input.outputTokens !== undefined
          ? sanitizeNonNegativeInt(input.outputTokens)
          : sanitizeNonNegativeInt(existing?.output_tokens);
      const estimatedCostUsd =
        input.estimatedCostUsd !== undefined
          ? sanitizeNonNegativeCost(input.estimatedCostUsd)
          : sanitizeNonNegativeCost(existing?.estimated_cost_usd);

      this.sqliteDb
        .prepare(
          `UPDATE tasks
           SET status = ?,
               finished_at = ?,
               duration_ms = ?,
               turns = ?,
               accel_instant = ?,
               accel_ax = ?,
               accel_vision = ?,
               summary = ?,
               error = ?,
               dsl_commands_json = ?,
               input_tokens = ?,
               output_tokens = ?,
               estimated_cost_usd = ?
           WHERE id = ?`
        )
        .run(
          input.status,
          finishedAt,
          Math.round(durationMs * 10) / 10,
          turns,
          accelInstant,
          accelAx,
          accelVision,
          cleanSummary,
          cleanError,
          commandsJson,
          inputTokens,
          outputTokens,
          estimatedCostUsd,
          input.id
        );
    } else {
      const task = this.memTasks.find((t) => t.id === input.id);
      if (!task) return;
      task.status = input.status;
      task.finishedAt = finishedAt;
      task.durationMs = Math.round((input.durationMs ?? Math.max(0, finishedAt - task.startedAt)) * 10) / 10;
      task.turns = turns;
      task.accelInstant = accelInstant;
      task.accelAx = accelAx;
      task.accelVision = accelVision;
      task.summary = cleanSummary;
      task.error = cleanError;
      task.dslCommands = cleanCommands;
      if (input.inputTokens !== undefined) {
        task.inputTokens = sanitizeNonNegativeInt(input.inputTokens);
      }
      if (input.outputTokens !== undefined) {
        task.outputTokens = sanitizeNonNegativeInt(input.outputTokens);
      }
      if (input.estimatedCostUsd !== undefined) {
        task.estimatedCostUsd = sanitizeNonNegativeCost(input.estimatedCostUsd);
      }
      this.appendJsonlLine({ kind: "task", task });
    }
  }

  private enforceRetentionSqlite(): void {
    if (!this.sqliteDb) return;
    const countRow = this.sqliteDb.prepare("SELECT COUNT(*) as cnt FROM tasks").get() as {
      cnt: number;
    };
    if (countRow.cnt <= this.maxTasks) return;

    const excess = countRow.cnt - this.maxTasks;
    const oldest = this.sqliteDb
      .prepare("SELECT id FROM tasks ORDER BY started_at ASC, rowid ASC LIMIT ?")
      .all(excess) as Array<{ id: string }>;
    const delStmt = this.sqliteDb.prepare("DELETE FROM tasks WHERE id = ?");
    for (const row of oldest) {
      delStmt.run(row.id);
    }
  }

  private enforceRetentionJsonl(): void {
    if (this.memTasks.length <= this.maxTasks) return;
    this.memTasks.sort((a, b) => b.startedAt - a.startedAt);
    const removed = this.memTasks.splice(this.maxTasks);
    const removedIds = new Set(removed.map((r) => r.id));
    this.memSteps = this.memSteps.filter((s) => !removedIds.has(s.taskId));
    this.rewriteJsonl();
  }

  listTasks(options?: {
    limit?: number;
    offset?: number;
    q?: string;
    status?: HistoryTaskStatus | string;
  }): {
    tasks: HistoryTaskRecordWithUsage[];
    total: number;
    limit: number;
    offset: number;
    stats: HistorySummaryStatsWithUsage;
  } {
    const limit = Math.max(1, Math.min(200, Math.floor(options?.limit ?? 30)));
    const offset = Math.max(0, Math.floor(options?.offset ?? 0));
    const q = options?.q?.trim() ?? "";
    const status = options?.status?.trim() ?? "";

    if (this.sqliteDb) {
      const clauses: string[] = [];
      const params: Array<string | number> = [];
      if (status) {
        clauses.push("status = ?");
        params.push(status);
      }
      if (q) {
        const pattern = `%${escapeLikePattern(q)}%`;
        clauses.push(
          "(instruction LIKE ? ESCAPE '\\' OR COALESCE(summary, '') LIKE ? ESCAPE '\\' OR provider LIKE ? ESCAPE '\\')"
        );
        params.push(pattern, pattern, pattern);
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";

      const countRow = this.sqliteDb
        .prepare(`SELECT COUNT(*) as cnt FROM tasks ${where}`)
        .get(...params) as { cnt: number };

      const rows = this.sqliteDb
        .prepare(
          `SELECT * FROM tasks ${where} ORDER BY started_at DESC, rowid DESC LIMIT ? OFFSET ?`
        )
        .all(...params, limit, offset) as unknown as SqliteTaskRow[];

      const statsRow = this.sqliteDb
        .prepare(
          `SELECT
             COUNT(*) as total_tasks,
             SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) as completed_tasks,
             COALESCE(SUM(accel_instant), 0) as accel_instant,
             COALESCE(SUM(accel_ax), 0) as accel_ax,
             COALESCE(SUM(accel_vision), 0) as accel_vision,
             COALESCE(SUM(input_tokens), 0) as total_input_tokens,
             COALESCE(SUM(output_tokens), 0) as total_output_tokens,
             COALESCE(SUM(estimated_cost_usd), 0) as total_estimated_cost_usd
           FROM tasks`
        )
        .get() as {
        total_tasks: number;
        completed_tasks: number | null;
        accel_instant: number;
        accel_ax: number;
        accel_vision: number;
        total_input_tokens: number;
        total_output_tokens: number;
        total_estimated_cost_usd: number;
      };

      return {
        tasks: rows.map((r) => this.mapTaskRow(r)),
        total: countRow.cnt,
        limit,
        offset,
        stats: {
          totalTasks: statsRow.total_tasks ?? 0,
          completedTasks: statsRow.completed_tasks ?? 0,
          accelInstant: statsRow.accel_instant ?? 0,
          accelAx: statsRow.accel_ax ?? 0,
          accelVision: statsRow.accel_vision ?? 0,
          totalInputTokens: sanitizeNonNegativeInt(statsRow.total_input_tokens),
          totalOutputTokens: sanitizeNonNegativeInt(statsRow.total_output_tokens),
          totalEstimatedCostUsd: sanitizeNonNegativeCost(statsRow.total_estimated_cost_usd)
        }
      };
    }

    const lowerQ = q.toLowerCase();
    const sorted = [...this.memTasks].sort((a, b) => b.startedAt - a.startedAt);
    const filtered = sorted.filter((t) => {
      if (status && t.status !== status) return false;
      if (lowerQ) {
        const hay = `${t.instruction}\n${t.summary ?? ""}\n${t.provider}`.toLowerCase();
        if (!hay.includes(lowerQ)) return false;
      }
      return true;
    });
    const stats: HistorySummaryStatsWithUsage = {
      totalTasks: this.memTasks.length,
      completedTasks: this.memTasks.filter((t) => t.status === "completed").length,
      accelInstant: this.memTasks.reduce((acc, t) => acc + t.accelInstant, 0),
      accelAx: this.memTasks.reduce((acc, t) => acc + t.accelAx, 0),
      accelVision: this.memTasks.reduce((acc, t) => acc + t.accelVision, 0),
      totalInputTokens: this.memTasks.reduce((acc, t) => acc + t.inputTokens, 0),
      totalOutputTokens: this.memTasks.reduce((acc, t) => acc + t.outputTokens, 0),
      totalEstimatedCostUsd: sanitizeNonNegativeCost(
        this.memTasks.reduce((acc, t) => acc + t.estimatedCostUsd, 0)
      )
    };
    return {
      tasks: filtered.slice(offset, offset + limit).map((t) => ({ ...t, dslCommands: [...t.dslCommands] })),
      total: filtered.length,
      limit,
      offset,
      stats
    };
  }

  getTask(id: string): { task: HistoryTaskRecordWithUsage; steps: HistoryTaskStepRecordWithThumbnail[] } | null {
    if (this.sqliteDb) {
      const row = this.sqliteDb
        .prepare("SELECT * FROM tasks WHERE id = ?")
        .get(id) as unknown as SqliteTaskRow | undefined;
      if (!row) return null;
      const stepRows = this.sqliteDb
        .prepare("SELECT * FROM task_steps WHERE task_id = ? ORDER BY step_index ASC, id ASC")
        .all(id) as unknown as SqliteStepRow[];
      return {
        task: this.mapTaskRow(row),
        steps: stepRows.map((s) => this.mapStepRow(s))
      };
    }

    const found = this.memTasks.find((t) => t.id === id);
    if (!found) return null;
    const steps = this.memSteps
      .filter((s) => s.taskId === id)
      .sort((a, b) => a.stepIndex - b.stepIndex || a.id - b.id)
      .map((s) => ({ ...s }));
    return {
      task: { ...found, dslCommands: [...found.dslCommands] },
      steps
    };
  }

  deleteTask(id: string): boolean {
    if (this.sqliteDb) {
      const res = this.sqliteDb.prepare("DELETE FROM tasks WHERE id = ?").run(id);
      return Number(res.changes ?? 0) > 0;
    }

    const idx = this.memTasks.findIndex((t) => t.id === id);
    if (idx === -1) return false;
    this.memTasks.splice(idx, 1);
    this.memSteps = this.memSteps.filter((s) => s.taskId !== id);
    this.appendJsonlLine({ kind: "delete", taskId: id });
    return true;
  }

  /**
   * Batch-deletes tasks matching a case-insensitive keyword across instruction,
   * summary, provider, or error (plus cascading step records).
   * Returns the number of deleted tasks. Empty/whitespace keywords delete nothing.
   */
  deleteTasksByKeyword(keyword: string): number {
    const trimmed = keyword.trim();
    if (!trimmed) return 0;

    if (this.sqliteDb) {
      const pattern = `%${escapeLikePattern(trimmed)}%`;
      const res = this.sqliteDb
        .prepare(
          `DELETE FROM tasks
           WHERE instruction LIKE ? ESCAPE '\\'
              OR COALESCE(summary, '') LIKE ? ESCAPE '\\'
              OR provider LIKE ? ESCAPE '\\'
              OR COALESCE(error, '') LIKE ? ESCAPE '\\'`
        )
        .run(pattern, pattern, pattern, pattern);
      return Number(res.changes ?? 0);
    }

    const lower = trimmed.toLowerCase();
    const removedIds = new Set<string>();
    const keptTasks: HistoryTaskRecordWithUsage[] = [];
    for (const t of this.memTasks) {
      const hay = `${t.instruction}\n${t.summary ?? ""}\n${t.provider}\n${t.error ?? ""}`.toLowerCase();
      if (hay.includes(lower)) {
        removedIds.add(t.id);
      } else {
        keptTasks.push(t);
      }
    }
    if (removedIds.size === 0) return 0;
    this.memTasks = keptTasks;
    this.memSteps = this.memSteps.filter((s) => !removedIds.has(s.taskId));
    this.rewriteJsonl();
    return removedIds.size;
  }

  private buildChannelBenchmarkStats(
    rawMap: Map<string, { steps: number; totalLatencyMs: number }>
  ): ChannelBenchmarkStats {
    const read = (key: string): ChannelLatencyStat => {
      const entry = rawMap.get(key);
      if (!entry || entry.steps <= 0) {
        return { steps: 0, avgLatencyMs: 0 };
      }
      return {
        steps: entry.steps,
        avgLatencyMs: Math.round((entry.totalLatencyMs / entry.steps) * 10) / 10
      };
    };
    const instant = read("instant");
    const macro = read("macro");
    const axDirect = read("ax_direct");
    const browser = read("browser");
    const vision = read("vision");

    const instantEntry = rawMap.get("instant");
    const macroEntry = rawMap.get("macro");
    const playbookSteps = (instantEntry?.steps ?? 0) + (macroEntry?.steps ?? 0);
    const playbookTotalMs =
      (instantEntry?.totalLatencyMs ?? 0) + (macroEntry?.totalLatencyMs ?? 0);

    return {
      playbook: {
        steps: playbookSteps,
        avgLatencyMs:
          playbookSteps > 0 ? Math.round((playbookTotalMs / playbookSteps) * 10) / 10 : 0
      },
      ax: axDirect,
      browser,
      vision,
      instant,
      ax_direct: axDirect,
      macro
    };
  }

  getChannelBenchmarkStats(): ChannelBenchmarkStats {
    const map = new Map<string, { steps: number; totalLatencyMs: number }>();
    if (this.sqliteDb) {
      const rows = this.sqliteDb
        .prepare(
          `SELECT channel, COUNT(*) as steps, COALESCE(SUM(latency_ms), 0) as total_latency_ms
           FROM task_steps
           GROUP BY channel`
        )
        .all() as Array<{ channel: string; steps: number; total_latency_ms: number }>;
      for (const r of rows) {
        const key = String(r.channel ?? "").trim().toLowerCase() || "vision";
        map.set(key, {
          steps: Number(r.steps ?? 0),
          totalLatencyMs: Number(r.total_latency_ms ?? 0)
        });
      }
      return this.buildChannelBenchmarkStats(map);
    }

    for (const s of this.memSteps) {
      const key = String(s.channel ?? "").trim().toLowerCase() || "vision";
      const prev = map.get(key) ?? { steps: 0, totalLatencyMs: 0 };
      prev.steps += 1;
      prev.totalLatencyMs += typeof s.latencyMs === "number" && Number.isFinite(s.latencyMs) ? s.latencyMs : 0;
      map.set(key, prev);
    }
    return this.buildChannelBenchmarkStats(map);
  }

  /**
   * Computes aggregated benchmark stats grouped by `provider`:
   * task counts, success rate, average duration, total tokens & estimated cost,
   * and acceleration channel ratios (instant / axDirect / visionFallback).
   */
  getModelBenchmarkStats(): ModelBenchmarkStats {
    const channels = this.getChannelBenchmarkStats();
    if (this.sqliteDb) {
      const providerRows = this.sqliteDb
        .prepare(
          `SELECT
             provider,
             COUNT(*) as task_count,
             SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) as completed_count,
             SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) as failed_count,
             SUM(CASE WHEN status = 'cancelled' THEN 1 ELSE 0 END) as cancelled_count,
             SUM(CASE WHEN status = 'running' THEN 1 ELSE 0 END) as running_count,
             AVG(duration_ms) as avg_duration_ms,
             COALESCE(SUM(input_tokens), 0) as total_input_tokens,
             COALESCE(SUM(output_tokens), 0) as total_output_tokens,
             COALESCE(SUM(estimated_cost_usd), 0) as total_estimated_cost_usd,
             COALESCE(SUM(accel_instant), 0) as accel_instant,
             COALESCE(SUM(accel_ax), 0) as accel_ax,
             COALESCE(SUM(accel_vision), 0) as accel_vision
           FROM tasks
           GROUP BY provider
           ORDER BY task_count DESC, provider ASC`
        )
        .all() as Array<{
        provider: string;
        task_count: number;
        completed_count: number | null;
        failed_count: number | null;
        cancelled_count: number | null;
        running_count: number | null;
        avg_duration_ms: number | null;
        total_input_tokens: number;
        total_output_tokens: number;
        total_estimated_cost_usd: number;
        accel_instant: number;
        accel_ax: number;
        accel_vision: number;
      }>;

      const overallRow = this.sqliteDb
        .prepare(
          `SELECT
             COUNT(*) as total_tasks,
             SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) as completed_tasks,
             AVG(duration_ms) as avg_duration_ms,
             COALESCE(SUM(input_tokens), 0) as total_input_tokens,
             COALESCE(SUM(output_tokens), 0) as total_output_tokens,
             COALESCE(SUM(estimated_cost_usd), 0) as total_estimated_cost_usd,
             COALESCE(SUM(accel_instant), 0) as accel_instant,
             COALESCE(SUM(accel_ax), 0) as accel_ax,
             COALESCE(SUM(accel_vision), 0) as accel_vision
           FROM tasks`
        )
        .get() as {
        total_tasks: number;
        completed_tasks: number | null;
        avg_duration_ms: number | null;
        total_input_tokens: number;
        total_output_tokens: number;
        total_estimated_cost_usd: number;
        accel_instant: number;
        accel_ax: number;
        accel_vision: number;
      };

      const providers: ProviderBenchmarkStat[] = providerRows.map((r) => {
        const taskCount = r.task_count ?? 0;
        const completedCount = r.completed_count ?? 0;
        const totalInputTokens = sanitizeNonNegativeInt(r.total_input_tokens);
        const totalOutputTokens = sanitizeNonNegativeInt(r.total_output_tokens);
        const accelInstant = r.accel_instant ?? 0;
        const accelAx = r.accel_ax ?? 0;
        const accelVision = r.accel_vision ?? 0;
        return {
          provider: r.provider,
          taskCount,
          completedCount,
          failedCount: r.failed_count ?? 0,
          cancelledCount: r.cancelled_count ?? 0,
          runningCount: r.running_count ?? 0,
          successRate: roundRatio(completedCount, taskCount),
          avgDurationMs:
            typeof r.avg_duration_ms === "number" && Number.isFinite(r.avg_duration_ms)
              ? Math.round(r.avg_duration_ms * 10) / 10
              : 0,
          totalInputTokens,
          totalOutputTokens,
          totalTokens: totalInputTokens + totalOutputTokens,
          totalEstimatedCostUsd: sanitizeNonNegativeCost(r.total_estimated_cost_usd),
          accelInstant,
          accelAx,
          accelVision,
          accelTotal: accelInstant + accelAx + accelVision,
          accelRatios: computeAccelRatios(accelInstant, accelAx, accelVision)
        };
      });

      const totalTasks = overallRow.total_tasks ?? 0;
      const completedTasks = overallRow.completed_tasks ?? 0;
      const totalInputTokens = sanitizeNonNegativeInt(overallRow.total_input_tokens);
      const totalOutputTokens = sanitizeNonNegativeInt(overallRow.total_output_tokens);

      return {
        totalTasks,
        completedTasks,
        overallSuccessRate: roundRatio(completedTasks, totalTasks),
        avgDurationMs:
          typeof overallRow.avg_duration_ms === "number" &&
          Number.isFinite(overallRow.avg_duration_ms)
            ? Math.round(overallRow.avg_duration_ms * 10) / 10
            : 0,
        totalInputTokens,
        totalOutputTokens,
        totalTokens: totalInputTokens + totalOutputTokens,
        totalEstimatedCostUsd: sanitizeNonNegativeCost(overallRow.total_estimated_cost_usd),
        accelRatios: computeAccelRatios(
          overallRow.accel_instant ?? 0,
          overallRow.accel_ax ?? 0,
          overallRow.accel_vision ?? 0
        ),
        channels,
        providers
      };
    }

    // JSONL fallback aggregation
    const groups = new Map<string, HistoryTaskRecordWithUsage[]>();
    for (const t of this.memTasks) {
      const list = groups.get(t.provider);
      if (list) list.push(t);
      else groups.set(t.provider, [t]);
    }

    const providers: ProviderBenchmarkStat[] = [];
    for (const [provider, tasks] of groups.entries()) {
      const taskCount = tasks.length;
      const completedCount = tasks.filter((t) => t.status === "completed").length;
      const failedCount = tasks.filter((t) => t.status === "failed").length;
      const cancelledCount = tasks.filter((t) => t.status === "cancelled").length;
      const runningCount = tasks.filter((t) => t.status === "running").length;
      const durations = tasks
        .map((t) => t.durationMs)
        .filter((d): d is number => typeof d === "number" && Number.isFinite(d));
      const avgDurationMs =
        durations.length > 0
          ? Math.round((durations.reduce((a, b) => a + b, 0) / durations.length) * 10) / 10
          : 0;
      const totalInputTokens = tasks.reduce((a, t) => a + t.inputTokens, 0);
      const totalOutputTokens = tasks.reduce((a, t) => a + t.outputTokens, 0);
      const totalEstimatedCostUsd = sanitizeNonNegativeCost(
        tasks.reduce((a, t) => a + t.estimatedCostUsd, 0)
      );
      const accelInstant = tasks.reduce((a, t) => a + t.accelInstant, 0);
      const accelAx = tasks.reduce((a, t) => a + t.accelAx, 0);
      const accelVision = tasks.reduce((a, t) => a + t.accelVision, 0);

      providers.push({
        provider,
        taskCount,
        completedCount,
        failedCount,
        cancelledCount,
        runningCount,
        successRate: roundRatio(completedCount, taskCount),
        avgDurationMs,
        totalInputTokens,
        totalOutputTokens,
        totalTokens: totalInputTokens + totalOutputTokens,
        totalEstimatedCostUsd,
        accelInstant,
        accelAx,
        accelVision,
        accelTotal: accelInstant + accelAx + accelVision,
        accelRatios: computeAccelRatios(accelInstant, accelAx, accelVision)
      });
    }

    providers.sort((a, b) => b.taskCount - a.taskCount || a.provider.localeCompare(b.provider));

    const totalTasks = this.memTasks.length;
    const completedTasks = this.memTasks.filter((t) => t.status === "completed").length;
    const allDurations = this.memTasks
      .map((t) => t.durationMs)
      .filter((d): d is number => typeof d === "number" && Number.isFinite(d));
    const avgDurationMs =
      allDurations.length > 0
        ? Math.round((allDurations.reduce((a, b) => a + b, 0) / allDurations.length) * 10) / 10
        : 0;
    const totalInputTokens = this.memTasks.reduce((a, t) => a + t.inputTokens, 0);
    const totalOutputTokens = this.memTasks.reduce((a, t) => a + t.outputTokens, 0);
    const totalEstimatedCostUsd = sanitizeNonNegativeCost(
      this.memTasks.reduce((a, t) => a + t.estimatedCostUsd, 0)
    );
    const totalInstant = this.memTasks.reduce((a, t) => a + t.accelInstant, 0);
    const totalAx = this.memTasks.reduce((a, t) => a + t.accelAx, 0);
    const totalVision = this.memTasks.reduce((a, t) => a + t.accelVision, 0);

    return {
      totalTasks,
      completedTasks,
      overallSuccessRate: roundRatio(completedTasks, totalTasks),
      avgDurationMs,
      totalInputTokens,
      totalOutputTokens,
      totalTokens: totalInputTokens + totalOutputTokens,
      totalEstimatedCostUsd,
      accelRatios: computeAccelRatios(totalInstant, totalAx, totalVision),
      channels,
      providers
    };
  }

  clearAll(): number {
    if (this.sqliteDb) {
      const countRow = this.sqliteDb.prepare("SELECT COUNT(*) as cnt FROM tasks").get() as {
        cnt: number;
      };
      this.sqliteDb.exec("DELETE FROM task_steps; DELETE FROM tasks;");
      return countRow.cnt;
    }
    const deleted = this.memTasks.length;
    this.memTasks = [];
    this.memSteps = [];
    this.appendJsonlLine({ kind: "clear" });
    return deleted;
  }

  /**
   * Returns sanitized concise summaries of the most recent completed tasks
   * for optional lightweight cross-session memory injection.
   */
  getRecentSuccessSummaries(limit = 3, excludeTaskId?: string): RecentTaskMemory[] {
    const safeLimit = Math.max(1, Math.min(10, Math.floor(limit)));
    if (this.sqliteDb) {
      const rows = (
        excludeTaskId
          ? this.sqliteDb
              .prepare(
                `SELECT id, instruction, summary, finished_at
                 FROM tasks
                 WHERE status = 'completed' AND id != ?
                 ORDER BY COALESCE(finished_at, started_at) DESC, rowid DESC
                 LIMIT ?`
              )
              .all(excludeTaskId, safeLimit)
          : this.sqliteDb
              .prepare(
                `SELECT id, instruction, summary, finished_at
                 FROM tasks
                 WHERE status = 'completed'
                 ORDER BY COALESCE(finished_at, started_at) DESC, rowid DESC
                 LIMIT ?`
              )
              .all(safeLimit)
      ) as Array<{
        id: string;
        instruction: string;
        summary: string | null;
        finished_at: number | null;
      }>;

      return rows.map((r) => ({
        id: r.id,
        instruction: sanitizeHistoryText(r.instruction).slice(0, 140),
        summary: r.summary ? sanitizeHistoryText(r.summary).slice(0, 180) : null,
        finishedAt: r.finished_at ?? 0
      }));
    }

    return [...this.memTasks]
      .filter((t) => t.status === "completed" && (!excludeTaskId || t.id !== excludeTaskId))
      .sort((a, b) => (b.finishedAt ?? b.startedAt) - (a.finishedAt ?? a.startedAt))
      .slice(0, safeLimit)
      .map((t) => ({
        id: t.id,
        instruction: sanitizeHistoryText(t.instruction).slice(0, 140),
        summary: t.summary ? sanitizeHistoryText(t.summary).slice(0, 180) : null,
        finishedAt: t.finishedAt ?? t.startedAt
      }));
  }

  close(): void {
    if (this.sqliteDb) {
      try {
        this.sqliteDb.close();
      } catch {
        // Ignore close errors
      }
      this.sqliteDb = null;
    }
  }
}
