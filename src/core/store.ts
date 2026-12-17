// Persistent Task, History Checkpoint, Activity Metrics, Macros, Settings & VFS Notes Store
// Mirrors skydive.sqlite3 (tasks, history_entries, file_task_refs) & activity.sqlite3

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  matchMacroByPrompt,
  normalizeMacroTriggers,
  sanitizeMacroCommands
} from "./macros.js";
import {
  normalizeTheme,
  type HistoryEntry,
  MacroParamEntry,
  OpenDiveMacro,
  OpenDiveSettings,
  OpenDiveTask,
  ProviderKeys,
  TaskState,
  VfsNote
} from "./types.js";

const PROVIDER_KEY_VENDORS: ReadonlyArray<keyof ProviderKeys> = [
  "openai",
  "anthropic",
  "gemini",
  "deepseek",
  "dashscope",
  "custom"
];

function isMaskedOrEmptyKey(val: unknown): boolean {
  if (typeof val !== "string") return true;
  const trimmed = val.trim();
  if (!trimmed) return true;
  if (trimmed === "<redacted>") return true;
  return /^[•*]+$/.test(trimmed);
}

/**
 * Merges incoming providerKeys patch into existing keys without letting blank/masked
 * values overwrite saved keys. Passing `null` for a vendor explicitly clears that key.
 */
export function mergeProviderKeys(
  existing?: ProviderKeys,
  incoming?: unknown
): ProviderKeys | undefined {
  const next: ProviderKeys = {};
  if (existing && typeof existing === "object") {
    for (const k of PROVIDER_KEY_VENDORS) {
      const val = existing[k];
      if (!isMaskedOrEmptyKey(val)) {
        next[k] = val!.trim();
      }
    }
  }
  if (incoming && typeof incoming === "object" && !Array.isArray(incoming)) {
    const patchObj = incoming as Record<string, unknown>;
    for (const k of PROVIDER_KEY_VENDORS) {
      if (!(k in patchObj)) continue;
      const rawVal = patchObj[k];
      if (rawVal === null) {
        delete next[k];
      } else if (!isMaskedOrEmptyKey(rawVal)) {
        next[k] = String(rawVal).trim();
      }
    }
  }
  return Object.keys(next).length > 0 ? next : undefined;
}

interface PersistedState {
  nextTaskId: number;
  nextCursor: number;
  activeTaskId: number | null;
  tasks: OpenDiveTask[];
  history: HistoryEntry[];
  vfsNotes: VfsNote[];
  activityByHour: Record<string, Record<string, number>>;
  macros: OpenDiveMacro[];
  settings?: Partial<OpenDiveSettings>;
}

function sanitizePersistedSettings(settings?: Partial<OpenDiveSettings>): Partial<OpenDiveSettings> | undefined {
  if (!settings || typeof settings !== "object") return undefined;
  const {
    customApiKey: _redacted,
    configuredProviderKeys: _computed,
    providerKeys: rawKeys,
    ...rest
  } = settings;
  const cleanKeys = mergeProviderKeys(undefined, rawKeys);
  const normalizedRest =
    "theme" in rest && rest.theme !== undefined
      ? { ...rest, theme: normalizeTheme(rest.theme, "light") }
      : rest;
  if (cleanKeys) {
    return { ...normalizedRest, providerKeys: cleanKeys };
  }
  return normalizedRest;
}

export interface SaveMacroInput {
  id?: string;
  name: string;
  triggers?: string[];
  commands: string[];
  templateCommands?: string[];
  params?: Array<{ name: string; label: string; defaultValue: string; kind?: "text" | "url" | "query" }>;
  description?: string;
}

export class OpenDiveMemoryStore {
  private state: PersistedState;
  private readonly persistPath: string | null;

