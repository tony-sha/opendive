// OpenDive Skill Packs (.opendive-pack.json v1)
// Portable, sanitized sharing engine for App Playbooks, Parameterized Macros, and Workflows.
// Enforces 512KB max payload size, strict http/https URL whitelist, dangerous shell/secret/PII
// interception, and never auto-imports external executable mcpClients.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { validateHttpUrl } from "../adapters/browser-bridge.js";
import {
  loadCustomPlaybooks,
  normalizeAppPlaybook,
  saveCustomPlaybooks,
  type AppPlaybook,
  type PlaybooksPathOptions
} from "./app-playbooks.js";
import { parseOpenDiveLine } from "./dsl.js";
import type { MacroParamDefinition } from "./macro-recorder.js";
import {
  normalizeMacroHotkey,
  normalizeMacroTrigger,
  normalizeMacroTriggers,
  normalizeSlashAlias,
  sanitizeMacroCommands,
  validateAndNormalizeMacroSchedule,
  type MacroScheduleConfig,
  type MacroWorkflow
} from "./macros.js";
import type { OpenDiveMemoryStore } from "./store.js";
import type { MacroParamEntry, OpenDiveMacro } from "./types.js";

export const SKILL_PACK_SCHEMA_VERSION = 1 as const;
export const MAX_SKILL_PACK_BYTES = 512 * 1024; // 512 KB

export interface SkillPackMacro {
  id: string;
  name: string;
  nameZh?: string;
  description?: string;
  descriptionZh?: string;
  triggers: string[];
  commands: string[];
  templateCommands?: string[];
  params?: MacroParamDefinition[];
  slashAlias?: string;
  hotkey?: string;
  schedule?: MacroScheduleConfig;
}

export interface SkillPackWorkflow {
  id: string;
  name: string;
  nameZh?: string;
  description?: string;
  descriptionZh?: string;
  triggers: string[];
  commands: string[];
  templateCommands?: string[];
  params?: MacroParamDefinition[];
  slashAlias?: string;
  hotkey?: string;
  schedule?: MacroScheduleConfig;
  steps?: string[];
  stepsZh?: string[];
  engineSteps?: Array<Record<string, unknown>>;
  defaultVars?: Record<string, string>;
}

export interface OpenDiveSkillPack {
  schemaVersion: 1;
  id: string;
  name: string;
  nameZh?: string;
  description: string;
  descriptionZh?: string;
  author: string;
  version: string;
  tags: string[];
  playbooks: AppPlaybook[];
  macros: SkillPackMacro[];
  workflows: SkillPackWorkflow[];
}

export interface SkillPackValidationResult {
  ok: boolean;
  pack?: OpenDiveSkillPack;
  errors: string[];
  warnings: string[];
  ignoredSecurityFields: string[];
  byteSize: number;
}

export interface SkillPackConflict {
  kind: "playbook" | "macro" | "workflow";
  id: string;
  name: string;
  reason: string;
}

export interface SkillPackSectionCounts {
  added: number;
  updated: number;
  skipped: number;
  total: number;
}

export interface SkillPackImportSummary {
  packId: string;
  packName: string;
  packVersion: string;
  dryRun: boolean;
  playbooks: SkillPackSectionCounts;
  macros: SkillPackSectionCounts;
  workflows: SkillPackSectionCounts;
  totalAdded: number;
  totalUpdated: number;
  totalSkipped: number;
  conflicts: SkillPackConflict[];
}

export interface SkillPackImportResult {
  ok: boolean;
  dryRun: boolean;
  pack?: OpenDiveSkillPack;
  summary?: SkillPackImportSummary;
  errors: string[];
  warnings: string[];
}

export interface SkillPacksPathOptions extends PlaybooksPathOptions {
  workflowsPath?: string | null;
}

export interface EngineWorkflowRecord {
  id: string;
  name: string;
  description?: string;
  defaultVars?: Record<string, string>;
  steps: Array<Record<string, unknown>>;
  createdAt?: number;
  updatedAt?: number;
}

export interface ExportSkillPackOptions extends SkillPacksPathOptions {
  store: OpenDiveMemoryStore;
  id?: string;
  name?: string;
  description?: string;
  author?: string;
  version?: string;
  tags?: string[];
  includeBuiltinPlaybooks?: boolean;
  macros?: MacroWorkflow[];
  engineWorkflows?: EngineWorkflowRecord[];
}

export interface SkillPackExportResult {
  pack: OpenDiveSkillPack;
  json: string;
  warnings: string[];
  stats: {
    playbooks: number;
    macros: number;
    workflows: number;
  };
}

export interface ImportSkillPackOptions extends SkillPacksPathOptions {
  store: OpenDiveMemoryStore;
  dryRun?: boolean;
  overwrite?: boolean;
  existingEngineWorkflows?: EngineWorkflowRecord[];
  onEngineWorkflow?: (wf: EngineWorkflowRecord) => void;
  onMacroSaved?: (
    macro: OpenDiveMacro,
    meta: { slashAlias?: string; hotkey?: string; schedule?: MacroScheduleConfig }
  ) => void;
}

const FORBIDDEN_TOP_LEVEL_KEYS = new Set([
  "mcpclients",
  "mcpservers",
  "providerkeys",
  "customapikey",
  "apikey",
  "apikeys",
  "secrets",
  "credentials",
  "tokens",
  "passwords",
  "personalinfo",
  "history",
  "clipboardhistory",
  "vfsnotes"
]);

const FORBIDDEN_SECRET_OBJECT_KEYS = new Set([
  "apikey",
  "api_key",
  "customapikey",
  "providerkeys",
  "secret",
  "secretkey",
  "secret_key",
  "privatekey",
  "private_key",
  "accesstoken",
  "access_token",
  "refreshtoken",
  "refresh_token",
  "authtoken",
  "auth_token",
  "bearertoken",
  "password",
  "passwd",
  "passphrase",
  "credentials",
  "cookies",
  "cookie",
  "ssn",
  "email",
  "useremail",
  "phone",
  "phonenumber",
  "homepath",
  "homedir",
  "personalinfo",
  "mcpclients",
  "mcpservers"
]);

const DANGEROUS_SHELL_RULES: ReadonlyArray<{ regex: RegExp; reason: string }> = [
  { regex: /\brm\s+-[a-zA-Z]*[rf][a-zA-Z]*\b/i, reason: "Destructive rm command" },
  { regex: /\bsudo\s+/i, reason: "Privileged sudo command" },
  { regex: /\b(?:mkfs(?:\.[a-z0-9]+)?|dd\s+if=|diskutil\s+erase(?:disk|volume)?|fdisk)\b/i, reason: "Disk destruction command" },
  { regex: /(?:curl|wget)\b[^|\n]*\|\s*(?:sh|bash|zsh|python\d*|node|perl|ruby)\b/i, reason: "Remote script pipe execution" },
  { regex: /\|\s*(?:sh|bash|zsh)\b/i, reason: "Shell pipe execution" },
  { regex: /\b(?:sh|bash|zsh)\s+-c\b/i, reason: "Inline shell execution (-c)" },
  { regex: /\bosascript\s+-e\b|\blaunchctl\b|\bcsrutil\b/i, reason: "System automation or persistence command" },
  { regex: /\b(?:shutdown|reboot|halt)\b/i, reason: "System power command" },
  { regex: /\bchmod\s+(?:-R\s+)?(?:777|a\+rwx)\b|\bchown\s+-R\b/i, reason: "Unsafe permission/ownership mutation" },
  { regex: /:\(\)\s*\{\s*:\|:&\s*\}\s*;:/, reason: "Fork bomb payload" },
  { regex: /\b(?:nc|ncat|netcat)\s+[^|\n]*-[ec]\b|\/dev\/tcp\//i, reason: "Reverse shell network command" },
  { regex: /\b(?:drop\s+table|drop\s+database|truncate\s+table)\b/i, reason: "Destructive SQL command" },
  { regex: /\$\([^)]*(?:curl|wget|rm|sudo|bash|sh)[^)]*\)/i, reason: "Command substitution injection" },
  { regex: /`[^`]*(?:curl|wget|rm|sudo|bash|sh)[^`]*`/i, reason: "Backtick shell injection" }
];

const SECRET_VALUE_RULES: ReadonlyArray<{ regex: RegExp; reason: string }> = [
  { regex: /\bsk-(?:proj-|ant-)?[a-zA-Z0-9_-]{16,}\b/, reason: "Suspected API key (sk-*)" },
  { regex: /\bgh[pousr]_[a-zA-Z0-9]{20,}\b/, reason: "Suspected GitHub token" },
  { regex: /\bgithub_pat_[a-zA-Z0-9_]{20,}\b/, reason: "Suspected GitHub fine-grained PAT" },
  { regex: /\bAKIA[0-9A-Z]{16}\b/, reason: "Suspected AWS access key" },
  { regex: /\bAIza[0-9A-Za-z_-]{30,}\b/, reason: "Suspected Google API key" },
  { regex: /\bxox[baprs]-[0-9a-zA-Z-]{10,}\b/, reason: "Suspected Slack token" },
  { regex: /-----BEGIN (?:RSA |EC |OPENSSH |PGP |DSA )?PRIVATE KEY-----/, reason: "Private key material" },
  { regex: /\bBearer\s+[A-Za-z0-9._-]{20,}\b/i, reason: "Bearer authentication token" },
  { regex: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/, reason: "JWT token" },
  {
    regex:
      /\b(?:OPENAI_API_KEY|ANTHROPIC_API_KEY|GEMINI_API_KEY|DEEPSEEK_API_KEY|API_KEY|SECRET_KEY|ACCESS_TOKEN|AUTH_TOKEN|PRIVATE_KEY|PASSWORD)\s*[:=]\s*["']?[A-Za-z0-9_./+=-]{8,}/i,
    reason: "Hardcoded credential assignment"
  }
];

const PII_VALUE_RULES: ReadonlyArray<{ regex: RegExp; reason: string }> = [
  {
    regex: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/,
    reason: "Email address (PII)"
  },
  {
    regex: /(?:^|[\s"'`])(?:\/Users|\/home)\/[A-Za-z0-9._-]+(?:\/|$)/,
    reason: "Local user home path (PII)"
  },
  {
    regex: /[A-Za-z]:\\Users\\[A-Za-z0-9._-]+\\/,
    reason: "Windows user profile path (PII)"
  }
];

const DANGEROUS_URI_SCHEME_REGEX = /\b(javascript|vbscript|data|file|smb|afp|ftp|ftps|ssh|telnet|ldap|applescript):/i;
const GENERIC_URI_SCHEME_REGEX = /\b([a-zA-Z][a-zA-Z0-9+.-]{1,20}):\/\//g;

const inMemoryWorkflowsMap = new WeakMap<OpenDiveMemoryStore, SkillPackWorkflow[]>();

function sanitizeSlug(rawId: string | undefined, fallbackName: string): string {
  const base = (rawId?.trim() || fallbackName.trim())
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  return base || `pack-${Date.now()}`;
}

function dedupeStrings(values: unknown, maxItems = 50): string[] {
  if (!Array.isArray(values)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of values) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
    if (out.length >= maxItems) break;
  }
  return out;
}

function replaceParamPlaceholders(line: string, placeholderReplacement = "placeholder"): string {
  return line.replace(/{{\s*[a-zA-Z_][a-zA-Z0-9_]*\s*}}/g, placeholderReplacement);
}

function scanStringForSecurityIssues(
  text: string,
  location: string,
  options?: { allowEmails?: boolean }
): string[] {
  const errors: string[] = [];
  if (!text) return errors;

  for (const rule of DANGEROUS_SHELL_RULES) {
    if (rule.regex.test(text)) {
      errors.push(`${location}: blocked dangerous shell command (${rule.reason})`);
    }
  }

  for (const rule of SECRET_VALUE_RULES) {
    if (rule.regex.test(text)) {
      errors.push(`${location}: blocked suspected secret/token (${rule.reason})`);
    }
  }

  for (const rule of PII_VALUE_RULES) {
    if (options?.allowEmails && rule.reason.includes("Email")) continue;
    if (rule.regex.test(text)) {
      errors.push(`${location}: blocked personal privacy data (${rule.reason})`);
    }
  }

  if (DANGEROUS_URI_SCHEME_REGEX.test(text)) {
    errors.push(`${location}: blocked disallowed URL scheme (only http:// and https:// are permitted)`);
  }

  GENERIC_URI_SCHEME_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = GENERIC_URI_SCHEME_REGEX.exec(text)) !== null) {
    const scheme = match[1].toLowerCase();
    if (scheme !== "http" && scheme !== "https") {
      errors.push(
        `${location}: blocked disallowed URL protocol "${scheme}://" (only http:// and https:// are permitted)`
      );
    }
  }

  return errors;
}

