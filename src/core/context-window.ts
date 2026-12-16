// Context Window Pruning & diff_box Change Region Tracking (inspired by Freefall)
// 1. Prunes older full-resolution vision frames in multi-turn conversations, replacing
//    stale screenshots with concise text summaries to cap token growth.
// 2. Estimates the changed screen bounding box (diffBox) from AX deltas + last action point.

import { diffAxElements } from "./ax-diff.js";
import type { AxElement, CropRegion, OpenDiveLanguage, Point } from "./types.js";

export interface ConversationFrameMeta {
  turn?: number;
  app?: string;
  windowTitle?: string;
  action?: string;
  summary?: string;
}

export interface ConversationContentPart {
  type?: string;
  text?: string;
  image_url?: string | { url: string; detail?: string };
  source?: { type?: string; media_type?: string; data?: string; url?: string };
  inlineData?: { mimeType?: string; data?: string };
  inline_data?: { mime_type?: string; data?: string };
  [key: string]: unknown;
}

export interface ConversationMessage {
  role: string;
  content: string | ConversationContentPart[];
  frameDataUrl?: string;
  imageDataUrl?: string;
  frameSummary?: string;
  meta?: ConversationFrameMeta;
  [key: string]: unknown;
}

export interface PruneFramesOptions {
  /** Optional custom summarizer for pruned image frames */
  summarizePrunedFrame?: (
    msg: ConversationMessage,
    messageIndex: number,
    frameOrdinal: number
  ) => string;
  /** Language for default pruned-frame placeholder text (default "zh-CN") */
  language?: OpenDiveLanguage;
}

export interface PruneFramesStats<T extends ConversationMessage = ConversationMessage> {
  messages: T[];
  totalFrames: number;
  keptFrames: number;
  prunedFrames: number;
  estimatedSavedChars: number;
}

export interface DiffBoundingBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ChangeBoundingBoxOptions {
  /** Last executed action coordinates in logical screen space */
  lastActionPoint?: Point;
  /** Padding around changed AX union box in logical px (default 24) */
  padding?: number;
  /** Radius around lastActionPoint when combined with AX diff (default 40) */
  actionPointRadius?: number;
  /** Radius around lastActionPoint when no AX delta was observed (default 120) */
  fallbackActionRadius?: number;
  /** Minimum diffBox width/height before screen clamping (default 64) */
  minSize?: number;
  /** Language for promptHint (default "zh-CN") */
  language?: OpenDiveLanguage;
}

export interface ChangeBoundingBoxResult {
  diffBox: DiffBoundingBox | null;
  addedCount: number;
  removedCount: number;
  changedCount: number;
  changedElementIds: string[];
  areaRatio: number;
  source: "ax_diff" | "ax_diff+action_point" | "action_point" | "none";
  promptHint: string;
}

function isImageContentPart(part: unknown): part is ConversationContentPart {
  if (!part || typeof part !== "object") return false;
  const p = part as ConversationContentPart;
  if (p.type === "image_url" || p.type === "input_image" || p.type === "image") {
    return true;
  }
  if (p.inlineData && typeof p.inlineData === "object") return true;
  if (p.inline_data && typeof p.inline_data === "object") return true;
  return false;
}

function estimatePartCharSize(part: ConversationContentPart): number {
  if (typeof part.image_url === "string") return part.image_url.length;
  if (part.image_url && typeof part.image_url === "object" && typeof part.image_url.url === "string") {
    return part.image_url.url.length;
  }
  if (part.source && typeof part.source.data === "string") return part.source.data.length;
  if (part.source && typeof part.source.url === "string") return part.source.url.length;
  if (part.inlineData && typeof part.inlineData.data === "string") return part.inlineData.data.length;
  if (part.inline_data && typeof part.inline_data.data === "string") return part.inline_data.data.length;
  return 0;
}

function buildDefaultPrunedSummary(
  msg: ConversationMessage,
  frameOrdinal: number,
  lang: OpenDiveLanguage
): string {
  if (msg.frameSummary?.trim()) {
    return `[${msg.frameSummary.trim()}]`;
  }
  if (msg.meta?.summary?.trim()) {
    return `[${msg.meta.summary.trim()}]`;
  }

  const details: string[] = [];
  if (msg.meta?.turn !== undefined) details.push(`turn=${msg.meta.turn}`);
  if (msg.meta?.app) details.push(`app=${msg.meta.app}`);
  if (msg.meta?.windowTitle) details.push(`window="${msg.meta.windowTitle}"`);
  if (msg.meta?.action) details.push(`action=${msg.meta.action}`);

  const detailStr = details.length > 0 ? ` (${details.join(", ")})` : "";
  return lang === "en-US"
    ? `[Previous screenshot #${frameOrdinal} omitted${detailStr} to save context tokens]`
    : `[历史截图 #${frameOrdinal} 已省略${detailStr}，仅保留最近画面状态]`;
}