  constructor(persistPath: string | null = null) {
    this.persistPath = persistPath;
    this.state = {
      nextTaskId: 1,
      nextCursor: 1,
      activeTaskId: null,
      tasks: [],
      history: [],
      vfsNotes: [
        {
          taskId: 0,
          path: "notes.md",
          contents: "# OpenDive Session Notes\n\nReady for real-time computer use tasks.\n",
          touchedAt: Date.now()
        }
      ],
      activityByHour: {},
      macros: []
    };

    const legacyPath =
      this.persistPath && path.basename(this.persistPath) === ".opendive-state.json"
        ? path.join(path.dirname(this.persistPath), ".skydive-state.json")
        : null;
    const sourcePath =
      this.persistPath && fs.existsSync(this.persistPath)
        ? this.persistPath
        : legacyPath && fs.existsSync(legacyPath)
          ? legacyPath
          : null;

    if (sourcePath) {
      try {
        const parsed = JSON.parse(fs.readFileSync(sourcePath, "utf8")) as Partial<PersistedState>;
        this.state = {
          ...this.state,
          ...parsed,
          tasks: Array.isArray(parsed.tasks) ? parsed.tasks : this.state.tasks,
          history: Array.isArray(parsed.history) ? parsed.history : this.state.history,
          vfsNotes: Array.isArray(parsed.vfsNotes) ? parsed.vfsNotes : this.state.vfsNotes,
          activityByHour:
            parsed.activityByHour && typeof parsed.activityByHour === "object"
              ? parsed.activityByHour
              : this.state.activityByHour,
          macros: Array.isArray(parsed.macros) ? parsed.macros : [],
          settings: sanitizePersistedSettings(parsed.settings)
        };
        if (sourcePath === legacyPath && this.persistPath) {
          this.flush();
        } else if (this.persistPath && this.state.settings?.providerKeys) {
          try {
            fs.chmodSync(this.persistPath, 0o600);
          } catch {
            // Non-fatal permission enforcement failure
          }
        }
      } catch {
        // Start clean if persisted store is corrupted
      }
    }
  }

  getPersistPath(): string | null {
    return this.persistPath;
  }

  getSettings(): Partial<OpenDiveSettings> | undefined {
    if (!this.state.settings) return undefined;
    return {
      ...this.state.settings,
      ...(this.state.settings.providerKeys
        ? { providerKeys: { ...this.state.settings.providerKeys } }
        : {})
    };
  }

  getSavedSettings(): Partial<OpenDiveSettings> {
    return this.getSettings() ?? {};
  }

  saveSettings(patch: Partial<OpenDiveSettings>): void {
    if (!patch || typeof patch !== "object") return;
    const prevKeys = this.state.settings?.providerKeys;
    const hasIncomingKeys = "providerKeys" in patch;
    const mergedKeys = hasIncomingKeys ? mergeProviderKeys(prevKeys, patch.providerKeys) : prevKeys;
    const clean = sanitizePersistedSettings({
      ...patch,
      providerKeys: mergedKeys
    });
    if (!clean) return;
    const next: Partial<OpenDiveSettings> = { ...(this.state.settings ?? {}), ...clean };
    if (!mergedKeys) {
      delete next.providerKeys;
    }
    this.state.settings = next;
    this.flush();
  }

  abortAllActiveTasks(reason: string): number {
    const now = Date.now();
    let count = 0;
    for (const task of this.state.tasks) {
      if (task.state === "active" || task.state === "paused") {
        task.state = "aborted";
        task.reason = reason;
        task.updatedAt = now;
        count += 1;
      }
    }
    this.state.activeTaskId = null;
    if (count > 0) {
      this.flush();
    }
    return count;
  }

  private flush(): void {
    if (!this.persistPath) return;
    try {
      fs.mkdirSync(path.dirname(this.persistPath), { recursive: true, mode: 0o700 });
      fs.writeFileSync(this.persistPath, JSON.stringify(this.state, null, 2), {
        encoding: "utf8",
        mode: 0o600
      });
      fs.chmodSync(this.persistPath, 0o600);
    } catch {
      // Non-fatal persistence failure
    }
  }

  createTask(title: string): OpenDiveTask {
    const now = Date.now();
    const task: OpenDiveTask = {
      id: this.state.nextTaskId++,
      title: title.slice(0, 120),
      state: "active",
      createdAt: now,
      updatedAt: now,
      commandCount: 0,
      lastCommands: []
    };
    this.state.tasks.unshift(task);
    this.state.activeTaskId = task.id;
    this.incrementMetric("tasks_started");
    this.flush();
    return task;
  }

