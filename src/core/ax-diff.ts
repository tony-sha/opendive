// AX 9-Dimension Pruning & Incremental Tree Diff (inspired by Skydive)
// Reduces prompt token overhead by pruning noisy/zero-size AX nodes and sending
// compact [+ADDED] / [-REMOVED] / [~CHANGED] deltas after turn 1.

import { getElementCenter } from "./som.js";
import type { AxElement, OpenDiveLanguage } from "./types.js";

export interface PruneAxOptions {
  /** Minimum width/height in logical px (default 4) */
  minDimension?: number;
  /** Maximum characters for label before truncation (default 60) */
  maxLabelLength?: number;
  /** Maximum characters for value before truncation (default 80) */
  maxValueLength?: number;
  /** Center proximity threshold in px for spatial dedup (default 6) */
  dedupCenterPx?: number;
  /** Maximum number of elements to keep after priority sorting (default 45) */
  maxElements?: number;
  /** Optional viewport bounds for off-screen filtering */
  screenWidth?: number;
  screenHeight?: number;
}

export type AxChangedField = "value" | "label" | "bounds" | "role";

export interface AxElementChange {
  id: string;
  prev: AxElement;
  next: AxElement;
  changedFields: AxChangedField[];
  prevValue?: string;
  nextValue?: string;
  valueCleared: boolean;
  prevLabel?: string;
  nextLabel?: string;
}

export interface AxDiffOptions {
  /** Minimum bounding-box delta in px to emit a bounds change (default 12) */
  boundsDeltaThresholdPx?: number;
  /** Max center distance in px for fallback matching across turns (default 48) */
  maxMatchDistancePx?: number;
}

export interface AxDiffResult {
  turn: number;
  mode: "full" | "diff";
  pruned: AxElement[];
  totalRawCount: number;
  prunedCount: number;
  added: AxElement[];
  removed: AxElement[];
  changed: AxElementChange[];
  unchangedCount: number;
}

const NOISE_CONTAINER_ROLES = new Set([
  "group",
  "genericelement",
  "scrollarea",
  "splitter",
  "layoutarea",
  "window",
  "application",
  "webarea",
  "pane",
  "unknown"
]);

const ROLE_PRIORITY: Record<string, number> = {
  textfield: 4,
  textarea: 4,
  searchfield: 4,
  combobox: 4,
  textview: 4,
  button: 3,
  toolbarbutton: 3,
  popupbutton: 3,
  menubutton: 3,
  link: 3,
  menuitem: 3,
  tab: 3,
  checkbox: 3,
  radiobutton: 3,
  switch: 3,
  toggle: 3,
  listitem: 2,
  row: 2,
  cell: 2,
  outlineitem: 2,
  treeitem: 2,
  statictext: 1,
  heading: 1,
  image: 1
};

export function normalizeAxRole(role: string): string {
  return role.trim().toLowerCase().replace(/^ax/, "");
}

export function computeInteractivePriority(role: string): number {
  return ROLE_PRIORITY[normalizeAxRole(role)] ?? 0;
}

function truncateText(raw: string | undefined, maxLen: number): string {
  if (!raw) return "";
  const compact = raw.replace(/\s+/g, " ").trim();
  if (compact.length <= maxLen) return compact;
  if (maxLen <= 1) return compact.slice(0, maxLen);
  return `${compact.slice(0, maxLen - 1)}…`;
}

function isWithinViewport(
  el: AxElement,
  screenWidth?: number,
  screenHeight?: number
): boolean {
  if (screenWidth === undefined || screenHeight === undefined) return true;
  if (el.x + el.width <= 0 || el.y + el.height <= 0) return false;
  if (el.x >= screenWidth || el.y >= screenHeight) return false;
  return true;
}

/**
 * Applies 9-dimension pruning to raw AX/SoM elements:
 * 1. Security redaction (drop `secure` elements)
 * 2. Minimum geometry (filter zero-size / sub-threshold artifacts)
 * 3. Noise container removal (unlabeled layout containers & full-screen backdrops)
 * 4. Role normalization (lowercase, strip `AX` prefix)
 * 5. Whitespace compaction & text truncation (`label`, `value`)
 * 6. Spatial & semantic deduplication
 * 7. Interactive priority scoring & deterministic sort
 * 8. Viewport containment check (when screen dimensions provided)
 * 9. Top-K capacity limit
 */
