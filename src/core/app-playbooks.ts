// Extensible macOS App Shortcut & Workflow Playbooks
// Provides built-in keyboard/workflow best practices for common desktop apps
// and persists user overrides in `playbooks.json` (0600) with OPENDIVE_DATA_DIR isolation.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { OpenDiveLanguage } from "./types.js";

export type PlaybookCategory =
  | "messaging"
  | "browser"
  | "editor"
  | "terminal"
  | "finder"
  | "custom";

export interface PlaybookShortcut {
  keys: string;
  action: string;
  actionZh?: string;
  requiresConfirm?: boolean;
  notes?: string;
  notesZh?: string;
}

export interface AppPlaybook {
  id: string;
  name: string;
  category: PlaybookCategory;
  appNames: string[];
  bundleIds: string[];
  shortcuts: PlaybookShortcut[];
  workflows: string[];
  workflowsZh?: string[];
  postSendCheck?: string;
  postSendCheckZh?: string;
  source?: "builtin" | "custom";
  enabled?: boolean;
  updatedAt?: number;
}

export interface PlaybooksPathOptions {
  playbooksPath?: string | null;
  persistPath?: string | null;
  env?: NodeJS.ProcessEnv;
}

export interface PlaybooksMatchOptions extends PlaybooksPathOptions {
  playbooks?: AppPlaybook[];
}

export interface UpsertPlaybookInput {
  id?: string;
  name: string;
  category?: PlaybookCategory;
  appNames?: string[];
  bundleIds?: string[];
  shortcuts?: PlaybookShortcut[];
  workflows?: string[];
  workflowsZh?: string[];
  postSendCheck?: string;
  postSendCheckZh?: string;
  enabled?: boolean;
}

const MESSAGING_SHORTCUTS: PlaybookShortcut[] = [
  {
    keys: "Cmd+K",
    action: "Global search for contacts, chats, or channels",
    actionZh: "全局搜索联系人、会话或群聊"
  },
  {
    keys: "Enter",
    action: "Select highlighted search item or send composed message (follow confirmation policy)",
    actionZh: "选中高亮搜索结果或发送消息（须遵循确认策略）",
    requiresConfirm: true
  },
  {
    keys: "Shift+Enter",
    action: "Insert a newline in message composer without sending",
    actionZh: "在输入框内换行而不发送"
  }
];

const MESSAGING_WORKFLOWS = [
  "Prefer Cmd+K over mouse-scrolling long chat lists to jump directly to a contact or group.",
  "Always follow the active confirmation policy before pressing Enter or clicking Send.",
  "After sending, verify the composer input field is cleared (or transcript changed) before retrying; never blindly retype the same message."
];

const MESSAGING_WORKFLOWS_ZH = [
  "优先使用 Cmd+K 全局搜索直达联系人或群聊，减少漫长列表滚动。",
  "按 Enter 发送或点击发送按钮前，必须遵循当前确认策略。",
  "发消息后务必检查输入框是否已清空或聊天记录是否更新，未确认前切勿盲目重输同一句话。"
];

const BROWSER_SHORTCUTS: PlaybookShortcut[] = [
  { keys: "Cmd+L", action: "Focus address / URL bar", actionZh: "聚焦地址栏" },
  { keys: "Cmd+T", action: "Open new tab", actionZh: "新建标签页" },
  { keys: "Cmd+W", action: "Close active tab", actionZh: "关闭当前标签页" },
  { keys: "Cmd+R", action: "Reload active page", actionZh: "刷新当前页面" },
  { keys: "Cmd+F", action: "Find text in current page", actionZh: "页内搜索" }
];

const BROWSER_WORKFLOWS = [
  "Use Cmd+L to jump to the address bar cleanly instead of clicking small URL bar hitboxes.",
  "Prefer Browser Bridge / CDP DOM channels when available before raw mouse clicks."
];