interface FrameLocation {
  msgIndex: number;
  kind: "part" | "prop";
  partIndex?: number;
  propName?: "frameDataUrl" | "imageDataUrl";
  charSize: number;
}

/**
 * Strips older vision frames across multi-turn conversation messages while
 * keeping the most recent `keepLatestFrames` images intact. Returns pruned
 * messages along with frame/character reduction stats without mutating inputs.
 */
export function pruneConversationFramesWithStats<T extends ConversationMessage>(
  messages: ReadonlyArray<T>,
  keepLatestFrames = 1,
  opts?: PruneFramesOptions
): PruneFramesStats<T> {
  const keepCount = Math.max(0, Math.floor(keepLatestFrames));
  const lang = opts?.language ?? "zh-CN";

  const frameLocations: FrameLocation[] = [];
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (Array.isArray(msg.content)) {
      for (let p = 0; p < msg.content.length; p++) {
        const part = msg.content[p];
        if (isImageContentPart(part)) {
          frameLocations.push({
            msgIndex: i,
            kind: "part",
            partIndex: p,
            charSize: estimatePartCharSize(part)
          });
        }
      }
    }
    if (typeof msg.frameDataUrl === "string" && msg.frameDataUrl.length > 0) {
      frameLocations.push({
        msgIndex: i,
        kind: "prop",
        propName: "frameDataUrl",
        charSize: msg.frameDataUrl.length
      });
    }
    if (typeof msg.imageDataUrl === "string" && msg.imageDataUrl.length > 0) {
      frameLocations.push({
        msgIndex: i,
        kind: "prop",
        propName: "imageDataUrl",
        charSize: msg.imageDataUrl.length
      });
    }
  }

  const totalFrames = frameLocations.length;
  const keepFromIndex = Math.max(0, totalFrames - keepCount);
  const keptFrames = totalFrames - keepFromIndex;
  const prunedFrames = keepFromIndex;

  if (prunedFrames === 0) {
    return {
      messages: messages.map((m) => ({ ...m })),
      totalFrames,
      keptFrames,
      prunedFrames: 0,
      estimatedSavedChars: 0
    };
  }

  const prunePartSet = new Map<number, Set<number>>();
  const prunePropSet = new Map<number, Set<"frameDataUrl" | "imageDataUrl">>();
  const msgFirstOrdinal = new Map<number, number>();
  let estimatedSavedChars = 0;

  for (let idx = 0; idx < keepFromIndex; idx++) {
    const loc = frameLocations[idx];
    const ordinal = idx + 1;
    if (!msgFirstOrdinal.has(loc.msgIndex)) {
      msgFirstOrdinal.set(loc.msgIndex, ordinal);
    }
    estimatedSavedChars += loc.charSize;

    if (loc.kind === "part" && loc.partIndex !== undefined) {
      let set = prunePartSet.get(loc.msgIndex);
      if (!set) {
        set = new Set();
        prunePartSet.set(loc.msgIndex, set);
      }
      set.add(loc.partIndex);
    } else if (loc.kind === "prop" && loc.propName) {
      let set = prunePropSet.get(loc.msgIndex);
      if (!set) {
        set = new Set();
        prunePropSet.set(loc.msgIndex, set);
      }
      set.add(loc.propName);
    }
  }

  const nextMessages = messages.map((msg, msgIndex) => {
    const partsToPrune = prunePartSet.get(msgIndex);
    const propsToPrune = prunePropSet.get(msgIndex);
    if (!partsToPrune && !propsToPrune) {
      return { ...msg };
    }

    const ordinal = msgFirstOrdinal.get(msgIndex) ?? 1;
    const summaryText = opts?.summarizePrunedFrame
      ? opts.summarizePrunedFrame(msg, msgIndex, ordinal)
      : buildDefaultPrunedSummary(msg, ordinal, lang);

    const cloned: ConversationMessage = { ...msg };

    if (propsToPrune) {
      if (propsToPrune.has("frameDataUrl")) {
        delete cloned.frameDataUrl;
      }
      if (propsToPrune.has("imageDataUrl")) {
        delete cloned.imageDataUrl;
      }
      if (typeof cloned.content === "string") {
        cloned.content = cloned.content.trim()
          ? `${cloned.content}\n${summaryText}`
          : summaryText;
      }
    }

    if (Array.isArray(msg.content) && partsToPrune) {
      let insertedSummary = false;
      const newParts: ConversationContentPart[] = [];
      for (let p = 0; p < msg.content.length; p++) {
        if (partsToPrune.has(p)) {
          if (!insertedSummary) {
            newParts.push({ type: "text", text: summaryText });
            insertedSummary = true;
          }
          continue;
        }
        newParts.push(msg.content[p]);
      }
      cloned.content = newParts;
    } else if (Array.isArray(msg.content) && propsToPrune && !partsToPrune) {
      cloned.content = [...msg.content, { type: "text", text: summaryText }];
    }

    return cloned as T;
  });

  return {
    messages: nextMessages,
    totalFrames,
    keptFrames,
    prunedFrames,
    estimatedSavedChars
  };
}

