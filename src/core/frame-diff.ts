// Zero-Dependency Frame Differential Self-Healing & 2x Zoom Crop Coordinate Mapping

import crypto from "node:crypto";
import type { CropRegion, DesktopSnapshot, Point } from "./types.js";

export interface PixelBufferLike {
  width: number;
  height: number;
  data: Uint8Array | Uint8ClampedArray;
  channels?: number;
}

export interface FrameDiffOptions {
  /** Optional injectable pixel comparator returning similarity in [0, 1] or FrameDiffResult */
  pixelComparator?: (prevDataUrl: string, nextDataUrl: string) => number | FrameDiffResult;
  /** Optional pre-decoded pixel buffers for direct pixel comparison */
  prevPixels?: PixelBufferLike;
  nextPixels?: PixelBufferLike;
  /** Optional bridge frame hashes (e.g. ScreenCaptureKit lastSampleHash) */
  prevFrameHash?: string | null;
  nextFrameHash?: string | null;
  /** Optional structural AX + window hashes for JPEG entropy-shift resilience */
  prevStructuralHash?: string | null;
  nextStructuralHash?: string | null;
  /** Number of strided samples for fast zero-dependency comparison (default 1536) */
  sampleCount?: number;
}

export interface FrameDiffResult {
  similarity: number;
  diffRatio: number;
  method: "exact" | "pixel_comparator" | "pixel_buffer" | "frame_hash" | "structural_fingerprint" | "base64_sample" | "empty";
  elapsedMs: number;
  prevLength: number;
  nextLength: number;
  entropyDelta: number;
}

export type RecoveryStrategy = "none" | "retry_cgevent" | "zoom_crop_2x" | "ask_user";

export interface StallTrackerOptions {
  /** Similarity >= stallThreshold counts as stalled / unchanged (default 0.96) */
  stallThreshold?: number;
  /** Consecutive stalls before suggesting retry_cgevent (default 1) */
  retryAfterStalls?: number;
  /** Consecutive stalls before suggesting zoom_crop_2x (default 2) */
  zoomAfterStalls?: number;
  /** Consecutive stalls before escalating to ask_user (default 3) */
  askUserAfterStalls?: number;
  /** Optional injectable pixel comparator forwarded to computeFrameSimilarity */
  pixelComparator?: FrameDiffOptions["pixelComparator"];
}

export interface StallObservationInput {
  prevDataUrl?: string | null;
  nextDataUrl?: string | null;
  prevFrameHash?: string | null;
  nextFrameHash?: string | null;
  prevStructuralHash?: string | null;
  nextStructuralHash?: string | null;
  prevPixels?: PixelBufferLike;
  nextPixels?: PixelBufferLike;
  action?: string;
  targetX?: number;
  targetY?: number;
  similarityOverride?: number;
}

export interface StallEvaluation {
  similarity: number;
  stalled: boolean;
  consecutiveStalls: number;
  strategy: RecoveryStrategy;
  reason: string;
  action?: string;
  target?: Point;
}

