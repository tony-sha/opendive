// Privacy-Preserving Clipboard Context Reader & Secret Redaction Guard
// Reads local text clipboard via injectable `pbpaste` (or cross-platform fallback),
// strictly intercepts private keys, API tokens, JWTs, password-like strings, and
// protected/secure-input windows before anything can reach a model prompt.

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { evaluateAppGuardrailDetail, type AppGuardrailsConfig } from "./app-guardrails.js";
import { checkPrivacyShield } from "./safety.js";
import type { OpenDiveLanguage, WindowInfo } from "./types.js";

const execFileAsync = promisify(execFile);

export const DEFAULT_CLIPBOARD_MAX_LENGTH = 1500;
export const DEFAULT_CLIPBOARD_PREVIEW_LENGTH = 120;

export type ClipboardKind = "code" | "url" | "error" | "text";

export interface ClipboardContextAvailable {
  available: true;
  redacted: false;
  preview: string;
  text: string;
  charCount: number;
  kind: ClipboardKind;
  truncated: boolean;
}

export interface ClipboardContextUnavailable {
  available: false;
  redacted: boolean;
  reason: string;
}

export type ClipboardContext = ClipboardContextAvailable | ClipboardContextUnavailable;

export interface SensitiveDetectionResult {
  sensitive: boolean;
  reason?: string;
}

export type ExecClipboardCommandFn = (
  command: string,
  args: string[]
) => Promise<string> | string;

export interface ReadClipboardContextOptions {
  /** Direct clipboard text reader override (primarily for tests) */
  readClipboard?: () => Promise<string> | string;
  /** Injectable command runner (defaults to child_process execFile) */
  execCommand?: ExecClipboardCommandFn;
  /** Override command executable name (defaults to "pbpaste" on macOS) */
  command?: string;
  /** Override command arguments */
  commandArgs?: string[];
  /** Override platform detection */
  platform?: NodeJS.Platform;
  /** Frontmost window metadata for password-manager / incognito / secure-input checks */
  frontmostWindow?: WindowInfo | null;
  /** Whether Privacy Shield checks are enabled (defaults to true) */
  privacyShield?: boolean;
  /** Optional app guardrails config to block clipboard reads on blockedApps */
  guardrails?: AppGuardrailsConfig | null;
  /** Explicit secure-input state flag */
  hasSecureInput?: boolean;
  /** Maximum characters to include in returned `text` (defaults to 1500) */
  maxLength?: number;
  /** Maximum characters for single-line `preview` (defaults to 120) */
  previewLength?: number;
  /** Command execution timeout in ms (defaults to 1500) */
  timeoutMs?: number;
}

interface SecretRule {
  pattern: RegExp;
  reason: string;
}

