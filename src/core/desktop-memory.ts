// Zero-Dependency Local Personal Desktop Memory Store
// Uses Node 22+ built-in `node:sqlite` (DatabaseSync) via dynamic probe with
// graceful fallback to local JSONL storage when unavailable.
// Enforces 0600 file permissions, incognito isolation, and strict secret rejection.

import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import type { OpenDiveLanguage } from "./types.js";

export type DesktopMemoryCategory =
  | "contact_alias"
  | "workspace_path"
  | "app_preference"
  | "habit_note";

export const DESKTOP_MEMORY_CATEGORIES: ReadonlyArray<DesktopMemoryCategory> = [
  "contact_alias",
  "workspace_path",
  "app_preference",
  "habit_note"
];

export function normalizeMemoryCategoryInput(raw: unknown): DesktopMemoryCategory | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim().toLowerCase();
  if ((DESKTOP_MEMORY_CATEGORIES as ReadonlyArray<string>).includes(trimmed)) {
    return trimmed as DesktopMemoryCategory;
  }
  switch (trimmed) {
    case "contact":
    case "alias":
    case "person":
      return "contact_alias";
    case "path":
    case "dir":
    case "folder":
    case "workspace":
      return "workspace_path";
    case "app":
    case "pref":
    case "preference":
      return "app_preference";
    case "habit":
    case "note":
      return "habit_note";
    default:
      return undefined;
  }
}

export const DEFAULT_MEMORY_TOP_K = 5;

export interface DesktopMemoryRecord {
  id: string;
  category: DesktopMemoryCategory;
  label: string;
  value: string;
  app?: string | null;
  tags: string[];
  notes?: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface AddDesktopMemoryInput {
  id?: string;
  category: DesktopMemoryCategory;
  label: string;
  value: string;
  app?: string | null;
  tags?: string[] | string;
  notes?: string | null;
}

export interface UpdateDesktopMemoryInput {
  category?: DesktopMemoryCategory;
  label?: string;
  value?: string;
  app?: string | null;
  tags?: string[] | string;
  notes?: string | null;
}

export interface ListDesktopMemoryFilter {
  category?: DesktopMemoryCategory;
  q?: string;
  app?: string;
  limit?: number;
}

export interface DesktopMemoryOptions {
  dbPath?: string | null;
  persistPath?: string | null;
  env?: NodeJS.ProcessEnv;
  forceJsonl?: boolean;
  incognito?: boolean;
}

export interface ResolveMemoryPromptOptions {
  maxItems?: number;
  language?: OpenDiveLanguage;
}

export interface MemoryPromptResolution {
  memories: DesktopMemoryRecord[];
  promptText: string;
  blockedByIncognito: boolean;
}

export type DesktopMemoryErrorCode =
  | "INCOGNITO_BLOCKED"
  | "SECRET_DETECTED"
  | "VALIDATION_ERROR"
  | "NOT_FOUND";

export class DesktopMemoryError extends Error {
  readonly code: DesktopMemoryErrorCode;

