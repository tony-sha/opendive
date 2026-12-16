// Set-of-Mark (SoM) Element Resolution & Focus Window Crop Coordinate Mapping

import type {
  AxElement,
  CropRegion,
  DesktopSnapshot,
  Point,
  OpenDiveCommand
} from "./types.js";

export interface SomResolveResult {
  command?: OpenDiveCommand;
  error?: string;
  resolvedElements?: AxElement[];
}

/**
 * Returns the rounded center point of an AX element in full logical screen coordinates.
 */
export function getElementCenter(el: AxElement): Point {
  return {
    x: Math.round(el.x + el.width / 2),
    y: Math.round(el.y + el.height / 2)
  };
}

/**
 * Finds the smallest non-secure AX element whose bounding rectangle contains `(x, y)`.
 * Choosing the smallest-area match prevents outer container groups from shadowing nested buttons/inputs.
 */
export function findSmallestAxElementAtPoint(
  elements: AxElement[],
  x: number,
  y: number
): AxElement | undefined {
  let best: AxElement | undefined;
  let bestArea = Infinity;
  for (const el of elements) {
    if (el.secure) continue;
    if (x >= el.x && x <= el.x + el.width && y >= el.y && y <= el.y + el.height) {
      const area = Math.max(1, el.width * el.height);
      if (area < bestArea) {
        best = el;
        bestArea = area;
      }
    }
  }
  return best;
}

/**
 * Finds an element by its assigned Set-of-Mark ID (`somId`) in the snapshot.
 */
export function resolveSomElement(somId: number, snapshot: DesktopSnapshot): AxElement | null {
  if (!Number.isInteger(somId) || somId < 1) return null;
  for (const el of snapshot.elements) {
    if (el.somId === somId) {
      return el;
    }
  }
  return null;
}

function formatAvailableSomIds(elements: AxElement[]): string {
  const ids = elements
    .map((e) => e.somId)
    .filter((id): id is number => typeof id === "number" && id >= 1);
  if (ids.length === 0) return "none";
  if (ids.length <= 8) return ids.map((id) => `#${id}`).join(", ");
  return `${ids.slice(0, 6).map((id) => `#${id}`).join(", ")} ... #${ids[ids.length - 1]}`;
}

/**
 * Resolves `#N` SoM references in `move`, `click`, and `drag` commands into exact
 * logical screen center coordinates `(round(x + width/2), round(y + height/2))`.
 * Returns an explicit error if `#N` does not exist in `snapshot.elements`.
 */
export function resolveSomCommand(
  cmd: OpenDiveCommand,
  snapshot: DesktopSnapshot
): SomResolveResult {
  if (cmd.kind === "move" && cmd.somId !== undefined) {
    const el = resolveSomElement(cmd.somId, snapshot);
    if (!el) {
      return {
        error: `SoM element #${cmd.somId} not found in current snapshot (available: ${formatAvailableSomIds(snapshot.elements)}).`
      };
    }
    if (el.secure) {
      return {
        error: `SoM element #${cmd.somId} is a secure field and cannot be targeted.`
      };
    }
    const center = getElementCenter(el);
    return {
      command: {
        ...cmd,
        x: center.x,
        y: center.y,
        relativeX: false,
        relativeY: false
      },
      resolvedElements: [el]
    };
  }

  if (cmd.kind === "click" && cmd.somId !== undefined) {
    const el = resolveSomElement(cmd.somId, snapshot);
    if (!el) {
      return {
        error: `SoM element #${cmd.somId} not found in current snapshot (available: ${formatAvailableSomIds(snapshot.elements)}).`
      };
    }
    if (el.secure) {
      return {
        error: `SoM element #${cmd.somId} is a secure field and cannot be targeted.`
      };
    }
    const center = getElementCenter(el);
    return {
      command: {
        ...cmd,
        x: center.x,
        y: center.y
      },
      resolvedElements: [el]
    };
  }

  if (cmd.kind === "drag" && (cmd.fromSomId !== undefined || cmd.toSomId !== undefined)) {
    const resolvedElements: AxElement[] = [];
    let from = cmd.from;
    let to = cmd.to;

    if (cmd.fromSomId !== undefined) {
      const fromEl = resolveSomElement(cmd.fromSomId, snapshot);
      if (!fromEl) {
        return {
          error: `SoM source element #${cmd.fromSomId} not found in current snapshot (available: ${formatAvailableSomIds(snapshot.elements)}).`
        };
      }
      if (fromEl.secure) {
        return {
          error: `SoM source element #${cmd.fromSomId} is a secure field and cannot be targeted.`
        };
      }
      from = getElementCenter(fromEl);
      resolvedElements.push(fromEl);
    }

    if (cmd.toSomId !== undefined) {
      const toEl = resolveSomElement(cmd.toSomId, snapshot);
      if (!toEl) {
        return {
          error: `SoM target element #${cmd.toSomId} not found in current snapshot (available: ${formatAvailableSomIds(snapshot.elements)}).`
        };
      }
      if (toEl.secure) {
        return {
          error: `SoM target element #${cmd.toSomId} is a secure field and cannot be targeted.`
        };
      }
      to = getElementCenter(toEl);
      resolvedElements.push(toEl);
    }

    return {
      command: {
        ...cmd,
        from,
        to
      },
      resolvedElements
    };
  }

  if (cmd.kind === "text" && cmd.somId !== undefined) {
    const el = resolveSomElement(cmd.somId, snapshot);
    if (!el) {
      return {
        error: `SoM element #${cmd.somId} not found in current snapshot (available: ${formatAvailableSomIds(snapshot.elements)}).`
      };
    }
    if (el.secure) {
      return {
        error: `SoM element #${cmd.somId} is a secure field and cannot be targeted.`
      };
    }
    const center = getElementCenter(el);
    return {
      command: {
        ...cmd,
        x: center.x,
        y: center.y
      },
      resolvedElements: [el]
    };
  }

  return { command: cmd };
}