function scanObjectForForbiddenKeys(
  node: unknown,
  location: string,
  errors: string[],
  warnings: string[],
  ignoredSecurityFields: string[],
  depth = 0
): void {
  if (depth > 16 || node === null || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) {
      scanObjectForForbiddenKeys(node[i], `${location}[${i}]`, errors, warnings, ignoredSecurityFields, depth + 1);
    }
    return;
  }

  const obj = node as Record<string, unknown>;
  for (const [key, val] of Object.entries(obj)) {
    const keyLower = key.toLowerCase();
    if (depth === 0 && (keyLower === "mcpclients" || keyLower === "mcpservers")) {
      ignoredSecurityFields.push(key);
      warnings.push(
        `Ignored "${key}": external executable MCP servers are never auto-imported from skill packs for security.`
      );
      continue;
    }

    if (FORBIDDEN_SECRET_OBJECT_KEYS.has(keyLower)) {
      const hasContent =
        val !== undefined &&
        val !== null &&
        !(typeof val === "string" && val.trim() === "") &&
        !(Array.isArray(val) && val.length === 0) &&
        !(typeof val === "object" && !Array.isArray(val) && Object.keys(val).length === 0);
      if (hasContent) {
        errors.push(`${location}.${key}: forbidden sensitive/privacy field is not allowed in skill packs`);
      }
      continue;
    }

    if (keyLower === "env" && val && typeof val === "object") {
      errors.push(`${location}.env: environment variable maps are not allowed in skill packs`);
      continue;
    }

    if (typeof val === "string") {
      errors.push(...scanStringForSecurityIssues(val, `${location}.${key}`));
    } else if (val && typeof val === "object") {
      scanObjectForForbiddenKeys(val, `${location}.${key}`, errors, warnings, ignoredSecurityFields, depth + 1);
    }
  }
}

function validateCommandLine(
  rawLine: string,
  location: string,
  isTemplate: boolean
): { ok: true; line: string } | { ok: false; errors: string[] } {
  const trimmed = rawLine.trim();
  if (!trimmed) {
    return { ok: false, errors: [`${location}: empty command line`] };
  }
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(trimmed)) {
    return { ok: false, errors: [`${location}: contains invalid control characters`] };
  }

  const errors = scanStringForSecurityIssues(trimmed, location);

  const substituted = isTemplate ? replaceParamPlaceholders(trimmed, "https://example.com") : trimmed;
  const parseInput = isTemplate && !/^open[_-]url\s+/i.test(trimmed) && !/^open\s+/i.test(trimmed)
    ? replaceParamPlaceholders(trimmed, "sample")
    : substituted;

  const parsed = parseOpenDiveLine(parseInput);
  if (parsed.ignored || parsed.error || !parsed.command) {
    errors.push(`${location}: invalid OpenDive DSL command (${parsed.error ?? "unrecognized syntax"})`);
    return { ok: false, errors };
  }

  const cmd = parsed.command;
  if (cmd.kind === "mcp") {
    errors.push(`${location}: blocked "mcp" command; skill packs cannot invoke external MCP tools`);
  }

  if (cmd.kind === "open_url") {
    const rawTarget = trimmed.replace(/^open[_-]?url\s+/i, "").replace(/^open\s+/i, "").trim();
    const unquoted = rawTarget.replace(/^["'](.+)["']$/, "$1").trim();
    const isPurePlaceholder = /^{{\s*[a-zA-Z_][a-zA-Z0-9_]*\s*}}$/.test(unquoted);
    if (!isPurePlaceholder) {
      const candidateUrl = isTemplate ? replaceParamPlaceholders(unquoted, "sample") : unquoted;
      const urlCheck = validateHttpUrl(candidateUrl);
      if (!urlCheck.ok) {
        errors.push(`${location}: ${urlCheck.error}`);
      }
    }
  }

  if (cmd.kind === "open_app") {
    // Catch disguised URLs like `open javascript:alert(1)` or `open file:///etc/passwd`
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(cmd.app)) {
      errors.push(`${location}: blocked non-http URL/scheme in open command (${cmd.app})`);
    }
  }

  if (cmd.kind === "continue" || cmd.kind === "done" || cmd.kind === "wait") {
    errors.push(`${location}: loop control command "${cmd.kind}" is not allowed inside reusable macro/workflow commands`);
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }
  return { ok: true, line: trimmed };
}

function normalizeSkillPackParams(
  rawParams: unknown,
  location: string,
  errors: string[]
): MacroParamDefinition[] | undefined {
  if (rawParams === undefined) return undefined;

  const entries: MacroParamDefinition[] = [];
  if (Array.isArray(rawParams)) {
    for (let i = 0; i < rawParams.length; i++) {
      const item = rawParams[i];
      if (typeof item === "string") {
        const name = item.trim();
        if (!name) continue;
        entries.push({ name, label: name, defaultValue: "", kind: "text" });
        continue;
      }
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      const name = typeof rec.name === "string" ? rec.name.trim() : typeof rec.key === "string" ? rec.key.trim() : "";
      if (!name) continue;
      if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name)) {
        errors.push(`${location}.params[${i}]: invalid parameter identifier "${name}"`);
        continue;
      }
      const label = typeof rec.label === "string" && rec.label.trim() ? rec.label.trim() : name;
      const defaultValue = String(rec.defaultValue ?? rec.default ?? "");
      const kind =
        rec.kind === "url" || rec.kind === "query" || rec.kind === "text" ? rec.kind : "text";
      if (kind === "url" && defaultValue.trim()) {
        const check = validateHttpUrl(defaultValue.trim());
        if (!check.ok) {
          errors.push(`${location}.params[${i}].defaultValue: ${check.error}`);
        }
      }
      entries.push({ name, label, defaultValue, kind });
    }
  } else if (rawParams && typeof rawParams === "object") {
    for (const [key, val] of Object.entries(rawParams as Record<string, unknown>)) {
      const name = key.trim();
      if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name)) {
        errors.push(`${location}.params.${key}: invalid parameter identifier`);
        continue;
      }
      if (typeof val === "string") {
        entries.push({ name, label: name, defaultValue: val, kind: "text" });
      } else if (val && typeof val === "object") {
        const rec = val as Record<string, unknown>;
        const label = typeof rec.label === "string" && rec.label.trim() ? rec.label.trim() : name;
        const defaultValue = String(rec.defaultValue ?? rec.default ?? "");
        const kind =
          rec.kind === "url" || rec.kind === "query" || rec.kind === "text" ? rec.kind : "text";
        if (kind === "url" && defaultValue.trim()) {
          const check = validateHttpUrl(defaultValue.trim());
          if (!check.ok) {
            errors.push(`${location}.params.${key}.defaultValue: ${check.error}`);
          }
        }
        entries.push({ name, label, defaultValue, kind });
      }
    }
  }

  return entries.length > 0 ? entries : undefined;
}

const ALLOWED_ENGINE_STEP_KINDS = new Set([
  "browser_cdp",
  "ask_screen",
  "mcp_tool",
  "macro",
  "dsl_batch",
  "desktop_prompt",
  "confirm_gate",
  "notify"
]);

function scrubDeepRecord(
  value: unknown,
  location: string,
  errors: string[],
  dropUnsafe = false
): { value: unknown; blocked: boolean } {
  if (typeof value === "string") {
    const scrubbed = scrubLocalPathsAndSecrets(value);
    if (scrubbed.hadSensitive) {
      if (dropUnsafe) return { value: "", blocked: true };
      errors.push(`${location}: contains forbidden sensitive or unsafe content`);
    }
    const secErrors = scanStringForSecurityIssues(scrubbed.text, location);
    if (secErrors.length > 0) {
      if (dropUnsafe) return { value: "", blocked: true };
      errors.push(...secErrors);
    }
    return { value: scrubbed.text, blocked: false };
  }
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (let i = 0; i < value.length; i++) {
      const res = scrubDeepRecord(value[i], `${location}[${i}]`, errors, dropUnsafe);
      if (res.blocked) return { value: [], blocked: true };
      out.push(res.value);
    }
    return { value: out, blocked: false };
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const lower = k.toLowerCase();
      if (FORBIDDEN_SECRET_OBJECT_KEYS.has(lower) || lower === "env") {
        if (dropUnsafe) return { value: {}, blocked: true };
        errors.push(`${location}.${k}: forbidden sensitive field`);
        continue;
      }
      const res = scrubDeepRecord(v, `${location}.${k}`, errors, dropUnsafe);
      if (res.blocked) return { value: {}, blocked: true };
      out[k] = res.value;
    }
    return { value: out, blocked: false };
  }
  return { value, blocked: false };
}

