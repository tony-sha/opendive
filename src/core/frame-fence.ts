// DisplayFrameFence — Stale-Context & Stale-Click Barrier (inspired by Skydive)
// Issues monotonic frameEpoch tokens per captured frame and validates action preconditions
// before dispatching coordinate/element clicks or keyboard inputs.

import type { DesktopSnapshot } from "./types.js";

export interface FrameStateInput {
  appName: string;
  windowTitle: string;
  frameHash?: string;
  displayId?: number;
  timestamp?: number;
  bundleId?: string;
  windowId?: string;
}

export interface FrameFenceToken {
  epoch: number;
  appName: string;
  windowTitle: string;
  frameHash?: string;
  displayId?: number;
  timestamp: number;
  bundleId?: string;
  windowId?: string;
}

export type FencedActionKind =
  | "coordinate_click"
  | "element_click"
  | "drag"
  | "text_input"
  | "key_press"
  | "scroll"
  | "other";

export interface ValidateFenceOptions {
  /** Action category; defaults to "coordinate_click" */
  actionKind?: FencedActionKind;
  /**
   * When true, frameHash mismatches trigger stale_context rejection.
   * Defaults to true for coordinate_click / element_click / drag,
   * and false for text_input / key_press / scroll / other.
   */
  strictHashCheck?: boolean;
  /** Require expectedEpoch === currentEpoch regardless of state similarity (default false) */
  requireExactEpoch?: boolean;
  /** Minimum title similarity [0..1] to treat a window title update as non-drastic (default 0.45) */
  titleSimilarityThreshold?: number;
  /** Optional max token age in milliseconds */
  maxAgeMs?: number;
  /** Optional custom hash similarity comparator returning [0..1] */
  hashSimilarity?: (expectedHash: string, currentHash: string) => number;
  /** Similarity threshold below which frameHash is considered drastically mutated (default 0.6) */
  hashMutationThreshold?: number;
}

export type FenceRejectionCode = "stale_context" | "unknown_epoch";

export type FenceChangeKind =
  | "app_changed"
  | "window_changed"
  | "window_title_changed"
  | "frame_hash_mutated"
  | "display_changed"
  | "epoch_mismatch"
  | "epoch_expired"
  | "unknown_epoch";

export interface FenceValidationResult {
  ok: boolean;
  code?: FenceRejectionCode;
  changeKind?: FenceChangeKind;
  reason?: string;
  expectedEpoch: number;
  currentEpoch: number;
  titleSimilarity?: number;
}

export interface DisplayFrameFenceOptions {
  /** Maximum number of historical epoch tokens retained for validation (default 64) */
  historyLimit?: number;
}

const STRICT_HASH_DEFAULT_ACTIONS = new Set<FencedActionKind>([
  "coordinate_click",
  "element_click",
  "drag"
]);

function normalizeApp(name: string): string {
  return name.trim().toLowerCase();
}

function normalizeTitle(title: string): string {
  return title.trim().toLowerCase().replace(/\s+/g, " ");
}

function characterBigrams(text: string): Set<string> {
  const grams = new Set<string>();
  if (text.length < 2) {
    if (text) grams.add(text);
    return grams;
  }
  for (let i = 0; i < text.length - 1; i++) {
    grams.add(text.slice(i, i + 2));
  }
  return grams;
}

/**
 * Computes similarity [0..1] between two window titles, treating common
 * prefix/suffix extensions (e.g. unsaved indicators or search query suffixes)
 * as high-similarity same-window updates.
 */
export function computeTitleSimilarity(prevTitle: string, nextTitle: string): number {
  const a = normalizeTitle(prevTitle);
  const b = normalizeTitle(nextTitle);
  if (a === b) return 1;
  if (!a || !b) return 0;

  const shorter = a.length <= b.length ? a : b;
  const longer = a.length <= b.length ? b : a;
  if (shorter.length >= 3 && longer.startsWith(shorter)) {
    return 0.85;
  }

  const gramsA = characterBigrams(a);
  const gramsB = characterBigrams(b);
  let overlap = 0;
  for (const g of gramsA) {
    if (gramsB.has(g)) overlap += 1;
  }
  return Number(((2 * overlap) / Math.max(1, gramsA.size + gramsB.size)).toFixed(4));
}