export interface ZoomCropRegion extends CropRegion {
  zoomFactor: number;
  screenWidth: number;
  screenHeight: number;
  targetX: number;
  targetY: number;
  imageWidth: number;
  imageHeight: number;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

function extractDataUrlPayload(dataUrl: string): string {
  const commaIdx = dataUrl.indexOf(",");
  if (commaIdx !== -1 && commaIdx < 128 && dataUrl.startsWith("data:")) {
    return dataUrl.slice(commaIdx + 1);
  }
  return dataUrl;
}

function comparePixelBuffers(
  prev: PixelBufferLike,
  next: PixelBufferLike,
  sampleCount: number
): number {
  if (prev.width !== next.width || prev.height !== next.height) {
    const areaA = Math.max(1, prev.width * prev.height);
    const areaB = Math.max(1, next.width * next.height);
    return clamp01((Math.min(areaA, areaB) / Math.max(areaA, areaB)) * 0.5);
  }
  const channels = Math.max(1, prev.channels ?? 4);
  const totalPixels = Math.min(
    Math.floor(prev.data.length / channels),
    Math.floor(next.data.length / channels)
  );
  if (totalPixels <= 0) return 0;

  const samples = Math.min(totalPixels, Math.max(16, sampleCount));
  const step = totalPixels / samples;
  let totalDiff = 0;

  for (let i = 0; i < samples; i++) {
    const pxIdx = Math.min(totalPixels - 1, Math.floor(i * step)) * channels;
    const compareChannels = Math.min(3, channels);
    let pxDiff = 0;
    for (let c = 0; c < compareChannels; c++) {
      pxDiff += Math.abs(prev.data[pxIdx + c] - next.data[pxIdx + c]);
    }
    totalDiff += pxDiff / (compareChannels * 255);
  }

  return clamp01(1 - totalDiff / samples);
}

/**
 * Computes fast zero-dependency visual similarity in [0, 1] between two frame data URLs
 * (or optional injected pixel buffers / comparator) in well under 5ms.
 */
export function computeFrameDiff(
  prevDataUrl: string | undefined | null,
  nextDataUrl: string | undefined | null,
  options: FrameDiffOptions = {}
): FrameDiffResult {
  const start = performance.now();
  const prevStr = typeof prevDataUrl === "string" ? prevDataUrl : "";
  const nextStr = typeof nextDataUrl === "string" ? nextDataUrl : "";

  if (!prevStr || !nextStr) {
    return {
      similarity: 0,
      diffRatio: 1,
      method: "empty",
      elapsedMs: Math.max(0, performance.now() - start),
      prevLength: prevStr.length,
      nextLength: nextStr.length,
      entropyDelta: 0
    };
  }

  if (options.pixelComparator) {
    const raw = options.pixelComparator(prevStr, nextStr);
    if (typeof raw === "number") {
      const similarity = clamp01(raw);
      return {
        similarity,
        diffRatio: 1 - similarity,
        method: "pixel_comparator",
        elapsedMs: Math.max(0, performance.now() - start),
        prevLength: prevStr.length,
        nextLength: nextStr.length,
        entropyDelta: 0
      };
    }
    const similarity = clamp01(raw.similarity);
    return {
      ...raw,
      similarity,
      diffRatio: 1 - similarity,
      method: "pixel_comparator",
      elapsedMs: Math.max(0, performance.now() - start)
    };
  }

  const sampleCount = Math.max(64, Math.min(8192, options.sampleCount ?? 1536));

  if (options.prevPixels && options.nextPixels) {
    const similarity = comparePixelBuffers(options.prevPixels, options.nextPixels, sampleCount);
    return {
      similarity,
      diffRatio: 1 - similarity,
      method: "pixel_buffer",
      elapsedMs: Math.max(0, performance.now() - start),
      prevLength: prevStr.length,
      nextLength: nextStr.length,
      entropyDelta: 0
    };
  }

  if (
    options.prevFrameHash &&
    options.nextFrameHash &&
    options.prevFrameHash === options.nextFrameHash
  ) {
    return {
      similarity: 1,
      diffRatio: 0,
      method: "frame_hash",
      elapsedMs: Math.max(0, performance.now() - start),
      prevLength: prevStr.length,
      nextLength: nextStr.length,
      entropyDelta: 0
    };
  }

  const payloadA = extractDataUrlPayload(prevStr);
  const payloadB = extractDataUrlPayload(nextStr);

  if (payloadA.length === 0 || payloadB.length === 0) {
    return {
      similarity: 0,
      diffRatio: 1,
      method: "empty",
      elapsedMs: Math.max(0, performance.now() - start),
      prevLength: payloadA.length,
      nextLength: payloadB.length,
      entropyDelta: 0
    };
  }

  if (payloadA === payloadB) {
    return {
      similarity: 1,
      diffRatio: 0,
      method: "exact",
      elapsedMs: Math.max(0, performance.now() - start),
      prevLength: payloadA.length,
      nextLength: payloadB.length,
      entropyDelta: 0
    };
  }

  const minLen = Math.min(payloadA.length, payloadB.length);
  const maxLen = Math.max(payloadA.length, payloadB.length);
  const lenRatio = minLen / maxLen;

  // Fast strided sampling over payload + 64-bin byte histogram & Shannon entropy
  const samples = Math.min(minLen, sampleCount);
  const stepA = payloadA.length / samples;
  const stepB = payloadB.length / samples;
  const histA = new Uint32Array(64);
  const histB = new Uint32Array(64);
  let positionalMatches = 0;

  for (let i = 0; i < samples; i++) {
    const idxMin = Math.min(minLen - 1, Math.floor((i * minLen) / samples));
    const idxA = Math.min(payloadA.length - 1, Math.floor(i * stepA));
    const idxB = Math.min(payloadB.length - 1, Math.floor(i * stepB));

    if (payloadA.charCodeAt(idxMin) === payloadB.charCodeAt(idxMin)) {
      positionalMatches += 1;
    }

    histA[payloadA.charCodeAt(idxA) & 63] += 1;
    histB[payloadB.charCodeAt(idxB) & 63] += 1;
  }

  const positionalSim = positionalMatches / samples;

  // Histogram L1 similarity & Shannon entropy delta
  let l1Diff = 0;
  let entropyA = 0;
  let entropyB = 0;
  for (let b = 0; b < 64; b++) {
    const pA = histA[b] / samples;
    const pB = histB[b] / samples;
    l1Diff += Math.abs(pA - pB);
    if (pA > 0) entropyA -= pA * Math.log2(pA);
    if (pB > 0) entropyB -= pB * Math.log2(pB);
  }

  const histSim = clamp01(1 - 0.5 * l1Diff);
  const entropyDelta = Math.abs(entropyA - entropyB);
  const entropySim = clamp01(1 - entropyDelta / 6);

  const structuralUnchanged = Boolean(
    options.prevStructuralHash &&
      options.nextStructuralHash &&
      options.prevStructuralHash === options.nextStructuralHash
  );

  // When AX tree + window bounds are identical and JPEG byte distribution/length barely moved,
  // compensate for JPEG entropy-coding bit shifts so static screens reliably register as stalled.
  if (structuralUnchanged && lenRatio >= 0.985 && histSim >= 0.96 && entropyDelta <= 0.15) {
    const boostedSimilarity = clamp01(Math.max(0.97, 0.5 * histSim + 0.35 * lenRatio + 0.15 * entropySim));
    return {
      similarity: boostedSimilarity,
      diffRatio: 1 - boostedSimilarity,
      method: "structural_fingerprint",
      elapsedMs: Math.max(0, performance.now() - start),
      prevLength: payloadA.length,
      nextLength: payloadB.length,
      entropyDelta
    };
  }

  const similarity = clamp01(
    0.6 * positionalSim + 0.2 * histSim + 0.15 * lenRatio + 0.05 * entropySim
  );

  return {
    similarity,
    diffRatio: 1 - similarity,
    method: "base64_sample",
    elapsedMs: Math.max(0, performance.now() - start),
    prevLength: payloadA.length,
    nextLength: payloadB.length,
    entropyDelta
  };
}

/**
 * Computes a deterministic structural hash from frontmost window + visible AX elements
 * (ignoring volatile image encoding noise) for reliable static-screen stall detection.
 */
export function computeStructuralSnapshotHash(snap: DesktopSnapshot): string {
  const hash = crypto.createHash("sha1");
  const win = snap.frontmostWindow;
  hash.update(
    win
      ? `win:${win.id}:${win.app}:${win.bundleId ?? ""}:${win.title}:${win.x},${win.y},${win.width},${win.height}`
      : "win:none"
  );
  if (snap.privacyBlocked) {
    hash.update(`|priv:${snap.privacyBlocked.app}:${snap.privacyBlocked.reason}`);
  }
  const els = snap.elements
    .slice(0, 50)
    .map((e) => `${e.id}:${e.role}:${e.label}:${e.value ?? ""}:${e.x},${e.y},${e.width},${e.height}`)
    .join(";");
  hash.update(`|els:${snap.elements.length}:${els}`);
  return hash.digest("hex");
}

/**
 * Returns similarity score in [0, 1] between two frame data URLs (1 = identical).
 */
export function computeFrameSimilarity(
  prevDataUrl: string | undefined | null,
  nextDataUrl: string | undefined | null,
  options: FrameDiffOptions = {}
): number {
  return computeFrameDiff(prevDataUrl, nextDataUrl, options).similarity;
}

/**
 * Tracks consecutive post-action frame stalls and escalates self-healing strategies:
 *   1st stall -> retry_cgevent
 *   2nd stall -> zoom_crop_2x
 *   3rd+ stall -> ask_user
 */
export class StallRecoveryTracker {
  private readonly stallThreshold: number;
  private readonly retryAfterStalls: number;
  private readonly zoomAfterStalls: number;
  private readonly askUserAfterStalls: number;
  private readonly pixelComparator?: FrameDiffOptions["pixelComparator"];
  private consecutiveStalls = 0;
  private lastEvaluation: StallEvaluation | null = null;