function validateAndNormalizeEngineSteps(
  rawSteps: unknown,
  location: string,
  errors: string[]
): Array<Record<string, unknown>> | undefined {
  if (!Array.isArray(rawSteps)) return undefined;
  if (rawSteps.length === 0) {
    errors.push(`${location}: engineSteps must not be empty`);
    return undefined;
  }
  if (rawSteps.length > 30) {
    errors.push(`${location}: exceeds maximum 30 workflow steps`);
    return undefined;
  }
  const normalized: Array<Record<string, unknown>> = [];
  for (let i = 0; i < rawSteps.length; i++) {
    const item = rawSteps[i];
    const stepLoc = `${location}[${i}]`;
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      errors.push(`${stepLoc}: step must be an object`);
      continue;
    }
    const rec = item as Record<string, unknown>;
    const kind = typeof rec.kind === "string" ? rec.kind.trim() : "";
    if (!ALLOWED_ENGINE_STEP_KINDS.has(kind)) {
      errors.push(`${stepLoc}.kind: unsupported workflow step kind '${kind}'`);
      continue;
    }
    const id = typeof rec.id === "string" && rec.id.trim() ? rec.id.trim() : `step_${i + 1}`;
    if (kind === "browser_cdp" && typeof rec.url === "string" && rec.url.trim()) {
      const trimmedUrl = rec.url.trim();
      const isPurePlaceholder = /^{{\s*[a-zA-Z_][a-zA-Z0-9_.-]*\s*}}$/.test(trimmedUrl);
      if (!isPurePlaceholder) {
        const urlCheck = validateHttpUrl(replaceParamPlaceholders(trimmedUrl, "sample"));
        if (!urlCheck.ok) {
          errors.push(`${stepLoc}.url: ${urlCheck.error}`);
        }
      }
    }
    if (kind === "dsl_batch") {
      const cmds = Array.isArray(rec.commands) ? rec.commands.map(String) : [];
      if (cmds.length === 0) {
        errors.push(`${stepLoc}.commands: dsl_batch requires at least one DSL command`);
      } else {
        for (let c = 0; c < cmds.length; c++) {
          const check = validateCommandLine(cmds[c], `${stepLoc}.commands[${c}]`, true);
          if (!check.ok) {
            errors.push(...check.errors);
          }
        }
      }
    }
    const cleanStepRes = scrubDeepRecord({ ...rec, id, kind }, stepLoc, errors, false);
    normalized.push(cleanStepRes.value as Record<string, unknown>);
  }
  return normalized.length > 0 ? normalized : undefined;
}

function validateAndNormalizeMacroOrWorkflow(
  rawItem: unknown,
  kind: "macro" | "workflow",
  index: number,
  errors: string[]
): SkillPackMacro | SkillPackWorkflow | null {
  const loc = `${kind}s[${index}]`;
  if (!rawItem || typeof rawItem !== "object" || Array.isArray(rawItem)) {
    errors.push(`${loc}: must be an object`);
    return null;
  }

  const rec = rawItem as Record<string, unknown>;
  const name = typeof rec.name === "string" ? rec.name.trim() : "";
  if (!name) {
    errors.push(`${loc}.name: is required`);
    return null;
  }
  const id = sanitizeSlug(typeof rec.id === "string" ? rec.id : undefined, name);
  const hasEngineSteps =
    kind === "workflow" && Array.isArray(rec.engineSteps) && rec.engineSteps.length > 0;
  const rawCommands = Array.isArray(rec.commands) ? rec.commands.map(String) : [];
  if (rawCommands.length === 0 && !hasEngineSteps) {
    errors.push(`${loc}.commands: must contain at least one OpenDive DSL command`);
    return null;
  }

  const validCommands: string[] = [];
  for (let i = 0; i < rawCommands.length; i++) {
    const res = validateCommandLine(rawCommands[i], `${loc}.commands[${i}]`, false);
    if (res.ok) validCommands.push(res.line);
    else errors.push(...res.errors);
  }

  let validTemplateCommands: string[] | undefined;
  if (Array.isArray(rec.templateCommands) && rec.templateCommands.length > 0) {
    validTemplateCommands = [];
    for (let i = 0; i < rec.templateCommands.length; i++) {
      const res = validateCommandLine(String(rec.templateCommands[i]), `${loc}.templateCommands[${i}]`, true);
      if (res.ok) validTemplateCommands.push(res.line);
      else errors.push(...res.errors);
    }
  }

  const params = normalizeSkillPackParams(rec.params, loc, errors);

  let schedule: MacroScheduleConfig | undefined;
  if (rec.schedule !== undefined && rec.schedule !== null) {
    const check = validateAndNormalizeMacroSchedule(rec.schedule);
    if (!check.ok) {
      errors.push(`${loc}.schedule: ${check.error}`);
    } else {
      schedule = check.schedule;
    }
  }

  const triggers = normalizeMacroTriggers(
    Array.isArray(rec.triggers) && rec.triggers.length > 0 ? rec.triggers.map(String) : [name]
  );
  const slashAlias = normalizeSlashAlias(typeof rec.slashAlias === "string" ? rec.slashAlias : undefined);
  const hotkey = normalizeMacroHotkey(typeof rec.hotkey === "string" ? rec.hotkey : undefined);
  const description = typeof rec.description === "string" && rec.description.trim() ? rec.description.trim() : undefined;
  const descriptionZh =
    typeof rec.descriptionZh === "string" && rec.descriptionZh.trim() ? rec.descriptionZh.trim() : undefined;
  const nameZh = typeof rec.nameZh === "string" && rec.nameZh.trim() ? rec.nameZh.trim() : undefined;

  const base: SkillPackMacro = {
    id,
    name,
    ...(nameZh ? { nameZh } : {}),
    ...(description ? { description } : {}),
    ...(descriptionZh ? { descriptionZh } : {}),
    triggers: triggers.length > 0 ? triggers : [name],
    commands: validCommands,
    ...(validTemplateCommands && validTemplateCommands.length > 0
      ? { templateCommands: validTemplateCommands }
      : {}),
    ...(params ? { params } : {}),
    ...(slashAlias ? { slashAlias } : {}),
    ...(hotkey ? { hotkey } : {}),
    ...(schedule ? { schedule } : {})
  };

  if (kind === "workflow") {
    const steps = Array.isArray(rec.steps) ? dedupeStrings(rec.steps, 30) : undefined;
    const stepsZh = Array.isArray(rec.stepsZh) ? dedupeStrings(rec.stepsZh, 30) : undefined;
    const engineSteps = hasEngineSteps
      ? validateAndNormalizeEngineSteps(rec.engineSteps, `${loc}.engineSteps`, errors)
      : undefined;
    let defaultVars: Record<string, string> | undefined;
    if (rec.defaultVars && typeof rec.defaultVars === "object" && !Array.isArray(rec.defaultVars)) {
      const cleanVars: Record<string, string> = {};
      for (const [vk, vv] of Object.entries(rec.defaultVars as Record<string, unknown>)) {
        const res = scrubDeepRecord(String(vv ?? ""), `${loc}.defaultVars.${vk}`, errors, false);
        cleanVars[vk] = String(res.value ?? "");
      }
      if (Object.keys(cleanVars).length > 0) defaultVars = cleanVars;
    }
    return {
      ...base,
      ...(steps && steps.length > 0 ? { steps } : {}),
      ...(stepsZh && stepsZh.length > 0 ? { stepsZh } : {}),
      ...(engineSteps && engineSteps.length > 0 ? { engineSteps } : {}),
      ...(defaultVars ? { defaultVars } : {})
    };
  }

  return base;
}

/**
 * Validates and sanitizes an incoming `.opendive-pack.json` payload (string or parsed object).
 * - Enforces 512KB byte ceiling and `schemaVersion === 1`
 * - Blocks unsafe URLs (only `http:` / `https:`), dangerous shell commands, `mcp` commands, and secrets/PII
 * - Explicitly ignores/strips `mcpClients` & `mcpServers` without ever importing them
 */
export function validateAndSanitizeSkillPack(raw: unknown): SkillPackValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const ignoredSecurityFields: string[] = [];

  let byteSize = 0;
  let parsedObj: unknown;

  if (typeof raw === "string") {
    byteSize = Buffer.byteLength(raw, "utf8");
    if (byteSize > MAX_SKILL_PACK_BYTES) {
      return {
        ok: false,
        errors: [
          `Skill pack exceeds maximum allowed size of 512KB (${byteSize} bytes > ${MAX_SKILL_PACK_BYTES} bytes)`
        ],
        warnings,
        ignoredSecurityFields,
        byteSize
      };
    }
    try {
      parsedObj = JSON.parse(raw) as unknown;
    } catch (err) {
      return {
        ok: false,
        errors: [`Invalid JSON in skill pack: ${err instanceof Error ? err.message : String(err)}`],
        warnings,
        ignoredSecurityFields,
        byteSize
      };
    }
  } else {
    try {
      const serialized = JSON.stringify(raw);
      if (serialized === undefined) {
        return {
          ok: false,
          errors: ["Skill pack payload cannot be empty"],
          warnings,
          ignoredSecurityFields,
          byteSize: 0
        };
      }
      byteSize = Buffer.byteLength(serialized, "utf8");
    } catch {
      return {
        ok: false,
        errors: ["Skill pack payload is not JSON-serializable"],
        warnings,
        ignoredSecurityFields,
        byteSize: 0
      };
    }
    if (byteSize > MAX_SKILL_PACK_BYTES) {
      return {
        ok: false,
        errors: [
          `Skill pack exceeds maximum allowed size of 512KB (${byteSize} bytes > ${MAX_SKILL_PACK_BYTES} bytes)`
        ],
        warnings,
        ignoredSecurityFields,
        byteSize
      };
    }
    parsedObj = raw;
  }

  if (!parsedObj || typeof parsedObj !== "object" || Array.isArray(parsedObj)) {
    return {
      ok: false,
      errors: ["Skill pack root must be a JSON object"],
      warnings,
      ignoredSecurityFields,
      byteSize
    };
  }

  const obj = parsedObj as Record<string, unknown>;
  if (obj.schemaVersion !== SKILL_PACK_SCHEMA_VERSION) {
    errors.push(`Unsupported or missing schemaVersion: expected ${SKILL_PACK_SCHEMA_VERSION}`);
  }

  for (const key of Object.keys(obj)) {
    const keyLower = key.toLowerCase();
    if (keyLower !== "mcpclients" && keyLower !== "mcpservers" && FORBIDDEN_TOP_LEVEL_KEYS.has(keyLower)) {
      errors.push(`Forbidden top-level field "${key}" is not allowed in skill packs`);
    }
  }

  scanObjectForForbiddenKeys(obj, "pack", errors, warnings, ignoredSecurityFields);

  const name = typeof obj.name === "string" ? obj.name.trim() : "";
  if (!name) {
    errors.push("pack.name is required");
  } else if (name.length > 120) {
    errors.push("pack.name exceeds 120 characters");
  }

  const rawId = typeof obj.id === "string" ? obj.id.trim() : "";
  const id = sanitizeSlug(rawId || undefined, name || "skill-pack");
  const description = typeof obj.description === "string" ? obj.description.trim() : "";
  const descriptionZh =
    typeof obj.descriptionZh === "string" && obj.descriptionZh.trim() ? obj.descriptionZh.trim() : undefined;
  const nameZh = typeof obj.nameZh === "string" && obj.nameZh.trim() ? obj.nameZh.trim() : undefined;
  const author = typeof obj.author === "string" && obj.author.trim() ? obj.author.trim() : "community";
  const version = typeof obj.version === "string" && obj.version.trim() ? obj.version.trim() : "1.0.0";
  const tags = dedupeStrings(obj.tags, 20);

  const rawPlaybooks = obj.playbooks === undefined ? [] : Array.isArray(obj.playbooks) ? obj.playbooks : null;
  if (rawPlaybooks === null) {
    errors.push("pack.playbooks must be an array");
  }
  const rawMacros = obj.macros === undefined ? [] : Array.isArray(obj.macros) ? obj.macros : null;
  if (rawMacros === null) {
    errors.push("pack.macros must be an array");
  }
  const rawWorkflows = obj.workflows === undefined ? [] : Array.isArray(obj.workflows) ? obj.workflows : null;
  if (rawWorkflows === null) {
    errors.push("pack.workflows must be an array");
  }

  const playbooks: AppPlaybook[] = [];
  if (Array.isArray(rawPlaybooks)) {
    const seenPbIds = new Set<string>();
    for (let i = 0; i < rawPlaybooks.length; i++) {
      const normalized = normalizeAppPlaybook(rawPlaybooks[i] as Partial<AppPlaybook>, "custom");
      if (!normalized) {
        errors.push(`playbooks[${i}]: invalid playbook (name is required)`);
        continue;
      }
      const key = normalized.id.toLowerCase();
      if (seenPbIds.has(key)) continue;
      seenPbIds.add(key);
      const { updatedAt: _u, ...portable } = normalized;
      playbooks.push({ ...portable, source: "custom" });
    }
  }

  const macros: SkillPackMacro[] = [];
  if (Array.isArray(rawMacros)) {
    const seenMacroIds = new Set<string>();
    for (let i = 0; i < rawMacros.length; i++) {
      const item = validateAndNormalizeMacroOrWorkflow(rawMacros[i], "macro", i, errors);
      if (item && !seenMacroIds.has(item.id.toLowerCase())) {
        seenMacroIds.add(item.id.toLowerCase());
        macros.push(item);
      }
    }
  }

  const workflows: SkillPackWorkflow[] = [];
  if (Array.isArray(rawWorkflows)) {
    const seenWfIds = new Set<string>();
    for (let i = 0; i < rawWorkflows.length; i++) {
      const item = validateAndNormalizeMacroOrWorkflow(rawWorkflows[i], "workflow", i, errors);
      if (item && !seenWfIds.has(item.id.toLowerCase())) {
        seenWfIds.add(item.id.toLowerCase());
        workflows.push(item as SkillPackWorkflow);
      }
    }
  }

  if (errors.length > 0) {
    return {
      ok: false,
      errors,
      warnings,
      ignoredSecurityFields,
      byteSize
    };
  }

  const pack: OpenDiveSkillPack = {
    schemaVersion: SKILL_PACK_SCHEMA_VERSION,
    id,
    name,
    ...(nameZh ? { nameZh } : {}),
    description,
    ...(descriptionZh ? { descriptionZh } : {}),
    author,
    version,
    tags,
    playbooks,
    macros,
    workflows
  };

  return {
    ok: true,
    pack,
    errors: [],
    warnings,
    ignoredSecurityFields,
    byteSize
  };
}