/**
 * Convenience wrapper returning only the pruned messages array.
 */
export function pruneConversationFrames<T extends ConversationMessage>(
  messages: ReadonlyArray<T>,
  keepLatestFrames = 1,
  opts?: PruneFramesOptions
): T[] {
  return pruneConversationFramesWithStats(messages, keepLatestFrames, opts).messages;
}

function expandRect(
  current: { minX: number; minY: number; maxX: number; maxY: number } | null,
  x: number,
  y: number,
  width: number,
  height: number
): { minX: number; minY: number; maxX: number; maxY: number } {
  const rx1 = x;
  const ry1 = y;
  const rx2 = x + Math.max(0, width);
  const ry2 = y + Math.max(0, height);
  if (!current) {
    return { minX: rx1, minY: ry1, maxX: rx2, maxY: ry2 };
  }
  return {
    minX: Math.min(current.minX, rx1),
    minY: Math.min(current.minY, ry1),
    maxX: Math.max(current.maxX, rx2),
    maxY: Math.max(current.maxY, ry2)
  };
}

function clampAndPadBox(
  bounds: { minX: number; minY: number; maxX: number; maxY: number },
  screenW: number,
  screenH: number,
  padding: number,
  minSize: number
): DiffBoundingBox {
  const safeW = Math.max(1, Math.round(screenW));
  const safeH = Math.max(1, Math.round(screenH));

  let x1 = Math.floor(bounds.minX - padding);
  let y1 = Math.floor(bounds.minY - padding);
  let x2 = Math.ceil(bounds.maxX + padding);
  let y2 = Math.ceil(bounds.maxY + padding);

  // Enforce minimum box dimensions around center before clamping to screen
  const curW = x2 - x1;
  if (curW < minSize) {
    const grow = Math.ceil((minSize - curW) / 2);
    x1 -= grow;
    x2 += grow;
  }
  const curH = y2 - y1;
  if (curH < minSize) {
    const grow = Math.ceil((minSize - curH) / 2);
    y1 -= grow;
    y2 += grow;
  }

  x1 = Math.max(0, Math.min(safeW - 1, x1));
  y1 = Math.max(0, Math.min(safeH - 1, y1));
  x2 = Math.max(x1 + 1, Math.min(safeW, x2));
  y2 = Math.max(y1 + 1, Math.min(safeH, y2));

  return {
    x: x1,
    y: y1,
    width: x2 - x1,
    height: y2 - y1
  };
}

/**
 * Estimates the screen bounding box where UI state changed between two snapshots
 * by combining AX element additions/removals/changes with the optional last action point.
 */