/**
 * Monotonic epoch tracker and stale-action guard for desktop automation.
 */
export class DisplayFrameFence {
  private epochCounter = 0;
  private readonly historyLimit: number;
  private readonly tokens = new Map<number, FrameFenceToken>();
  private latestToken: FrameFenceToken | null = null;

  constructor(opts?: DisplayFrameFenceOptions) {
    this.historyLimit = Math.max(1, opts?.historyLimit ?? 64);
  }

  get currentEpoch(): number {
    return this.epochCounter;
  }

  get latest(): FrameFenceToken | null {
    return this.latestToken;
  }

  getToken(epoch: number): FrameFenceToken | undefined {
    return this.tokens.get(epoch);
  }

  /**
   * Records a newly observed frame and issues a monotonic FrameFenceToken.
   */
  recordFrame(state: FrameStateInput): FrameFenceToken {
    this.epochCounter += 1;
    const token: FrameFenceToken = {
      epoch: this.epochCounter,
      appName: state.appName,
      windowTitle: state.windowTitle,
      frameHash: state.frameHash,
      displayId: state.displayId,
      timestamp: state.timestamp ?? Date.now(),
      bundleId: state.bundleId,
      windowId: state.windowId
    };
    this.tokens.set(token.epoch, token);
    this.latestToken = token;

    if (this.tokens.size > this.historyLimit) {
      const oldestKey = this.tokens.keys().next().value;
      if (oldestKey !== undefined) {
        this.tokens.delete(oldestKey);
      }
    }

    return token;
  }

  /**
   * Convenience wrapper to record a DesktopSnapshot directly.
   */
  recordSnapshot(snapshot: DesktopSnapshot): FrameFenceToken {
    const effectiveWin = snapshot.targetWindow ?? snapshot.frontmostWindow;
    return this.recordFrame({
      appName: effectiveWin?.app ?? "",
      windowTitle: effectiveWin?.title ?? "",
      bundleId: effectiveWin?.bundleId,
      windowId: effectiveWin?.id,
      frameHash: snapshot.frameHash,
      displayId: snapshot.displayId,
      timestamp: snapshot.timestamp
    });
  }