const SECRET_RULES: ReadonlyArray<SecretRule> = [
  {
    pattern: /-----BEGIN\s+(?:[A-Z0-9\s-]+\s+)?PRIVATE\s+KEY(?:\s+BLOCK)?-----/i,
    reason: "Private key block detected in clipboard"
  },
  {
    pattern: /-----BEGIN\s+(?:OPENSSH|RSA|EC|DSA|ED25519|PGP)\s+PRIVATE\s+KEY(?:\s+BLOCK)?-----/i,
    reason: "Cryptographic private key detected in clipboard"
  },
  {
    pattern: /\bsk-(?:proj-|live-|test-|svcacct-|ant-[A-Za-z0-9-]+)?[A-Za-z0-9_-]{16,}\b/,
    reason: "API secret key (sk-...) detected in clipboard"
  },
  {
    pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
    reason: "GitHub personal access token detected in clipboard"
  },
  {
    pattern: /\bAIza[0-9A-Za-z_-]{25,}\b/,
    reason: "Google API key (AIza...) detected in clipboard"
  },
  {
    pattern: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/,
    reason: "Slack token (xox...) detected in clipboard"
  },
  {
    pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
    reason: "Cloud access key ID detected in clipboard"
  },
  {
    pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}\b/i,
    reason: "Bearer authorization token detected in clipboard"
  },
  {
    pattern: /\bAuthorization\s*:\s*(?:Bearer|Basic|Token)\s+\S{8,}/i,
    reason: "Authorization header credential detected in clipboard"
  },
  {
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/,
    reason: "JWT token detected in clipboard"
  },
  {
    pattern:
      /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqp):\/\/[^:\s/]+:[^@\s]+@[^\s]+/i,
    reason: "Database connection string with embedded credentials detected"
  },
  {
    pattern:
      /(?:^|[\s,{;])(?:api[_-]?key|secret[_-]?key|access[_-]?token|auth[_-]?token|private[_-]?key|client[_-]?secret|db_password|password|passwd)\s*[:=]\s*["']?[A-Za-z0-9._~+/=!@#$%^&*-]{8,}["']?/i,
    reason: "Credential assignment detected in clipboard"
  }
];

function looksLikePurePassword(trimmed: string): boolean {
  if (!trimmed || /\s/.test(trimmed)) return false;
  if (trimmed.length < 8 || trimmed.length > 96) return false;

  // Exclude common non-password single-token strings
  if (/^(?:https?|wss?|ftp|file):\/\//i.test(trimmed)) return false;
  if (/^(?:\/|~\/|\.\.?\/|[A-Za-z]:\\)/.test(trimmed)) return false;
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) return false;
  if (/^#?[0-9a-f]{6,8}$/i.test(trimmed)) return false;
  if (/^v?\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(trimmed)) return false;
  if (/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?Z?)?$/.test(trimmed)) return false;
  // Normal dotted/underscored/hyphenated identifiers or domain names without password symbols
  if (/^[A-Za-z0-9._-]+$/.test(trimmed) && !(/[A-Z]/.test(trimmed) && /[a-z]/.test(trimmed) && /\d/.test(trimmed))) {
    return false;
  }

  const hasLower = /[a-z]/.test(trimmed);
  const hasUpper = /[A-Z]/.test(trimmed);
  const hasDigit = /\d/.test(trimmed);
  const hasPasswordSpecial = /[!@#$%^&*+=?~`|\\/<>,;:(){}[\]_-]/.test(trimmed);
  const hasStrongSpecial = /[!@#$%^&*+=?~`|\\<>()[\]{};:]/.test(trimmed);

  const classCount =
    Number(hasLower) + Number(hasUpper) + Number(hasDigit) + Number(hasPasswordSpecial);

  if (classCount >= 4) return true;
  if (classCount >= 3 && hasStrongSpecial) return true;
  // High-entropy mixed-case alphanumeric password token (no dots/slashes) >= 12 chars
  if (
    hasLower &&
    hasUpper &&
    hasDigit &&
    trimmed.length >= 12 &&
    !/[./]/.test(trimmed)
  ) {
    return true;
  }

  return false;
}

/**
 * Checks whether clipboard text contains sensitive credentials or password-like secrets.
 */
export function detectSensitiveClipboard(text: string): SensitiveDetectionResult {
  const trimmed = text.trim();
  if (!trimmed) return { sensitive: false };

  for (const rule of SECRET_RULES) {
    if (rule.pattern.test(trimmed)) {
      return { sensitive: true, reason: rule.reason };
    }
  }

  if (looksLikePurePassword(trimmed)) {
    return {
      sensitive: true,
      reason: "Password-like string detected in clipboard"
    };
  }

  return { sensitive: false };
}

/**
 * Classifies sanitized clipboard content for UI badges and prompt framing.
 */
export function classifyClipboardKind(text: string): ClipboardKind {
  const trimmed = text.trim();
  if (!trimmed) return "text";

  if (/^(?:https?|wss?|ftp|file):\/\/\S+$/i.test(trimmed)) {
    return "url";
  }

  if (
    /\b(?:Error|TypeError|ReferenceError|SyntaxError|RangeError|ENOENT|ECONNREFUSED|EACCES|UnhandledPromiseRejection|Traceback \(most recent call last\)|Exception in thread|panic:|FATAL)\b/.test(
      trimmed
    ) ||
    /\bERR!(?:\s|$)/.test(trimmed) ||
    /^\s+at\s+.+\(\S+:\d+:\d+\)/m.test(trimmed) ||
    /\b(?:error|failed|exception|stack\s*trace)\s*[:\[]/i.test(trimmed) ||
    /\bHTTP\s+[45]\d\d\b/i.test(trimmed)
  ) {
    return "error";
  }

  if (
    /^(?:import|export)\s+.+(?:from\s+["']|[{*=])/m.test(trimmed) ||
    /^(?:const|let|var|function|async\s+function|class|interface|type|def|pub\s+fn|fn|func)\s+\w+/m.test(
      trimmed
    ) ||
    /=>\s*\{/.test(trimmed) ||
    /^\s*[{[][\s\S]*[}\]]\s*$/.test(trimmed) ||
    /^\s*(?:\$\s+)?(?:git|npm|pnpm|yarn|docker|kubectl|curl|npx|tsx|python3?|node)\s+/m.test(
      trimmed
    ) ||
    /<\/[A-Za-z][A-Za-z0-9-]*>/.test(trimmed)
  ) {
    return "code";
  }

  return "text";
}

function buildPreview(text: string, maxPreviewLength: number): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxPreviewLength) return normalized;
  if (maxPreviewLength <= 3) return normalized.slice(0, maxPreviewLength);
  return `${normalized.slice(0, maxPreviewLength - 3)}...`;
}

/**
 * Applies privacy redaction, length clamping, and kind classification to raw clipboard text.
 */
export function sanitizeClipboardText(
  rawText: string,
  options: Pick<
    ReadClipboardContextOptions,
    "frontmostWindow" | "privacyShield" | "hasSecureInput" | "maxLength" | "previewLength" | "guardrails"
  > = {}
): ClipboardContext {
  const privacyEnabled = options.privacyShield !== false;

  if (options.hasSecureInput || (privacyEnabled && options.frontmostWindow?.hasSecureInput)) {
    return {
      available: false,
      redacted: true,
      reason: "Secure input active — clipboard context withheld"
    };
  }

  if (options.frontmostWindow) {
    const shield = checkPrivacyShield(options.frontmostWindow, privacyEnabled);
    if (shield.blocked) {
      return {
        available: false,
        redacted: true,
        reason: shield.reason ?? "Protected application active — clipboard context withheld"
      };
    }
    if (options.guardrails) {
      const guardrail = evaluateAppGuardrailDetail(
        {
          appName: options.frontmostWindow.app,
          bundleId: options.frontmostWindow.bundleId,
          windowTitle: options.frontmostWindow.title
        },
        options.guardrails
      );
      if (guardrail.decision === "block") {
        return {
          available: false,
          redacted: true,
          reason: guardrail.reason ?? "Blocked by app guardrail — clipboard context withheld"
        };
      }
    }
  }

  const trimmed = rawText.trim();
  if (!trimmed) {
    return {
      available: false,
      redacted: false,
      reason: "Clipboard is empty"
    };
  }

  // Check full clipboard content BEFORE length truncation so trailing secrets are never missed.
  const sensitivity = detectSensitiveClipboard(trimmed);
  if (sensitivity.sensitive) {
    return {
      available: false,
      redacted: true,
      reason: sensitivity.reason ?? "Sensitive credential detected in clipboard"
    };
  }

  const maxLength = Math.max(1, options.maxLength ?? DEFAULT_CLIPBOARD_MAX_LENGTH);
  const previewLength = Math.max(1, options.previewLength ?? DEFAULT_CLIPBOARD_PREVIEW_LENGTH);
  const truncated = trimmed.length > maxLength;
  const boundedText = truncated ? trimmed.slice(0, maxLength) : trimmed;
  const kind = classifyClipboardKind(boundedText);

  return {
    available: true,
    redacted: false,
    preview: buildPreview(boundedText, previewLength),
    text: boundedText,
    charCount: trimmed.length,
    kind,
    truncated
  };
}

async function runDefaultClipboardCommand(
  platform: NodeJS.Platform,
  options: ReadClipboardContextOptions
): Promise<string> {
  const timeoutMs = options.timeoutMs ?? 1500;
  const exec =
    options.execCommand ??
    (async (cmd: string, args: string[]) => {
      const { stdout } = await execFileAsync(cmd, args, {
        encoding: "utf8",
        timeout: timeoutMs,
        maxBuffer: 1024 * 1024
      });
      return stdout;
    });

  if (options.command) {
    return await exec(options.command, options.commandArgs ?? []);
  }

  if (platform === "darwin") {
    return await exec("pbpaste", []);
  }
  if (platform === "win32") {
    return await exec("powershell", ["-NoProfile", "-Command", "Get-Clipboard -Raw"]);
  }
  if (platform === "linux") {
    try {
      return await exec("xclip", ["-o", "-selection", "clipboard"]);
    } catch {
      return await exec("wl-paste", ["--no-newline"]);
    }
  }

  throw new Error(`Unsupported clipboard platform: ${platform}`);
}

/**
 * Reads the local text clipboard safely with privacy shield & secret redaction.
 */
export async function readClipboardContext(
  options: ReadClipboardContextOptions = {}
): Promise<ClipboardContext> {
  const privacyEnabled = options.privacyShield !== false;

  if (options.hasSecureInput || (privacyEnabled && options.frontmostWindow?.hasSecureInput)) {
    return {
      available: false,
      redacted: true,
      reason: "Secure input active — clipboard context withheld"
    };
  }

  if (options.frontmostWindow) {
    const shield = checkPrivacyShield(options.frontmostWindow, privacyEnabled);
    if (shield.blocked) {
      return {
        available: false,
        redacted: true,
        reason: shield.reason ?? "Protected application active — clipboard context withheld"
      };
    }
    if (options.guardrails) {
      const guardrail = evaluateAppGuardrailDetail(
        {
          appName: options.frontmostWindow.app,
          bundleId: options.frontmostWindow.bundleId,
          windowTitle: options.frontmostWindow.title
        },
        options.guardrails
      );
      if (guardrail.decision === "block") {
        return {
          available: false,
          redacted: true,
          reason: guardrail.reason ?? "Blocked by app guardrail — clipboard context withheld"
        };
      }
    }
  }

  let raw = "";
  try {
    if (options.readClipboard) {
      raw = await options.readClipboard();
    } else {
      raw = await runDefaultClipboardCommand(options.platform ?? process.platform, options);
    }
  } catch (err) {
    return {
      available: false,
      redacted: false,
      reason: err instanceof Error ? err.message : "Failed to read clipboard"
    };
  }

  return sanitizeClipboardText(raw, options);
}

/**
 * Formats a short localized badge label for the UI composer pill.
 */
export function formatClipboardBadgeLabel(
  ctx: ClipboardContext,
  language: OpenDiveLanguage = "zh-CN"
): string | null {
  if (!ctx.available) return null;
  if (language === "en-US") {
    const kindMap: Record<ClipboardKind, string> = {
      error: "Error log",
      code: "Code snippet",
      url: "URL",
      text: "Text"
    };
    return `Clipboard · ${kindMap[ctx.kind]}`;
  }
  const kindMap: Record<ClipboardKind, string> = {
    error: "报错日志",
    code: "代码片段",
    url: "链接",
    text: "文本"
  };
  return `已感知剪贴板 · ${kindMap[ctx.kind]}`;
}

/**
 * Formats sanitized clipboard context for injection into Ask Screen or planner prompts.
 */
export function formatClipboardForPrompt(ctx: ClipboardContext): string {
  if (!ctx.available) return "";
  return [
    `## Sanitized Clipboard Context (kind=${ctx.kind}, chars=${ctx.charCount}${ctx.truncated ? ", truncated" : ""})`,
    "```",
    ctx.text,
    "```"
  ].join("\n");
}