// --- Built-in Official Skill Packs (3 Curated Bilingual Packs) ---

const BUILTIN_SKILL_PACKS: OpenDiveSkillPack[] = [
  {
    schemaVersion: 1,
    id: "dev-efficiency-pack",
    name: "Developer Efficiency Pack",
    nameZh: "开发者提效包",
    description:
      "IDE and Terminal playbooks, parameterized quick error-check & cache-clear macros, and a structured code verification workflow.",
    descriptionZh:
      "集成 IDE 与终端快捷键范式、快速查看报错/清理缓存参数化宏，以及自动化代码验收工作流，助力研发提效。",
    author: "OpenDive",
    version: "1.0.0",
    tags: ["developer", "ide", "terminal", "cache", "verification"],
    playbooks: [
      {
        id: "vscode",
        name: "VS Code",
        category: "editor",
        appNames: ["Visual Studio Code", "VS Code", "Code"],
        bundleIds: ["com.microsoft.VSCode", "com.microsoft.VSCodeInsiders"],
        shortcuts: [
          { keys: "Cmd+P", action: "Quick open file by name", actionZh: "按文件名快速跳转文件" },
          { keys: "Cmd+Shift+P", action: "Open Command Palette", actionZh: "呼出命令面板" },
          { keys: "Cmd+Shift+F", action: "Search across workspace", actionZh: "全局跨文件搜索" },
          { keys: "Ctrl+`", action: "Toggle integrated terminal", actionZh: "切换内置终端" }
        ],
        workflows: [
          "Use Cmd+P to jump directly to files and Cmd+Shift+P for editor commands instead of clicking nested trees.",
          "Inspect compiler and test output directly inside the integrated terminal."
        ],
        workflowsZh: [
          "优先使用 Cmd+P 快速跳转文件、Cmd+Shift+P 调用命令面板，避免在目录树逐层点击。",
          "通过内置终端快速查看编译报错与测试输出。"
        ],
        source: "custom",
        enabled: true
      },
      {
        id: "terminal",
        name: "Terminal",
        category: "terminal",
        appNames: ["Terminal", "iTerm2", "终端"],
        bundleIds: ["com.apple.Terminal", "com.googlecode.iterm2"],
        shortcuts: [
          { keys: "Cmd+K", action: "Clear terminal scrollback buffer", actionZh: "清空终端缓冲输出" },
          { keys: "Cmd+T", action: "Open new terminal tab", actionZh: "新建终端标签页" },
          { keys: "Cmd+F", action: "Search terminal output for errors", actionZh: "在终端输出中搜索报错" }
        ],
        workflows: [
          "Clear scrollback with Cmd+K before running diagnostic builds so error traces stay clean.",
          "Use Cmd+F to jump directly to 'error:' or 'FAIL' lines."
        ],
        workflowsZh: [
          "运行诊断构建前先按 Cmd+K 清屏，确保错误堆栈清晰可读。",
          "使用 Cmd+F 快速定位 'error:' 或 'FAIL' 关键字。"
        ],
        source: "custom",
        enabled: true
      }
    ],
    macros: [
      {
        id: "dev-quick-error-check",
        name: "Quick Error Check",
        nameZh: "快速查看报错",
        description: "Focus Terminal, clear noise, and run a parameterized diagnostic or test command.",
        descriptionZh: "聚焦终端并执行参数化检查/测试命令，快速定位编译或测试报错。",
        triggers: ["quick error check", "check errors", "快速查看报错", "查报错", "/dev-errors"],
        slashAlias: "dev-errors",
        commands: ["open Terminal", "sleep 250", "press Cmd+K", "sleep 150", "text npm test", "press Return"],
        templateCommands: [
          "open Terminal",
          "sleep 250",
          "press Cmd+K",
          "sleep 150",
          "text {{check_cmd}}",
          "press Return"
        ],
        params: [
          {
            name: "check_cmd",
            label: "Diagnostic Command / 检查命令",
            defaultValue: "npm test",
            kind: "text"
          }
        ]
      },
      {
        id: "dev-clear-cache",
        name: "Clear Build Cache",
        nameZh: "一键清理构建缓存",
        description: "Clear terminal scrollback and run a safe parameterized package/build cache verification command.",
        descriptionZh: "清理终端缓存输出并执行安全的参数化构建/包管理缓存清理校验命令。",
        triggers: ["clear build cache", "clear cache", "清理缓存", "清缓存", "/clear-cache"],
        slashAlias: "clear-cache",
        commands: [
          "open Terminal",
          "sleep 250",
          "press Cmd+K",
          "sleep 150",
          "text npm cache verify",
          "press Return"
        ],
        templateCommands: [
          "open Terminal",
          "sleep 250",
          "press Cmd+K",
          "sleep 150",
          "text {{cache_cmd}}",
          "press Return"
        ],
        params: [
          {
            name: "cache_cmd",
            label: "Cache Command / 清缓存命令",
            defaultValue: "npm cache verify",
            kind: "text"
          }
        ]
      }
    ],
    workflows: [
      {
        id: "dev-code-verification",
        name: "Code Verification Workflow",
        nameZh: "代码验收工作流",
        description: "End-to-end verification pipeline running typecheck, build, and test suite, then logging summary.",
        descriptionZh: "端到端代码验收流程：依次执行类型检查、生产构建与单元测试，并写入验收笔记。",
        triggers: ["code verification", "verify code", "代码验收", "/verify-code"],
        slashAlias: "verify-code",
        commands: [
          "open Terminal",
          "sleep 250",
          "press Cmd+K",
          "sleep 150",
          "text npm run typecheck && npm run build && npm test",
          "press Return",
          "sleep 300",
          "note.write verification.md:Executed typecheck, build, and test verification workflow"
        ],
        steps: [
          "Focus Terminal and clear prior build output with Cmd+K",
          "Run npm run typecheck && npm run build && npm test",
          "Record verification checkpoint in VFS verification.md"
        ],
        stepsZh: [
          "聚焦终端并按 Cmd+K 清空历史输出",
          "依次执行类型检查、构建与全量单元测试",
          "将验收检查记录写入 verification.md"
        ]
      }
    ]
  },
  {
    schemaVersion: 1,
    id: "browser-research-pack",
    name: "Browser Research Pack",
    nameZh: "浏览器调研包",
    description:
      "Chrome, Arc, and Safari playbooks plus page summarization, tab organization macros, and a structured web research workflow.",
    descriptionZh:
      "内置 Chrome/Arc/Safari 浏览器范式、网页摘要与标签整理宏，以及结构化网页信息调研工作流。",
    author: "OpenDive",
    version: "1.0.0",
    tags: ["browser", "research", "chrome", "arc", "safari", "tabs"],
    playbooks: [
      {
        id: "chrome",
        name: "Google Chrome",
        category: "browser",
        appNames: ["Google Chrome", "Chrome", "谷歌浏览器"],
        bundleIds: ["com.google.Chrome", "com.google.Chrome.canary"],
        shortcuts: [
          { keys: "Cmd+L", action: "Focus URL address bar", actionZh: "聚焦地址栏" },
          { keys: "Cmd+T", action: "Open new tab", actionZh: "新建标签页" },
          { keys: "Cmd+W", action: "Close current tab", actionZh: "关闭当前标签页" },
          { keys: "Cmd+F", action: "Find keywords on page", actionZh: "页内检索关键词" }
        ],
        workflows: [
          "Use Browser Bridge / CDP light channel to inspect tabs before posting GUI clicks.",
          "Jump to the address bar with Cmd+L rather than clicking narrow URL input boxes."
        ],
        workflowsZh: [
          "优先使用无焦点浏览器桥接或 CDP 通道读取标签页与正文内容。",
          "优先使用 Cmd+L 聚焦地址栏，避免鼠标点击窄小 URL 输入框失误。"
        ],
        source: "custom",
        enabled: true
      },
      {
        id: "arc",
        name: "Arc",
        category: "browser",
        appNames: ["Arc"],
        bundleIds: ["company.thebrowser.Browser"],
        shortcuts: [
          { keys: "Cmd+L", action: "Open Arc command/URL bar", actionZh: "打开 Arc 命令/地址栏" },
          { keys: "Cmd+T", action: "Open new Little Arc / tab", actionZh: "新建标签页" },
          { keys: "Cmd+S", action: "Toggle Arc sidebar", actionZh: "切换侧边栏显示" },
          { keys: "Cmd+W", action: "Archive / close active tab", actionZh: "关闭/归档当前标签" }
        ],
        workflows: [
          "Use Cmd+L to switch spaces or open URLs cleanly without mouse hunting."
        ],
        workflowsZh: ["使用 Cmd+L 快速打开链接或切换空间，避免频繁鼠标寻路。"],
        source: "custom",
        enabled: true
      },
      {
        id: "safari",
        name: "Safari",
        category: "browser",
        appNames: ["Safari", "Safari浏览器"],
        bundleIds: ["com.apple.Safari", "com.apple.SafariTechnologyPreview"],
        shortcuts: [
          { keys: "Cmd+L", action: "Focus Smart Search field", actionZh: "聚焦智能搜索栏" },
          { keys: "Cmd+T", action: "Open new Safari tab", actionZh: "新建 Safari 标签页" },
          { keys: "Cmd+W", action: "Close active tab", actionZh: "关闭当前标签页" },
          { keys: "Cmd+Shift+R", action: "Toggle Reader Mode for clean summarization", actionZh: "切换阅读器模式便于摘要" }
        ],
        workflows: [
          "Toggle Reader Mode (Cmd+Shift+R) on long articles to strip clutter before summarizing."
        ],
        workflowsZh: ["阅读长文章时可先按 Cmd+Shift+R 进入阅读模式再去噪总结。"],
        source: "custom",
        enabled: true
      }
    ],
    macros: [
      {
        id: "browser-summarize-page",
        name: "Summarize Active Page",
        nameZh: "网页重点总结",
        description: "Copy active page URL/focus and save a structured summary note stub for the research topic.",
        descriptionZh: "提取当前网页链接并按调研主题生成结构化摘要笔记框架。",
        triggers: ["summarize page", "web summary", "网页总结", "总结当前网页", "/summarize-page"],
        slashAlias: "summarize-page",
        commands: [
          "open \"Google Chrome\"",
          "sleep 250",
          "press Cmd+L",
          "sleep 150",
          "press Cmd+C",
          "sleep 150",
          "note.write research-notes.md:Summary focus — Key Takeaways"
        ],
        templateCommands: [
          "open \"Google Chrome\"",
          "sleep 250",
          "press Cmd+L",
          "sleep 150",
          "press Cmd+C",
          "sleep 150",
          "note.write research-notes.md:Summary focus — {{topic}}"
        ],
        params: [
          {
            name: "topic",
            label: "Research Topic / 调研主题",
            defaultValue: "Key Takeaways",
            kind: "text"
          }
        ]
      },
      {
        id: "browser-tab-tidy",
        name: "Open Reference & Find",
        nameZh: "资料页导航与标签定位",
        description: "Open a verified HTTPS reference URL and trigger in-page find for rapid tab triage.",
        descriptionZh: "安全打开指定 HTTPS 参考网页并激活页内查找，辅助高效整理浏览器标签页。",
        triggers: ["tidy tabs", "organize tabs", "整理标签页", "标签整理", "/tidy-tabs"],
        slashAlias: "tidy-tabs",
        commands: [
          "open_url https://developer.mozilla.org",
          "sleep 300",
          "press Cmd+L",
          "sleep 150",
          "press Cmd+F"
        ],
        templateCommands: [
          "open_url {{url}}",
          "sleep 300",
          "press Cmd+L",
          "sleep 150",
          "press Cmd+F"
        ],
        params: [
          {
            name: "url",
            label: "Reference URL / 参考网址 (HTTPS)",
            defaultValue: "https://developer.mozilla.org",
            kind: "url"
          }
        ]
      }
    ],
    workflows: [
      {
        id: "browser-deep-research",
        name: "Browser Deep Research Workflow",
        nameZh: "浏览器深度调研工作流",
        description: "Navigate to HTTPS sources, locate relevant sections via Cmd+F, and consolidate notes.",
        descriptionZh: "打开 HTTPS 权威资料源，页内精准检索要点并将调研结论沉淀至本地笔记。",
        triggers: ["browser research", "deep research", "浏览器调研", "/web-research"],
        slashAlias: "web-research",
        commands: [
          "open \"Google Chrome\"",
          "sleep 250",
          "open_url https://duckduckgo.com",
          "sleep 350",
          "press Cmd+F",
          "sleep 150",
          "note.write research-report.md:Browser research workflow initialized"
        ],
        steps: [
          "Activate Chrome/Arc/Safari and inspect existing tabs via Browser Bridge",
          "Open vetted HTTPS documentation or search portal",
          "Use Cmd+F to extract key evidence and write structured takeaways to research-report.md"
        ],
        stepsZh: [
          "激活 Chrome/Arc/Safari 并通过浏览器桥接检查现有标签页",
          "安全访问 HTTPS 权威文档或检索入口",
          "利用 Cmd+F 定位关键依据并将摘要沉淀至 research-report.md"
        ]
      }
    ]
  },
  {
    schemaVersion: 1,
    id: "messaging-safe-pack",
    name: "Messaging Safe Pack",
    nameZh: "通讯安全高效包",
    description:
      "Cmd+K quick-jump playbooks for messaging apps plus confirmation-gated message template macros to prevent accidental sends.",
    descriptionZh:
      "提供主流通讯软件 Cmd+K 快速检索范式与带显式确认门禁（confirm）的快捷消息模板宏，兼顾效率与防误发安全。",
    author: "OpenDive",
    version: "1.0.0",
    tags: ["messaging", "safety", "confirm-gate", "templates", "cmd-k"],
    playbooks: [
      {
        id: "lark",
        name: "Lark / Feishu",
        category: "messaging",
        appNames: ["Lark", "Feishu", "飞书"],
        bundleIds: ["com.electron.lark", "com.larksuite.lark"],
        shortcuts: [
          { keys: "Cmd+K", action: "Global search for chats or contacts", actionZh: "Cmd+K 全局搜索会话或联系人" },
          {
            keys: "Enter",
            action: "Send composed message (requires user confirmation)",
            actionZh: "发送消息（必须经过确认门禁）",
            requiresConfirm: true
          },
          { keys: "Shift+Enter", action: "Insert newline without sending", actionZh: "输入框内换行不发送" }
        ],
        workflows: [
          "Always jump directly to a chat via Cmd+K instead of scrolling contact lists.",
          "Never press Enter to send without triggering the explicit confirmation gate first."
        ],
        workflowsZh: [
          "优先使用 Cmd+K 搜索直达目标联系人或群聊，减少列表滚动。",
          "按下 Enter 发送前必须先触发显式确认门禁，发送后核验输入框已清空。"
        ],
        postSendCheck: "Verify message composer input is cleared after confirmed send.",
        postSendCheckZh: "确认发送后检查输入框是否已清空。",
        source: "custom",
        enabled: true
      },
      {
        id: "slack",
        name: "Slack",
        category: "messaging",
        appNames: ["Slack"],
        bundleIds: ["com.tinyspeck.slackmacgap"],
        shortcuts: [
          { keys: "Cmd+K", action: "Quick switcher for channels and DMs", actionZh: "Cmd+K 快速切换频道与私信" },
          {
            keys: "Enter",
            action: "Send message (requires confirmation)",
            actionZh: "发送消息（需确认门禁）",
            requiresConfirm: true
          },
          { keys: "Shift+Enter", action: "Insert newline", actionZh: "换行不发送" }
        ],
        workflows: [
          "Use Cmd+K quick switcher and verify channel header before drafting any message."
        ],
        workflowsZh: ["先用 Cmd+K 切换并核对频道标题后再输入消息草稿。"],
        postSendCheck: "Verify Slack message box is empty after send.",
        postSendCheckZh: "发送后检查 Slack 输入框已清空。",
        source: "custom",
        enabled: true
      }
    ],
    macros: [
      {
        id: "msg-safe-quick-reply",
        name: "Safe Quick Reply",
        nameZh: "安全快捷回复模板",
        description:
          "Jump via Cmd+K, draft a parameterized reply, and pause at an explicit confirmation gate before sending.",
        descriptionZh: "通过 Cmd+K 跳转会话并填写消息草稿，在按下 Enter 前强制弹出确认门禁防误发。",
        triggers: ["safe reply", "quick reply", "安全回复", "快捷消息", "/safe-reply"],
        slashAlias: "safe-reply",
        commands: [
          "press Cmd+K",
          "sleep 250",
          "text Engineering",
          "sleep 200",
          "press Return",
          "sleep 250",
          "text Status update: checks are passing.",
          "confirm 6000 720,450 Confirm sending message to recipient",
          "press Return"
        ],
        templateCommands: [
          "press Cmd+K",
          "sleep 250",
          "text {{recipient}}",
          "sleep 200",
          "press Return",
          "sleep 250",
          "text {{message}}",
          "confirm 6000 720,450 Confirm sending message to recipient",
          "press Return"
        ],
        params: [
          {
            name: "recipient",
            label: "Recipient or Chat / 联系人或群聊",
            defaultValue: "Engineering",
            kind: "text"
          },
          {
            name: "message",
            label: "Message Body / 消息正文",
            defaultValue: "Status update: checks are passing.",
            kind: "text"
          }
        ]
      },
      {
        id: "msg-standup-template",
        name: "Confirmed Standup Sync",
        nameZh: "带确认站会同步模板",
        description: "Draft a daily standup update in the target channel behind an explicit confirmation gate.",
        descriptionZh: "在目标频道草拟每日站会进度同步，通过确认门禁后才执行发送。",
        triggers: ["standup template", "daily sync", "站会同步", "/standup-msg"],
        slashAlias: "standup-msg",
        commands: [
          "press Cmd+K",
          "sleep 250",
          "text Team Sync",
          "sleep 200",
          "press Return",
          "sleep 250",
          "text Yesterday: completed milestones. Today: continuing verification.",
          "confirm 6000 720,450 Confirm sending standup update",
          "press Return"
        ],
        templateCommands: [
          "press Cmd+K",
          "sleep 250",
          "text {{channel}}",
          "sleep 200",
          "press Return",
          "sleep 250",
          "text {{update}}",
          "confirm 6000 720,450 Confirm sending standup update",
          "press Return"
        ],
        params: [
          {
            name: "channel",
            label: "Target Channel / 目标频道",
            defaultValue: "Team Sync",
            kind: "text"
          },
          {
            name: "update",
            label: "Standup Content / 同步内容",
            defaultValue: "Yesterday: completed milestones. Today: continuing verification.",
            kind: "text"
          }
        ]
      }
    ],
    workflows: [
      {
        id: "msg-safe-dispatch",
        name: "Safe Message Dispatch Workflow",
        nameZh: "安全消息分发工作流",
        description: "Two-phase messaging workflow: Cmd+K target selection, draft review, and confirmation-gated send.",
        descriptionZh: "两阶段安全发消息流程：Cmd+K 精准选人、草稿审阅与显式确认门禁发送。",
        triggers: ["safe message", "safe dispatch", "安全发消息", "/safe-dispatch"],
        slashAlias: "safe-dispatch",
        commands: [
          "press Cmd+K",
          "sleep 250",
          "confirm 6000 720,450 Review recipient and draft before sending",
          "note.write messaging-audit.md:Safe messaging workflow verified with confirmation gate"
        ],
        steps: [
          "Open global switcher with Cmd+K and verify recipient name",
          "Compose message draft without auto-submitting",
          "Wait for explicit user approval on confirmation ring before Enter"
        ],
        stepsZh: [
          "使用 Cmd+K 呼出全局搜索并核对接收对象",
          "填写消息草稿而不立即自动提交",
          "等待用户通过确认环确认后再执行发送并检查输入框清空"
        ]
      }
    ]
  }
];