export function pruneAxElements(
  elements: AxElement[],
  opts?: PruneAxOptions
): AxElement[] {
  const minDim = opts?.minDimension ?? 4;
  const maxLabelLen = opts?.maxLabelLength ?? 60;
  const maxValueLen = opts?.maxValueLength ?? 80;
  const dedupCenterPx = opts?.dedupCenterPx ?? 6;
  const maxElements = Math.max(1, opts?.maxElements ?? 45);
  const screenArea =
    opts?.screenWidth && opts?.screenHeight
      ? opts.screenWidth * opts.screenHeight
      : undefined;

  const candidates: Array<{ el: AxElement; priority: number; area: number }> = [];
  const seenRects = new Set<string>();
  const seenCenters: Array<{ role: string; label: string; cx: number; cy: number }> = [];

  for (const raw of elements) {
    // 1. Security redaction
    if (raw.secure) continue;

    // 2. Minimum geometry
    if (
      !Number.isFinite(raw.width) ||
      !Number.isFinite(raw.height) ||
      raw.width < minDim ||
      raw.height < minDim
    ) {
      continue;
    }

    // 8. Viewport containment
    if (!isWithinViewport(raw, opts?.screenWidth, opts?.screenHeight)) {
      continue;
    }

    // 4. Role normalization + 5. Text compaction & truncation
    const role = normalizeAxRole(raw.role);
    const label = truncateText(raw.label, maxLabelLen);
    const value =
      raw.value !== undefined ? truncateText(raw.value, maxValueLen) : undefined;

    // 3. Noise container removal
    if (NOISE_CONTAINER_ROLES.has(role) && !label && !value) {
      continue;
    }
    const area = raw.width * raw.height;
    if (
      screenArea &&
      NOISE_CONTAINER_ROLES.has(role) &&
      area >= screenArea * 0.9 &&
      elements.length > 1
    ) {
      continue;
    }

    const x = Math.round(raw.x);
    const y = Math.round(raw.y);
    const width = Math.round(raw.width);
    const height = Math.round(raw.height);

    // 6. Spatial & semantic deduplication
    const rectKey = `${role}|${label}|${value ?? ""}|${x}|${y}|${width}|${height}`;
    if (seenRects.has(rectKey)) continue;

    const cx = x + width / 2;
    const cy = y + height / 2;
    const dupCenter = seenCenters.some(
      (c) =>
        c.role === role &&
        c.label === label &&
        Math.abs(c.cx - cx) <= dedupCenterPx &&
        Math.abs(c.cy - cy) <= dedupCenterPx
    );
    if (dupCenter) continue;

    seenRects.add(rectKey);
    seenCenters.push({ role, label, cx, cy });

    const prunedEl: AxElement = {
      ...raw,
      role,
      label,
      x,
      y,
      width,
      height,
      ...(value !== undefined ? { value } : {})
    };

    candidates.push({
      el: prunedEl,
      priority: computeInteractivePriority(role),
      area
    });
  }

  // 7. Interactive priority sorting (priority desc -> somId presence -> smaller area -> reading order)
  candidates.sort((a, b) => {
    if (b.priority !== a.priority) return b.priority - a.priority;
    const aHasSom = a.el.somId !== undefined ? 1 : 0;
    const bHasSom = b.el.somId !== undefined ? 1 : 0;
    if (bHasSom !== aHasSom) return bHasSom - aHasSom;
    if (Math.abs(a.el.y - b.el.y) > 8) return a.el.y - b.el.y;
    if (Math.abs(a.el.x - b.el.x) > 8) return a.el.x - b.el.x;
    return a.area - b.area;
  });

  // 9. Top-K cap
  return candidates.slice(0, maxElements).map((c) => c.el);
}