  constructor(options: StallTrackerOptions = {}) {
    this.stallThreshold = clamp01(options.stallThreshold ?? 0.96);
    this.retryAfterStalls = Math.max(1, Math.floor(options.retryAfterStalls ?? 1));
    this.zoomAfterStalls = Math.max(
      this.retryAfterStalls + 1,
      Math.floor(options.zoomAfterStalls ?? 2)
    );
    this.askUserAfterStalls = Math.max(
      this.zoomAfterStalls + 1,
      Math.floor(options.askUserAfterStalls ?? 3)
    );
    this.pixelComparator = options.pixelComparator;
  }

  getStallCount(): number {
    return this.consecutiveStalls;
  }

  getLastEvaluation(): StallEvaluation | null {
    return this.lastEvaluation;
  }

  reset(): void {
    this.consecutiveStalls = 0;
    this.lastEvaluation = null;
  }

  record(
    prevDataUrl: string | undefined | null,
    nextDataUrl: string | undefined | null,
    context?: { action?: string; targetX?: number; targetY?: number; similarityOverride?: number }
  ): StallEvaluation {
    return this.recordActionOutcome({
      prevDataUrl,
      nextDataUrl,
      action: context?.action,
      targetX: context?.targetX,
      targetY: context?.targetY,
      similarityOverride: context?.similarityOverride
    });
  }