function cloneSkillPack(pack: OpenDiveSkillPack): OpenDiveSkillPack {
  return JSON.parse(JSON.stringify(pack)) as OpenDiveSkillPack;
}

/**
 * Returns copies of the 3 curated built-in official skill packs.
 */
export function listBuiltinSkillPacks(): OpenDiveSkillPack[] {
  return BUILTIN_SKILL_PACKS.map(cloneSkillPack);
}

/**
 * Finds a built-in official skill pack by ID (case-insensitive).
 */
export function getBuiltinSkillPack(id: string): OpenDiveSkillPack | null {
  const needle = id.trim().toLowerCase();
  if (!needle) return null;
  const found = BUILTIN_SKILL_PACKS.find((p) => p.id.toLowerCase() === needle);
  return found ? cloneSkillPack(found) : null;
}

// --- Workflows Storage (`workflows.json`, 0600, OPENDIVE_DATA_DIR isolated) ---

/**
 * Resolves `workflows.json` path with the same precedence as `playbooks.json`:
 *   1. Explicit `workflowsPath`
 *   2. `OPENDIVE_WORKFLOWS_PATH`
 *   3. `OPENDIVE_DATA_DIR/workflows.json`
 *   4. Same directory as `persistPath`
 *   5. `null` when `persistPath === null`
 *   6. OS default OpenDive app data directory
 */