function buildElementChange(
  prev: AxElement,
  next: AxElement,
  boundsThreshold: number
): AxElementChange | null {
  const changedFields: AxChangedField[] = [];
  const prevNormVal = prev.value ?? "";
  const nextNormVal = next.value ?? "";
  const prevHasValueProp = prev.value !== undefined || next.value !== undefined;

  if (prevHasValueProp && prevNormVal !== nextNormVal) {
    changedFields.push("value");
  }
  if ((prev.label ?? "") !== (next.label ?? "")) {
    changedFields.push("label");
  }
  if (normalizeAxRole(prev.role) !== normalizeAxRole(next.role)) {
    changedFields.push("role");
  }
  const dx = Math.abs(prev.x - next.x);
  const dy = Math.abs(prev.y - next.y);
  const dw = Math.abs(prev.width - next.width);
  const dh = Math.abs(prev.height - next.height);
  if (
    dx >= boundsThreshold ||
    dy >= boundsThreshold ||
    dw >= boundsThreshold ||
    dh >= boundsThreshold
  ) {
    changedFields.push("bounds");
  }

  if (changedFields.length === 0) return null;

  return {
    id: next.id || prev.id,
    prev,
    next,
    changedFields,
    ...(prevHasValueProp
      ? {
          prevValue: prev.value ?? "",
          nextValue: next.value ?? ""
        }
      : {}),
    valueCleared: prevNormVal.length > 0 && nextNormVal.length === 0,
    ...(changedFields.includes("label")
      ? { prevLabel: prev.label, nextLabel: next.label }
      : {})
  };
}

function countIds(elements: AxElement[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const el of elements) {
    if (!el.id) continue;
    counts.set(el.id, (counts.get(el.id) ?? 0) + 1);
  }
  return counts;
}

/**
 * Computes structured added / removed / changed deltas between two already-normalized
 * or raw AX element lists.
 */
export function diffAxElements(
  prevElements: AxElement[],
  nextElements: AxElement[],
  opts?: AxDiffOptions
): {
  added: AxElement[];
  removed: AxElement[];
  changed: AxElementChange[];
  unchangedCount: number;
} {
  const boundsThreshold = opts?.boundsDeltaThresholdPx ?? 12;
  const maxDist = opts?.maxMatchDistancePx ?? 48;

  const matchedPrev = new Set<number>();
  const matchedNext = new Set<number>();
  const pairs: Array<{ prevIdx: number; nextIdx: number }> = [];

  const prevIdCounts = countIds(prevElements);
  const nextIdCounts = countIds(nextElements);
  const prevByUniqueId = new Map<string, number>();
  for (let i = 0; i < prevElements.length; i++) {
    const id = prevElements[i].id;
    if (id && prevIdCounts.get(id) === 1 && nextIdCounts.get(id) === 1) {
      prevByUniqueId.set(id, i);
    }
  }

  // Pass 1: Match by unique stable ID
  for (let j = 0; j < nextElements.length; j++) {
    const id = nextElements[j].id;
    const i = id ? prevByUniqueId.get(id) : undefined;
    if (i !== undefined && !matchedPrev.has(i)) {
      matchedPrev.add(i);
      matchedNext.add(j);
      pairs.push({ prevIdx: i, nextIdx: j });
    }
  }

  // Pass 2: Match by (normalized role + label) within spatial tolerance
  for (let j = 0; j < nextElements.length; j++) {
    if (matchedNext.has(j)) continue;
    const nextEl = nextElements[j];
    const nextRole = normalizeAxRole(nextEl.role);
    const nextCenter = getElementCenter(nextEl);

    let bestIdx = -1;
    let bestDist = Infinity;
    for (let i = 0; i < prevElements.length; i++) {
      if (matchedPrev.has(i)) continue;
      const prevEl = prevElements[i];
      if (normalizeAxRole(prevEl.role) !== nextRole) continue;
      if (prevEl.label !== nextEl.label) continue;
      const prevCenter = getElementCenter(prevEl);
      const dist = Math.hypot(prevCenter.x - nextCenter.x, prevCenter.y - nextCenter.y);
      if (dist <= maxDist && dist < bestDist) {
        bestDist = dist;
        bestIdx = i;
      }
    }
    if (bestIdx !== -1) {
      matchedPrev.add(bestIdx);
      matchedNext.add(j);
      pairs.push({ prevIdx: bestIdx, nextIdx: j });
    }
  }

  // Pass 3: Match by same role + near-identical geometry (catches label changes without stable ID)
  for (let j = 0; j < nextElements.length; j++) {
    if (matchedNext.has(j)) continue;
    const nextEl = nextElements[j];
    const nextRole = normalizeAxRole(nextEl.role);

    for (let i = 0; i < prevElements.length; i++) {
      if (matchedPrev.has(i)) continue;
      const prevEl = prevElements[i];
      if (normalizeAxRole(prevEl.role) !== nextRole) continue;
      if (
        Math.abs(prevEl.x - nextEl.x) <= 6 &&
        Math.abs(prevEl.y - nextEl.y) <= 6 &&
        Math.abs(prevEl.width - nextEl.width) <= 12 &&
        Math.abs(prevEl.height - nextEl.height) <= 12
      ) {
        matchedPrev.add(i);
        matchedNext.add(j);
        pairs.push({ prevIdx: i, nextIdx: j });
        break;
      }
    }
  }

  const changed: AxElementChange[] = [];
  let unchangedCount = 0;

  for (const { prevIdx, nextIdx } of pairs) {
    const change = buildElementChange(
      prevElements[prevIdx],
      nextElements[nextIdx],
      boundsThreshold
    );
    if (change) {
      changed.push(change);
    } else {
      unchangedCount += 1;
    }
  }

  const added: AxElement[] = [];
  for (let j = 0; j < nextElements.length; j++) {
    if (!matchedNext.has(j)) added.push(nextElements[j]);
  }

  const removed: AxElement[] = [];
  for (let i = 0; i < prevElements.length; i++) {
    if (!matchedPrev.has(i)) removed.push(prevElements[i]);
  }

  return { added, removed, changed, unchangedCount };
}