  /**
   * Validates whether an action planned against `expectedEpoch` is still safe to execute
   * under `currentState` (or the latest recorded frame if `currentState` is omitted).
   */
  validateBeforeAction(
    expectedEpoch: number,
    currentState?: FrameStateInput,
    opts?: ValidateFenceOptions
  ): FenceValidationResult {
    const currentEpoch = this.epochCounter;
    const actionKind = opts?.actionKind ?? "coordinate_click";
    const strictHashCheck =
      opts?.strictHashCheck ?? STRICT_HASH_DEFAULT_ACTIONS.has(actionKind);
    const titleThreshold = opts?.titleSimilarityThreshold ?? 0.45;
    const hashMutationThreshold = opts?.hashMutationThreshold ?? 0.6;

    if (!Number.isInteger(expectedEpoch) || expectedEpoch < 1 || expectedEpoch > currentEpoch) {
      return {
        ok: false,
        code: "unknown_epoch",
        changeKind: "unknown_epoch",
        reason: `Frame epoch ${expectedEpoch} has not been issued (currentEpoch=${currentEpoch}).`,
        expectedEpoch,
        currentEpoch
      };
    }

    const expectedToken = this.tokens.get(expectedEpoch);
    if (!expectedToken) {
      return {
        ok: false,
        code: "stale_context",
        changeKind: "epoch_expired",
        reason: `Frame epoch ${expectedEpoch} was evicted from fence history (currentEpoch=${currentEpoch}).`,
        expectedEpoch,
        currentEpoch
      };
    }

    if (opts?.requireExactEpoch && expectedEpoch !== currentEpoch) {
      return {
        ok: false,
        code: "stale_context",
        changeKind: "epoch_mismatch",
        reason: `Expected frame epoch ${expectedEpoch}, but current epoch is ${currentEpoch}.`,
        expectedEpoch,
        currentEpoch
      };
    }

    const current: FrameStateInput = currentState ?? this.latestToken ?? expectedToken;

    if (
      opts?.maxAgeMs !== undefined &&
      (current.timestamp ?? Date.now()) - expectedToken.timestamp > opts.maxAgeMs
    ) {
      return {
        ok: false,
        code: "stale_context",
        changeKind: "epoch_expired",
        reason: `Frame token epoch ${expectedEpoch} exceeded maxAgeMs=${opts.maxAgeMs}.`,
        expectedEpoch,
        currentEpoch
      };
    }

    if (
      expectedToken.displayId !== undefined &&
      current.displayId !== undefined &&
      expectedToken.displayId !== current.displayId
    ) {
      return {
        ok: false,
        code: "stale_context",
        changeKind: "display_changed",
        reason: `Active display changed from ${expectedToken.displayId} to ${current.displayId}.`,
        expectedEpoch,
        currentEpoch
      };
    }

    const expectedApp = normalizeApp(expectedToken.appName);
    const currentApp = normalizeApp(current.appName);
    if (expectedApp !== currentApp) {
      return {
        ok: false,
        code: "stale_context",
        changeKind: "app_changed",
        reason: `Foreground app changed from "${expectedToken.appName}" to "${current.appName}".`,
        expectedEpoch,
        currentEpoch
      };
    }

    if (
      expectedToken.bundleId &&
      current.bundleId &&
      expectedToken.bundleId !== current.bundleId
    ) {
      return {
        ok: false,
        code: "stale_context",
        changeKind: "app_changed",
        reason: `Foreground bundleId changed from "${expectedToken.bundleId}" to "${current.bundleId}".`,
        expectedEpoch,
        currentEpoch
      };
    }

    if (
      expectedToken.windowId &&
      current.windowId &&
      expectedToken.windowId !== current.windowId
    ) {
      return {
        ok: false,
        code: "stale_context",
        changeKind: "window_changed",
        reason: `Target window changed from "${expectedToken.windowId}" to "${current.windowId}".`,
        expectedEpoch,
        currentEpoch
      };
    }

    const titleSimilarity = computeTitleSimilarity(
      expectedToken.windowTitle,
      current.windowTitle
    );
    if (titleSimilarity < titleThreshold) {
      return {
        ok: false,
        code: "stale_context",
        changeKind: "window_title_changed",
        reason: `Window title changed drastically from "${expectedToken.windowTitle}" to "${current.windowTitle}" (similarity=${titleSimilarity.toFixed(2)}).`,
        expectedEpoch,
        currentEpoch,
        titleSimilarity
      };
    }

    if (
      strictHashCheck &&
      expectedToken.frameHash &&
      current.frameHash &&
      expectedToken.frameHash !== current.frameHash
    ) {
      const hashSim = opts?.hashSimilarity
        ? opts.hashSimilarity(expectedToken.frameHash, current.frameHash)
        : 0;
      if (hashSim < hashMutationThreshold) {
        return {
          ok: false,
          code: "stale_context",
          changeKind: "frame_hash_mutated",
          reason: `Frame hash mutated between epoch ${expectedEpoch} (${expectedToken.frameHash}) and current state (${current.frameHash}).`,
          expectedEpoch,
          currentEpoch,
          titleSimilarity
        };
      }
    }

    return {
      ok: true,
      expectedEpoch,
      currentEpoch,
      titleSimilarity
    };
  }

  reset(): void {
    this.epochCounter = 0;
    this.tokens.clear();
    this.latestToken = null;
  }
}