export function resolveWorkflowsPath(options?: SkillPacksPathOptions): string | null {
  const env = options?.env ?? process.env;
  if (options?.workflowsPath !== undefined) {
    return options.workflowsPath ? path.resolve(options.workflowsPath) : null;
  }
  const envExplicit = env.OPENDIVE_WORKFLOWS_PATH?.trim();
  if (envExplicit) {
    return path.resolve(envExplicit);
  }
  const envDataDir = env.OPENDIVE_DATA_DIR?.trim();
  if (envDataDir) {
    return path.join(path.resolve(envDataDir), "workflows.json");
  }
  if (options?.persistPath) {
    return path.join(path.dirname(path.resolve(options.persistPath)), "workflows.json");
  }
  if (options?.persistPath === null) {
    return null;
  }
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library/Application Support/OpenDive/workflows.json");
  }
  return path.join(os.homedir(), ".opendive", "workflows.json");
}

export function loadCustomWorkflows(
  options?: SkillPacksPathOptions & { store?: OpenDiveMemoryStore }
): SkillPackWorkflow[] {
  const filePath = resolveWorkflowsPath(options);
  if (!filePath) {
    return options?.store ? [...(inMemoryWorkflowsMap.get(options.store) ?? [])] : [];
  }
  if (!fs.existsSync(filePath)) {
    return [];
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
    const rawList = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === "object" && Array.isArray((parsed as { workflows?: unknown[] }).workflows)
        ? (parsed as { workflows: unknown[] }).workflows
        : [];
    const errors: string[] = [];
    const out: SkillPackWorkflow[] = [];
    const seen = new Set<string>();
    for (let i = 0; i < rawList.length; i++) {
      const rawItem = rawList[i];
      if (
        rawItem &&
        typeof rawItem === "object" &&
        !Array.isArray((rawItem as { commands?: unknown }).commands) &&
        Array.isArray((rawItem as { steps?: unknown[] }).steps) &&
        (rawItem as { steps: unknown[] }).steps.some((s) => Boolean(s && typeof s === "object"))
      ) {
        continue;
      }
      const wf = validateAndNormalizeMacroOrWorkflow(rawItem, "workflow", i, errors);
      if (wf && !seen.has(wf.id.toLowerCase())) {
        seen.add(wf.id.toLowerCase());
        out.push(wf as SkillPackWorkflow);
      }
    }
    return out;
  } catch {
    return [];
  }
}

export function saveCustomWorkflows(
  workflows: SkillPackWorkflow[],
  options?: SkillPacksPathOptions & { store?: OpenDiveMemoryStore }
): { workflows: SkillPackWorkflow[]; path: string | null } {
  const filePath = resolveWorkflowsPath(options);
  const cloned = workflows.map((w) => JSON.parse(JSON.stringify(w)) as SkillPackWorkflow);
  if (!filePath) {
    if (options?.store) {
      inMemoryWorkflowsMap.set(options.store, cloned);
    }
    return { workflows: cloned, path: null };
  }

  let preservedEngineWorkflows: unknown[] = [];
  let preservedRuns: unknown[] | undefined;
  if (fs.existsSync(filePath)) {
    try {
      const existing = JSON.parse(fs.readFileSync(filePath, "utf8")) as {
        workflows?: unknown[];
        runs?: unknown[];
      };
      if (Array.isArray(existing?.workflows)) {
        preservedEngineWorkflows = existing.workflows.filter(
          (item) =>
            item &&
            typeof item === "object" &&
            !Array.isArray((item as { commands?: unknown }).commands) &&
            Array.isArray((item as { steps?: unknown[] }).steps) &&
            (item as { steps: unknown[] }).steps.some((s) => Boolean(s && typeof s === "object"))
        );
      }
      if (Array.isArray(existing?.runs)) {
        preservedRuns = existing.runs;
      }
    } catch {
      // Ignore unreadable existing file
    }
  }

  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const diskPayload: Record<string, unknown> = {
    version: 1,
    workflows: [...preservedEngineWorkflows, ...cloned]
  };
  if (preservedRuns !== undefined) {
    diskPayload.runs = preservedRuns;
  }
  fs.writeFileSync(
    filePath,
    JSON.stringify(diskPayload, null, 2) + "\n",
    { encoding: "utf8", mode: 0o600 }
  );
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // Non-fatal permission enforcement error
  }
  return { workflows: cloned, path: filePath };
}

function isEngineWorkflowEntry(raw: unknown): raw is EngineWorkflowRecord {
  return Boolean(
    raw &&
      typeof raw === "object" &&
      !Array.isArray((raw as { commands?: unknown }).commands) &&
      typeof (raw as { id?: unknown }).id === "string" &&
      typeof (raw as { name?: unknown }).name === "string" &&
      Array.isArray((raw as { steps?: unknown[] }).steps) &&
      (raw as { steps: unknown[] }).steps.some((s) => Boolean(s && typeof s === "object"))
  );
}

export function loadEngineWorkflowEntries(
  options?: SkillPacksPathOptions
): EngineWorkflowRecord[] {
  const filePath = resolveWorkflowsPath(options);
  if (!filePath || !fs.existsSync(filePath)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
    const rawList = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === "object" && Array.isArray((parsed as { workflows?: unknown[] }).workflows)
        ? (parsed as { workflows: unknown[] }).workflows
        : [];
    return rawList.filter(isEngineWorkflowEntry);
  } catch {
    return [];
  }
}

export function saveEngineWorkflowEntries(
  entries: EngineWorkflowRecord[],
  options?: SkillPacksPathOptions & { overwrite?: boolean }
): void {
  const filePath = resolveWorkflowsPath(options);
  if (!filePath || entries.length === 0) return;
  let existingPackWorkflows: unknown[] = [];
  let existingEngine: EngineWorkflowRecord[] = [];
  let preservedRuns: unknown[] | undefined;
  if (fs.existsSync(filePath)) {
    try {
      const existing = JSON.parse(fs.readFileSync(filePath, "utf8")) as {
        workflows?: unknown[];
        runs?: unknown[];
      };
      if (Array.isArray(existing?.workflows)) {
        for (const item of existing.workflows) {
          if (isEngineWorkflowEntry(item)) {
            existingEngine.push(item);
          } else {
            existingPackWorkflows.push(item);
          }
        }
      }
      if (Array.isArray(existing?.runs)) preservedRuns = existing.runs;
    } catch {
      // Ignore unreadable existing file
    }
  }
  const merged = [...existingEngine];
  for (const entry of entries) {
    const idx = merged.findIndex((e) => e.id.toLowerCase() === entry.id.toLowerCase());
    if (idx === -1) {
      merged.push(entry);
    } else if (options?.overwrite) {
      merged[idx] = { ...entry, id: merged[idx].id };
    }
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const diskPayload: Record<string, unknown> = {
    version: 1,
    workflows: [...merged, ...existingPackWorkflows]
  };
  if (preservedRuns !== undefined) diskPayload.runs = preservedRuns;
  fs.writeFileSync(filePath, JSON.stringify(diskPayload, null, 2) + "\n", {
    encoding: "utf8",
    mode: 0o600
  });
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // Non-fatal
  }
}

// --- Desensitization & Export ---

function scrubLocalPathsAndSecrets(text: string): { text: string; hadSensitive: boolean } {
  let cleaned = text
    .replace(/\/Users\/[A-Za-z0-9._-]+/g, "~")
    .replace(/\/home\/[A-Za-z0-9._-]+/g, "~")
    .replace(/[A-Za-z]:\\Users\\[A-Za-z0-9._-]+/g, "~");

  let hadSensitive = false;
  for (const rule of SECRET_VALUE_RULES) {
    if (rule.regex.test(cleaned)) {
      hadSensitive = true;
    }
  }
  for (const rule of DANGEROUS_SHELL_RULES) {
    if (rule.regex.test(cleaned)) {
      hadSensitive = true;
    }
  }
  if (/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/.test(cleaned)) {
    cleaned = cleaned.replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, "<redacted-email>");
    hadSensitive = true;
  }

  return { text: cleaned, hadSensitive };
}

function readSidecarMacrosMeta(store: OpenDiveMemoryStore): Record<
  string,
  { slashAlias?: string; hotkey?: string; schedule?: MacroScheduleConfig }
> {
  const persistPath = store.getPersistPath();
  if (!persistPath) return {};
  const sidecarPath = `${persistPath}.macros-meta.json`;
  if (!fs.existsSync(sidecarPath)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(sidecarPath, "utf8")) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<
        string,
        { slashAlias?: string; hotkey?: string; schedule?: MacroScheduleConfig }
      >;
    }
  } catch {
    // Ignore corrupted sidecar
  }
  return {};
}