/**
 * Stateful per-session AX tree tracker.
 * Turn 1 emits a pruned full summary; Turn 2+ emits structured incremental diffs.
 */
export class AxTreeDiffTracker {
  private turnCount = 0;
  private prevPruned: AxElement[] | null = null;
  private readonly defaultPruneOpts?: PruneAxOptions;
  private readonly defaultDiffOpts?: AxDiffOptions;

  constructor(opts?: PruneAxOptions & AxDiffOptions) {
    this.defaultPruneOpts = opts;
    this.defaultDiffOpts = opts;
  }

  get turn(): number {
    return this.turnCount;
  }

  get lastPruned(): AxElement[] {
    return this.prevPruned ?? [];
  }

  update(rawElements: AxElement[], opts?: PruneAxOptions & AxDiffOptions): AxDiffResult {
    this.turnCount += 1;
    const pruned = pruneAxElements(rawElements, {
      ...this.defaultPruneOpts,
      ...opts
    });

    if (this.turnCount === 1 || this.prevPruned === null) {
      this.prevPruned = pruned;
      return {
        turn: this.turnCount,
        mode: "full",
        pruned,
        totalRawCount: rawElements.length,
        prunedCount: pruned.length,
        added: [],
        removed: [],
        changed: [],
        unchangedCount: 0
      };
    }

    const delta = diffAxElements(this.prevPruned, pruned, {
      ...this.defaultDiffOpts,
      ...opts
    });
    this.prevPruned = pruned;

    return {
      turn: this.turnCount,
      mode: "diff",
      pruned,
      totalRawCount: rawElements.length,
      prunedCount: pruned.length,
      added: delta.added,
      removed: delta.removed,
      changed: delta.changed,
      unchangedCount: delta.unchangedCount
    };
  }

  reset(): void {
    this.turnCount = 0;
    this.prevPruned = null;
  }
}

function formatCompactElement(el: AxElement): string {
  const center = getElementCenter(el);
  const som = el.somId !== undefined ? `[#${el.somId}] ` : "";
  const val = el.value !== undefined ? ` val=${JSON.stringify(el.value)}` : "";
  return `${som}[${el.role}] ${JSON.stringify(el.label)}${val} @(${center.x},${center.y})`;
}

