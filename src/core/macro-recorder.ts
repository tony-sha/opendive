// Record-by-Demonstration Macro Recorder & Auto-Parameterization Engine
// Captures safe desktop interaction events (excluding Privacy Shield / secure inputs),
// coalesces micro-jitter and consecutive typing/scrolls, inserts bounded sleep intervals,
// extracts {{param}} placeholders automatically, and safely renders parameterized DSL.

import { validateHttpUrl } from "../adapters/browser-bridge.js";
import { parseOpenDiveLine } from "./dsl.js";
import {
  normalizeSlashAlias,
  type MacroWorkflow
} from "./macros.js";
import { checkPrivacyShield } from "./safety.js";
import type { MouseButton, OpenDiveLanguage, WindowInfo } from "./types.js";

export type RecordedEventKind =
  | "move"
  | "click"
  | "double_click"
  | "type"
  | "press"
  | "open_app"
  | "open_url"
  | "scroll";

export interface RecordedStepEvent {
  kind: RecordedEventKind;
  timestamp?: number;
  x?: number;
  y?: number;
  button?: MouseButton;
  somId?: number;
  text?: string;
  chord?: string;
  app?: string;
  url?: string;
  dx?: number;
  dy?: number;
  targetLabel?: string;
  targetRole?: string;
  secure?: boolean;
  window?: WindowInfo | null;
  privacyBlocked?: boolean;
}

export interface MacroParamDefinition {
  name: string;
  label: string;
  defaultValue: string;
  kind?: "query" | "text" | "url";
}

export interface StartRecordingOptions {
  name?: string;
  description?: string;
  slashAlias?: string;
  triggers?: string[];
}

export interface StopRecordingOverrides {
  name?: string;
  description?: string;
  slashAlias?: string;
  triggers?: string[];
  language?: OpenDiveLanguage;
}