const BROWSER_WORKFLOWS_ZH = [
  "优先用 Cmd+L 直接聚焦地址栏，避免精准点击窄小地址栏失败。",
  "优先利用无焦点浏览器桥接或 CDP DOM 通道读取和交互页面。"
];

const EDITOR_SHORTCUTS: PlaybookShortcut[] = [
  { keys: "Cmd+P", action: "Quick open file by name", actionZh: "快速打开文件" },
  { keys: "Cmd+Shift+P", action: "Open Command Palette", actionZh: "打开命令面板" },
  { keys: "Cmd+F", action: "Find in active editor", actionZh: "当前文件内查找" },
  { keys: "Cmd+S", action: "Save active file", actionZh: "保存当前文件" }
];

const TERMINAL_SHORTCUTS: PlaybookShortcut[] = [
  { keys: "Cmd+P", action: "Quick file / print / palette action", actionZh: "快速打开或触发动作" },
  { keys: "Cmd+Shift+P", action: "Command / profile palette", actionZh: "命令或配置面板" },
  { keys: "Cmd+T", action: "Open new terminal tab", actionZh: "新建终端标签页" },
  { keys: "Cmd+K", action: "Clear terminal scrollback", actionZh: "清空终端缓冲" }
];

const BUILTIN_PLAYBOOKS: AppPlaybook[] = [
  {
    id: "lark",
    name: "Lark / Feishu",
    category: "messaging",
    appNames: ["Lark", "Feishu", "飞书"],
    bundleIds: ["com.electron.lark", "com.larksuite.lark", "com.bytedance.feishu"],
    shortcuts: MESSAGING_SHORTCUTS,
    workflows: MESSAGING_WORKFLOWS,
    workflowsZh: MESSAGING_WORKFLOWS_ZH,
    postSendCheck: "Verify the message composer input is empty after pressing Enter.",
    postSendCheckZh: "发送后检查消息输入框是否清空。",
    source: "builtin",
    enabled: true
  },
  {
    id: "slack",
    name: "Slack",
    category: "messaging",
    appNames: ["Slack"],
    bundleIds: ["com.tinyspeck.slackmacgap"],
    shortcuts: MESSAGING_SHORTCUTS,
    workflows: MESSAGING_WORKFLOWS,
    workflowsZh: MESSAGING_WORKFLOWS_ZH,
    postSendCheck: "Verify the Slack composer input is empty after sending.",
    postSendCheckZh: "发送后检查 Slack 输入框是否已清空。",
    source: "builtin",
    enabled: true
  },
  {
    id: "wechat",
    name: "WeChat",
    category: "messaging",
    appNames: ["WeChat", "微信"],
    bundleIds: ["com.tencent.xinWeChat"],
    shortcuts: MESSAGING_SHORTCUTS,
    workflows: MESSAGING_WORKFLOWS,
    workflowsZh: MESSAGING_WORKFLOWS_ZH,
    postSendCheck: "Verify the WeChat input box is cleared after sending.",
    postSendCheckZh: "发送后检查微信输入框是否已清空。",
    source: "builtin",
    enabled: true
  },
  {
    id: "discord",
    name: "Discord",
    category: "messaging",
    appNames: ["Discord"],
    bundleIds: ["com.hnc.Discord"],
    shortcuts: MESSAGING_SHORTCUTS,
    workflows: MESSAGING_WORKFLOWS,
    workflowsZh: MESSAGING_WORKFLOWS_ZH,
    postSendCheck: "Verify the Discord message box is cleared after sending.",
    postSendCheckZh: "发送后检查 Discord 输入框是否已清空。",
    source: "builtin",
    enabled: true
  },
  {
    id: "chrome",
    name: "Google Chrome",
    category: "browser",
    appNames: ["Google Chrome", "Chrome", "谷歌浏览器"],
    bundleIds: ["com.google.Chrome", "com.google.Chrome.canary"],
    shortcuts: BROWSER_SHORTCUTS,
    workflows: BROWSER_WORKFLOWS,
    workflowsZh: BROWSER_WORKFLOWS_ZH,
    source: "builtin",
    enabled: true
  },
  {
    id: "arc",
    name: "Arc",
    category: "browser",
    appNames: ["Arc"],
    bundleIds: ["company.thebrowser.Browser"],
    shortcuts: BROWSER_SHORTCUTS,
    workflows: BROWSER_WORKFLOWS,
    workflowsZh: BROWSER_WORKFLOWS_ZH,
    source: "builtin",
    enabled: true
  },
  {
    id: "safari",
    name: "Safari",
    category: "browser",
    appNames: ["Safari", "Safari浏览器"],
    bundleIds: ["com.apple.Safari", "com.apple.SafariTechnologyPreview"],
    shortcuts: BROWSER_SHORTCUTS,
    workflows: BROWSER_WORKFLOWS,
    workflowsZh: BROWSER_WORKFLOWS_ZH,
    source: "builtin",
    enabled: true
  },
  {
    id: "edge",
    name: "Microsoft Edge",
    category: "browser",
    appNames: ["Microsoft Edge", "Edge"],
    bundleIds: ["com.microsoft.edgemac"],
    shortcuts: BROWSER_SHORTCUTS,
    workflows: BROWSER_WORKFLOWS,
    workflowsZh: BROWSER_WORKFLOWS_ZH,
    source: "builtin",
    enabled: true
  },
  {
    id: "vscode",
    name: "VS Code",
    category: "editor",
    appNames: ["Visual Studio Code", "VS Code", "Code"],
    bundleIds: ["com.microsoft.VSCode", "com.microsoft.VSCodeInsiders"],
    shortcuts: EDITOR_SHORTCUTS,
    workflows: [
      "Use Cmd+P to open files directly by filename and Cmd+Shift+P to trigger any editor action."
    ],
    workflowsZh: ["使用 Cmd+P 按文件名快速跳转，使用 Cmd+Shift+P 呼出命令面板执行任意操作。"],
    source: "builtin",
    enabled: true
  },
  {
    id: "cursor",
    name: "Cursor",
    category: "editor",
    appNames: ["Cursor"],
    bundleIds: ["com.todesktop.230313mzl4w4u92"],
    shortcuts: EDITOR_SHORTCUTS,
    workflows: [
      "Use Cmd+P to open files directly and Cmd+Shift+P for the command palette."
    ],
    workflowsZh: ["使用 Cmd+P 快速打开文件，使用 Cmd+Shift+P 打开命令面板。"],
    source: "builtin",
    enabled: true
  },
  {
    id: "xcode",
    name: "Xcode",
    category: "editor",
    appNames: ["Xcode"],
    bundleIds: ["com.apple.dt.Xcode"],
    shortcuts: [
      { keys: "Cmd+P", action: "Quick open / print action", actionZh: "快速打开文件或动作" },
      { keys: "Cmd+Shift+P", action: "Command / quick action palette", actionZh: "命令面板" },
      { keys: "Cmd+Shift+O", action: "Open Quickly by symbol or file", actionZh: "按符号或文件名快速打开" },
      { keys: "Cmd+B", action: "Build project", actionZh: "构建项目" }
    ],
    workflows: [
      "Prefer Cmd+Shift+O (Open Quickly) or Cmd+P / Cmd+Shift+P instead of expanding deep project trees."
    ],
    workflowsZh: ["优先使用 Cmd+Shift+O 或 Cmd+P / Cmd+Shift+P 跳转文件，避免在文件树中逐层展开。"],
    source: "builtin",
    enabled: true
  },
  {
    id: "terminal",
    name: "Terminal",
    category: "terminal",
    appNames: ["Terminal", "终端"],
    bundleIds: ["com.apple.Terminal"],
    shortcuts: TERMINAL_SHORTCUTS,
    workflows: [
      "Prefer typing shell commands directly rather than clicking terminal menus; follow confirmation policy for destructive commands."
    ],
    workflowsZh: ["优先在已聚焦终端内输入命令，危险命令须遵循确认策略。"],
    source: "builtin",
    enabled: true
  },
  {
    id: "iterm2",
    name: "iTerm2",
    category: "terminal",
    appNames: ["iTerm2", "iTerm"],
    bundleIds: ["com.googlecode.iterm2"],
    shortcuts: TERMINAL_SHORTCUTS,
    workflows: [
      "Use Cmd+Shift+P for iTerm2 profile/command palette and Cmd+T for a clean tab."
    ],
    workflowsZh: ["使用 Cmd+Shift+P 呼出命令/配置面板，使用 Cmd+T 新建标签页。"],
    source: "builtin",
    enabled: true
  },
  {
    id: "finder",
    name: "Finder",
    category: "finder",
    appNames: ["Finder", "访达"],
    bundleIds: ["com.apple.finder"],
    shortcuts: [
      { keys: "Cmd+Shift+G", action: "Go to Folder path prompt", actionZh: "前往指定文件夹路径" },
      { keys: "Cmd+N", action: "Open new Finder window", actionZh: "新建访达窗口" },
      { keys: "Cmd+T", action: "Open new Finder tab", actionZh: "新建访达标签页" },
      { keys: "Cmd+F", action: "Search files in Finder", actionZh: "在访达中搜索文件" }
    ],
    workflows: [
      "Use Cmd+Shift+G and enter an exact path instead of clicking through nested folders."
    ],
    workflowsZh: ["优先使用 Cmd+Shift+G 直接输入目标路径跳转，避免逐层双击文件夹。"],
    source: "builtin",
    enabled: true
  }
];