  recordActionOutcome(input: StallObservationInput): StallEvaluation {
    const similarity =
      typeof input.similarityOverride === "number"
        ? clamp01(input.similarityOverride)
        : computeFrameSimilarity(input.prevDataUrl, input.nextDataUrl, {
            pixelComparator: this.pixelComparator,
            prevFrameHash: input.prevFrameHash,
            nextFrameHash: input.nextFrameHash,
            prevStructuralHash: input.prevStructuralHash,
            nextStructuralHash: input.nextStructuralHash,
            prevPixels: input.prevPixels,
            nextPixels: input.nextPixels
          });

    const target =
      typeof input.targetX === "number" && typeof input.targetY === "number"
        ? { x: Math.round(input.targetX), y: Math.round(input.targetY) }
        : undefined;

    if (similarity < this.stallThreshold) {
      this.consecutiveStalls = 0;
      const evalResult: StallEvaluation = {
        similarity,
        stalled: false,
        consecutiveStalls: 0,
        strategy: "none",
        reason: `Frame changed meaningfully (similarity=${similarity.toFixed(3)} < ${this.stallThreshold})`,
        action: input.action,
        target
      };
      this.lastEvaluation = evalResult;
      return evalResult;
    }

    this.consecutiveStalls += 1;

    let strategy: RecoveryStrategy = "none";
    let reason = `Frame unchanged (similarity=${similarity.toFixed(3)}, consecutiveStalls=${this.consecutiveStalls})`;

    if (this.consecutiveStalls >= this.askUserAfterStalls) {
      strategy = "ask_user";
      reason = `Screen remained stalled ${this.consecutiveStalls} times; escalate to ask_user`;
    } else if (this.consecutiveStalls >= this.zoomAfterStalls) {
      strategy = "zoom_crop_2x";
      reason = `Screen remained stalled ${this.consecutiveStalls} times; escalate to 2x zoom crop re-localization`;
    } else if (this.consecutiveStalls >= this.retryAfterStalls) {
      strategy = "retry_cgevent";
      reason = `Screen unchanged after action (stall #${this.consecutiveStalls}); retry via CGEvent`;
    }

    const evalResult: StallEvaluation = {
      similarity,
      stalled: true,
      consecutiveStalls: this.consecutiveStalls,
      strategy,
      reason,
      action: input.action,
      target
    };
    this.lastEvaluation = evalResult;
    return evalResult;
  }
}

/**
 * Computes a clamped zoom crop region centered as closely as possible around
 * `(targetX, targetY)` within logical screen bounds `(screenW, screenH)`.
 */
export function computeZoomCropRegion(
  targetX: number,
  targetY: number,
  screenW: number,
  screenH: number,
  zoomFactor = 2
): ZoomCropRegion {
  const safeScreenW = Math.max(1, Math.round(screenW));
  const safeScreenH = Math.max(1, Math.round(screenH));
  const safeZoom = Number.isFinite(zoomFactor) && zoomFactor > 1 ? zoomFactor : 1;

  const clampedTargetX = Math.max(0, Math.min(safeScreenW, targetX));
  const clampedTargetY = Math.max(0, Math.min(safeScreenH, targetY));

  const cropWidth = Math.max(1, Math.min(safeScreenW, Math.round(safeScreenW / safeZoom)));
  const cropHeight = Math.max(1, Math.min(safeScreenH, Math.round(safeScreenH / safeZoom)));

  const maxX = Math.max(0, safeScreenW - cropWidth);
  const maxY = Math.max(0, safeScreenH - cropHeight);

  const rawX = Math.round(clampedTargetX - cropWidth / 2);
  const rawY = Math.round(clampedTargetY - cropHeight / 2);

  const x = Math.max(0, Math.min(maxX, rawX));
  const y = Math.max(0, Math.min(maxY, rawY));

  return {
    x,
    y,
    width: cropWidth,
    height: cropHeight,
    imageWidth: Math.round(cropWidth * safeZoom),
    imageHeight: Math.round(cropHeight * safeZoom),
    zoomFactor: safeZoom,
    screenWidth: safeScreenW,
    screenHeight: safeScreenH,
    targetX: Math.round(clampedTargetX),
    targetY: Math.round(clampedTargetY)
  };
}

/**
 * Maps a point `(cropX, cropY)` inside a zoomed crop image back to exact full
 * logical screen coordinates, clamped to the crop region / screen bounds.
 */
export function mapZoomCropPointToLogical(
  cropX: number,
  cropY: number,
  region: CropRegion & { zoomFactor?: number; screenWidth?: number; screenHeight?: number }
): Point {
  const zoom = region.zoomFactor && region.zoomFactor > 0 ? region.zoomFactor : 1;
  const imgW =
    region.imageWidth && region.imageWidth > 0 ? region.imageWidth : region.width * zoom;
  const imgH =
    region.imageHeight && region.imageHeight > 0 ? region.imageHeight : region.height * zoom;

  const clampedCropX = Math.max(0, Math.min(imgW, cropX));
  const clampedCropY = Math.max(0, Math.min(imgH, cropY));

  const scaleX = region.width / Math.max(1, imgW);
  const scaleY = region.height / Math.max(1, imgH);

  let logicalX = Math.round(region.x + clampedCropX * scaleX);
  let logicalY = Math.round(region.y + clampedCropY * scaleY);

  if (region.screenWidth && region.screenWidth > 0) {
    logicalX = Math.max(0, Math.min(region.screenWidth, logicalX));
  }
  if (region.screenHeight && region.screenHeight > 0) {
    logicalY = Math.max(0, Math.min(region.screenHeight, logicalY));
  }

  return { x: logicalX, y: logicalY };
}

/**
 * Inverse helper: maps a full logical screen coordinate into zoomed crop image coordinates.
 */
export function mapLogicalPointToZoomCrop(
  logicalX: number,
  logicalY: number,
  region: CropRegion & { zoomFactor?: number }
): Point {
  const zoom = region.zoomFactor && region.zoomFactor > 0 ? region.zoomFactor : 1;
  const imgW =
    region.imageWidth && region.imageWidth > 0 ? region.imageWidth : region.width * zoom;
  const imgH =
    region.imageHeight && region.imageHeight > 0 ? region.imageHeight : region.height * zoom;

  const scaleX = imgW / Math.max(1, region.width);
  const scaleY = imgH / Math.max(1, region.height);

  return {
    x: Math.round((logicalX - region.x) * scaleX),
    y: Math.round((logicalY - region.y) * scaleY)
  };
}