  constructor(code: DesktopMemoryErrorCode, message: string) {
    super(message);
    this.name = "DesktopMemoryError";
    this.code = code;
  }
}

export interface SensitiveMemoryDetectionResult {
  sensitive: boolean;
  reason?: string;
}

interface SecretRule {
  pattern: RegExp;
  reason: string;
}

const MEMORY_SECRET_RULES: ReadonlyArray<SecretRule> = [
  {
    pattern: /-----BEGIN\s+(?:[A-Z0-9\s-]+\s+)?PRIVATE\s+KEY(?:\s+BLOCK)?-----/i,
    reason: "Private key block detected"
  },
  {
    pattern: /\bsk-(?:proj-|live-|test-|svcacct-|ant-[A-Za-z0-9-]+)?[A-Za-z0-9_-]{12,}\b/,
    reason: "API secret key (sk-...) detected"
  },
  {
    pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{16,}\b|\bgithub_pat_[A-Za-z0-9_]{16,}\b/,
    reason: "GitHub access token detected"
  },
  {
    pattern: /\bAIza[0-9A-Za-z_-]{20,}\b/,
    reason: "Google API key detected"
  },
  {
    pattern: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/,
    reason: "Workspace token (xox...) detected"
  },
  {
    pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
    reason: "Cloud access key ID detected"
  },
  {
    pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}\b/i,
    reason: "Bearer authorization token detected"
  },
  {
    pattern: /\bAuthorization\s*:\s*(?:Bearer|Basic|Token)\s+\S{8,}/i,
    reason: "Authorization header credential detected"
  },
  {
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/,
    reason: "JWT token detected"
  },
  {
    pattern: /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqp):\/\/[^:\s/]+:[^@\s]+@[^\s]+/i,
    reason: "Database connection string with embedded credentials detected"
  },
  {
    pattern:
      /(?:^|[\s,{;])(?:api[_-]?key|secret[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|private[_-]?key|client[_-]?secret|db_password|password|passwd|passphrase|token)\s*[:=]\s*["']?[A-Za-z0-9._~+/=!@#$%^&*-]{6,}["']?/i,
    reason: "Explicit credential or token assignment detected"
  },
  {
    pattern: /(?:密码|密钥|口令|私钥|访问令牌)\s*[:=：]\s*\S{4,}/,
    reason: "Credential value detected"
  }
];

function looksLikeRawSecretToken(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed)) return false;
  if (trimmed.length < 10 || trimmed.length > 128) return false;

  // Exclude normal URLs, filesystem paths, emails, versions, timestamps, and simple handles
  if (/^(?:https?|wss?|ftp|file):\/\//i.test(trimmed)) return false;
  if (/^(?:\/|~\/|\.\.?\/|[A-Za-z]:\\)/.test(trimmed)) return false;
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) return false;
  if (/^@[A-Za-z0-9._-]+$/.test(trimmed)) return false;
  if (/^v?\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(trimmed)) return false;
  if (/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?Z?)?$/.test(trimmed)) return false;
  if (/^[A-Za-z0-9._-]+$/.test(trimmed)) return false;

  const hasLower = /[a-z]/.test(trimmed);
  const hasUpper = /[A-Z]/.test(trimmed);
  const hasDigit = /\d/.test(trimmed);
  const hasStrongSpecial = /[!@#$%^&*+=?~`|\\<>()[\]{};:]/.test(trimmed);

  const classes =
    Number(hasLower) + Number(hasUpper) + Number(hasDigit) + Number(hasStrongSpecial);
  return classes >= 3 && hasStrongSpecial && trimmed.length >= 10;
}

/**
 * Scans text for suspected passwords, API keys, private keys, or auth tokens.
 */
export function detectSensitiveMemoryContent(text: string): SensitiveMemoryDetectionResult {
  const trimmed = text.trim();
  if (!trimmed) return { sensitive: false };

  for (const rule of MEMORY_SECRET_RULES) {
    if (rule.pattern.test(trimmed)) {
      return { sensitive: true, reason: rule.reason };
    }
  }

  if (looksLikeRawSecretToken(trimmed)) {
    return {
      sensitive: true,
      reason: "High-entropy password-like secret token detected"
    };
  }

  return { sensitive: false };
}

function assertNoSecretsInFields(fields: Array<{ name: string; text?: string | null }>): void {
  for (const field of fields) {
    if (!field.text) continue;
    const check = detectSensitiveMemoryContent(field.text);
    if (check.sensitive) {
      throw new DesktopMemoryError(
        "SECRET_DETECTED",
        `Refused to store memory (${field.name}): ${check.reason ?? "sensitive credential detected"}`
      );
    }
  }
}

