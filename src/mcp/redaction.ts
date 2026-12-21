// High-Confidence Outbound Secret Redaction for MCP Responses
// IMPORTANT: Redaction operates strictly on cloned outbound views so internal
// DesktopSession.lastSnapshot retains raw element labels/values for AX matching.

import type { AxElement, DesktopSnapshot, WindowInfo } from "../core/types.js";

export const REDACTED_SECRET = "[REDACTED_SECRET]";

const IMAGE_DATA_URL_RE = /^data:image\/[a-z0-9.+-]+;base64,/i;

// Ordered from most-specific to more-general patterns
const PEM_PRIVATE_KEY_BLOCK_RE =
  /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----|$)/g;
const ANTHROPIC_KEY_RE = /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g;
const OPENAI_LIKE_KEY_RE = /\bsk-[A-Za-z0-9_-]{20,}\b/g;
const GITHUB_PAT_FINE_RE = /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g;
const GITHUB_CLASSIC_RE = /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g;
const AWS_ACCESS_KEY_RE = /\bAKIA[0-9A-Z]{16}\b/g;
const BEARER_TOKEN_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/gi;

/**
 * Redacts high-confidence secrets from an outbound string without altering ordinary prose.
 * Preserves base64 image data URLs intact so native MCP image blocks are never corrupted.
 */
export function redactSecretText(input: string): string {
  if (!input || input.length < 16) return input;
  if (IMAGE_DATA_URL_RE.test(input)) return input;

  return input
    .replace(PEM_PRIVATE_KEY_BLOCK_RE, REDACTED_SECRET)
    .replace(ANTHROPIC_KEY_RE, REDACTED_SECRET)
    .replace(OPENAI_LIKE_KEY_RE, REDACTED_SECRET)
    .replace(GITHUB_PAT_FINE_RE, REDACTED_SECRET)
    .replace(GITHUB_CLASSIC_RE, REDACTED_SECRET)
    .replace(AWS_ACCESS_KEY_RE, REDACTED_SECRET)
    .replace(BEARER_TOKEN_RE, `Bearer ${REDACTED_SECRET}`);
}

/**
 * Returns a redacted shallow clone of WindowInfo, leaving the original intact.
 * For privacy-blocked or incognito windows, clears `title` to "" and strips `bounds`
 * and coordinate fields (`x`, `y`, `width`, `height`) so protected window metadata
 * never leaks outbound. Ordinary window titles are passed through high-confidence
 * secret redaction regexes.
 */
export function redactWindowInfo<T extends WindowInfo>(win: T | null): T | null {
  if (!win) return null;
  if (win.privacyBlocked || win.isPrivateOrIncognito) {
    const {
      bounds: _dropBounds,
      x: _dropX,
      y: _dropY,
      width: _dropWidth,
      height: _dropHeight,
      ...rest
    } = win as T & { bounds?: unknown };
    return {
      ...rest,
      title: ""
    } as unknown as T;
  }
  return {
    ...win,
    title: redactSecretText(win.title)
  };
}

/**
 * Returns a redacted clone of a window list, applying `redactWindowInfo` to each entry
 * without mutating the input array or any original WindowInfo object.
 */
export function redactWindowList<T extends WindowInfo>(windows: readonly T[]): T[] {
  if (!Array.isArray(windows)) return [];
  return windows
    .map((w) => redactWindowInfo(w))
    .filter((w): w is T => w !== null);
}

/**
 * Returns a redacted shallow clone of an AxElement (label, value, and optional title redacted).
 * Never mutates the original element cached in DesktopSession.lastSnapshot.
 */
export function redactAxElement<T extends AxElement & { title?: string }>(el: T): T {
  const cloned: T = { ...el };
  if (typeof cloned.label === "string") {
    cloned.label = redactSecretText(cloned.label);
  }
  if (typeof cloned.value === "string") {
    cloned.value = redactSecretText(cloned.value);
  }
  if (typeof cloned.title === "string") {
    cloned.title = redactSecretText(cloned.title);
  }
  return cloned;
}

/**
 * Returns a redacted clone of DesktopSnapshot suitable for outbound MCP serialization.
 * Leaves the session's internal lastSnapshot completely untouched.
 */
export function redactDesktopSnapshot(snapshot: DesktopSnapshot): DesktopSnapshot {
  return {
    ...snapshot,
    frontmostWindow: redactWindowInfo(snapshot.frontmostWindow),
    ...(snapshot.targetWindow !== undefined
      ? { targetWindow: redactWindowInfo(snapshot.targetWindow) }
      : {}),
    windows: Array.isArray(snapshot.windows)
      ? redactWindowList(snapshot.windows)
      : [],
    elements: Array.isArray(snapshot.elements)
      ? snapshot.elements.map((el) => redactAxElement(el))
      : [],
    ...(snapshot.privacyBlocked
      ? {
          privacyBlocked: {
            ...snapshot.privacyBlocked,
            reason: redactSecretText(snapshot.privacyBlocked.reason)
          }
        }
      : {})
  };
}

/**
 * Deeply clones and redacts all string values in an outbound JSON-compatible payload
 * (used for opendive_history_query and other structured responses).
 */
export function redactUnknownOutbound<T>(value: T, seen = new WeakSet<object>()): T {
  if (typeof value === "string") {
    return redactSecretText(value) as T;
  }
  if (!value || typeof value !== "object") {
    return value;
  }
  if (seen.has(value as object)) {
    return value;
  }
  seen.add(value as object);

  if (Array.isArray(value)) {
    return value.map((item) => redactUnknownOutbound(item, seen)) as T;
  }

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = redactUnknownOutbound(v, seen);
  }
  return out as T;
}