/**
 * Converts a point in cropped image coordinates (0..imageWidth, 0..imageHeight — or
 * crop-local logical coordinates if imageWidth/imageHeight are omitted) back to
 * full logical screen coordinates.
 */
export function cropPointToScreen(point: Point, cropRegion: CropRegion): Point {
  const imgW =
    cropRegion.imageWidth && cropRegion.imageWidth > 0 ? cropRegion.imageWidth : cropRegion.width;
  const imgH =
    cropRegion.imageHeight && cropRegion.imageHeight > 0 ? cropRegion.imageHeight : cropRegion.height;
  const scaleX = cropRegion.width / Math.max(1, imgW);
  const scaleY = cropRegion.height / Math.max(1, imgH);
  return {
    x: Math.round(cropRegion.x + point.x * scaleX),
    y: Math.round(cropRegion.y + point.y * scaleY)
  };
}

/**
 * Converts a full logical screen point into cropped image coordinates.
 */
export function screenPointToCrop(point: Point, cropRegion: CropRegion): Point {
  const imgW =
    cropRegion.imageWidth && cropRegion.imageWidth > 0 ? cropRegion.imageWidth : cropRegion.width;
  const imgH =
    cropRegion.imageHeight && cropRegion.imageHeight > 0 ? cropRegion.imageHeight : cropRegion.height;
  const scaleX = imgW / Math.max(1, cropRegion.width);
  const scaleY = imgH / Math.max(1, cropRegion.height);
  return {
    x: Math.round((point.x - cropRegion.x) * scaleX),
    y: Math.round((point.y - cropRegion.y) * scaleY)
  };
}

/**
 * Checks whether a full logical screen point lies inside the crop region.
 */
export function isPointInCropRegion(point: Point, cropRegion: CropRegion): boolean {
  return (
    point.x >= cropRegion.x &&
    point.x <= cropRegion.x + cropRegion.width &&
    point.y >= cropRegion.y &&
    point.y <= cropRegion.y + cropRegion.height
  );
}

/**
 * Deduplicates visible non-secure elements and assigns sequential `somId` (1..N) up to `limit`.
 */
export function assignSomIds(elements: AxElement[], limit = 40): AxElement[] {
  const result: AxElement[] = [];
  const seenRects = new Set<string>();
  const seenCenters: Array<{ label: string; cx: number; cy: number }> = [];

  for (const el of elements) {
    if (result.length >= limit) break;
    if (el.secure || el.width < 8 || el.height < 8) continue;

    const rectKey = `${el.role}|${el.label}|${el.x}|${el.y}|${el.width}|${el.height}`;
    if (seenRects.has(rectKey)) continue;

    const center = getElementCenter(el);
    const dupCenter = seenCenters.some(
      (c) =>
        c.label === el.label &&
        Math.abs(c.cx - center.x) < 6 &&
        Math.abs(c.cy - center.y) < 6
    );
    if (dupCenter) continue;

    seenRects.add(rectKey);
    seenCenters.push({ label: el.label, cx: center.x, cy: center.y });
    result.push({
      ...el,
      somId: result.length + 1
    });
  }

  return result;
}

/**
 * Formats visible UI elements for the planner system prompt, prefixing `[#N]` when `somId` is present.
 */
export function formatSomElementsPrompt(elements: AxElement[], maxCount = 40): string {
  return elements
    .filter((e) => !e.secure)
    .slice(0, maxCount)
    .map((e) => {
      const center = getElementCenter(e);
      const somPrefix = e.somId !== undefined ? `[#${e.somId}] ` : "";
      return `- ${somPrefix}[${e.role}] "${e.label}" center=(${center.x},${center.y}) rect=(${e.x},${e.y},${e.width}x${e.height})`;
    })
    .join("\n");
}