  getTask(taskId: number): OpenDiveTask | null {
    return this.state.tasks.find((t) => t.id === taskId) ?? null;
  }

  getActiveTask(): OpenDiveTask | null {
    if (this.state.activeTaskId == null) return null;
    return this.state.tasks.find((t) => t.id === this.state.activeTaskId) ?? null;
  }

  listTasks(): OpenDiveTask[] {
    return [...this.state.tasks];
  }

  activateTask(taskId: number): OpenDiveTask | null {
    const task = this.state.tasks.find((t) => t.id === taskId);
    if (!task) return null;
    task.state = "active";
    task.updatedAt = Date.now();
    this.state.activeTaskId = task.id;
    this.flush();
    return task;
  }

  updateTaskState(taskId: number, state: TaskState, reason?: string): OpenDiveTask | null {
    const task = this.state.tasks.find((t) => t.id === taskId);
    if (!task) return null;
    task.state = state;
    if (reason) task.reason = reason;
    task.updatedAt = Date.now();
    if (this.state.activeTaskId === taskId && state !== "active") {
      this.state.activeTaskId = null;
    }
    this.flush();
    return task;
  }

  incrementTaskCommands(taskId: number): void {
    const task = this.state.tasks.find((t) => t.id === taskId);
    if (!task) return;
    task.commandCount += 1;
    task.updatedAt = Date.now();
    this.incrementMetric("commands_executed");
    this.flush();
  }

  setTaskCommands(taskId: number, commands: string[]): OpenDiveTask | null {
    const task = this.state.tasks.find((t) => t.id === taskId);
    if (!task) return null;
    task.lastCommands = sanitizeMacroCommands(commands);
    task.updatedAt = Date.now();
    this.flush();
    return task;
  }

  getTaskCommands(taskId: number): string[] {
    const task = this.getTask(taskId);
    if (task?.lastCommands && task.lastCommands.length > 0) {
      return [...task.lastCommands];
    }
    const fromHistory = this.state.history
      .filter((h) => h.taskId === taskId && h.role === "assistant" && Array.isArray(h.commands))
      .flatMap((h) => h.commands ?? []);
    return sanitizeMacroCommands(fromHistory);
  }

  // --- Local Macros / Workflows ---

  private cloneMacro(m: OpenDiveMacro): OpenDiveMacro {
    const clonedParams = Array.isArray(m.params)
      ? m.params.map((p): MacroParamEntry => (typeof p === "string" ? p : { ...p }))
      : m.params && typeof m.params === "object"
        ? { ...m.params }
        : undefined;
    return {
      ...m,
      triggers: [...m.triggers],
      commands: [...m.commands],
      ...(m.templateCommands ? { templateCommands: [...m.templateCommands] } : {}),
      ...(clonedParams !== undefined ? { params: clonedParams } : {})
    };
  }

  listMacros(): OpenDiveMacro[] {
    return this.state.macros.map((m) => this.cloneMacro(m));
  }

  getMacro(id: string): OpenDiveMacro | null {
    const found = this.state.macros.find((m) => m.id === id);
    return found ? this.cloneMacro(found) : null;
  }

  findMacroByPrompt(prompt: string): OpenDiveMacro | null {
    return matchMacroByPrompt(prompt, this.state.macros);
  }