export function resolveDesktopMemoryDbPath(options?: {
  dbPath?: string | null;
  persistPath?: string | null;
  env?: NodeJS.ProcessEnv;
}): string {
  const env = options?.env ?? process.env;
  if (options?.dbPath) {
    return options.dbPath;
  }
  const envDb = env.OPENDIVE_MEMORY_DB?.trim();
  if (envDb) {
    return path.resolve(envDb);
  }
  const envDataDir = env.OPENDIVE_DATA_DIR?.trim();
  if (envDataDir) {
    return path.join(path.resolve(envDataDir), "memory.sqlite3");
  }
  if (options?.persistPath) {
    return path.join(path.dirname(path.resolve(options.persistPath)), "memory.sqlite3");
  }
  if (options?.persistPath === null) {
    return ":memory:";
  }
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library/Application Support/OpenDive/memory.sqlite3");
  }
  return path.join(os.homedir(), ".opendive", "memory.sqlite3");
}

function tryLoadNodeSqlite(forceJsonl = false): typeof import("node:sqlite") | null {
  if (forceJsonl || process.env.OPENDIVE_MEMORY_FORCE_JSONL === "1") {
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

function isValidMemoryCategory(value: unknown): value is DesktopMemoryCategory {
  return (
    typeof value === "string" &&
    (DESKTOP_MEMORY_CATEGORIES as ReadonlyArray<string>).includes(value)
  );
}

function normalizeTags(raw?: string[] | string): string[] {
  const items = Array.isArray(raw)
    ? raw.map((item) => String(item).trim())
    : typeof raw === "string"
      ? raw.split(/[,，\n]/).map((item) => item.trim())
      : [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    if (!item) continue;
    const key = item.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

function parseTagsJson(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? normalizeTags(parsed.map(String)) : [];
  } catch {
    return [];
  }
}

interface SqliteMemoryRow {
  id: string;
  category: string;
  label: string;
  value: string;
  app: string | null;
  tags_json: string;
  notes: string | null;
  created_at: number;
  updated_at: number;
}

interface JsonlMemoryLine {
  kind: "upsert" | "delete" | "clear";
  memory?: DesktopMemoryRecord;
  id?: string;
  category?: DesktopMemoryCategory;
}

const EN_STOP_WORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "from",
  "that",
  "this",
  "into",
  "your",
  "please",
  "help",
  "open",
  "send",
  "use",
  "using",
  "via",
  "in",
  "on",
  "to",
  "of",
  "at",
  "by",
  "my",
  "me",
  "a",
  "an"
]);

const CATEGORY_INTENT_PATTERNS: Record<DesktopMemoryCategory, RegExp> = {
  contact_alias:
    /(?<![a-z])(send|message|dm|reply|tell|contact|email|mail|ping|chat)(?![a-z])|发消息|发给|告诉|联系|私信|发邮件|通知|找一下|@/i,
  workspace_path:
    /(?<![a-z])(workspace|repo|repository|project|folder|directory|path|code|dir|cd)(?![a-z])|项目|仓库|目录|文件夹|路径|代码|工作区/i,
  app_preference:
    /(?<![a-z])(browser|editor|ide|terminal|chat|app|prefer|default|open)(?![a-z])|浏览器|编辑器|终端|聊天软件|偏好|常用|打开|用哪个/i,
  habit_note:
    /(?<![a-z])(habit|routine|usually|always|workflow|style|note)(?![a-z])|习惯|平时|通常|每次|流程|规范|备注/i
};

const CROSS_LANG_SYNONYMS: ReadonlyArray<[RegExp, string[]]> = [
  [/浏览器|browser/i, ["browser", "浏览器", "chrome", "arc", "safari", "firefox", "edge"]],
  [/编辑器|代码编辑|editor|ide/i, ["editor", "ide", "编辑器", "cursor", "vscode", "zed"]],
  [/聊天|消息|通讯|chat|messaging/i, ["chat", "messaging", "聊天", "slack", "lark", "feishu", "wechat"]],
  [/项目|仓库|工作区|workspace|repo|project/i, ["workspace", "repo", "project", "项目", "仓库", "工作区"]],
  [/终端|terminal|shell/i, ["terminal", "shell", "iterm", "warp", "终端"]]
];

function extractSearchTokens(text: string): string[] {
  const lower = text.toLowerCase();
  const tokens = new Set<string>();

  const asciiMatches = lower.match(/[a-z0-9_./-]{2,}/g) ?? [];
  for (const tok of asciiMatches) {
    if (!EN_STOP_WORDS.has(tok)) {
      tokens.add(tok);
    }
  }

  const cjkSpans = lower.match(/[\u4e00-\u9fff]{2,}/g) ?? [];
  for (const span of cjkSpans) {
    tokens.add(span);
    if (span.length > 2) {
      for (let i = 0; i <= span.length - 2; i++) {
        tokens.add(span.slice(i, i + 2));
      }
    }
  }

  for (const [pattern, syns] of CROSS_LANG_SYNONYMS) {
    if (pattern.test(lower)) {
      for (const s of syns) tokens.add(s);
    }
  }

  return Array.from(tokens);
}

function scoreMemoryRelevance(
  memory: DesktopMemoryRecord,
  instruction: string,
  tokens: string[],
  foregroundApp?: string
): number {
  const instrLower = instruction.toLowerCase();
  const labelLower = memory.label.toLowerCase();
  const valueLower = memory.value.toLowerCase();
  const appLower = (memory.app ?? "").toLowerCase();
  const notesLower = (memory.notes ?? "").toLowerCase();
  const tagsLower = memory.tags.map((t) => t.toLowerCase());
  const combined = `${labelLower} ${valueLower} ${appLower} ${notesLower} ${tagsLower.join(" ")}`;

  let score = 0;

  // Direct phrase containment in instruction
  if (labelLower.length >= 2 && instrLower.includes(labelLower)) {
    score += 10;
  }
  for (const tag of tagsLower) {
    if (tag.length >= 2 && instrLower.includes(tag)) {
      score += 7;
    }
  }
  if (appLower.length >= 2 && instrLower.includes(appLower)) {
    score += 5;
  }

  // Token overlap scoring
  let tokenHits = 0;
  for (const tok of tokens) {
    if (labelLower.includes(tok)) {
      score += 4;
      tokenHits += 1;
    } else if (tagsLower.some((t) => t.includes(tok))) {
      score += 3;
      tokenHits += 1;
    } else if (appLower.includes(tok)) {
      score += 2.5;
      tokenHits += 1;
    } else if (valueLower.includes(tok) || notesLower.includes(tok)) {
      score += 1.5;
      tokenHits += 1;
    }
  }

  // Foreground app boost
  const fgLower = foregroundApp?.trim().toLowerCase() ?? "";
  let fgMatched = false;
  if (fgLower) {
    if (appLower && (appLower === fgLower || appLower.includes(fgLower) || fgLower.includes(appLower))) {
      score += 5;
      fgMatched = true;
    } else if (combined.includes(fgLower)) {
      score += 3;
      fgMatched = true;
    }
  }

  // Category intent boost when the instruction aligns with the memory category
  if (CATEGORY_INTENT_PATTERNS[memory.category].test(instruction)) {
    if (tokenHits > 0 || fgMatched || memory.category === "app_preference") {
      score += 2.5;
    } else if (memory.category === "workspace_path" || memory.category === "contact_alias") {
      score += 1.5;
    }
  }

  return score;
}

function formatMemoryLine(memory: DesktopMemoryRecord, lang: OpenDiveLanguage): string {
  const isZh = lang === "zh-CN";
  const categoryLabels: Record<DesktopMemoryCategory, { zh: string; en: string }> = {
    contact_alias: { zh: "联系人", en: "Contact" },
    workspace_path: { zh: "路径", en: "Workspace" },
    app_preference: { zh: "偏好", en: "Preference" },
    habit_note: { zh: "习惯", en: "Habit" }
  };
  const tag = isZh ? categoryLabels[memory.category].zh : categoryLabels[memory.category].en;
  const appPrefix = memory.app ? `${memory.app}: ` : "";
  const noteSuffix = memory.notes ? ` (${memory.notes})` : "";
  return `- [${tag}] ${memory.label} -> ${appPrefix}${memory.value}${noteSuffix}`;
}

/**
 * Formats a list of recalled desktop memories into a compact bilingual prompt snippet.
 */
export function formatMemoriesForPrompt(
  memories: ReadonlyArray<DesktopMemoryRecord>,
  lang: OpenDiveLanguage = "zh-CN"
): string {
  if (!memories.length) return "";
  const header =
    lang === "zh-CN"
      ? "[本地桌面记忆 (仅供参考，已脱敏)]"
      : "[Local Desktop Memory (reference only)]";
  const lines = memories.map((m) => formatMemoryLine(m, lang));
  return [header, ...lines].join("\n");
}

export class DesktopMemoryStore {
  readonly dbPath: string;
  readonly backend: "sqlite" | "jsonl";
  private incognito: boolean;
  private sqliteDb: import("node:sqlite").DatabaseSync | null = null;

  // JSONL fallback state (used only when node:sqlite is unavailable or forceJsonl is set)
  private readonly jsonlPath: string | null = null;
  private memEntries: DesktopMemoryRecord[] = [];

  constructor(options: DesktopMemoryOptions = {}) {
    this.dbPath = resolveDesktopMemoryDbPath(options);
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

  private assertNotIncognito(action: string): void {
    if (this.incognito) {
      throw new DesktopMemoryError(
        "INCOGNITO_BLOCKED",
        `Incognito mode is active: ${action} is blocked.`
      );
    }
  }

  private initSqliteSchema(): void {
    const db = this.sqliteDb!;
    db.exec(`
      PRAGMA journal_mode = DELETE;

      CREATE TABLE IF NOT EXISTS desktop_memories (
        id TEXT PRIMARY KEY,
        category TEXT NOT NULL,
        label TEXT NOT NULL,
        value TEXT NOT NULL,
        app TEXT,
        tags_json TEXT NOT NULL DEFAULT '[]',
        notes TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_desktop_memories_category ON desktop_memories(category);
      CREATE INDEX IF NOT EXISTS idx_desktop_memories_updated ON desktop_memories(updated_at DESC);
    `);
  }

  private rowToRecord(row: SqliteMemoryRow): DesktopMemoryRecord {
    return {
      id: row.id,
      category: isValidMemoryCategory(row.category) ? row.category : "habit_note",
      label: row.label,
      value: row.value,
      app: row.app ?? null,
      tags: parseTagsJson(row.tags_json),
      notes: row.notes ?? null,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  private cloneRecord(record: DesktopMemoryRecord): DesktopMemoryRecord {
    return {
      ...record,
      tags: [...record.tags]
    };
  }

  private loadJsonl(): void {
    if (!this.jsonlPath || !fs.existsSync(this.jsonlPath)) return;
    try {
      const lines = fs.readFileSync(this.jsonlPath, "utf8").split(/\r?\n/).filter(Boolean);
      const map = new Map<string, DesktopMemoryRecord>();
      for (const line of lines) {
        try {
          const entry = JSON.parse(line) as JsonlMemoryLine;
          if (entry.kind === "upsert" && entry.memory) {
            map.set(entry.memory.id, {
              ...entry.memory,
              tags: normalizeTags(entry.memory.tags)
            });
          } else if (entry.kind === "delete" && entry.id) {
            map.delete(entry.id);
          } else if (entry.kind === "clear") {
            if (entry.category) {
              for (const [k, v] of map.entries()) {
                if (v.category === entry.category) map.delete(k);
              }
            } else {
              map.clear();
            }
          }
        } catch {
          // Skip malformed lines
        }
      }
      this.memEntries = Array.from(map.values()).sort((a, b) => b.updatedAt - a.updatedAt);
    } catch {
      this.memEntries = [];
    }
  }

  private appendJsonlLine(entry: JsonlMemoryLine): void {
    if (!this.jsonlPath) return;
    try {
      fs.mkdirSync(path.dirname(this.jsonlPath), { recursive: true, mode: 0o700 });
      fs.appendFileSync(this.jsonlPath, `${JSON.stringify(entry)}\n`, {
        encoding: "utf8",
        mode: 0o600
      });
      fs.chmodSync(this.jsonlPath, 0o600);
    } catch {
      // Non-fatal fallback persistence error
    }
  }

  private readAllUnchecked(): DesktopMemoryRecord[] {
    if (this.sqliteDb) {
      const rows = this.sqliteDb
        .prepare(
          `SELECT id, category, label, value, app, tags_json, notes, created_at, updated_at
           FROM desktop_memories
           ORDER BY updated_at DESC, rowid DESC`
        )
        .all() as unknown as SqliteMemoryRow[];
      return rows.map((r) => this.rowToRecord(r));
    }
    return [...this.memEntries]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((m) => this.cloneRecord(m));
  }

  addMemory(input: AddDesktopMemoryInput): DesktopMemoryRecord {
    this.assertNotIncognito("addMemory");

    if (!isValidMemoryCategory(input?.category)) {
      throw new DesktopMemoryError(
        "VALIDATION_ERROR",
        `Invalid memory category: ${String(input?.category)}`
      );
    }
    const label = typeof input.label === "string" ? input.label.trim() : "";
    const value = typeof input.value === "string" ? input.value.trim() : "";
    if (!label) {
      throw new DesktopMemoryError("VALIDATION_ERROR", "Memory 'label' is required.");
    }
    if (!value) {
      throw new DesktopMemoryError("VALIDATION_ERROR", "Memory 'value' is required.");
    }

    const app =
      typeof input.app === "string" && input.app.trim() ? input.app.trim() : null;
    const notes =
      typeof input.notes === "string" && input.notes.trim() ? input.notes.trim() : null;
    const tags = normalizeTags(input.tags);

    assertNoSecretsInFields([
      { name: "label", text: label },
      { name: "value", text: value },
      { name: "app", text: app },
      { name: "notes", text: notes },
      { name: "tags", text: tags.join(" ") }
    ]);

    const now = Date.now();
    const id =
      typeof input.id === "string" && input.id.trim()
        ? input.id.trim()
        : `mem_${now.toString(36)}_${crypto.randomBytes(4).toString("hex")}`;

    const record: DesktopMemoryRecord = {
      id,
      category: input.category,
      label,
      value,
      app,
      tags,
      notes,
      createdAt: now,
      updatedAt: now
    };

    if (this.sqliteDb) {
      this.sqliteDb
        .prepare(
          `INSERT INTO desktop_memories (id, category, label, value, app, tags_json, notes, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          record.id,
          record.category,
          record.label,
          record.value,
          record.app ?? null,
          JSON.stringify(record.tags),
          record.notes ?? null,
          record.createdAt,
          record.updatedAt
        );
      ensureSecureDirAndFileMode(this.dbPath);
    } else {
      this.memEntries = [record, ...this.memEntries.filter((m) => m.id !== record.id)];
      this.appendJsonlLine({ kind: "upsert", memory: record });
    }

    return this.cloneRecord(record);
  }

  updateMemory(id: string, patch: UpdateDesktopMemoryInput): DesktopMemoryRecord {
    this.assertNotIncognito("updateMemory");

    const trimmedId = typeof id === "string" ? id.trim() : "";
    if (!trimmedId) {
      throw new DesktopMemoryError("VALIDATION_ERROR", "Memory 'id' is required.");
    }

    const existing = this.readAllUnchecked().find((m) => m.id === trimmedId);
    if (!existing) {
      throw new DesktopMemoryError("NOT_FOUND", `Memory not found: ${trimmedId}`);
    }

    const nextCategory =
      patch.category !== undefined ? patch.category : existing.category;
    if (!isValidMemoryCategory(nextCategory)) {
      throw new DesktopMemoryError(
        "VALIDATION_ERROR",
        `Invalid memory category: ${String(nextCategory)}`
      );
    }

    const nextLabel =
      patch.label !== undefined ? patch.label.trim() : existing.label;
    const nextValue =
      patch.value !== undefined ? patch.value.trim() : existing.value;
    if (!nextLabel) {
      throw new DesktopMemoryError("VALIDATION_ERROR", "Memory 'label' cannot be empty.");
    }
    if (!nextValue) {
      throw new DesktopMemoryError("VALIDATION_ERROR", "Memory 'value' cannot be empty.");
    }

    const nextApp =
      patch.app === null
        ? null
        : patch.app !== undefined
          ? patch.app.trim() || null
          : existing.app ?? null;
    const nextNotes =
      patch.notes === null
        ? null
        : patch.notes !== undefined
          ? patch.notes.trim() || null
          : existing.notes ?? null;
    const nextTags =
      patch.tags !== undefined ? normalizeTags(patch.tags) : [...existing.tags];

    assertNoSecretsInFields([
      { name: "label", text: nextLabel },
      { name: "value", text: nextValue },
      { name: "app", text: nextApp },
      { name: "notes", text: nextNotes },
      { name: "tags", text: nextTags.join(" ") }
    ]);

    const updated: DesktopMemoryRecord = {
      ...existing,
      category: nextCategory,
      label: nextLabel,
      value: nextValue,
      app: nextApp,
      tags: nextTags,
      notes: nextNotes,
      updatedAt: Math.max(Date.now(), existing.updatedAt + 1)
    };

    if (this.sqliteDb) {
      this.sqliteDb
        .prepare(
          `UPDATE desktop_memories
           SET category = ?, label = ?, value = ?, app = ?, tags_json = ?, notes = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(
          updated.category,
          updated.label,
          updated.value,
          updated.app ?? null,
          JSON.stringify(updated.tags),
          updated.notes ?? null,
          updated.updatedAt,
          updated.id
        );
      ensureSecureDirAndFileMode(this.dbPath);
    } else {
      this.memEntries = [updated, ...this.memEntries.filter((m) => m.id !== updated.id)];
      this.appendJsonlLine({ kind: "upsert", memory: updated });
    }

    return this.cloneRecord(updated);
  }

  deleteMemory(id: string): boolean {
    this.assertNotIncognito("deleteMemory");

    const trimmedId = typeof id === "string" ? id.trim() : "";
    if (!trimmedId) return false;

    if (this.sqliteDb) {
      const info = this.sqliteDb
        .prepare("DELETE FROM desktop_memories WHERE id = ?")
        .run(trimmedId);
      return Number(info.changes ?? 0) > 0;
    }

    const before = this.memEntries.length;
    this.memEntries = this.memEntries.filter((m) => m.id !== trimmedId);
    const deleted = this.memEntries.length < before;
    if (deleted) {
      this.appendJsonlLine({ kind: "delete", id: trimmedId });
    }
    return deleted;
  }

  clearMemories(category?: DesktopMemoryCategory): number {
    this.assertNotIncognito("clearMemories");

    if (category !== undefined && !isValidMemoryCategory(category)) {
      throw new DesktopMemoryError(
        "VALIDATION_ERROR",
        `Invalid memory category: ${String(category)}`
      );
    }

    if (this.sqliteDb) {
      const info = category
        ? this.sqliteDb.prepare("DELETE FROM desktop_memories WHERE category = ?").run(category)
        : this.sqliteDb.prepare("DELETE FROM desktop_memories").run();
      return Number(info.changes ?? 0);
    }

    const before = this.memEntries.length;
    if (category) {
      this.memEntries = this.memEntries.filter((m) => m.category !== category);
    } else {
      this.memEntries = [];
    }
    const deleted = before - this.memEntries.length;
    if (deleted > 0) {
      this.appendJsonlLine({ kind: "clear", ...(category ? { category } : {}) });
    }
    return deleted;
  }

  getMemory(id: string): DesktopMemoryRecord | null {
    if (this.incognito) return null;
    const trimmedId = typeof id === "string" ? id.trim() : "";
    if (!trimmedId) return null;

    if (this.sqliteDb) {
      const row = this.sqliteDb
        .prepare(
          `SELECT id, category, label, value, app, tags_json, notes, created_at, updated_at
           FROM desktop_memories WHERE id = ?`
        )
        .get(trimmedId) as unknown as SqliteMemoryRow | undefined;
      return row ? this.rowToRecord(row) : null;
    }

    const found = this.memEntries.find((m) => m.id === trimmedId);
    return found ? this.cloneRecord(found) : null;
  }

  listMemories(filter: ListDesktopMemoryFilter = {}): DesktopMemoryRecord[] {
    if (this.incognito) return [];

    let list = this.readAllUnchecked();
    if (filter.category && isValidMemoryCategory(filter.category)) {
      list = list.filter((m) => m.category === filter.category);
    }
    if (filter.app && filter.app.trim()) {
      const appLower = filter.app.trim().toLowerCase();
      list = list.filter((m) => (m.app ?? "").toLowerCase().includes(appLower));
    }
    if (filter.q && filter.q.trim()) {
      const qLower = filter.q.trim().toLowerCase();
      list = list.filter(
        (m) =>
          m.label.toLowerCase().includes(qLower) ||
          m.value.toLowerCase().includes(qLower) ||
          (m.app ?? "").toLowerCase().includes(qLower) ||
          (m.notes ?? "").toLowerCase().includes(qLower) ||
          m.tags.some((t) => t.toLowerCase().includes(qLower))
      );
    }
    if (typeof filter.limit === "number" && Number.isFinite(filter.limit) && filter.limit > 0) {
      list = list.slice(0, Math.floor(filter.limit));
    }
    return list;
  }

  /**
   * Smart Top-5 recall for Wave 2 planner prompt injection.
   * Returns empty result when incognito mode is enabled.
   */
  resolveMemoryContextForPrompt(
    instruction: string,
    foregroundApp?: string,
    options: ResolveMemoryPromptOptions = {}
  ): MemoryPromptResolution {
    if (this.incognito) {
      return {
        memories: [],
        promptText: "",
        blockedByIncognito: true
      };
    }

    const all = this.readAllUnchecked();
    if (all.length === 0) {
      return {
        memories: [],
        promptText: "",
        blockedByIncognito: false
      };
    }

    const trimmedInstruction = (instruction ?? "").trim();
    const tokens = extractSearchTokens(trimmedInstruction);
    const maxItems = Math.max(
      1,
      Math.min(10, Math.floor(options.maxItems ?? DEFAULT_MEMORY_TOP_K))
    );

    const scored = all
      .map((memory) => ({
        memory,
        score: scoreMemoryRelevance(memory, trimmedInstruction, tokens, foregroundApp)
      }))
      .filter((item) => item.score > 0)
      .sort(
        (a, b) =>
          b.score - a.score || b.memory.updatedAt - a.memory.updatedAt
      )
      .slice(0, maxItems)
      .map((item) => item.memory);

    const language: OpenDiveLanguage =
      options.language ?? (/[\u4e00-\u9fff]/.test(trimmedInstruction) ? "zh-CN" : "en-US");

    return {
      memories: scored,
      promptText: formatMemoriesForPrompt(scored, language),
      blockedByIncognito: false
    };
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
