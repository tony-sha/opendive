// Authentic OpenAI Skydive Line-Oriented Command DSL Parser & Invariant Validator
// Faithfully reproduces command syntax and safety invariants extracted from Skydive.app 26.1214.1002552

import { parseSemanticTargetCommand } from "./target-resolver.js";
import type { MouseButton, Point, OpenDiveCommand } from "./types.js";

export interface InputHoldState {
  heldKeys: Set<string>;
  heldMouseButtons: Set<MouseButton>;
  bgMarkerPositioned: boolean;
  bgMarkerDown: boolean;
  bgMarkerPos?: Point;
}

export function createInitialHoldState(): InputHoldState {
  return {
    heldKeys: new Set(),
    heldMouseButtons: new Set(),
    bgMarkerPositioned: false,
    bgMarkerDown: false
  };
}

export interface ParseResult {
  command?: OpenDiveCommand;
  error?: string;
  ignored?: boolean;
}

const COLOR_REGEX = /^(#[0-9a-fA-F]{3,8}|red|blue|green|yellow|orange|purple|pink|cyan|white|black|amber|emerald|sky|rose|violet|teal|indigo)$/;

function parseCoordPair(token: string): { x: number; y: number; relX: boolean; relY: boolean } | null {
  const parts = token.split(",");
  if (parts.length !== 2) return null;
  const [rawX, rawY] = parts;
  if (!rawX || !rawY) return null;
  const relX = rawX.startsWith("+") || rawX.startsWith("-");
  const relY = rawY.startsWith("+") || rawY.startsWith("-");
  const x = Number(rawX);
  const y = Number(rawY);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return { x, y, relX, relY };
}

function parseSpeedToken(token: string): number | null {
  if (!token.startsWith("@")) return null;
  const val = Number(token.slice(1));
  if (!Number.isFinite(val) || val < 1 || val > 10000) return null;
  return val;
}

function parseSomRef(token: string): number | null {
  const match = /^#(\d+)$/.exec(token);
  if (!match) return null;
  const id = Number(match[1]);
  if (!Number.isInteger(id) || id < 1) return null;
  return id;
}

let annotationCounter = 0;
function nextAnnotationId(prefix: string): string {
  annotationCounter += 1;
  return `${prefix}_${Date.now().toString(36)}_${annotationCounter}`;
}

/**
 * Parses a single line of OpenDive streaming DSL into a typed AST command.
 * Enforces authentic invariants (e.g., release before text/confirm,
 * bg move before bg down, speed range @1..@10000, no styling on selection).
 */
export function parseOpenDiveLine(
  rawLine: string,
  holdState?: InputHoldState,
  bounds?: { width: number; height: number }
): ParseResult {
  const line = stripModelProtocolArtifacts(rawLine);
  if (!line || line.startsWith("#") || line.startsWith("//") || line.startsWith("```")) {
    return { ignored: true };
  }

  // Handle text1 [COLOR] [SIZE] X,Y:TEXT before generic space splitting
  if (/^text1(\s|$)/i.test(line)) {
    const colonIdx = line.indexOf(":");
    if (colonIdx === -1) {
      return { error: "Use text1 [COLOR] [SIZE] X,Y:TEXT. Only text1 accepts text." };
    }
    const header = line.slice(0, colonIdx).trim().split(/\s+/);
    const body = line.slice(colonIdx + 1).trim();
    if (!body) {
      return { error: "Use text1 [COLOR] [SIZE] X,Y:TEXT. Text body cannot be empty." };
    }
    let color: string | undefined;
    let size: number | undefined;
    let coordToken: string | undefined;
    for (let i = 1; i < header.length; i++) {
      const tok = header[i];
      if (tok.includes(",")) {
        coordToken = tok;
      } else if (COLOR_REGEX.test(tok)) {
        color = tok;
      } else if (/^\d+(\.\d+)?$/.test(tok)) {
        size = Number(tok);
      }
    }
    if (!coordToken) {
      return { error: "Use text1 [COLOR] [SIZE] X,Y:TEXT with valid coordinates." };
    }
    const pt = parseCoordPair(coordToken);
    if (!pt || pt.relX || pt.relY) {
      return { error: "Absolute picture coordinates are required for text1." };
    }
    return {
      command: {
        kind: "text_annotation",
        raw: line,
        id: nextAnnotationId("lbl"),
        color,
        size,
        x: pt.x,
        y: pt.y,
        text: body
      }
    };
  }

  // Handle literal `text <content>` (preserves internal spacing)
  if (/^text\s+/.test(line)) {
    if (holdState && holdState.heldKeys.size > 0) {
      return { error: "Use release before text when any keys or modifiers are held." };
    }
    const content = line.slice(line.indexOf(" ") + 1);
    if (content.length > 4096) {
      return { error: "Oversized text command." };
    }
    return { command: { kind: "text", raw: line, content } };
  }

  // Handle SoM-targeted `type #N "<text>"` or `type #N <text>`
  if (/^type\s+/i.test(line)) {
    if (holdState && holdState.heldKeys.size > 0) {
      return { error: "Use release before text when any keys or modifiers are held." };
    }
    const somMatch = line.match(/^type\s+(#\S+)(?:\s+([\s\S]+))?$/i);
    if (somMatch) {
      const somId = parseSomRef(somMatch[1]);
      if (somId === null) {
        return { error: "Invalid SoM element reference in type: use #1, #2, ..." };
      }
      const rawContent = (somMatch[2] ?? "").trim();
      if (!rawContent) {
        return { error: 'Use type #N "<text>".' };
      }
      let content = rawContent;
      if (
        (rawContent.startsWith('"') && rawContent.endsWith('"') && rawContent.length >= 2) ||
        (rawContent.startsWith("'") && rawContent.endsWith("'") && rawContent.length >= 2)
      ) {
        content = rawContent.slice(1, -1).replace(/\\(["'])/g, "$1");
      }
      if (content.length > 4096) {
        return { error: "Oversized text command." };
      }
      return { command: { kind: "text", raw: line, content, somId } };
    }
    const content = line.slice(line.indexOf(" ") + 1);
    if (content.length > 4096) {
      return { error: "Oversized text command." };
    }
    return { command: { kind: "text", raw: line, content } };
  }

  if (/^label\s+/.test(line)) {
    return { command: { kind: "label", raw: line, text: line.slice(6).trim() } };
  }

  if (/^speak\s+/.test(line)) {
    return { command: { kind: "speak", raw: line, text: line.slice(6).trim() } };
  }

  if (/^open[_-]url\s+/i.test(line)) {
    const rawUrl = line.replace(/^open[_-]url\s+/i, "").trim();
    const url = rawUrl.replace(/^["'](.+)["']$/, "$1").trim();
    if (!url) {
      return { error: "Use open_url <url>." };
    }
    return { command: { kind: "open_url", raw: line, url } };
  }

  if (/^open\s+/.test(line)) {
    const rawApp = line.slice(5).trim();
    const unquoted = rawApp.replace(/^["'](.+)["']$/, "$1").trim();
    if (!unquoted) {
      return { error: "Use open <AppName>." };
    }
    if (/^https?:\/\//i.test(unquoted)) {
      return { command: { kind: "open_url", raw: line, url: unquoted } };
    }
    return { command: { kind: "open_app", raw: line, app: unquoted } };
  }

  if (/^(?:continue)+(\s+.*)?$/i.test(line)) {
    const reason = line.replace(/^(?:continue)+/i, "").trim() || undefined;
    return { command: { kind: "continue", raw: line, reason } };
  }

  if (/^(?:done)+(\s+.*)?$/i.test(line)) {
    const summary = line.replace(/^(?:done)+/i, "").trim() || undefined;
    return { command: { kind: "done", raw: line, summary } };
  }

  if (/^note\.write\s+/.test(line)) {
    const rest = line.slice("note.write".length).trim();
    const colonIdx = rest.indexOf(":");
    if (colonIdx === -1) {
      return { error: "Use note.write <vfs_path>:<content> (e.g., notes.md:summary)." };
    }
    const path = rest.slice(0, colonIdx).trim();
    const content = rest.slice(colonIdx + 1).trim().replace(/\\n/g, "\n");
    return { command: { kind: "note_write", raw: line, path, content } };
  }

  if (/^mcp(?:\s+|$)/i.test(line)) {
    const rest = line.slice(3).trim();
    const match = rest.match(/^(\S+)\s+(\S+)(?:\s+([\s\S]+))?$/);
    if (!match) {
      return { error: "Use mcp <serverId> <toolName> [<jsonArgs>]." };
    }
    const serverId = match[1].trim();
    const toolName = match[2].trim();
    const rawArgs = match[3]?.trim() ?? "";
    let parsedArgs: Record<string, unknown> = {};
    if (rawArgs) {
      try {
        const val = JSON.parse(rawArgs) as unknown;
        if (!val || typeof val !== "object" || Array.isArray(val)) {
          return { error: "MCP tool arguments must be a JSON object." };
        }
        parsedArgs = val as Record<string, unknown>;
      } catch {
        return { error: "Invalid JSON arguments in mcp command." };
      }
    }
    return {
      command: {
        kind: "mcp",
        raw: line,
        serverId,
        toolName,
        args: parsedArgs
      }
    };
  }

  // Handle semantic target primitives: `click_target <desc>` and `type_target <desc> :: <text>`
  const semanticCmd = parseSemanticTargetCommand(line);
  if (semanticCmd) {
    if (semanticCmd.kind === "type_target") {
      if (holdState && holdState.heldKeys.size > 0) {
        return { error: "Use release before text when any keys or modifiers are held." };
      }
      if (semanticCmd.text.length > 4096) {
        return { error: "Oversized text command." };
      }
      return {
        command: {
          kind: "type_target",
          raw: line,
          target: semanticCmd.target,
          text: semanticCmd.text
        }
      };
    }
    return {
      command: {
        kind: "click_target",
        raw: line,
        target: semanticCmd.target
      }
    };
  }
  if (/^click_target\b/i.test(line)) {
    return { error: "Use click_target <target description>." };
  }
  if (/^type_target\b/i.test(line)) {
    return { error: "Use type_target <target description> :: <text>." };
  }

  const tokens = line.split(/\s+/);
  const verb = tokens[0].toLowerCase();

  // `move X,Y [SPEED]` or `move #N [SPEED]` or `moveX,Y`
  if (verb === "move" || verb.startsWith("move")) {
    const coordStr = verb === "move" ? tokens[1] : tokens[0].slice(4);
    const speedToken = verb === "move" ? tokens[2] : tokens[1];
    if (!coordStr) {
      return { error: "Use move X,Y [SPEED] or move #N [SPEED]." };
    }

    let speed: number | undefined;
    if (speedToken !== undefined) {
      const cleaned = speedToken.startsWith("@") ? speedToken.slice(1) : speedToken;
      const n = Number(cleaned);
      if (!Number.isFinite(n) || n < 1) {
        return { error: "Move speed must be finite and at least 1 desktop point per second." };
      }
      speed = n;
    }

    if (coordStr.startsWith("#")) {
      const somId = parseSomRef(coordStr);
      if (somId === null) {
        return { error: "Invalid SoM element reference in move: use #1, #2, ..." };
      }
      return {
        command: {
          kind: "move",
          raw: line,
          x: 0,
          y: 0,
          relativeX: false,
          relativeY: false,
          speed,
          somId
        }
      };
    }

    const pt = parseCoordPair(coordStr);
    if (!pt) {
      return { error: "Use move X,Y with two finite coordinates. Absolute coordinates must be within the picture." };
    }
    if (bounds && !pt.relX && !pt.relY) {
      if (pt.x < 0 || pt.y < 0 || pt.x > bounds.width || pt.y > bounds.height) {
        return { error: "Absolute mouse coordinates must be within the picture. Use + or - in move for relative offsets." };
      }
    }
    return {
      command: {
        kind: "move",
        raw: line,
        x: pt.x,
        y: pt.y,
        relativeX: pt.relX,
        relativeY: pt.relY,
        speed
      }
    };
  }

  // `click [left|right|double] [X,Y|#N]` | `double_click [X,Y|#N]` | `right_click [X,Y|#N]`
  if (verb === "click" || verb === "double_click" || verb === "right_click") {
    let button: MouseButton = verb === "right_click" ? "right" : "left";
    let count = verb === "double_click" ? 2 : 1;
    let x: number | undefined;
    let y: number | undefined;
    let somId: number | undefined;

    for (let i = 1; i < tokens.length; i++) {
      const rawTok = tokens[i];
      const t = rawTok.toLowerCase();
      if (t === "right") button = "right";
      else if (t === "middle") button = "middle";
      else if (t === "left") button = "left";
      else if (t === "double") count = 2;
      else if (t === "triple") count = 3;
      else if (rawTok.startsWith("#")) {
        const parsedSom = parseSomRef(rawTok);
        if (parsedSom === null) {
          return { error: "Invalid SoM element reference in click: use #1, #2, ..." };
        }
        somId = parsedSom;
      } else if (t.includes(",")) {
        const pt = parseCoordPair(t);
        if (!pt || pt.relX || pt.relY) {
          return { error: "Click coordinates must be absolute finite picture coordinates." };
        }
        x = pt.x;
        y = pt.y;
      }
    }
    return { command: { kind: "click", raw: line, button, count, x, y, somId } };
  }

  // `down [left|right] [X,Y]`
  if (verb === "down") {
    let button: MouseButton = "left";
    let x: number | undefined;
    let y: number | undefined;
    for (let i = 1; i < tokens.length; i++) {
      const t = tokens[i].toLowerCase();
      if (t === "right" || t === "left" || t === "middle") button = t;
      else if (t.includes(",")) {
        const pt = parseCoordPair(t);
        if (!pt) return { error: "Invalid OpenDive point." };
        x = pt.x;
        y = pt.y;
      }
    }
    return { command: { kind: "down", raw: line, button, x, y } };
  }

  // `up` or `up X,Y`
  if (verb === "up") {
    let button: MouseButton = "left";
    let x: number | undefined;
    let y: number | undefined;
    if (tokens.length > 3) {
      return { error: "Use up or up X,Y." };
    }
    for (let i = 1; i < tokens.length; i++) {
      const t = tokens[i].toLowerCase();
      if (t === "right" || t === "left" || t === "middle") button = t;
      else if (t.includes(",")) {
        const pt = parseCoordPair(t);
        if (!pt) return { error: "Use up or up X,Y." };
        x = pt.x;
        y = pt.y;
      }
    }
    return { command: { kind: "up", raw: line, button, x, y } };
  }

  // `drag X1,Y1 X2,Y2 [SPEED]` or `drag #A #B [SPEED]`
  if (verb === "drag") {
    if (tokens.length < 3) return { error: "Use drag X1,Y1 X2,Y2 [SPEED] or drag #A #B [SPEED]." };

    let fromPt: Point = { x: 0, y: 0 };
    let toPt: Point = { x: 0, y: 0 };
    let fromSomId: number | undefined;
    let toSomId: number | undefined;

    if (tokens[1].startsWith("#")) {
      const parsedFrom = parseSomRef(tokens[1]);
      if (parsedFrom === null) {
        return { error: "Invalid SoM element reference in drag: use #1, #2, ..." };
      }
      fromSomId = parsedFrom;
    } else {
      const from = parseCoordPair(tokens[1]);
      if (!from) return { error: "Invalid OpenDive point." };
      fromPt = { x: from.x, y: from.y };
    }

    if (tokens[2].startsWith("#")) {
      const parsedTo = parseSomRef(tokens[2]);
      if (parsedTo === null) {
        return { error: "Invalid SoM element reference in drag: use #1, #2, ..." };
      }
      toSomId = parsedTo;
    } else {
      const to = parseCoordPair(tokens[2]);
      if (!to) return { error: "Invalid OpenDive point." };
      toPt = { x: to.x, y: to.y };
    }

    const speed = tokens[3] ? Number(tokens[3].replace(/^@/, "")) : undefined;
    return {
      command: {
        kind: "drag",
        raw: line,
        from: fromPt,
        to: toPt,
        speed: Number.isFinite(speed) ? speed : undefined,
        fromSomId,
        toSomId
      }
    };
  }

  // `scroll DY` or `scroll DY,DX` or `scrollDY` / `scrollDY,DX`
  if (verb === "scroll" || verb.startsWith("scroll")) {
    const arg = verb === "scroll" ? tokens[1] : tokens[0].slice(6);
    if (!arg) {
      return { error: "Use scroll DY or scroll DY,DX with integer pixels." };
    }
    const parts = arg.split(",");
    if (parts.length > 2) {
      return { error: "Use scroll DY or scroll DY,DX with integer pixels." };
    }
    const dy = Number(parts[0]);
    const dx = parts[1] !== undefined ? Number(parts[1]) : 0;
    if (!Number.isInteger(dy) || !Number.isInteger(dx)) {
      return { error: "Use scroll DY or scroll DY,DX with integer pixels." };
    }
    return { command: { kind: "scroll", raw: line, dy, dx } };
  }

  // `press <chord>`
  if (verb === "press" || verb === "key") {
    if (!tokens[1]) return { error: "Invalid OpenDive command argument." };
    return { command: { kind: "press", raw: line, chord: tokens[1] } };
  }

  if (verb === "keydown") {
    if (!tokens[1]) return { error: "Invalid OpenDive command argument." };
    return { command: { kind: "keydown", raw: line, key: tokens[1] } };
  }

  if (verb === "keyup") {
    if (!tokens[1]) return { error: "Invalid OpenDive command argument." };
    return { command: { kind: "keyup", raw: line, key: tokens[1] } };
  }

  // `release`
  if (verb === "release") {
    if (tokens.length > 1) {
      return { error: "Start each command on its own line. release takes no arguments and clears all holds." };
    }
    return { command: { kind: "release", raw: line } };
  }

  // `sleep` or `sleep MILLISECONDS` or `sleep500`
  if (verb === "sleep" || verb.startsWith("sleep")) {
    const arg = verb === "sleep" ? tokens[1] : tokens[0].slice(5);
    const ms = arg === undefined ? 250 : Number(arg);
    if (!Number.isFinite(ms) || ms < 0) {
      return { error: "Use sleep or sleep MILLISECONDS." };
    }
    return { command: { kind: "sleep", raw: line, ms } };
  }

  // `wait TIMESTAMP`
  if (verb === "wait") {
    const ts = Number(tokens[1]);
    if (!Number.isFinite(ts) || ts < 0) {
      return { error: "Use wait TIMESTAMP with one finite, nonnegative monotonic reference timestamp in seconds." };
    }
    if (ts > 86400) {
      return { error: "The wait timestamp is too large." };
    }
    return { command: { kind: "wait", raw: line, timestampSec: ts } };
  }

  // `confirm cancel` or `confirm MILLISECONDS X,Y [reason...]`
  if (verb === "confirm") {
    if (tokens[1]?.toLowerCase() === "cancel") {
      return { command: { kind: "confirm_cancel", raw: line } };
    }
    if (holdState && (holdState.heldKeys.size > 0 || holdState.heldMouseButtons.size > 0)) {
      return { error: "Use release before confirm." };
    }
    const ms = Number(tokens[1]);
    const pt = tokens[2] ? parseCoordPair(tokens[2]) : null;
    if (!Number.isFinite(ms) || ms <= 0) {
      return { error: "Use confirm MILLISECONDS X,Y with a positive duration." };
    }
    if (!pt || pt.relX || pt.relY) {
      return { error: "Use confirm MILLISECONDS X,Y with absolute picture coordinates." };
    }
    const reason = tokens.slice(3).join(" ").trim() || undefined;
    return { command: { kind: "confirm", raw: line, ms, x: pt.x, y: pt.y, reason } };
  }

  // `pen1 [@SPEED] [COLOR] [WIDTH] X1,Y1 X2,Y2 ...`
  if (/^pen\d*$/.test(verb)) {
    let speed: number | undefined;
    let color: string | undefined;
    let width: number | undefined;
    const points: Point[] = [];
    for (let i = 1; i < tokens.length; i++) {
      const tok = tokens[i];
      if (tok.startsWith("@")) {
        const s = parseSpeedToken(tok);
        if (s === null) return { error: "Use @1 to @10000 on pens, bg or erase." };
        speed = s;
      } else if (tok.includes(",")) {
        const pt = parseCoordPair(tok);
        if (!pt) return { error: "Invalid OpenDive polyline." };
        points.push({ x: pt.x, y: pt.y });
      } else if (COLOR_REGEX.test(tok)) {
        color = tok;
      } else if (/^\d+(\.\d+)?$/.test(tok)) {
        width = Number(tok);
      }
    }
    if (points.length === 0) {
      return { error: "Supply at least one drawing point." };
    }
    return {
      command: {
        kind: "pen",
        raw: line,
        penId: verb,
        speed,
        color,
        width,
        points,
        drawingId: nextAnnotationId("ink")
      }
    };
  }

  // `bg move [@SPEED] X,Y` | `bg down [COLOR] [WIDTH]` | `bg up` | `bg on [COLOR]` | `bg off`
  if (verb === "bg") {
    const sub = tokens[1]?.toLowerCase();
    if (sub === "move") {
      let speed: number | undefined;
      let coordToken: string | undefined;
      for (let i = 2; i < tokens.length; i++) {
        const tok = tokens[i];
        if (tok.startsWith("@")) {
          const s = parseSpeedToken(tok);
          if (s === null) return { error: "Use @1 to @10000 on pens, bg or erase." };
          speed = s;
        } else if (tok.includes(",")) {
          coordToken = tok;
        }
      }
      const pt = coordToken ? parseCoordPair(coordToken) : null;
      if (!pt) return { error: "Use bg move [@SPEED] X,Y. Set color and width with bg down." };
      return { command: { kind: "bg_move", raw: line, x: pt.x, y: pt.y, speed } };
    }
    if (sub === "down") {
      if (holdState && !holdState.bgMarkerPositioned) {
        return { error: "Position bg with move before down." };
      }
      let color: string | undefined;
      let width: number | undefined;
      for (let i = 2; i < tokens.length; i++) {
        const tok = tokens[i];
        if (COLOR_REGEX.test(tok)) color = tok;
        else if (/^\d+(\.\d+)?$/.test(tok)) width = Number(tok);
      }
      return { command: { kind: "bg_down", raw: line, color, width } };
    }
    if (sub === "up") {
      if (tokens.length > 2) return { error: "Use bg up without arguments." };
      return { command: { kind: "bg_up", raw: line } };
    }
    if (sub === "on") {
      const color = tokens[2] && COLOR_REGEX.test(tokens[2]) ? tokens[2] : undefined;
      return { command: { kind: "bg_toggle", raw: line, on: true, color } };
    }
    if (sub === "off") {
      if (tokens.length > 2) return { error: "Use bg off without arguments." };
      return { command: { kind: "bg_toggle", raw: line, on: false } };
    }
    return { error: "Use bg on [COLOR] or bg off for text backgrounds. Marker actions are move, down and up." };
  }

  // `erase [@SPEED] [ID|all]`
  if (verb === "erase" || verb === "annotations.clear") {
    if (verb === "annotations.clear") {
      return { command: { kind: "erase", raw: line, target: "all" } };
    }
    let speed: number | undefined;
    let target = "all";
    for (let i = 1; i < tokens.length; i++) {
      const tok = tokens[i];
      if (tok.startsWith("@")) {
        const s = parseSpeedToken(tok);
        if (s === null) return { error: "Use @1 to @10000 on pens, bg or erase." };
        speed = s;
      } else {
        target = tok;
      }
    }
    return { command: { kind: "erase", raw: line, target, speed } };
  }

  // `selection copy` | `selection cut` | `selection paste [X,Y]`
  if (verb === "selection") {
    const op = tokens[1]?.toLowerCase();
    if (op !== "copy" && op !== "cut" && op !== "paste") {
      return { error: "Use selection copy, selection cut or selection paste [X,Y]." };
    }
    let x: number | undefined;
    let y: number | undefined;
    for (let i = 2; i < tokens.length; i++) {
      const tok = tokens[i];
      if (tok.startsWith("@") || COLOR_REGEX.test(tok) || /^\d+$/.test(tok)) {
        return { error: "Selection does not accept color, size or speed." };
      }
      if (op === "paste" && tok.includes(",")) {
        const pt = parseCoordPair(tok);
        if (!pt) return { error: "Invalid selection clipboard command." };
        x = pt.x;
        y = pt.y;
      }
    }
    return { command: { kind: "selection", raw: line, op, x, y } };
  }

  return { error: `Unsupported OpenDive command: ${verb}` };
}

/**
 * Updates hold state after a command executes, enforcing invariants across batches.
 */
export function applyHoldTransition(state: InputHoldState, cmd: OpenDiveCommand): void {
  switch (cmd.kind) {
    case "keydown":
      state.heldKeys.add(cmd.key.toLowerCase());
      break;
    case "keyup":
      state.heldKeys.delete(cmd.key.toLowerCase());
      break;
    case "down":
      state.heldMouseButtons.add(cmd.button);
      break;
    case "up":
      state.heldMouseButtons.delete(cmd.button);
      break;
    case "release":
      state.heldKeys.clear();
      state.heldMouseButtons.clear();
      break;
    case "bg_move":
      state.bgMarkerPositioned = true;
      state.bgMarkerPos = { x: cmd.x, y: cmd.y };
      break;
    case "bg_down":
      state.bgMarkerDown = true;
      break;
    case "bg_up":
      state.bgMarkerDown = false;
      break;
    default:
      break;
  }
}

const DSML_PROTOCOL_TAG_RE = /<\/?[｜|]+\s*DSML\s*[｜|]+[^>]*>/gi;
const DSML_UNCLOSED_TAIL_RE = /<\/?[｜|]+\s*DSML\s*[｜|]+.*$/gi;
const MODEL_SPECIAL_TOKEN_RE = /<[｜|][^>\n｜|]+[｜|]>/g;

/**
 * Strips leaked DeepSeek/model internal markup such as `</｜DSML｜ parameter>`
 * or `<｜DSML｜function_calls>` from streamed DSL lines cleanly.
 */
export function stripModelProtocolArtifacts(rawLine: string): string {
  return rawLine
    .replace(DSML_PROTOCOL_TAG_RE, "")
    .replace(DSML_UNCLOSED_TAIL_RE, "")
    .replace(MODEL_SPECIAL_TOKEN_RE, "")
    .trim();
}

/**
 * Normalizes a streamed DSL line:
 * - Strips leaked DeepSeek DSML / model special tags (e.g. `continue</｜｜DSML｜｜ parameter>`)
 * - Drops empty lines, comments, and markdown code fences
 * - Collapses glued `continuecontinue` / `donedone` into `continue` / `done`
 * - Splits terminal `continue`/`done` glued onto non-text commands (e.g. `sleep 300continue`)
 */
export function normalizeStreamedDslLine(rawLine: string): string[] {
  const line = stripModelProtocolArtifacts(rawLine);
  if (!line || line.startsWith("#") || line.startsWith("//") || line.startsWith("```")) {
    return [];
  }

  const gluedContinue = line.match(/^(?:continue)+(\s+.*)?$/i);
  if (gluedContinue) {
    return [`continue${gluedContinue[1] ?? ""}`];
  }

  const gluedDone = line.match(/^(?:done)+(\s+.*)?$/i);
  if (gluedDone) {
    return [`done${gluedDone[1] ?? ""}`];
  }

  const gluedSuffix = line.match(
    /^((?:sleep\s+\d+|release|press\s+\S+|click\s+(?:(?:left|right|middle|double|triple)\s+)*\d+,\d+|move\s+[+-]?\d+,[+-]?\d+(?:\s+@?\d+)?|scroll\s+-?\d+(?:,-?\d+)?))((?:continue|done)+)(\s+.*)?$/i
  );
  if (gluedSuffix) {
    const cmdPart = gluedSuffix[1].trim();
    const termVerb = gluedSuffix[2].toLowerCase().startsWith("done") ? "done" : "continue";
    const termRest = gluedSuffix[3] ?? "";
    return [cmdPart, `${termVerb}${termRest}`];
  }

  return [line];
}

/**
 * Splits a streaming text chunk into complete lines, retaining any partial trailing line.
 */
export class StreamingLineSplitter {
  private buffer = "";

  push(chunk: string): string[] {
    this.buffer += chunk;
    const lines: string[] = [];
    let idx = this.buffer.indexOf("\n");
    while (idx !== -1) {
      lines.push(this.buffer.slice(0, idx).replace(/\r$/, ""));
      this.buffer = this.buffer.slice(idx + 1);
      idx = this.buffer.indexOf("\n");
    }
    return lines;
  }

  flush(): string[] {
    const rem = this.buffer.trim();
    this.buffer = "";
    return rem ? [rem] : [];
  }
}