  saveMacro(input: SaveMacroInput): OpenDiveMacro {
    const now = Date.now();
    const name = input.name.trim();
    const commands = sanitizeMacroCommands(input.commands);
    if (commands.length === 0) {
      throw new Error("Macro commands cannot be empty");
    }
    const triggers = normalizeMacroTriggers(
      input.triggers && input.triggers.length > 0 ? input.triggers : [name]
    );
    const description = input.description?.trim() || undefined;
    const templateCommands = Array.isArray(input.templateCommands)
      ? input.templateCommands.map((l) => l.trim()).filter(Boolean)
      : undefined;
    const params = Array.isArray(input.params)
      ? input.params
          .filter((p) => p && typeof p.name === "string" && p.name.trim())
          .map((p) => ({
            name: p.name.trim(),
            label: (p.label || p.name).trim(),
            defaultValue: String(p.defaultValue ?? ""),
            ...(p.kind ? { kind: p.kind } : {})
          }))
      : undefined;

    if (input.id) {
      const existing = this.state.macros.find((m) => m.id === input.id);
      if (existing) {
        existing.name = name;
        existing.triggers = triggers.length > 0 ? triggers : [name];
        existing.commands = commands;
        if (templateCommands !== undefined) existing.templateCommands = templateCommands;
        if (params !== undefined) existing.params = params;
        existing.description = description;
        existing.updatedAt = now;
        this.flush();
        return this.cloneMacro(existing);
      }
    }

    const macro: OpenDiveMacro = {
      id: input.id?.trim() || `mac_${crypto.randomBytes(4).toString("hex")}`,
      name,
      triggers: triggers.length > 0 ? triggers : [name],
      commands,
      ...(templateCommands && templateCommands.length > 0 ? { templateCommands } : {}),
      ...(params && params.length > 0 ? { params } : {}),
      description,
      createdAt: now,
      updatedAt: now,
      runCount: 0
    };
    this.state.macros.unshift(macro);
    this.flush();
    return this.cloneMacro(macro);
  }

  recordMacroRun(id: string): OpenDiveMacro | null {
    const macro = this.state.macros.find((m) => m.id === id);
    if (!macro) return null;
    const now = Date.now();
    macro.runCount += 1;
    macro.lastRunAt = now;
    macro.updatedAt = now;
    this.incrementMetric("macros_executed");
    this.flush();
    return this.cloneMacro(macro);
  }

  deleteMacro(id: string): boolean {
    const idx = this.state.macros.findIndex((m) => m.id === id);
    if (idx === -1) return false;
    this.state.macros.splice(idx, 1);
    this.flush();
    return true;
  }

  appendHistory(entry: Omit<HistoryEntry, "cursor" | "timestamp">): HistoryEntry {
    const full: HistoryEntry = {
      ...entry,
      cursor: this.state.nextCursor++,
      timestamp: Date.now()
    };
    this.state.history.push(full);
    if (this.state.history.length > 500) {
      this.state.history.shift();
    }
    this.flush();
    return full;
  }

  getHistoryPage(afterCursor = 0, limit = 50): { entries: HistoryEntry[]; nextCursor: number | null } {
    const filtered = this.state.history.filter((h) => h.cursor > afterCursor);
    const page = filtered.slice(0, limit);
    const nextCursor = filtered.length > limit ? page[page.length - 1]?.cursor ?? null : null;
    return { entries: page, nextCursor };
  }

  /**
   * VFS path normalization matching Skydive's `"Use a VFS path such as notes.md or task1/notes.md."`
   */
  writeNote(rawPath: string, contents: string, taskId = this.state.activeTaskId ?? 0): VfsNote {
    const cleanPath = rawPath.replace(/^\/+/, "").replace(/\.\./g, "");
    const existing = this.state.vfsNotes.find((n) => n.path === cleanPath);
    if (existing) {
      existing.contents = contents;
      existing.touchedAt = Date.now();
      existing.taskId = taskId;
      this.flush();
      return existing;
    }
    const note: VfsNote = {
      taskId,
      path: cleanPath,
      contents,
      touchedAt: Date.now()
    };
    this.state.vfsNotes.push(note);
    this.flush();
    return note;
  }

  readNote(rawPath: string): VfsNote | null {
    const cleanPath = rawPath.replace(/^\/+/, "");
    return this.state.vfsNotes.find((n) => n.path === cleanPath) ?? null;
  }

  listNotes(): VfsNote[] {
    return [...this.state.vfsNotes];
  }

  incrementMetric(metric: string, delta = 1): void {
    const hourKey = new Date().toISOString().slice(0, 13) + ":00Z";
    if (!this.state.activityByHour[hourKey]) {
      this.state.activityByHour[hourKey] = {};
    }
    this.state.activityByHour[hourKey][metric] =
      (this.state.activityByHour[hourKey][metric] ?? 0) + delta;
  }

  getActivitySummary(): Record<string, Record<string, number>> {
    return { ...this.state.activityByHour };
  }
}