/**
 * Formats an AxDiffResult into a token-efficient prompt block for the LLM.
 */
export function formatAxDiffForPrompt(
  diff: AxDiffResult,
  lang: OpenDiveLanguage = "zh-CN",
  opts?: { maxItemsPerSection?: number }
): string {
  const maxItems = Math.max(1, opts?.maxItemsPerSection ?? 30);
  const isZh = lang === "zh-CN";

  if (diff.mode === "full") {
    const header = isZh
      ? `[AX 全量摘要 #${diff.turn} | ${diff.prunedCount} 个控件 (原始=${diff.totalRawCount})]`
      : `[AX Snapshot #${diff.turn} | ${diff.prunedCount} elements (raw=${diff.totalRawCount})]`;
    if (diff.pruned.length === 0) {
      return `${header}\n${isZh ? "(无可见控件)" : "(no visible elements)"}`;
    }
    const items = diff.pruned.slice(0, maxItems).map((el) => `- ${formatCompactElement(el)}`);
    if (diff.pruned.length > maxItems) {
      items.push(
        isZh
          ? `... 其余 ${diff.pruned.length - maxItems} 个已省略`
          : `... ${diff.pruned.length - maxItems} more omitted`
      );
    }
    return [header, ...items].join("\n");
  }

  if (
    diff.added.length === 0 &&
    diff.removed.length === 0 &&
    diff.changed.length === 0
  ) {
    return isZh
      ? `[AX 增量 #${diff.turn} | 控件无变化 (${diff.prunedCount} 个)]`
      : `[AX Diff #${diff.turn} | no changes (${diff.prunedCount} elements)]`;
  }

  const lines: string[] = [
    isZh
      ? `[AX 增量 #${diff.turn} | +${diff.added.length} 新增 -${diff.removed.length} 移除 ~${diff.changed.length} 变更 (未变=${diff.unchangedCount})]`
      : `[AX Diff #${diff.turn} | +${diff.added.length} -${diff.removed.length} ~${diff.changed.length} (unchanged=${diff.unchangedCount})]`
  ];

  if (diff.added.length > 0) {
    lines.push("[+ADDED]");
    for (const el of diff.added.slice(0, maxItems)) {
      lines.push(`+ ${formatCompactElement(el)}`);
    }
  }

  if (diff.removed.length > 0) {
    lines.push("[-REMOVED]");
    for (const el of diff.removed.slice(0, maxItems)) {
      lines.push(`- ${formatCompactElement(el)}`);
    }
  }

  if (diff.changed.length > 0) {
    lines.push("[~CHANGED]");
    for (const ch of diff.changed.slice(0, maxItems)) {
      const som = ch.next.somId !== undefined ? `[#${ch.next.somId}] ` : "";
      const parts: string[] = [];
      if (ch.changedFields.includes("value")) {
        const clearedTag = ch.valueCleared
          ? isZh
            ? " (已清空!)"
            : " (cleared!)"
          : "";
        parts.push(
          `value: ${JSON.stringify(ch.prevValue ?? "")} -> ${JSON.stringify(ch.nextValue ?? "")}${clearedTag}`
        );
      }
      if (ch.changedFields.includes("label")) {
        parts.push(
          `label: ${JSON.stringify(ch.prevLabel ?? "")} -> ${JSON.stringify(ch.nextLabel ?? "")}`
        );
      }
      if (ch.changedFields.includes("role")) {
        parts.push(`role: ${ch.prev.role} -> ${ch.next.role}`);
      }
      if (ch.changedFields.includes("bounds")) {
        const prevC = getElementCenter(ch.prev);
        const nextC = getElementCenter(ch.next);
        parts.push(`pos: (${prevC.x},${prevC.y}) -> (${nextC.x},${nextC.y})`);
      }
      lines.push(
        `~ ${som}[${ch.next.role}] ${JSON.stringify(ch.next.label)}: ${parts.join("; ")}`
      );
    }
  }

  return lines.join("\n");
}