function clonePlaybook(pb: AppPlaybook): AppPlaybook {
  return {
    ...pb,
    appNames: [...pb.appNames],
    bundleIds: [...pb.bundleIds],
    shortcuts: pb.shortcuts.map((s) => ({ ...s })),
    workflows: [...pb.workflows],
    ...(pb.workflowsZh ? { workflowsZh: [...pb.workflowsZh] } : {})
  };
}

/**
 * Returns a fresh copy of all built-in macOS app playbooks.
 */
export function getBuiltinAppPlaybooks(): AppPlaybook[] {
  return BUILTIN_PLAYBOOKS.map(clonePlaybook);
}

function dedupeStrings(values: unknown): string[] {
  if (!Array.isArray(values)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const v of values) {
    if (typeof v !== "string") continue;
    const trimmed = v.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

function normalizeShortcuts(raw: unknown): PlaybookShortcut[] {
  if (!Array.isArray(raw)) return [];
  const out: PlaybookShortcut[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const keys = typeof rec.keys === "string" ? rec.keys.trim() : "";
    const action = typeof rec.action === "string" ? rec.action.trim() : "";
    if (!keys || !action) continue;
    const shortcut: PlaybookShortcut = { keys, action };
    if (typeof rec.actionZh === "string" && rec.actionZh.trim()) {
      shortcut.actionZh = rec.actionZh.trim();
    }
    if (typeof rec.requiresConfirm === "boolean") {
      shortcut.requiresConfirm = rec.requiresConfirm;
    }
    if (typeof rec.notes === "string" && rec.notes.trim()) {
      shortcut.notes = rec.notes.trim();
    }
    if (typeof rec.notesZh === "string" && rec.notesZh.trim()) {
      shortcut.notesZh = rec.notesZh.trim();
    }
    out.push(shortcut);
  }
  return out;
}

function sanitizePlaybookId(rawId: string | undefined, fallbackName: string): string {
  const base = (rawId?.trim() || fallbackName.trim())
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return base || `playbook-${Date.now()}`;
}

export function normalizeAppPlaybook(
  raw: Partial<AppPlaybook> | null | undefined,
  source: "builtin" | "custom" = "custom"
): AppPlaybook | null {
  if (!raw || typeof raw !== "object") return null;
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  if (!name) return null;
  const id = sanitizePlaybookId(typeof raw.id === "string" ? raw.id : undefined, name);
  const categoryValues: PlaybookCategory[] = [
    "messaging",
    "browser",
    "editor",
    "terminal",
    "finder",
    "custom"
  ];
  const category =
    typeof raw.category === "string" && categoryValues.includes(raw.category as PlaybookCategory)
      ? (raw.category as PlaybookCategory)
      : "custom";

  const appNames = dedupeStrings(raw.appNames);
  if (appNames.length === 0) {
    appNames.push(name);
  }

  return {
    id,
    name,
    category,
    appNames,
    bundleIds: dedupeStrings(raw.bundleIds),
    shortcuts: normalizeShortcuts(raw.shortcuts),
    workflows: dedupeStrings(raw.workflows),
    ...(Array.isArray(raw.workflowsZh) ? { workflowsZh: dedupeStrings(raw.workflowsZh) } : {}),
    ...(typeof raw.postSendCheck === "string" && raw.postSendCheck.trim()
      ? { postSendCheck: raw.postSendCheck.trim() }
      : {}),
    ...(typeof raw.postSendCheckZh === "string" && raw.postSendCheckZh.trim()
      ? { postSendCheckZh: raw.postSendCheckZh.trim() }
      : {}),
    source: raw.source === "builtin" || raw.source === "custom" ? raw.source : source,
    enabled: raw.enabled !== false,
    ...(typeof raw.updatedAt === "number" && Number.isFinite(raw.updatedAt)
      ? { updatedAt: raw.updatedAt }
      : {})
  };
}

/**
 * Resolves `playbooks.json` path with precedence:
 *   1. Explicit `playbooksPath`
 *   2. `OPENDIVE_PLAYBOOKS_PATH`
 *   3. `OPENDIVE_DATA_DIR/playbooks.json`
 *   4. Same directory as `persistPath` (`state.json` / `.opendive-state.json`)
 *   5. `null` when `persistPath === null`
 *   6. OS default OpenDive app data directory
 */
export function resolvePlaybooksPath(options?: PlaybooksPathOptions): string | null {
  const env = options?.env ?? process.env;
  if (options?.playbooksPath !== undefined) {
    return options.playbooksPath ? path.resolve(options.playbooksPath) : null;
  }
  const envExplicit = env.OPENDIVE_PLAYBOOKS_PATH?.trim();
  if (envExplicit) {
    return path.resolve(envExplicit);
  }
  const envDataDir = env.OPENDIVE_DATA_DIR?.trim();
  if (envDataDir) {
    return path.join(path.resolve(envDataDir), "playbooks.json");
  }
  if (options?.persistPath) {
    return path.join(path.dirname(path.resolve(options.persistPath)), "playbooks.json");
  }
  if (options?.persistPath === null) {
    return null;
  }
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library/Application Support/OpenDive/playbooks.json");
  }
  return path.join(os.homedir(), ".opendive", "playbooks.json");
}

function enforceSecureFileMode(filePath: string): void {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    if (fs.existsSync(filePath)) {
      fs.chmodSync(filePath, 0o600);
    }
  } catch {
    // Non-fatal filesystem permission enforcement error
  }
}