function writeSidecarMacrosMetaEntry(
  store: OpenDiveMemoryStore,
  macroId: string,
  meta: { slashAlias?: string; hotkey?: string; schedule?: MacroScheduleConfig }
): void {
  const persistPath = store.getPersistPath();
  if (!persistPath) return;
  if (!meta.slashAlias && !meta.hotkey && !meta.schedule) return;
  const sidecarPath = `${persistPath}.macros-meta.json`;
  const existing = readSidecarMacrosMeta(store);
  existing[macroId] = {
    ...(existing[macroId] ?? {}),
    ...(meta.slashAlias ? { slashAlias: meta.slashAlias } : {}),
    ...(meta.hotkey ? { hotkey: meta.hotkey } : {}),
    ...(meta.schedule ? { schedule: meta.schedule } : {})
  };
  try {
    fs.mkdirSync(path.dirname(sidecarPath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(sidecarPath, JSON.stringify(existing, null, 2), {
      encoding: "utf8",
      mode: 0o600
    });
    fs.chmodSync(sidecarPath, 0o600);
  } catch {
    // Non-fatal persistence failure
  }
}

function sanitizeExportedParams(params?: MacroParamEntry[] | Record<string, unknown>): MacroParamDefinition[] | undefined {
  if (!params) return undefined;
  const errors: string[] = [];
  const normalized = normalizeSkillPackParams(params, "export.macro", errors);
  if (!normalized || errors.length > 0) return undefined;
  return normalized.map((p) => {
    const scrubbed = scrubLocalPathsAndSecrets(p.defaultValue);
    return {
      ...p,
      defaultValue: scrubbed.hadSensitive && p.kind !== "url" ? "" : scrubbed.text
    };
  });
}

function sanitizePlaybookForExport(pb: AppPlaybook): AppPlaybook | null {
  const scrub = (s: string) => scrubLocalPathsAndSecrets(s).text;
  const normalized = normalizeAppPlaybook(
    {
      ...pb,
      name: scrub(pb.name),
      shortcuts: pb.shortcuts.map((sc) => ({
        ...sc,
        action: scrub(sc.action),
        ...(sc.actionZh ? { actionZh: scrub(sc.actionZh) } : {}),
        ...(sc.notes ? { notes: scrub(sc.notes) } : {}),
        ...(sc.notesZh ? { notesZh: scrub(sc.notesZh) } : {})
      })),
      workflows: pb.workflows.map(scrub),
      ...(pb.workflowsZh ? { workflowsZh: pb.workflowsZh.map(scrub) } : {}),
      ...(pb.postSendCheck ? { postSendCheck: scrub(pb.postSendCheck) } : {}),
      ...(pb.postSendCheckZh ? { postSendCheckZh: scrub(pb.postSendCheckZh) } : {}),
      source: "custom"
    },
    "custom"
  );
  if (!normalized) return null;
  const { updatedAt: _omitUpdatedAt, ...portable } = normalized;
  return portable;
}

/**
 * Exports the user's current Playbooks, Macros, and Workflows as a clean,
 * desensitized `.opendive-pack.json` v1 bundle. Never exports API keys,
 * providerKeys, settings, history, or mcpClients.
 */
export function exportSkillPack(options: ExportSkillPackOptions): SkillPackExportResult {
  const warnings: string[] = [];
  const persistPath = options.persistPath ?? options.store.getPersistPath();
  const pathOpts: SkillPacksPathOptions = {
    ...(options.playbooksPath !== undefined ? { playbooksPath: options.playbooksPath } : {}),
    ...(options.workflowsPath !== undefined ? { workflowsPath: options.workflowsPath } : {}),
    ...(persistPath !== undefined ? { persistPath } : {}),
    ...(options.env ? { env: options.env } : {})
  };

  const rawPlaybooks = loadCustomPlaybooks(pathOpts);
  const playbooks: AppPlaybook[] = [];
  for (const pb of rawPlaybooks) {
    const cleanPb = sanitizePlaybookForExport(pb);
    if (cleanPb) playbooks.push(cleanPb);
  }

  const sidecarMeta = readSidecarMacrosMeta(options.store);
  const sourceMacros: MacroWorkflow[] =
    options.macros ??
    options.store.listMacros().map((m) => ({
      ...m,
      ...(sidecarMeta[m.id] ?? {})
    }));

  const exportedMacros: SkillPackMacro[] = [];
  for (const m of sourceMacros) {
    const scrubResultCommands: string[] = [];
    let blocked = false;
    for (const cmd of m.commands) {
      const scrubbed = scrubLocalPathsAndSecrets(cmd);
      if (scrubbed.hadSensitive) {
        blocked = true;
        break;
      }
      scrubResultCommands.push(scrubbed.text);
    }
    if (blocked) {
      warnings.push(`Omitted macro "${m.name}" from export because it contained sensitive credentials or unsafe commands.`);
      continue;
    }

    const templateCommands = m.templateCommands
      ?.map((cmd) => scrubLocalPathsAndSecrets(cmd))
      .filter((r) => !r.hadSensitive)
      .map((r) => r.text);

    const candidate: SkillPackMacro = {
      id: sanitizeSlug(m.id, m.name),
      name: scrubLocalPathsAndSecrets(m.name).text,
      ...(m.description ? { description: scrubLocalPathsAndSecrets(m.description).text } : {}),
      triggers: normalizeMacroTriggers(m.triggers),
      commands: scrubResultCommands,
      ...(templateCommands && templateCommands.length > 0 ? { templateCommands } : {}),
      ...(sanitizeExportedParams(m.params) ? { params: sanitizeExportedParams(m.params) } : {}),
      ...(normalizeSlashAlias(m.slashAlias) ? { slashAlias: normalizeSlashAlias(m.slashAlias) } : {}),
      ...(normalizeMacroHotkey(m.hotkey) ? { hotkey: normalizeMacroHotkey(m.hotkey) } : {}),
      ...(m.schedule ? { schedule: { ...m.schedule, lastRunAt: undefined } } : {})
    };
    if (candidate.schedule && candidate.schedule.lastRunAt === undefined) {
      delete candidate.schedule.lastRunAt;
    }

    const checkErrors: string[] = [];
    const validated = validateAndNormalizeMacroOrWorkflow(candidate, "macro", exportedMacros.length, checkErrors);
    if (!validated || checkErrors.length > 0) {
      warnings.push(`Omitted macro "${m.name}" from export (${checkErrors[0] ?? "failed safety check"}).`);
      continue;
    }
    exportedMacros.push(validated);
  }

  const rawWorkflows = loadCustomWorkflows({ ...pathOpts, store: options.store });
  const exportedWorkflows: SkillPackWorkflow[] = [];
  const seenExportedWfIds = new Set<string>();
  for (const wf of rawWorkflows) {
    const checkErrors: string[] = [];
    const validated = validateAndNormalizeMacroOrWorkflow(wf, "workflow", exportedWorkflows.length, checkErrors);
    if (!validated || checkErrors.length > 0) {
      warnings.push(`Omitted workflow "${wf.name}" from export (${checkErrors[0] ?? "failed safety check"}).`);
      continue;
    }
    seenExportedWfIds.add(validated.id.toLowerCase());
    exportedWorkflows.push(validated as SkillPackWorkflow);
  }

  const engineWorkflows =
    options.engineWorkflows ?? loadEngineWorkflowEntries(pathOpts);
  for (const ewf of engineWorkflows) {
    if (seenExportedWfIds.has(ewf.id.toLowerCase())) continue;
    const cleanSteps: Array<Record<string, unknown>> = [];
    let blocked = false;
    for (let sIdx = 0; sIdx < ewf.steps.length; sIdx++) {
      const rawStep = ewf.steps[sIdx];
      const scrubErrors: string[] = [];
      const res = scrubDeepRecord(rawStep, `workflow[${ewf.id}].steps[${sIdx}]`, scrubErrors, true);
      if (res.blocked || scrubErrors.length > 0) {
        blocked = true;
        break;
      }
      cleanSteps.push(res.value as Record<string, unknown>);
    }
    if (blocked || cleanSteps.length === 0) {
      warnings.push(`Omitted workflow "${ewf.name}" from export because it contained sensitive credentials or unsafe step content.`);
      continue;
    }
    const candidate: Record<string, unknown> = {
      id: sanitizeSlug(ewf.id, ewf.name),
      name: scrubLocalPathsAndSecrets(ewf.name).text,
      ...(ewf.description ? { description: scrubLocalPathsAndSecrets(ewf.description).text } : {}),
      triggers: [scrubLocalPathsAndSecrets(ewf.name).text],
      commands: [],
      steps: cleanSteps.map((s) => `${String(s.kind ?? "step")}: ${String(s.name ?? s.id ?? "")}`.trim()),
      engineSteps: cleanSteps,
      ...(ewf.defaultVars ? { defaultVars: ewf.defaultVars } : {})
    };
    const checkErrors: string[] = [];
    const validated = validateAndNormalizeMacroOrWorkflow(
      candidate,
      "workflow",
      exportedWorkflows.length,
      checkErrors
    );
    if (!validated || checkErrors.length > 0) {
      warnings.push(`Omitted workflow "${ewf.name}" from export (${checkErrors[0] ?? "failed safety check"}).`);
      continue;
    }
    seenExportedWfIds.add(validated.id.toLowerCase());
    exportedWorkflows.push(validated as SkillPackWorkflow);
  }

  const packName = options.name?.trim() || "My OpenDive Skill Pack";
  const packId = sanitizeSlug(options.id, packName);
  const rawPack: OpenDiveSkillPack = {
    schemaVersion: 1,
    id: packId,
    name: scrubLocalPathsAndSecrets(packName).text,
    description: scrubLocalPathsAndSecrets(
      options.description?.trim() || "Exported OpenDive Playbooks, Macros, and Workflows."
    ).text,
    author: scrubLocalPathsAndSecrets(options.author?.trim() || "OpenDive User").text.replace(
      /<redacted-email>/g,
      "OpenDive User"
    ),
    version: options.version?.trim() || "1.0.0",
    tags: dedupeStrings(options.tags ?? ["opendive", "exported"], 20),
    playbooks,
    macros: exportedMacros,
    workflows: exportedWorkflows
  };

  const recheck = validateAndSanitizeSkillPack(rawPack);
  const finalPack = recheck.ok && recheck.pack ? recheck.pack : rawPack;

  return {
    pack: finalPack,
    json: JSON.stringify(finalPack, null, 2) + "\n",
    warnings,
    stats: {
      playbooks: finalPack.playbooks.length,
      macros: finalPack.macros.length,
      workflows: finalPack.workflows.length
    }
  };
}

// --- Idempotent Merge & Deduplication Import ---

function normalizeForCompare(value: unknown): string {
  return JSON.stringify(value);
}

function macroSignature(m: Pick<SkillPackMacro, "name" | "triggers" | "commands" | "templateCommands" | "slashAlias" | "hotkey" | "schedule">): string {
  return normalizeForCompare({
    name: normalizeMacroTrigger(m.name),
    triggers: m.triggers.map(normalizeMacroTrigger).sort(),
    commands: m.commands,
    templateCommands: m.templateCommands ?? null,
    slashAlias: normalizeSlashAlias(m.slashAlias) ?? null,
    hotkey: normalizeMacroHotkey(m.hotkey) ?? null,
    schedule: m.schedule ? { ...m.schedule, lastRunAt: undefined } : null
  });
}

function playbookSignature(pb: AppPlaybook): string {
  return normalizeForCompare({
    name: pb.name.trim().toLowerCase(),
    category: pb.category,
    appNames: pb.appNames.map((a) => a.toLowerCase()),
    bundleIds: pb.bundleIds.map((b) => b.toLowerCase()),
    shortcuts: pb.shortcuts,
    workflows: pb.workflows,
    workflowsZh: pb.workflowsZh ?? null,
    postSendCheck: pb.postSendCheck ?? null,
    postSendCheckZh: pb.postSendCheckZh ?? null,
    enabled: pb.enabled !== false
  });
}

function workflowSignature(wf: SkillPackWorkflow): string {
  return normalizeForCompare({
    name: normalizeMacroTrigger(wf.name),
    triggers: wf.triggers.map(normalizeMacroTrigger).sort(),
    commands: wf.commands,
    templateCommands: wf.templateCommands ?? null,
    slashAlias: normalizeSlashAlias(wf.slashAlias) ?? null,
    hotkey: normalizeMacroHotkey(wf.hotkey) ?? null,
    steps: wf.steps ?? null,
    stepsZh: wf.stepsZh ?? null,
    engineSteps: wf.engineSteps ?? null,
    defaultVars: wf.defaultVars ?? null
  });
}

/**
 * Validates and safely imports an `.opendive-pack.json` bundle into Playbooks, Macros, and Workflows.
 * Supports `dryRun: true` for previewing changes without mutating any state, and performs
 * idempotent merging + conflict deduplication on repeated or overlapping imports.
 */
export function importSkillPack(
  raw: unknown,
  options: ImportSkillPackOptions
): SkillPackImportResult {
  const dryRun = options.dryRun === true;
  const overwrite = options.overwrite === true;
  const validation = validateAndSanitizeSkillPack(raw);

  if (!validation.ok || !validation.pack) {
    return {
      ok: false,
      dryRun,
      errors: validation.errors,
      warnings: validation.warnings
    };
  }

  const pack = validation.pack;
  const warnings = [...validation.warnings];
  const conflicts: SkillPackConflict[] = [];

  const persistPath = options.persistPath !== undefined ? options.persistPath : options.store.getPersistPath();
  const pathOpts: SkillPacksPathOptions = {
    ...(options.playbooksPath !== undefined ? { playbooksPath: options.playbooksPath } : {}),
    ...(options.workflowsPath !== undefined ? { workflowsPath: options.workflowsPath } : {}),
    ...(persistPath !== undefined ? { persistPath } : {}),
    ...(options.env ? { env: options.env } : {})
  };

  // 1. Merge Playbooks
  const existingPlaybooks = loadCustomPlaybooks(pathOpts);
  const nextPlaybooks = [...existingPlaybooks];
  const pbStats: SkillPackSectionCounts = {
    added: 0,
    updated: 0,
    skipped: 0,
    total: pack.playbooks.length
  };

  for (const pb of pack.playbooks) {
    const idx = nextPlaybooks.findIndex(
      (e) =>
        e.id.toLowerCase() === pb.id.toLowerCase() ||
        e.name.trim().toLowerCase() === pb.name.trim().toLowerCase()
    );
    if (idx === -1) {
      pbStats.added += 1;
      nextPlaybooks.push({ ...pb, source: "custom", updatedAt: Date.now() });
      continue;
    }
    const existing = nextPlaybooks[idx];
    if (playbookSignature(existing) === playbookSignature(pb)) {
      pbStats.skipped += 1;
      continue;
    }
    if (overwrite) {
      pbStats.updated += 1;
      nextPlaybooks[idx] = { ...pb, id: existing.id, source: "custom", updatedAt: Date.now() };
    } else {
      pbStats.skipped += 1;
      conflicts.push({
        kind: "playbook",
        id: pb.id,
        name: pb.name,
        reason: `Playbook "${pb.name}" already exists with different definitions`
      });
    }
  }

  // 2. Merge Macros
  const sidecarMeta = readSidecarMacrosMeta(options.store);
  const existingMacros: MacroWorkflow[] = options.store.listMacros().map((m) => ({
    ...m,
    ...(sidecarMeta[m.id] ?? {})
  }));
  const macroStats: SkillPackSectionCounts = {
    added: 0,
    updated: 0,
    skipped: 0,
    total: pack.macros.length
  };
  const macrosToSave: Array<{
    mode: "add" | "update";
    targetId: string;
    macro: SkillPackMacro;
  }> = [];

  for (const m of pack.macros) {
    const normName = normalizeMacroTrigger(m.name);
    const normAlias = normalizeSlashAlias(m.slashAlias)?.toLowerCase();
    const match = existingMacros.find(
      (e) =>
        e.id.toLowerCase() === m.id.toLowerCase() ||
        normalizeMacroTrigger(e.name) === normName ||
        (normAlias !== undefined && normalizeSlashAlias(e.slashAlias)?.toLowerCase() === normAlias)
    );

    if (!match) {
      macroStats.added += 1;
      macrosToSave.push({ mode: "add", targetId: m.id, macro: m });
      existingMacros.push({
        id: m.id,
        name: m.name,
        triggers: m.triggers,
        commands: m.commands,
        templateCommands: m.templateCommands,
        params: m.params,
        description: m.description,
        slashAlias: m.slashAlias,
        hotkey: m.hotkey,
        schedule: m.schedule,
        createdAt: 0,
        updatedAt: 0,
        runCount: 0
      });
      continue;
    }

    if (macroSignature(match) === macroSignature(m)) {
      macroStats.skipped += 1;
      continue;
    }

    if (overwrite) {
      macroStats.updated += 1;
      macrosToSave.push({ mode: "update", targetId: match.id, macro: m });
    } else {
      macroStats.skipped += 1;
      conflicts.push({
        kind: "macro",
        id: m.id,
        name: m.name,
        reason: `Macro "${m.name}" conflicts with existing macro "${match.name}"`
      });
    }
  }

  // 3. Merge Workflows (including lossless WorkflowEngine definitions via engineSteps)
  const existingCustomWorkflows = loadCustomWorkflows({ ...pathOpts, store: options.store });
  const existingEngineRecords =
    options.existingEngineWorkflows ?? loadEngineWorkflowEntries(pathOpts);
  const existingEngineAsPack: SkillPackWorkflow[] = existingEngineRecords.map((ewf) => ({
    id: ewf.id,
    name: ewf.name,
    ...(ewf.description ? { description: ewf.description } : {}),
    triggers: [ewf.name],
    commands: [],
    engineSteps: ewf.steps,
    ...(ewf.defaultVars ? { defaultVars: ewf.defaultVars } : {})
  }));
  const existingCombined = [...existingCustomWorkflows];
  for (const ewf of existingEngineAsPack) {
    if (!existingCombined.some((w) => w.id.toLowerCase() === ewf.id.toLowerCase())) {
      existingCombined.push(ewf);
    }
  }

  const nextCustomWorkflows = [...existingCustomWorkflows];
  const engineWorkflowsToSave: EngineWorkflowRecord[] = [];
  const wfStats: SkillPackSectionCounts = {
    added: 0,
    updated: 0,
    skipped: 0,
    total: pack.workflows.length
  };

  for (const wf of pack.workflows) {
    const hasEngineSteps = Array.isArray(wf.engineSteps) && wf.engineSteps.length > 0;
    const normName = normalizeMacroTrigger(wf.name);
    const existingIdx = existingCombined.findIndex(
      (e) =>
        e.id.toLowerCase() === wf.id.toLowerCase() ||
        normalizeMacroTrigger(e.name) === normName
    );
    if (existingIdx === -1) {
      wfStats.added += 1;
      if (hasEngineSteps) {
        engineWorkflowsToSave.push({
          id: wf.id,
          name: wf.name,
          ...(wf.description ? { description: wf.description } : {}),
          ...(wf.defaultVars ? { defaultVars: wf.defaultVars } : {}),
          steps: wf.engineSteps!
        });
      }
      if (!hasEngineSteps || wf.commands.length > 0) {
        nextCustomWorkflows.push(wf);
      }
      continue;
    }
    const existing = existingCombined[existingIdx];
    if (workflowSignature(existing) === workflowSignature(wf)) {
      wfStats.skipped += 1;
      continue;
    }
    if (overwrite) {
      wfStats.updated += 1;
      if (hasEngineSteps) {
        engineWorkflowsToSave.push({
          id: existing.id,
          name: wf.name,
          ...(wf.description ? { description: wf.description } : {}),
          ...(wf.defaultVars ? { defaultVars: wf.defaultVars } : {}),
          steps: wf.engineSteps!
        });
      }
      const customIdx = nextCustomWorkflows.findIndex(
        (e) =>
          e.id.toLowerCase() === existing.id.toLowerCase() ||
          normalizeMacroTrigger(e.name) === normName
      );
      if (!hasEngineSteps || wf.commands.length > 0) {
        if (customIdx >= 0) {
          nextCustomWorkflows[customIdx] = { ...wf, id: existing.id };
        } else {
          nextCustomWorkflows.push({ ...wf, id: existing.id });
        }
      }
    } else {
      wfStats.skipped += 1;
      conflicts.push({
        kind: "workflow",
        id: wf.id,
        name: wf.name,
        reason: `Workflow "${wf.name}" already exists with different definitions`
      });
    }
  }

  if (!dryRun) {
    if (pbStats.added > 0 || pbStats.updated > 0) {
      saveCustomPlaybooks(nextPlaybooks, pathOpts);
    }

    for (const item of macrosToSave) {
      const { macro, targetId } = item;
      const sanitizedCommands = sanitizeMacroCommands(macro.commands);
      if (sanitizedCommands.length === 0) continue;

      const saved = options.store.saveMacro({
        id: targetId,
        name: macro.name,
        triggers: macro.triggers,
        commands: sanitizedCommands,
        templateCommands: macro.templateCommands,
        params: macro.params,
        description: macro.description
      });
      const meta = {
        ...(macro.slashAlias ? { slashAlias: macro.slashAlias } : {}),
        ...(macro.hotkey ? { hotkey: macro.hotkey } : {}),
        ...(macro.schedule ? { schedule: macro.schedule } : {})
      };
      if (options.onMacroSaved) {
        options.onMacroSaved(saved, meta);
      } else {
        writeSidecarMacrosMetaEntry(options.store, saved.id, meta);
      }
    }

    if (wfStats.added > 0 || wfStats.updated > 0) {
      saveCustomWorkflows(nextCustomWorkflows, { ...pathOpts, store: options.store });
      if (engineWorkflowsToSave.length > 0) {
        if (options.onEngineWorkflow) {
          for (const ewf of engineWorkflowsToSave) {
            options.onEngineWorkflow(ewf);
          }
        } else {
          saveEngineWorkflowEntries(engineWorkflowsToSave, { ...pathOpts, overwrite });
        }
      }
    }
  }

  if (conflicts.length > 0) {
    warnings.push(`${conflicts.length} existing item(s) skipped due to conflict (pass overwrite: true to replace).`);
  }

  const summary: SkillPackImportSummary = {
    packId: pack.id,
    packName: pack.name,
    packVersion: pack.version,
    dryRun,
    playbooks: pbStats,
    macros: macroStats,
    workflows: wfStats,
    totalAdded: pbStats.added + macroStats.added + wfStats.added,
    totalUpdated: pbStats.updated + macroStats.updated + wfStats.updated,
    totalSkipped: pbStats.skipped + macroStats.skipped + wfStats.skipped,
    conflicts
  };

  return {
    ok: true,
    dryRun,
    pack,
    summary,
    errors: [],
    warnings
  };
}