export function computeChangeBoundingBox(
  prevElements: AxElement[],
  nextElements: AxElement[],
  screenW: number,
  screenH: number,
  opts?: ChangeBoundingBoxOptions
): ChangeBoundingBoxResult {
  const safeW = Math.max(1, Math.round(screenW));
  const safeH = Math.max(1, Math.round(screenH));
  const padding = Math.max(0, opts?.padding ?? 24);
  const actionPointRadius = Math.max(1, opts?.actionPointRadius ?? 40);
  const fallbackRadius = Math.max(1, opts?.fallbackActionRadius ?? 120);
  const minSize = Math.max(1, Math.min(Math.min(safeW, safeH), opts?.minSize ?? 64));
  const lang = opts?.language ?? "zh-CN";

  const delta = diffAxElements(prevElements, nextElements);
  const changedElementIds: string[] = [];
  let bounds: { minX: number; minY: number; maxX: number; maxY: number } | null = null;

  for (const el of delta.added) {
    if (el.secure || el.width <= 0 || el.height <= 0) continue;
    bounds = expandRect(bounds, el.x, el.y, el.width, el.height);
    if (el.id) changedElementIds.push(el.id);
  }

  for (const el of delta.removed) {
    if (el.secure || el.width <= 0 || el.height <= 0) continue;
    bounds = expandRect(bounds, el.x, el.y, el.width, el.height);
    if (el.id) changedElementIds.push(el.id);
  }

  for (const ch of delta.changed) {
    if (ch.prev.width > 0 && ch.prev.height > 0 && !ch.prev.secure) {
      bounds = expandRect(bounds, ch.prev.x, ch.prev.y, ch.prev.width, ch.prev.height);
    }
    if (ch.next.width > 0 && ch.next.height > 0 && !ch.next.secure) {
      bounds = expandRect(bounds, ch.next.x, ch.next.y, ch.next.width, ch.next.height);
    }
    if (ch.id) changedElementIds.push(ch.id);
  }

  const hasAxDelta = bounds !== null;
  let source: ChangeBoundingBoxResult["source"] = "none";

  if (hasAxDelta && opts?.lastActionPoint) {
    const pt = opts.lastActionPoint;
    bounds = expandRect(
      bounds,
      pt.x - actionPointRadius,
      pt.y - actionPointRadius,
      actionPointRadius * 2,
      actionPointRadius * 2
    );
    source = "ax_diff+action_point";
  } else if (hasAxDelta) {
    source = "ax_diff";
  } else if (opts?.lastActionPoint) {
    const pt = opts.lastActionPoint;
    bounds = expandRect(
      null,
      pt.x - fallbackRadius,
      pt.y - fallbackRadius,
      fallbackRadius * 2,
      fallbackRadius * 2
    );
    source = "action_point";
  }

  const diffBox = bounds ? clampAndPadBox(bounds, safeW, safeH, padding, minSize) : null;
  const areaRatio = diffBox
    ? Number(((diffBox.width * diffBox.height) / (safeW * safeH)).toFixed(4))
    : 0;

  const result: ChangeBoundingBoxResult = {
    diffBox,
    addedCount: delta.added.length,
    removedCount: delta.removed.length,
    changedCount: delta.changed.length,
    changedElementIds: Array.from(new Set(changedElementIds)),
    areaRatio,
    source,
    promptHint: ""
  };
  result.promptHint = formatDiffBoxPrompt(result, lang);
  return result;
}

/**
 * Formats a ChangeBoundingBoxResult into a concise prompt focus hint.
 */
export function formatDiffBoxPrompt(
  result: Pick<
    ChangeBoundingBoxResult,
    "diffBox" | "addedCount" | "removedCount" | "changedCount" | "areaRatio" | "source"
  >,
  lang: OpenDiveLanguage = "zh-CN"
): string {
  if (!result.diffBox) {
    return lang === "en-US"
      ? "No localized screen change region detected."
      : "未检测到局部屏幕变化区域。";
  }
  const { x, y, width, height } = result.diffBox;
  const pct = Math.round(result.areaRatio * 100);
  if (lang === "en-US") {
    return `Focus Region (diff_box): origin=(${x},${y}) size=${width}x${height} (~${pct}% of screen, +${result.addedCount} -${result.removedCount} ~${result.changedCount}, source=${result.source}).`;
  }
  return `聚焦变化区域 (diff_box): origin=(${x},${y}) size=${width}x${height} (约占屏幕 ${pct}%, +${result.addedCount} -${result.removedCount} ~${result.changedCount}, 来源=${result.source})。`;
}

/**
 * Converts a diffBox into an OpenDive CropRegion for focused screenshot cropping.
 */
export function diffBoxToCropRegion(
  diffBox: DiffBoundingBox,
  screenW: number,
  screenH: number,
  zoomFactor = 1
): CropRegion {
  const safeW = Math.max(1, Math.round(screenW));
  const safeH = Math.max(1, Math.round(screenH));
  const x = Math.max(0, Math.min(safeW - 1, Math.round(diffBox.x)));
  const y = Math.max(0, Math.min(safeH - 1, Math.round(diffBox.y)));
  const width = Math.max(1, Math.min(safeW - x, Math.round(diffBox.width)));
  const height = Math.max(1, Math.min(safeH - y, Math.round(diffBox.height)));
  const safeZoom = Number.isFinite(zoomFactor) && zoomFactor > 1 ? zoomFactor : 1;

  return {
    x,
    y,
    width,
    height,
    imageWidth: Math.round(width * safeZoom),
    imageHeight: Math.round(height * safeZoom),
    ...(safeZoom > 1 ? { zoomFactor: safeZoom } : {})
  };
}