/**
 * Loads user custom playbooks from `playbooks.json`.
 */
export function loadCustomPlaybooks(options?: PlaybooksPathOptions): AppPlaybook[] {
  const filePath = resolvePlaybooksPath(options);
  if (!filePath || !fs.existsSync(filePath)) {
    return [];
  }
  try {
    enforceSecureFileMode(filePath);
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
    const rawList = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === "object" && Array.isArray((parsed as { playbooks?: unknown[] }).playbooks)
        ? (parsed as { playbooks: unknown[] }).playbooks
        : [];
    const seen = new Set<string>();
    const out: AppPlaybook[] = [];
    for (const item of rawList) {
      const normalized = normalizeAppPlaybook(item as Partial<AppPlaybook>, "custom");
      if (!normalized) continue;
      if (seen.has(normalized.id)) continue;
      seen.add(normalized.id);
      out.push(normalized);
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * Saves custom playbooks to `playbooks.json` with 0600 permissions.
 */
export function saveCustomPlaybooks(
  playbooks: AppPlaybook[],
  options?: PlaybooksPathOptions
): { playbooks: AppPlaybook[]; path: string | null } {
  const normalizedList: AppPlaybook[] = [];
  const seen = new Set<string>();
  for (const item of playbooks) {
    const normalized = normalizeAppPlaybook(item, "custom");
    if (!normalized) continue;
    if (seen.has(normalized.id)) continue;
    seen.add(normalized.id);
    normalizedList.push({ ...normalized, source: "custom" });
  }

  const filePath = resolvePlaybooksPath(options);
  if (!filePath) {
    return { playbooks: normalizedList, path: null };
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    filePath,
    JSON.stringify({ version: 1, playbooks: normalizedList }, null, 2) + "\n",
    { encoding: "utf8", mode: 0o600 }
  );
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // Non-fatal permission enforcement error
  }
  return { playbooks: normalizedList, path: filePath };
}

/**
 * Lists effective playbooks by merging built-ins with custom overrides.
 * Custom playbooks override built-ins with the same ID.
 */
export function listPlaybooks(
  options?: PlaybooksPathOptions & { includeDisabled?: boolean; customPlaybooks?: AppPlaybook[] }
): AppPlaybook[] {
  const builtins = getBuiltinAppPlaybooks();
  const custom = options?.customPlaybooks ?? loadCustomPlaybooks(options);
  const customMap = new Map<string, AppPlaybook>();
  for (const pb of custom) {
    customMap.set(pb.id.toLowerCase(), clonePlaybook({ ...pb, source: "custom" }));
  }

  const merged: AppPlaybook[] = [];
  const usedCustomIds = new Set<string>();
  for (const b of builtins) {
    const key = b.id.toLowerCase();
    const override = customMap.get(key);
    if (override) {
      usedCustomIds.add(key);
      merged.push(override);
    } else {
      merged.push(b);
    }
  }
  for (const [key, pb] of customMap.entries()) {
    if (!usedCustomIds.has(key)) {
      merged.push(pb);
    }
  }

  if (options?.includeDisabled) {
    return merged;
  }
  return merged.filter((pb) => pb.enabled !== false);
}

/**
 * Creates or updates a custom playbook override in `playbooks.json`.
 */
export function upsertCustomPlaybook(
  input: UpsertPlaybookInput,
  options?: PlaybooksPathOptions
): { playbook: AppPlaybook; playbooks: AppPlaybook[]; path: string | null } {
  const now = Date.now();
  const normalized = normalizeAppPlaybook(
    {
      ...input,
      source: "custom",
      updatedAt: now
    },
    "custom"
  );
  if (!normalized) {
    throw new Error("Playbook name is required");
  }

  const existing = loadCustomPlaybooks(options);
  const idx = existing.findIndex((p) => p.id.toLowerCase() === normalized.id.toLowerCase());
  const next = [...existing];
  if (idx >= 0) {
    next[idx] = normalized;
  } else {
    next.push(normalized);
  }
  const saved = saveCustomPlaybooks(next, options);
  return {
    playbook: normalized,
    playbooks: saved.playbooks,
    path: saved.path
  };
}

/**
 * Deletes a custom playbook override by ID from `playbooks.json`.
 */
export function deleteCustomPlaybook(
  id: string,
  options?: PlaybooksPathOptions
): { deleted: boolean; playbooks: AppPlaybook[]; path: string | null } {
  const needle = id.trim().toLowerCase();
  if (!needle) {
    return {
      deleted: false,
      playbooks: loadCustomPlaybooks(options),
      path: resolvePlaybooksPath(options)
    };
  }
  const existing = loadCustomPlaybooks(options);
  const filtered = existing.filter((p) => p.id.toLowerCase() !== needle);
  if (filtered.length === existing.length) {
    return {
      deleted: false,
      playbooks: existing,
      path: resolvePlaybooksPath(options)
    };
  }
  const saved = saveCustomPlaybooks(filtered, options);
  return {
    deleted: true,
    playbooks: saved.playbooks,
    path: saved.path
  };
}

function scorePlaybookMatch(
  pb: AppPlaybook,
  appNameLower: string,
  bundleIdLower: string
): number {
  let score = 0;

  if (bundleIdLower) {
    for (const bid of pb.bundleIds) {
      const candidate = bid.trim().toLowerCase();
      if (!candidate) continue;
      if (bundleIdLower === candidate) {
        score = Math.max(score, 100);
      } else if (bundleIdLower.startsWith(candidate + ".") || bundleIdLower.includes(candidate)) {
        score = Math.max(score, 85);
      }
    }
  }

  if (appNameLower) {
    for (const alias of pb.appNames) {
      const candidate = alias.trim().toLowerCase();
      if (!candidate) continue;
      if (appNameLower === candidate) {
        score = Math.max(score, 80);
      } else if (
        candidate.length >= 3 &&
        (appNameLower.includes(candidate) || candidate.includes(appNameLower))
      ) {
        score = Math.max(score, 60);
      }
    }
  }

  if (score > 0 && pb.source === "custom") {
    score += 5;
  }
  return score;
}

/**
 * Matches the best enabled AppPlaybook for the given `appName` and/or `bundleId`.
 * Custom overrides take precedence over built-in defaults on equal matches.
 */
export function matchAppPlaybook(
  appName?: string | null,
  bundleId?: string | null,
  options?: PlaybooksMatchOptions
): AppPlaybook | null {
  const appNameLower = typeof appName === "string" ? appName.trim().toLowerCase() : "";
  const bundleIdLower = typeof bundleId === "string" ? bundleId.trim().toLowerCase() : "";
  if (!appNameLower && !bundleIdLower) return null;

  const playbooks = options?.playbooks
    ? options.playbooks.filter((p) => p.enabled !== false)
    : listPlaybooks(options);

  let best: AppPlaybook | null = null;
  let bestScore = 0;
  for (const pb of playbooks) {
    if (pb.enabled === false) continue;
    const score = scorePlaybookMatch(pb, appNameLower, bundleIdLower);
    if (score > bestScore) {
      bestScore = score;
      best = pb;
    }
  }
  return best ? clonePlaybook(best) : null;
}

/**
 * Formats an AppPlaybook into concise, bilingual prompt guidance for planner context injection.
 */
export function formatPlaybookForPrompt(
  playbook: AppPlaybook | null | undefined,
  lang: OpenDiveLanguage = "zh-CN"
): string {
  if (!playbook) return "";
  const isZh = lang === "zh-CN";
  const lines: string[] = [];

  lines.push(
    isZh
      ? `[App 快捷键范式: ${playbook.name} (${playbook.category})]`
      : `[App Playbook: ${playbook.name} (${playbook.category})]`
  );

  for (const sc of playbook.shortcuts) {
    const desc = isZh && sc.actionZh ? sc.actionZh : sc.action;
    const confirmTag = sc.requiresConfirm
      ? isZh
        ? " [需确认]"
        : " [CONFIRM]"
      : "";
    const extra = isZh && sc.notesZh ? ` (${sc.notesZh})` : sc.notes ? ` (${sc.notes})` : "";
    lines.push(`- ${sc.keys}: ${desc}${confirmTag}${extra}`);
  }

  const wfList = isZh && playbook.workflowsZh?.length ? playbook.workflowsZh : playbook.workflows;
  for (const wf of wfList) {
    lines.push(`- ${wf}`);
  }

  const check = isZh && playbook.postSendCheckZh ? playbook.postSendCheckZh : playbook.postSendCheck;
  if (check) {
    lines.push(isZh ? `- 发送校验: ${check}` : `- Post-send check: ${check}`);
  }

  return lines.join("\n");
}