function formatLocalClock(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export interface RecordedMacroDraft {
  name: string;
  description?: string;
  slashAlias?: string;
  triggers: string[];
  commands: string[];
  templateCommands: string[];
  params: MacroParamDefinition[];
  stepCount: number;
  skippedPrivacyCount: number;
  coalescedCount: number;
  startedAt: number;
  stoppedAt: number;
  durationMs: number;
}

export interface MacroRecorderStatus {
  state: "idle" | "recording";
  name?: string;
  description?: string;
  slashAlias?: string;
  startedAt?: number;
  eventCount: number;
  skippedPrivacyCount: number;
  coalescedCount: number;
  lastDraft?: RecordedMacroDraft | null;
}

export interface RecordEventResult {
  accepted: boolean;
  coalesced?: boolean;
  privacyBlocked?: boolean;
  skippedReason?: string;
  stepCount: number;
}

export interface MacroRecorderOptions {
  jitterThresholdPx?: number;
  minSleepMs?: number;
  maxSleepMs?: number;
  typeMergeWindowMs?: number;
  scrollMergeWindowMs?: number;
}

export interface SlashMacroInvocation {
  isSlash: boolean;
  alias: string;
  argsText: string;
  args: string[];
  namedArgs: Record<string, string>;
  raw: string;
}

export interface ParameterizedMacroWorkflow extends MacroWorkflow {
  templateCommands?: string[];
  params?: MacroParamDefinition[];
}

type InternalStep =
  | {
      kind: "sleep";
      ms: number;
    }
  | {
      kind: "move";
      ts: number;
      endTs: number;
      x?: number;
      y?: number;
      somId?: number;
      targetLabel?: string;
    }
  | {
      kind: "click" | "double_click";
      ts: number;
      endTs: number;
      button: MouseButton;
      x?: number;
      y?: number;
      somId?: number;
      targetLabel?: string;
    }
  | {
      kind: "type";
      ts: number;
      endTs: number;
      text: string;
      somId?: number;
      targetLabel?: string;
    }
  | {
      kind: "press";
      ts: number;
      endTs: number;
      chord: string;
      targetLabel?: string;
    }
  | {
      kind: "open_app";
      ts: number;
      endTs: number;
      app: string;
      targetLabel?: string;
    }
  | {
      kind: "open_url";
      ts: number;
      endTs: number;
      url: string;
      targetLabel?: string;
    }
  | {
      kind: "scroll";
      ts: number;
      endTs: number;
      dy: number;
      dx: number;
      targetLabel?: string;
    };

const PARAM_PLACEHOLDER_REGEX = /{{\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*}}/g;

function neutralizeLineControlChars(value: string): string {
  return value.replace(/\0/g, "").replace(/[\r\n\u2028\u2029\x00-\x1f\x7f]+/g, " ");
}

function stripControlCharsAndNewlines(value: string): string {
  return neutralizeLineControlChars(value).replace(/\s{2,}/g, " ").trim();
}

function escapeDoubleQuotedContent(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function isSecureEvent(ev: RecordedStepEvent): { blocked: boolean; reason?: string } {
  if (ev.privacyBlocked) {
    return { blocked: true, reason: "Privacy Shield flagged event as blocked" };
  }
  if (ev.secure) {
    return { blocked: true, reason: "Secure input field excluded from recording" };
  }
  if (ev.targetRole && /secure/i.test(ev.targetRole)) {
    return { blocked: true, reason: `Secure role (${ev.targetRole}) excluded from recording` };
  }
  if (ev.window) {
    const privacy = checkPrivacyShield(ev.window, true);
    if (privacy.blocked) {
      return { blocked: true, reason: privacy.reason ?? "Privacy Shield excluded window" };
    }
  }
  return { blocked: false };
}

function inferTextParamMeta(
  step: Extract<InternalStep, { kind: "type" }>,
  prevAction?: InternalStep
): { baseName: string; label: string; kind: "query" | "text" | "url" } {
  const targetLabel = (step.targetLabel ?? "").trim();
  const prevIsSearchChord =
    prevAction?.kind === "press" && /^(?:cmd|ctrl)\+[fk]$/i.test(prevAction.chord.trim());

  if (prevIsSearchChord || /search|query|filter|find|搜索|查找|筛选/i.test(targetLabel)) {
    return { baseName: "query", label: targetLabel || "搜索词", kind: "query" };
  }
  if (/^https?:\/\//i.test(step.text.trim()) || /url|link|address|网址|链接|地址栏/i.test(targetLabel)) {
    return { baseName: "url", label: targetLabel || "目标链接", kind: "url" };
  }
  if (/message|chat|reply|send|body|content|消息|回复|发送|正文|内容|日报/i.test(targetLabel)) {
    return { baseName: "message", label: targetLabel || "发送文本", kind: "text" };
  }
  if (/title|subject|标题|主题/i.test(targetLabel)) {
    return { baseName: "title", label: targetLabel || "标题", kind: "text" };
  }
  if (/contact|recipient|user|name|联系人|收件人|对象/i.test(targetLabel)) {
    return { baseName: "target", label: targetLabel || "目标对象", kind: "text" };
  }
  return { baseName: "input", label: targetLabel || "输入文本", kind: "text" };
}

function allocateParamName(baseName: string, used: Set<string>): string {
  const safeBase = /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(baseName) ? baseName : "param";
  if (!used.has(safeBase)) {
    used.add(safeBase);
    return safeBase;
  }
  let idx = 2;
  while (used.has(`${safeBase}_${idx}`)) {
    idx += 1;
  }
  const unique = `${safeBase}_${idx}`;
  used.add(unique);
  return unique;
}

function compileStepToDsl(step: InternalStep, paramPlaceholder?: string): string {
  switch (step.kind) {
    case "sleep":
      return `sleep ${Math.round(step.ms)}`;
    case "move":
      if (step.somId !== undefined) return `move #${step.somId}`;
      return `move ${Math.round(step.x ?? 0)},${Math.round(step.y ?? 0)}`;
    case "click": {
      const target =
        step.somId !== undefined
          ? ` #${step.somId}`
          : step.x !== undefined && step.y !== undefined
            ? ` ${Math.round(step.x)},${Math.round(step.y)}`
            : "";
      return `click ${step.button}${target}`;
    }
    case "double_click": {
      const target =
        step.somId !== undefined
          ? ` #${step.somId}`
          : step.x !== undefined && step.y !== undefined
            ? ` ${Math.round(step.x)},${Math.round(step.y)}`
            : "";
      return `click double${target}`;
    }
    case "type": {
      const value = paramPlaceholder ? `{{${paramPlaceholder}}}` : step.text;
      if (step.somId !== undefined) {
        const quotedVal = paramPlaceholder ? value : escapeDoubleQuotedContent(value);
        return `type #${step.somId} "${quotedVal}"`;
      }
      return `text ${value}`;
    }
    case "press":
      return `press ${step.chord}`;
    case "open_app":
      return /\s/.test(step.app) ? `open "${escapeDoubleQuotedContent(step.app)}"` : `open ${step.app}`;
    case "open_url": {
      const val = paramPlaceholder ? `{{${paramPlaceholder}}}` : step.url;
      return `open_url ${val}`;
    }
    case "scroll":
      return step.dx !== 0 ? `scroll ${step.dy},${step.dx}` : `scroll ${step.dy}`;
  }
}

/**
 * Record-by-Demonstration state machine.
 * Captures user desktop steps, drops Privacy Shield / secure-input events,
 * merges micro-jitter and consecutive typing/scrolls, inserts bounded sleep steps,
 * and auto-extracts {{param}} templates on stopRecording().
 */
export class MacroRecorder {
  private readonly jitterThresholdPx: number;
  private readonly minSleepMs: number;
  private readonly maxSleepMs: number;
  private readonly typeMergeWindowMs: number;
  private readonly scrollMergeWindowMs: number;

  private state: "idle" | "recording" = "idle";
  private sessionMeta: StartRecordingOptions = {};
  private startedAt = 0;
  private steps: InternalStep[] = [];
  private lastEventEndTs = 0;
  private lastPointerPos: { x: number; y: number } | null = null;
  private skippedPrivacyCount = 0;
  private coalescedCount = 0;
  private lastDraft: RecordedMacroDraft | null = null;

  constructor(options: MacroRecorderOptions = {}) {
    this.jitterThresholdPx = Math.max(0, options.jitterThresholdPx ?? 8);
    this.minSleepMs = Math.max(50, options.minSleepMs ?? 250);
    this.maxSleepMs = Math.max(this.minSleepMs, options.maxSleepMs ?? 1000);
    this.typeMergeWindowMs = Math.max(0, options.typeMergeWindowMs ?? 2000);
    this.scrollMergeWindowMs = Math.max(0, options.scrollMergeWindowMs ?? 400);
  }

  startRecording(options: StartRecordingOptions = {}): MacroRecorderStatus {
    if (this.state === "recording") {
      throw new Error("MacroRecorder is already recording");
    }
    const slashAlias = normalizeSlashAlias(options.slashAlias);
    this.state = "recording";
    this.sessionMeta = {
      name: options.name?.trim() || undefined,
      description: options.description?.trim() || undefined,
      slashAlias,
      triggers: options.triggers?.map((t) => t.trim()).filter(Boolean)
    };
    this.startedAt = Date.now();
    this.steps = [];
    this.lastEventEndTs = 0;
    this.lastPointerPos = null;
    this.skippedPrivacyCount = 0;
    this.coalescedCount = 0;
    return this.getStatus();
  }

  cancelRecording(): void {
    this.state = "idle";
    this.steps = [];
    this.sessionMeta = {};
    this.lastEventEndTs = 0;
    this.lastPointerPos = null;
  }

  getStatus(): MacroRecorderStatus {
    const actionCount = this.steps.filter((s) => s.kind !== "sleep").length;
    return {
      state: this.state,
      ...(this.state === "recording"
        ? {
            name: this.sessionMeta.name,
            description: this.sessionMeta.description,
            slashAlias: this.sessionMeta.slashAlias,
            startedAt: this.startedAt
          }
        : {}),
      eventCount: actionCount,
      skippedPrivacyCount: this.skippedPrivacyCount,
      coalescedCount: this.coalescedCount,
      lastDraft: this.lastDraft
    };
  }

  private maybeInsertSleep(ts: number): void {
    if (this.steps.length === 0 || this.lastEventEndTs <= 0) return;
    const last = this.steps[this.steps.length - 1];
    if (last.kind === "sleep") return;
    const delta = ts - this.lastEventEndTs;
    if (delta < this.minSleepMs) return;
    const rounded = Math.round(delta / 50) * 50;
    const clamped = Math.max(this.minSleepMs, Math.min(this.maxSleepMs, rounded));
    this.steps.push({ kind: "sleep", ms: clamped });
  }

  private getActionStepCount(): number {
    return this.steps.filter((s) => s.kind !== "sleep").length;
  }

  recordEvent(ev: RecordedStepEvent): RecordEventResult {
    if (this.state !== "recording") {
      return {
        accepted: false,
        skippedReason: "MacroRecorder is not recording",
        stepCount: this.getActionStepCount()
      };
    }

    const privacy = isSecureEvent(ev);
    if (privacy.blocked) {
      this.skippedPrivacyCount += 1;
      return {
        accepted: false,
        privacyBlocked: true,
        skippedReason: privacy.reason,
        stepCount: this.getActionStepCount()
      };
    }

    const ts =
      typeof ev.timestamp === "number" && Number.isFinite(ev.timestamp) ? ev.timestamp : Date.now();

    switch (ev.kind) {
      case "move": {
        const hasSom = typeof ev.somId === "number" && Number.isInteger(ev.somId) && ev.somId >= 1;
        const hasCoords =
          typeof ev.x === "number" &&
          Number.isFinite(ev.x) &&
          typeof ev.y === "number" &&
          Number.isFinite(ev.y);
        if (!hasSom && !hasCoords) {
          return {
            accepted: false,
            skippedReason: "move event requires x,y or somId",
            stepCount: this.getActionStepCount()
          };
        }
        const rx = hasCoords ? Math.round(ev.x!) : undefined;
        const ry = hasCoords ? Math.round(ev.y!) : undefined;

        const last = this.steps[this.steps.length - 1];
        if (last && last.kind === "move") {
          last.x = rx;
          last.y = ry;
          last.somId = hasSom ? ev.somId : undefined;
          last.endTs = ts;
          this.lastEventEndTs = Math.max(this.lastEventEndTs, ts);
          if (rx !== undefined && ry !== undefined) {
            this.lastPointerPos = { x: rx, y: ry };
          }
          this.coalescedCount += 1;
          return { accepted: true, coalesced: true, stepCount: this.getActionStepCount() };
        }

        if (rx !== undefined && ry !== undefined && this.lastPointerPos) {
          const dist = Math.hypot(rx - this.lastPointerPos.x, ry - this.lastPointerPos.y);
          if (dist <= this.jitterThresholdPx) {
            this.coalescedCount += 1;
            return { accepted: true, coalesced: true, stepCount: this.getActionStepCount() };
          }
        }

        this.maybeInsertSleep(ts);
        this.steps.push({
          kind: "move",
          ts,
          endTs: ts,
          x: rx,
          y: ry,
          somId: hasSom ? ev.somId : undefined,
          targetLabel: ev.targetLabel?.trim() || undefined
        });
        if (rx !== undefined && ry !== undefined) {
          this.lastPointerPos = { x: rx, y: ry };
        }
        this.lastEventEndTs = ts;
        return { accepted: true, stepCount: this.getActionStepCount() };
      }

      case "click":
      case "double_click": {
        const hasSom = typeof ev.somId === "number" && Number.isInteger(ev.somId) && ev.somId >= 1;
        const hasCoords =
          typeof ev.x === "number" &&
          Number.isFinite(ev.x) &&
          typeof ev.y === "number" &&
          Number.isFinite(ev.y);
        if (!hasSom && !hasCoords) {
          return {
            accepted: false,
            skippedReason: `${ev.kind} event requires x,y or somId`,
            stepCount: this.getActionStepCount()
          };
        }
        const rx = hasCoords ? Math.round(ev.x!) : undefined;
        const ry = hasCoords ? Math.round(ev.y!) : undefined;
        const button: MouseButton =
          ev.button === "right" || ev.button === "middle" ? ev.button : "left";

        // Drop an immediately preceding redundant move pointing at the same target
        const last = this.steps[this.steps.length - 1];
        let coalesced = false;
        if (last && last.kind === "move") {
          const sameSom = hasSom && last.somId === ev.somId;
          const closeCoords =
            rx !== undefined &&
            ry !== undefined &&
            last.x !== undefined &&
            last.y !== undefined &&
            Math.hypot(rx - last.x, ry - last.y) <= this.jitterThresholdPx;
          if (sameSom || closeCoords) {
            this.steps.pop();
            let prevActionEndTs = 0;
            for (let i = this.steps.length - 1; i >= 0; i--) {
              const candidate = this.steps[i];
              if (candidate.kind !== "sleep") {
                prevActionEndTs = candidate.endTs;
                break;
              }
            }
            this.lastEventEndTs = prevActionEndTs;
            this.coalescedCount += 1;
            coalesced = true;
          }
        }

        this.maybeInsertSleep(ts);
        this.steps.push({
          kind: ev.kind,
          ts,
          endTs: ts,
          button,
          x: rx,
          y: ry,
          somId: hasSom ? ev.somId : undefined,
          targetLabel: ev.targetLabel?.trim() || undefined
        });
        if (rx !== undefined && ry !== undefined) {
          this.lastPointerPos = { x: rx, y: ry };
        }
        this.lastEventEndTs = ts;
        return { accepted: true, ...(coalesced ? { coalesced: true } : {}), stepCount: this.getActionStepCount() };
      }

      case "type": {
        const rawText = typeof ev.text === "string" ? neutralizeLineControlChars(ev.text) : "";
        if (!rawText) {
          return {
            accepted: false,
            skippedReason: "Empty text input skipped",
            stepCount: this.getActionStepCount()
          };
        }
        const hasSom = typeof ev.somId === "number" && Number.isInteger(ev.somId) && ev.somId >= 1;
        const last = this.steps[this.steps.length - 1];
        if (
          last &&
          last.kind === "type" &&
          last.somId === (hasSom ? ev.somId : undefined) &&
          ts - last.endTs <= this.typeMergeWindowMs
        ) {
          last.text = `${last.text}${rawText}`;
          last.endTs = ts;
          if (!last.targetLabel && ev.targetLabel?.trim()) {
            last.targetLabel = ev.targetLabel.trim();
          }
          this.lastEventEndTs = Math.max(this.lastEventEndTs, ts);
          this.coalescedCount += 1;
          return { accepted: true, coalesced: true, stepCount: this.getActionStepCount() };
        }

        if (!rawText.trim()) {
          return {
            accepted: false,
            skippedReason: "Whitespace-only standalone text input skipped",
            stepCount: this.getActionStepCount()
          };
        }

        this.maybeInsertSleep(ts);
        this.steps.push({
          kind: "type",
          ts,
          endTs: ts,
          text: rawText,
          somId: hasSom ? ev.somId : undefined,
          targetLabel: ev.targetLabel?.trim() || undefined
        });
        this.lastEventEndTs = ts;
        return { accepted: true, stepCount: this.getActionStepCount() };
      }

      case "press": {
        const chord = stripControlCharsAndNewlines(typeof ev.chord === "string" ? ev.chord : "").replace(
          /\s+/g,
          ""
        );
        if (!chord) {
          return {
            accepted: false,
            skippedReason: "press event requires a key chord",
            stepCount: this.getActionStepCount()
          };
        }
        this.maybeInsertSleep(ts);
        this.steps.push({
          kind: "press",
          ts,
          endTs: ts,
          chord,
          targetLabel: ev.targetLabel?.trim() || undefined
        });
        this.lastEventEndTs = ts;
        return { accepted: true, stepCount: this.getActionStepCount() };
      }

      case "open_app": {
        const app = stripControlCharsAndNewlines(typeof ev.app === "string" ? ev.app : "");
        if (!app) {
          return {
            accepted: false,
            skippedReason: "open_app event requires an app name",
            stepCount: this.getActionStepCount()
          };
        }
        this.maybeInsertSleep(ts);
        this.steps.push({
          kind: "open_app",
          ts,
          endTs: ts,
          app,
          targetLabel: ev.targetLabel?.trim() || undefined
        });
        this.lastEventEndTs = ts;
        return { accepted: true, stepCount: this.getActionStepCount() };
      }

      case "open_url": {
        const rawUrl = stripControlCharsAndNewlines(typeof ev.url === "string" ? ev.url : "");
        const check = validateHttpUrl(rawUrl);
        if (!check.ok) {
          return {
            accepted: false,
            skippedReason: check.error ?? "Invalid or unsafe URL scheme",
            stepCount: this.getActionStepCount()
          };
        }
        this.maybeInsertSleep(ts);
        this.steps.push({
          kind: "open_url",
          ts,
          endTs: ts,
          url: check.url,
          targetLabel: ev.targetLabel?.trim() || undefined
        });
        this.lastEventEndTs = ts;
        return { accepted: true, stepCount: this.getActionStepCount() };
      }

      case "scroll": {
        const dy = typeof ev.dy === "number" && Number.isFinite(ev.dy) ? Math.round(ev.dy) : 0;
        const dx = typeof ev.dx === "number" && Number.isFinite(ev.dx) ? Math.round(ev.dx) : 0;
        if (dy === 0 && dx === 0) {
          return {
            accepted: false,
            skippedReason: "Zero scroll delta skipped",
            stepCount: this.getActionStepCount()
          };
        }
        const last = this.steps[this.steps.length - 1];
        if (last && last.kind === "scroll" && ts - last.endTs <= this.scrollMergeWindowMs) {
          last.dy += dy;
          last.dx += dx;
          last.endTs = ts;
          if (last.dy === 0 && last.dx === 0) {
            this.steps.pop();
          }
          this.lastEventEndTs = Math.max(this.lastEventEndTs, ts);
          this.coalescedCount += 1;
          return { accepted: true, coalesced: true, stepCount: this.getActionStepCount() };
        }

        this.maybeInsertSleep(ts);
        this.steps.push({
          kind: "scroll",
          ts,
          endTs: ts,
          dy,
          dx,
          targetLabel: ev.targetLabel?.trim() || undefined
        });
        this.lastEventEndTs = ts;
        return { accepted: true, stepCount: this.getActionStepCount() };
      }
    }
  }

  stopRecording(overrides: StopRecordingOverrides = {}): RecordedMacroDraft {
    if (this.state !== "recording") {
      throw new Error("MacroRecorder is not recording");
    }

    const stoppedAt = Date.now();
    const rawSteps = [...this.steps];

    // Strip leading/trailing sleep steps
    while (rawSteps.length > 0 && rawSteps[0].kind === "sleep") {
      rawSteps.shift();
    }
    while (rawSteps.length > 0 && rawSteps[rawSteps.length - 1].kind === "sleep") {
      rawSteps.pop();
    }

    const concreteRaw: string[] = [];
    const templateRaw: string[] = [];
    const params: MacroParamDefinition[] = [];
    const usedParamNames = new Set<string>();

    let prevActionStep: InternalStep | undefined;
    for (const step of rawSteps) {
      if (step.kind === "type") {
        const trimmedText = step.text.trim();
        if (!trimmedText) continue;
        const normalizedStep: Extract<InternalStep, { kind: "type" }> = {
          ...step,
          text: trimmedText
        };
        const meta = inferTextParamMeta(normalizedStep, prevActionStep);
        const paramName = allocateParamName(meta.baseName, usedParamNames);
        params.push({
          name: paramName,
          label: meta.label,
          defaultValue: trimmedText,
          kind: meta.kind
        });
        concreteRaw.push(compileStepToDsl(normalizedStep));
        templateRaw.push(compileStepToDsl(normalizedStep, paramName));
      } else if (step.kind === "open_url") {
        const paramName = allocateParamName("url", usedParamNames);
        params.push({
          name: paramName,
          label: step.targetLabel || "目标链接",
          defaultValue: step.url,
          kind: "url"
        });
        concreteRaw.push(compileStepToDsl(step));
        templateRaw.push(compileStepToDsl(step, paramName));
      } else {
        const line = compileStepToDsl(step);
        concreteRaw.push(line);
        templateRaw.push(line);
      }
      if (step.kind !== "sleep") {
        prevActionStep = step;
      }
    }

    const commands: string[] = [];
    const templateCommands: string[] = [];
    for (let i = 0; i < concreteRaw.length; i++) {
      const line = concreteRaw[i].trim();
      const parsed = parseOpenDiveLine(line);
      if (parsed.ignored || parsed.error || !parsed.command) continue;

      if (parsed.command.kind === "sleep") {
        if (parsed.command.ms <= 0 || parsed.command.ms > this.maxSleepMs) continue;
        if (commands.length === 0 || /^sleep\s+/i.test(commands[commands.length - 1])) {
          continue;
        }
      }
      commands.push(line);
      templateCommands.push(templateRaw[i]);
    }
    while (commands.length > 0 && /^sleep\s+/i.test(commands[commands.length - 1])) {
      commands.pop();
      templateCommands.pop();
    }

    const defaultAutoName =
      overrides.language === "en-US"
        ? `Recorded Macro ${formatLocalClock(stoppedAt)}`
        : `演示宏 ${formatLocalClock(stoppedAt)}`;
    const finalName =
      overrides.name?.trim() ||
      this.sessionMeta.name ||
      defaultAutoName;
    const finalDescription = overrides.description?.trim() || this.sessionMeta.description;
    const finalAlias =
      normalizeSlashAlias(overrides.slashAlias) ?? this.sessionMeta.slashAlias;
    const rawTriggers =
      overrides.triggers && overrides.triggers.length > 0
        ? overrides.triggers
        : this.sessionMeta.triggers && this.sessionMeta.triggers.length > 0
          ? this.sessionMeta.triggers
          : [finalName, ...(finalAlias ? [finalAlias] : [])];
    const triggers = Array.from(new Set(rawTriggers.map((t) => t.trim()).filter(Boolean)));

    const draft: RecordedMacroDraft = {
      name: finalName,
      ...(finalDescription ? { description: finalDescription } : {}),
      ...(finalAlias ? { slashAlias: finalAlias } : {}),
      triggers: triggers.length > 0 ? triggers : [finalName],
      commands,
      templateCommands,
      params,
      stepCount: rawSteps.filter((s) => s.kind !== "sleep").length,
      skippedPrivacyCount: this.skippedPrivacyCount,
      coalescedCount: this.coalescedCount,
      startedAt: this.startedAt,
      stoppedAt,
      durationMs: Math.max(0, stoppedAt - this.startedAt)
    };

    this.state = "idle";
    this.steps = [];
    this.sessionMeta = {};
    this.lastEventEndTs = 0;
    this.lastPointerPos = null;
    this.lastDraft = draft;
    return draft;
  }
}

/**
 * Neutralizes newline / control-character / DSL command injection inside a parameter value
 * before substituting into a template line.
 */
function sanitizeParamValueForTemplate(
  rawValue: string,
  options: { quoted: boolean; isUrl: boolean }
): string {
  if (options.isUrl) {
    if (/[\r\n\u2028\u2029\x00-\x1f\x7f]/.test(rawValue)) {
      throw new Error("URL macro parameter cannot contain newlines or control characters");
    }
    const trimmed = rawValue.trim();
    if (/\s/.test(trimmed)) {
      throw new Error("URL macro parameter cannot contain whitespace");
    }
    const check = validateHttpUrl(trimmed);
    if (!check.ok) {
      throw new Error(check.error ?? "Invalid or unsafe URL macro parameter");
    }
    return check.url;
  }

  const cleaned = stripControlCharsAndNewlines(rawValue);
  if (options.quoted) {
    return escapeDoubleQuotedContent(cleaned);
  }
  return cleaned;
}

function extractPlaceholderNames(templateCommands: string[]): string[] {
  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const line of templateCommands) {
    for (const match of line.matchAll(PARAM_PLACEHOLDER_REGEX)) {
      const name = match[1];
      if (!seen.has(name)) {
        seen.add(name);
        ordered.push(name);
      }
    }
  }
  return ordered;
}

/**
 * Renders parameterized DSL template commands (`{{paramName}}`) into safe, validated OpenDive DSL lines.
 * Strictly blocks newline/control-character injection, quote breakouts, unsafe URL schemes, and verb tampering.
 */
export function renderParameterizedMacro(
  templateCommands: string[],
  paramValues: Record<string, string> | string[],
  paramDefs?: MacroParamDefinition[]
): string[] {
  const placeholderOrder = extractPlaceholderNames(templateCommands);
  const resolvedValues: Record<string, string> = {};

  if (Array.isArray(paramValues)) {
    const names =
      paramDefs && paramDefs.length > 0 ? paramDefs.map((p) => p.name) : placeholderOrder;
    for (let i = 0; i < names.length; i++) {
      const name = names[i];
      if (paramValues[i] !== undefined) {
        resolvedValues[name] = String(paramValues[i]);
      } else if (paramDefs?.[i]?.defaultValue !== undefined) {
        resolvedValues[name] = paramDefs[i].defaultValue;
      }
    }
  } else {
    for (const def of paramDefs ?? []) {
      if (def.defaultValue !== undefined) {
        resolvedValues[def.name] = def.defaultValue;
      }
    }
    for (const [key, val] of Object.entries(paramValues ?? {})) {
      if (val !== undefined && val !== null) {
        resolvedValues[key] = String(val);
      }
    }
  }

  const rendered: string[] = [];
  for (const rawTemplate of templateCommands) {
    const templateLine = rawTemplate.trim();
    if (!templateLine) continue;

    // Reject templates whose command verb itself is parameterized
    const firstToken = templateLine.split(/\s+/)[0] ?? "";
    if (/{{\s*[a-zA-Z_][a-zA-Z0-9_]*\s*}}/.test(firstToken)) {
      throw new Error("Template command verb cannot be parameterized");
    }

    const isUrlLine = /^open[_-]url\s+/i.test(templateLine);
    const isQuotedTypeLine = /^type\s+#\d+\s+"[\s\S]*"$/i.test(templateLine);

    // Baseline parse with safe dummy values to lock expected command kind
    const baselineLine = templateLine.replace(
      PARAM_PLACEHOLDER_REGEX,
      isUrlLine ? "https://example.com" : "placeholder"
    );
    const baselineParsed = parseOpenDiveLine(baselineLine);
    if (baselineParsed.error || !baselineParsed.command) {
      throw new Error(`Invalid macro template line: ${baselineParsed.error ?? templateLine}`);
    }

    const outputLine = templateLine.replace(PARAM_PLACEHOLDER_REGEX, (_full, name: string) => {
      if (!(name in resolvedValues)) {
        throw new Error(`Missing value for macro parameter "${name}"`);
      }
      const safeVal = sanitizeParamValueForTemplate(resolvedValues[name], {
        quoted: isQuotedTypeLine,
        isUrl: isUrlLine
      });
      if (!safeVal && baselineParsed.command?.kind === "text") {
        throw new Error(`Macro parameter "${name}" cannot be empty`);
      }
      return safeVal;
    });

    if (/[\r\n\u2028\u2029]/.test(outputLine)) {
      throw new Error("Rendered macro command must be a single line");
    }

    const parsed = parseOpenDiveLine(outputLine);
    if (parsed.error || !parsed.command) {
      throw new Error(`Rendered macro command failed DSL validation: ${parsed.error ?? outputLine}`);
    }
    if (parsed.command.kind !== baselineParsed.command.kind) {
      throw new Error("Rendered macro command altered command kind");
    }
    if (parsed.command.kind === "open_url") {
      const urlCheck = validateHttpUrl(parsed.command.url);
      if (!urlCheck.ok) {
        throw new Error(urlCheck.error ?? "Unsafe URL in rendered macro");
      }
    }

    rendered.push(outputLine);
  }

  return rendered;
}

function tokenizeArgs(argsText: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let escaping = false;

  for (let i = 0; i < argsText.length; i++) {
    const ch = argsText[i];
    if (escaping) {
      current += ch;
      escaping = false;
      continue;
    }
    if (ch === "\\" && quote !== null) {
      escaping = true;
      continue;
    }
    if ((ch === '"' || ch === "'") && (!quote || quote === ch)) {
      if (quote === ch) {
        quote = null;
      } else if (current === "" || current.endsWith("=")) {
        quote = ch;
      } else {
        current += ch;
      }
      continue;
    }
    if (!quote && /\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }

  if (current.length > 0) {
    tokens.push(current);
  }
  return tokens;
}

/**
 * Parses a slash macro invocation such as `/日报 今天完成了测试` or `/send target=Alice message="hi"`
 * into normalized alias, raw argument string, positional args, and named `key=value` args.
 */
export function parseSlashMacroInvocation(input: string): SlashMacroInvocation {
  const raw = String(input ?? "");
  const trimmed = raw.trim();
  if (!trimmed.startsWith("/")) {
    return {
      isSlash: false,
      alias: "",
      argsText: "",
      args: [],
      namedArgs: {},
      raw
    };
  }

  const afterSlash = trimmed.slice(1).trim();
  if (!afterSlash) {
    return {
      isSlash: false,
      alias: "",
      argsText: "",
      args: [],
      namedArgs: {},
      raw
    };
  }

  const firstWsIdx = afterSlash.search(/\s/);
  const rawAlias = firstWsIdx === -1 ? afterSlash : afterSlash.slice(0, firstWsIdx);
  const alias = normalizeSlashAlias(rawAlias) ?? "";
  if (!alias) {
    return {
      isSlash: false,
      alias: "",
      argsText: "",
      args: [],
      namedArgs: {},
      raw
    };
  }

  const argsText = firstWsIdx === -1 ? "" : afterSlash.slice(firstWsIdx + 1).trim();
  if (!argsText) {
    return {
      isSlash: true,
      alias,
      argsText: "",
      args: [],
      namedArgs: {},
      raw
    };
  }

  const rawTokens = tokenizeArgs(argsText);
  const args: string[] = [];
  const namedArgs: Record<string, string> = {};

  for (const tok of rawTokens) {
    const kvMatch = tok.match(/^([a-zA-Z_][a-zA-Z0-9_]*)=(.*)$/);
    if (kvMatch) {
      namedArgs[kvMatch[1]] = kvMatch[2];
    } else {
      args.push(tok);
    }
  }

  return {
    isSlash: true,
    alias,
    argsText,
    args,
    namedArgs,
    raw
  };
}

/**
 * Binds parsed slash macro arguments onto macro parameter definitions.
 * When a macro has 1 parameter and no named key=value override is given,
 * the entire argument string (`argsText`) is bound directly to that parameter.
 */
export function bindSlashArgsToParams(
  invocation: SlashMacroInvocation,
  params: MacroParamDefinition[]
): Record<string, string> {
  const bound: Record<string, string> = {};
  if (params.length === 0) return bound;

  if (params.length === 1) {
    const p = params[0];
    if (invocation.namedArgs[p.name] !== undefined) {
      bound[p.name] = invocation.namedArgs[p.name];
    } else if (invocation.argsText) {
      bound[p.name] = invocation.argsText;
    } else {
      bound[p.name] = p.defaultValue;
    }
    return bound;
  }

  let positionalIdx = 0;
  for (let i = 0; i < params.length; i++) {
    const p = params[i];
    if (invocation.namedArgs[p.name] !== undefined) {
      bound[p.name] = invocation.namedArgs[p.name];
      continue;
    }
    if (i === params.length - 1 && positionalIdx < invocation.args.length) {
      bound[p.name] = invocation.args.slice(positionalIdx).join(" ");
      positionalIdx = invocation.args.length;
    } else if (positionalIdx < invocation.args.length) {
      bound[p.name] = invocation.args[positionalIdx++];
    } else {
      bound[p.name] = p.defaultValue;
    }
  }
  return bound;
}
