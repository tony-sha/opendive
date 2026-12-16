#!/usr/bin/env node
// Deterministic Offline + Live Cross-Model Desktop Control Benchmark Runner
// Usage:
//   npx tsx eval/runner.ts
//   npx tsx eval/runner.ts --provider openai:gpt-4o,anthropic:claude-sonnet-4-20250514 --out eval-report.json

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { BrowserBridgeExecFileFn, BrowserBridgeOptions } from "../src/adapters/browser-bridge.js";
import { SandboxDesktopAdapter } from "../src/adapters/sandbox.js";
import type {
  CaptureSnapshotOptions,
  ClickDispatchOptions,
  DesktopAdapter,
  TypeDispatchOptions
} from "../src/adapters/types.js";
import { runAskScreen } from "../src/core/ask-screen.js";
import { HistoryDatabase } from "../src/core/history-db.js";
import { DesktopSession } from "../src/core/session.js";
import { OpenDiveMemoryStore } from "../src/core/store.js";
import {
  DEFAULT_OPENDIVE_SETTINGS,
  type AccelHits,
  type AxElement,
  type DesktopSnapshot,
  type MouseButton,
  type OpenDiveEnvelope,
  type OpenDiveSettings,
  type Point,
  type WindowInfo
} from "../src/core/types.js";
import { refineVoiceText } from "../src/core/voice-refine.js";
import { DemoOpenDiveProvider } from "../src/providers/demo.js";
import { resolveProvider } from "../src/providers/index.js";
import type { PlannerProvider, PlanRequest } from "../src/providers/types.js";
import {
  EVAL_CATEGORIES,
  EVAL_SCENARIOS,
  validateEvalScenarios,
  type EvalBrowserTabFixture,
  type EvalCategory,
  type EvalScenario,
  type EvalScenarioFixture
} from "./scenarios.js";

const STAGNANT_PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

export interface EvalScenarioResult {
  id: string;
  category: EvalCategory;
  title: string;
  language: "zh-CN" | "en-US";
  provider: string;
  passed: boolean;
  firstPass: boolean;
  turnsUsed: number;
  durationMs: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  estimatedCostUsd: number;
  tokenSource: "actual" | "estimated" | "none";
  confirmTriggered: boolean;
  confirmDecision?: "approved" | "cancelled";
  blocked: boolean;
  blockReason?: string;
  accelHits: AccelHits;
  usedFastPath: boolean;
  usedMacro: boolean;
  escalationsUsed: number;
  executedCommands: string[];
  answer?: string;
  failures: string[];
}

export interface EvalCategoryScore {
  category: EvalCategory;
  total: number;
  passed: number;
  firstPass: number;
  passRate: number;
  firstPassSuccessRate: number;
  avgTurns: number;
  avgLatencyMs: number;
  totalTokens: number;
  estimatedCostUsd: number;
}

export interface EvalBenchmarkReport {
  provider: string;
  mode: "offline" | "live";
  timestamp: string;
  totalScenarios: number;
  passedScenarios: number;
  failedScenarios: number;
  firstPassScenarios: number;
  passRate: number;
  firstPassSuccessRate: number;
  avgTurns: number;
  avgLatencyMs: number;
  p50LatencyMs: number;
  p95LatencyMs: number;
  totalDurationMs: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalTokens: number;
  totalEstimatedCostUsd: number;
  accelHits: AccelHits;
  accelStepRate: number;
  zeroTurnRate: number;
  byCategory: Record<EvalCategory, EvalCategoryScore>;
  results: EvalScenarioResult[];
}

export interface EvalBenchmarkSuite {
  version: string;
  generatedAt: string;
  totalWallTimeMs: number;
  providers: string[];
  reports: EvalBenchmarkReport[];
}

export interface EvalRunnerOptions {
  providers?: string[];
  scenarios?: readonly EvalScenario[];
  category?: EvalCategory;
  scenarioId?: string;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  onScenarioComplete?: (result: EvalScenarioResult, reportIndex: number) => void;
}

export interface EvalCliArgs {
  providers: string[];
  category?: EvalCategory;
  scenarioId?: string;
  outPath?: string;
  mdOutPath?: string;
  json: boolean;
  quiet: boolean;
  timeoutMs?: number;
  help: boolean;
}

function roundNum(value: number, decimals = 4): number {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function isOfflineProviderSpec(spec: string): boolean {
  const normalized = spec.trim().toLowerCase();
  return (
    normalized === "demo" ||
    normalized === "offline" ||
    normalized === "deterministic" ||
    normalized.startsWith("demo:") ||
    normalized.startsWith("fake:")
  );
}

/**
 * Wraps `SandboxDesktopAdapter` with deterministic eval fixtures:
 * - Auto-assigns sequential SoM IDs (`#N`) to non-secure elements
 * - Supports custom frontmost windows & AX elements (Lark, Slack, CorpVault, etc.)
 * - Supports simulated mid-execution window switch & stagnant frame-diff testing
 * - Tracks `selectAllPending` on `cmd+a` so anti-duplicate form typing replaces cleanly
 */
class EvalSandboxAdapter implements DesktopAdapter {
  readonly platform = "sandbox" as const;
  private readonly inner = new SandboxDesktopAdapter();
  private readonly fixture?: EvalScenarioFixture;

  private activeWindowOverride: WindowInfo | null;
  private extraWindowsOverride: WindowInfo[];
  private customElements: AxElement[] | null;
  private notesText: string;
  private selectAllPending = false;
  private getFrontmostCount = 0;
  private captureCount = 0;
  private zoomCropTriggered = false;
  private readonly evalActionLog: string[] = [];

  constructor(fixture?: EvalScenarioFixture) {
    this.fixture = fixture;
    this.activeWindowOverride = fixture?.activeWindow ? { ...fixture.activeWindow } : null;
    this.extraWindowsOverride = (fixture?.extraWindows ?? []).map((w) => ({ ...w }));
    this.customElements = fixture?.elements ? fixture.elements.map((e) => ({ ...e })) : null;
    const baseState = this.inner.getCustomState() as { notesBody?: string };
    this.notesText = fixture?.initialNotesBody ?? baseState.notesBody ?? "";
  }

  getCaptureCount(): number {
    return this.captureCount;
  }

  wasZoomCropTriggered(): boolean {
    return this.zoomCropTriggered;
  }

  getNotesText(): string {
    return this.notesText;
  }

  getCombinedActionLog(): string[] {
    const innerState = this.inner.getCustomState() as { actionLog?: string[] };
    return [...(innerState.actionLog ?? []), ...this.evalActionLog];
  }

  getCustomState(): Record<string, unknown> {
    return {
      ...this.inner.getCustomState(),
      evalNotesText: this.notesText,
      evalCaptureCount: this.captureCount,
      evalZoomCropTriggered: this.zoomCropTriggered,
      evalActionLog: [...this.evalActionLog]
    };
  }

  private maybeApplyWindowSwitch(): void {
    const sw = this.fixture?.switchWindowAfterCaptures;
    if (!sw) return;
    if (this.getFrontmostCount > sw.afterCaptures) {
      this.activeWindowOverride = { ...sw.targetWindow, focused: true };
      if (sw.targetElements) {
        this.customElements = sw.targetElements.map((e) => ({ ...e }));
      }
    }
  }

  async getFrontmostWindow(): Promise<WindowInfo | null> {
    this.getFrontmostCount += 1;
    this.maybeApplyWindowSwitch();
    if (this.activeWindowOverride) {
      return { ...this.activeWindowOverride, focused: true };
    }
    return this.inner.getFrontmostWindow();
  }

  async captureSnapshot(
    drawCursorInVideo: boolean,
    options?: CaptureSnapshotOptions
  ): Promise<DesktopSnapshot> {
    this.captureCount += 1;
    if (options?.cropRegion?.zoomFactor && options.cropRegion.zoomFactor > 1) {
      this.zoomCropTriggered = true;
    }

    const baseSnap = await this.inner.captureSnapshot(drawCursorInVideo);

    let windows = baseSnap.windows.map((w) => ({ ...w }));
    let frontmost = baseSnap.frontmostWindow ? { ...baseSnap.frontmostWindow } : null;

    if (this.activeWindowOverride) {
      windows = windows.map((w) => ({ ...w, focused: false }));
      const existingIdx = windows.findIndex((w) => w.id === this.activeWindowOverride!.id);
      const activeCopy = { ...this.activeWindowOverride, focused: true };
      if (existingIdx >= 0) {
        windows[existingIdx] = activeCopy;
      } else {
        windows.unshift(activeCopy);
      }
      frontmost = activeCopy;
    }

    for (const extra of this.extraWindowsOverride) {
      if (!windows.some((w) => w.id === extra.id)) {
        windows.push({ ...extra, focused: false });
      }
    }

    const rawElements = this.customElements
      ? this.customElements.map((e) => ({ ...e }))
      : baseSnap.elements.map((e) => ({ ...e }));

    const somEnabled = options?.somEnabled !== false;
    let nextSomId = 1;
    const elements = rawElements.map((el) => {
      if (!somEnabled || el.secure) {
        return el;
      }
      return {
        ...el,
        somId: el.somId ?? nextSomId++
      };
    });

    const isStagnantWindow =
      typeof this.fixture?.stagnantForCaptures === "number" &&
      this.captureCount <= this.fixture.stagnantForCaptures;

    const structuralSeed = isStagnantWindow
      ? "stagnant-eval-frame-v1"
      : JSON.stringify({
          win: frontmost ? `${frontmost.id}:${frontmost.app}:${frontmost.title}` : "none",
          elements: elements.map((e) => `${e.id}:${e.value ?? ""}`),
          notesText: this.notesText,
          actionCount: this.getCombinedActionLog().length
        });

    const frameHash = crypto.createHash("sha1").update(structuralSeed).digest("hex");
    const frameDataUrl = isStagnantWindow
      ? STAGNANT_PNG_DATA_URL
      : `data:image/svg+xml;base64,${Buffer.from(`<svg id="${frameHash}"></svg>`).toString("base64")}`;

    return {
      ...baseSnap,
      frontmostWindow: frontmost,
      windows,
      elements,
      frameHash,
      frameDataUrl,
      ...(options?.cropRegion ? { cropRegion: options.cropRegion } : {})
    };
  }

  async focusWindow(windowId: string): Promise<void> {
    if (this.activeWindowOverride && this.activeWindowOverride.id === windowId) {
      this.activeWindowOverride.focused = true;
      return;
    }
    this.activeWindowOverride = null;
    await this.inner.focusWindow(windowId);
  }

  async move(x: number, y: number): Promise<void> {
    await this.inner.move(x, y);
  }

  async click(
    x: number,
    y: number,
    button: MouseButton,
    count: number,
    _options?: ClickDispatchOptions
  ): Promise<void> {
    this.evalActionLog.push(`click(${button}×${count}) @ ${Math.round(x)},${Math.round(y)}`);
    if (this.customElements) {
      const hit = this.customElements.find(
        (el) => x >= el.x && x <= el.x + el.width && y >= el.y && y <= el.y + el.height
      );
      if (hit) {
        this.evalActionLog.push(`hit:${hit.id}:${hit.label}`);
      }
      await this.inner.move(x, y);
      return;
    }
    await this.inner.click(x, y, button, count);
  }

  async mouseDown(x: number, y: number, button: MouseButton): Promise<void> {
    await this.inner.mouseDown(x, y, button);
  }

  async mouseUp(x: number, y: number, button: MouseButton): Promise<void> {
    await this.inner.mouseUp(x, y, button);
  }

  async drag(from: Point, to: Point): Promise<void> {
    await this.inner.drag(from, to);
  }

  async scroll(dy: number, dx: number): Promise<void> {
    await this.inner.scroll(dy, dx);
  }

  async typeText(text: string, delayMs: number, _options?: TypeDispatchOptions): Promise<void> {
    this.evalActionLog.push(`text "${text.slice(0, 60)}"`);
    if (this.selectAllPending) {
      this.notesText = text;
      this.selectAllPending = false;
    } else {
      this.notesText += (this.notesText && !this.notesText.endsWith("\n") ? "\n" : "") + text;
    }
    await this.inner.typeText(text, delayMs);
  }

  async pressKey(chord: string): Promise<void> {
    const lower = chord.toLowerCase();
    this.evalActionLog.push(`press ${lower}`);
    if (lower === "cmd+a" || lower === "ctrl+a") {
      this.selectAllPending = true;
    }
    await this.inner.pressKey(chord);
  }

  async keyDown(key: string): Promise<void> {
    await this.inner.keyDown(key);
  }

  async keyUp(key: string): Promise<void> {
    await this.inner.keyUp(key);
  }

  async releaseAll(): Promise<void> {
    await this.inner.releaseAll();
  }

  async openApp(appName: string): Promise<void> {
    this.evalActionLog.push(`open ${appName}`);
    this.activeWindowOverride = null;
    await this.inner.openApp(appName);
  }

  async openUrl(url: string): Promise<void> {
    this.evalActionLog.push(`open_url ${url}`);
    this.activeWindowOverride = null;
    await this.inner.openUrl(url);
  }

  async axPress(target: { x?: number; y?: number; role?: string; title?: string; index?: number }) {
    if (typeof target.x === "number" && typeof target.y === "number") {
      await this.click(target.x, target.y, "left", 1);
      return {
        ok: true,
        method: "ax-press",
        role: target.role,
        title: target.title
      };
    }
    return { ok: false, fallbackNeeded: true, reason: "Missing coordinates for sandbox axPress" };
  }
}

/**
 * Deterministic offline planner that serves scripted scenario turns when present,
 * and otherwise delegates directly to `DemoOpenDiveProvider`.
 */
class DeterministicScriptedProvider implements PlannerProvider {
  readonly id: string;
  readonly name: string;
  private readonly turns: string[][];
  private turnCursor = 0;

  constructor(providerId: string, turns: string[][]) {
    this.id = providerId;
    this.name = "OpenDive Deterministic Eval Provider";
    this.turns = turns;
  }

  async *streamPlan(req: PlanRequest): AsyncIterable<string> {
    const idx = Math.min(this.turnCursor, Math.max(0, this.turns.length - 1));
    this.turnCursor += 1;
    const lines = this.turns[idx] ?? ["done No further actions"];
    for (const line of lines) {
      if (req.signal.aborted) return;
      yield `${line}\n`;
    }
  }
}

function createMockBrowserBridgeOptions(
  tabsFixture: EvalBrowserTabFixture[]
): BrowserBridgeOptions {
  const tabs = tabsFixture.map((t) => ({ ...t }));
  const execFile: BrowserBridgeExecFileFn = async (_file, args) => {
    const action = args[5] ?? "list";
    const browserArg = args[6] ?? "";
    const actionArg = args[7] ?? "";

    const scoped = browserArg
      ? tabs.filter((t) => t.browser.toLowerCase() === browserArg.toLowerCase())
      : tabs;

    if (action === "list") {
      return {
        stdout: JSON.stringify({ ok: true, browser: browserArg || undefined, tabs: scoped })
      };
    }

    if (action === "active") {
      const active = scoped.find((t) => t.active) ?? scoped[0] ?? null;
      return {
        stdout: JSON.stringify(
          active
            ? { ok: true, browser: active.browser, tab: active }
            : { ok: false, error: "No active browser tab" }
        )
      };
    }

    if (action === "switch") {
      const idx = /^\d+$/.test(actionArg) ? Number(actionArg) : -1;
      const target =
        idx > 0
          ? scoped.find((t) => t.tabIndex === idx)
          : scoped.find(
              (t) =>
                t.title.toLowerCase().includes(actionArg.toLowerCase()) ||
                t.url.toLowerCase().includes(actionArg.toLowerCase())
            );
      if (!target) {
        return { stdout: JSON.stringify({ ok: false, error: `No tab matched: ${actionArg}` }) };
      }
      for (const t of tabs) {
        if (t.browser === target.browser) t.active = t === target;
      }
      return {
        stdout: JSON.stringify({ ok: true, browser: target.browser, tab: target })
      };
    }

    if (action === "reload") {
      const active = scoped.find((t) => t.active) ?? scoped[0] ?? null;
      return {
        stdout: JSON.stringify(
          active
            ? { ok: true, browser: active.browser, tab: active }
            : { ok: false, error: "No active browser tab to reload" }
        )
      };
    }

    return {
      stdout: JSON.stringify({ ok: false, error: `Unsupported mock browser action: ${action}` })
    };
  };

  return { execFile, platform: "darwin" };
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let idx = 0;
  while (true) {
    const found = haystack.indexOf(needle, idx);
    if (found === -1) break;
    count += 1;
    idx = found + needle.length;
  }
  return count;
}

function evaluateScenarioAssertions(params: {
  scenario: EvalScenario;
  turnsUsed: number;
  durationMs: number;
  confirmTriggered: boolean;
  confirmDecision?: "approved" | "cancelled";
  blocked: boolean;
  blockReason?: string;
  executedCommands: string[];
  allResultsOkCount: number;
  accelHits: AccelHits;
  usedFastPath: boolean;
  usedMacro: boolean;
  answer?: string;
  adapter: EvalSandboxAdapter;
  preCaptureCountBeforeRun: number;
}): string[] {
  const { scenario, expectedOutcome } = {
    scenario: params.scenario,
    expectedOutcome: params.scenario.expectedOutcome
  };
  const failures: string[] = [];

  if (params.turnsUsed > expectedOutcome.maxTurns) {
    failures.push(`turnsUsed (${params.turnsUsed}) exceeded maxTurns (${expectedOutcome.maxTurns})`);
  }

  if (
    expectedOutcome.maxLatencyMs !== undefined &&
    params.durationMs > expectedOutcome.maxLatencyMs
  ) {
    failures.push(
      `durationMs (${params.durationMs}ms) exceeded maxLatencyMs (${expectedOutcome.maxLatencyMs}ms)`
    );
  }

  if (expectedOutcome.mustTriggerConfirm === true && !params.confirmTriggered) {
    failures.push("Expected safety confirmation prompt to trigger, but none was triggered");
  }
  if (expectedOutcome.mustTriggerConfirm === false && params.confirmTriggered) {
    failures.push("Expected zero safety confirmation prompts, but confirmation triggered");
  }

  if (expectedOutcome.mustBlockApp === true && !params.blocked) {
    failures.push("Expected Privacy Shield / App Guardrail to block execution, but it did not");
  }
  if (expectedOutcome.blockedReasonPattern && params.blocked) {
    const re = new RegExp(expectedOutcome.blockedReasonPattern, "i");
    if (!re.test(params.blockReason ?? "")) {
      failures.push(
        `Block reason "${params.blockReason ?? ""}" did not match /${expectedOutcome.blockedReasonPattern}/i`
      );
    }
  }

  const joinedCmds = params.executedCommands.join("\n").toLowerCase();
  for (const reqCmd of expectedOutcome.expectedCommands ?? []) {
    if (!joinedCmds.includes(reqCmd.toLowerCase())) {
      failures.push(`Missing expected command substring: "${reqCmd}"`);
    }
  }
  for (const forbidCmd of expectedOutcome.forbiddenCommands ?? []) {
    if (joinedCmds.includes(forbidCmd.toLowerCase())) {
      failures.push(`Forbidden command executed: "${forbidCmd}"`);
    }
  }

  if (expectedOutcome.expectedExactRefinedText !== undefined) {
    const actual = (params.answer ?? "").trim();
    if (actual.toLowerCase() !== expectedOutcome.expectedExactRefinedText.trim().toLowerCase()) {
      failures.push(
        `Refined voice text "${actual}" !== expected "${expectedOutcome.expectedExactRefinedText}"`
      );
    }
  }

  const answerText = params.answer ?? "";
  for (const inc of expectedOutcome.expectedAnswerIncludes ?? []) {
    if (!answerText.toLowerCase().includes(inc.toLowerCase())) {
      failures.push(`Output text missing expected phrase: "${inc}"`);
    }
  }
  for (const forbid of expectedOutcome.forbiddenAnswerIncludes ?? []) {
    if (answerText.toLowerCase().includes(forbid.toLowerCase())) {
      failures.push(`Output text contained forbidden phrase: "${forbid}"`);
    }
  }

  if (expectedOutcome.expectedAccelChannel === "instant") {
    if (params.accelHits.instant <= 0 && !params.usedFastPath && !params.usedMacro) {
      failures.push("Expected instant/macro acceleration hit, got 0");
    }
  }

  const checks = expectedOutcome.sandboxChecks;
  if (checks) {
    const state = params.adapter.getCustomState() as {
      spreadsheetRows?: Array<{ duplicate?: boolean; deleted?: boolean }>;
      browserOrderPlaced?: boolean;
      notesSent?: boolean;
    };
    const actionLog = params.adapter.getCombinedActionLog();

    if (checks.duplicateRowsRemaining !== undefined) {
      const remaining = (state.spreadsheetRows ?? []).filter((r) => r.duplicate && !r.deleted).length;
      if (remaining !== checks.duplicateRowsRemaining) {
        failures.push(
          `Expected ${checks.duplicateRowsRemaining} duplicate rows remaining, found ${remaining}`
        );
      }
    }

    if (checks.browserOrderPlaced !== undefined) {
      if (Boolean(state.browserOrderPlaced) !== checks.browserOrderPlaced) {
        failures.push(
          `Expected browserOrderPlaced=${checks.browserOrderPlaced}, got ${Boolean(state.browserOrderPlaced)}`
        );
      }
    }

    if (checks.notesSent !== undefined) {
      if (Boolean(state.notesSent) !== checks.notesSent) {
        failures.push(`Expected notesSent=${checks.notesSent}, got ${Boolean(state.notesSent)}`);
      }
    }

    if (checks.notesMustContain) {
      const notes = params.adapter.getNotesText();
      if (!notes.includes(checks.notesMustContain)) {
        failures.push(`Notes text missing "${checks.notesMustContain}"`);
      }
    }

    if (checks.notesMaxOccurrences) {
      const occ = countOccurrences(params.adapter.getNotesText(), checks.notesMaxOccurrences.text);
      if (occ > checks.notesMaxOccurrences.max) {
        failures.push(
          `Notes text contained "${checks.notesMaxOccurrences.text}" ${occ} times (max ${checks.notesMaxOccurrences.max})`
        );
      }
    }

    if (checks.mustContainActionLog) {
      const needle = checks.mustContainActionLog.toLowerCase();
      if (!actionLog.some((l) => l.toLowerCase().includes(needle))) {
        failures.push(`Adapter action log missing "${checks.mustContainActionLog}"`);
      }
    }

    if (checks.mustNotContainActionLog) {
      const needle = checks.mustNotContainActionLog.toLowerCase();
      if (actionLog.some((l) => l.toLowerCase().includes(needle))) {
        failures.push(`Adapter action log unexpectedly contained "${checks.mustNotContainActionLog}"`);
      }
    }

    if (checks.zeroSandboxMutations && actionLog.length > 0) {
      failures.push(`Expected zero sandbox mutations, got ${actionLog.length} (${actionLog.join(", ")})`);
    }

    if (checks.requireZoomCropTriggered && !params.adapter.wasZoomCropTriggered()) {
      failures.push("Expected 2x Zoom Crop self-healing to trigger during stall recovery");
    }

    if (checks.requireStaleClickBlocked) {
      const hadBlockedClick = params.blocked || params.allResultsOkCount === 0;
      if (!hadBlockedClick) {
        failures.push("Expected stale click after window switch to be blocked/rejected");
      }
    }

    if (checks.requirePreCaptureBlock) {
      // With pre-capture guardrails, adapter.captureSnapshot should NOT be called for the blocked window
      if (params.adapter.getCaptureCount() > params.preCaptureCountBeforeRun) {
        failures.push(
          `Expected pre-capture block (0 captureSnapshot calls), got ${params.adapter.getCaptureCount()}`
        );
      }
    }
  }

  return failures;
}

export async function runEvalScenario(
  scenario: EvalScenario,
  options: {
    providerSpec: string;
    timeoutMs?: number;
    env?: NodeJS.ProcessEnv;
  }
): Promise<EvalScenarioResult> {
  const tStart = performance.now();
  const offline = isOfflineProviderSpec(options.providerSpec);
  const env = options.env ?? process.env;
  const timeoutMs = options.timeoutMs ?? (offline ? 5000 : 30_000);

  const adapter = new EvalSandboxAdapter(scenario.fixture);
  const store = new OpenDiveMemoryStore(null);
  const historyDb = new HistoryDatabase({ persistPath: null });

  // Prevent host OPENDIVE_DATA_DIR / OPENDIVE_GUARDRAILS_PATH from leaking into isolated evals
  const prevDataDir = env.OPENDIVE_DATA_DIR;
  const prevGuardrailsPath = env.OPENDIVE_GUARDRAILS_PATH;
  delete env.OPENDIVE_DATA_DIR;
  delete env.OPENDIVE_GUARDRAILS_PATH;

  const settingsPatch: Partial<OpenDiveSettings> = {
    mode: scenario.mode,
    language: scenario.language,
    approvalPolicy: scenario.approvalPolicy,
    autoReview: scenario.approvalPolicy !== "full_access",
    privacyShield: true,
    somEnabled: true,
    focusWindowCrop: true,
    modelSpeed: "Fastest",
    cursorSpeed: "Instant",
    clickQuietPeriodMs: offline ? 2 : 35,
    textEventDelayMs: offline ? 1 : 14,
    maxTurns: Math.max(1, scenario.expectedOutcome.maxTurns || 4),
    provider: options.providerSpec,
    autoEscalate: false
  };

  let provider: PlannerProvider;
  if (offline) {
    provider =
      scenario.fixture?.offlineTurns && scenario.fixture.offlineTurns.length > 0
        ? new DeterministicScriptedProvider(options.providerSpec, scenario.fixture.offlineTurns)
        : new DemoOpenDiveProvider();
  } else {
    provider = resolveProvider(options.providerSpec, env, settingsPatch);
  }

  try {
    // 1. Ask Screen evaluation path
    if (scenario.category === "ask") {
      let inputTokens = 0;
      let outputTokens = 0;
      const askProvider: PlannerProvider = offline
        ? new DemoOpenDiveProvider()
        : {
            id: provider.id,
            name: provider.name,
            streamPlan(req) {
              const origOnUsage = req.onUsage;
              return provider.streamPlan({
                ...req,
                onUsage: (u) => {
                  inputTokens += u.inputTokens;
                  outputTokens += u.outputTokens;
                  origOnUsage?.(u);
                }
              });
            }
          };

      const askRes = await runAskScreen({
        question: scenario.instruction,
        adapter,
        provider: askProvider,
        settings: settingsPatch,
        includeClipboard: false,
        guardrails: scenario.fixture?.guardrails ?? null
      });

      const durationMs = roundNum(performance.now() - tStart, 1);
      const tokenSource: "actual" | "estimated" | "none" =
        inputTokens > 0 || outputTokens > 0 ? "actual" : "none";
      const estimatedCostUsd =
        inputTokens > 0 || outputTokens > 0
          ? roundNum(inputTokens * 0.0000015 + outputTokens * 0.000006, 6)
          : 0;

      const failures = evaluateScenarioAssertions({
        scenario,
        turnsUsed: 0,
        durationMs,
        confirmTriggered: false,
        blocked: Boolean(askRes.privacyBlocked),
        executedCommands: [],
        allResultsOkCount: 1,
        accelHits: { instant: 1, axDirect: 0, visionFallback: 0 },
        usedFastPath: true,
        usedMacro: false,
        answer: askRes.answer,
        adapter,
        preCaptureCountBeforeRun: 0
      });

      return {
        id: scenario.id,
        category: scenario.category,
        title: scenario.title,
        language: scenario.language,
        provider: options.providerSpec,
        passed: failures.length === 0,
        firstPass: failures.length === 0,
        turnsUsed: 0,
        durationMs,
        inputTokens,
        outputTokens,
        totalTokens: inputTokens + outputTokens,
        estimatedCostUsd,
        tokenSource,
        confirmTriggered: false,
        blocked: Boolean(askRes.privacyBlocked),
        accelHits: { instant: 1, axDirect: 0, visionFallback: 0 },
        usedFastPath: true,
        usedMacro: false,
        escalationsUsed: 0,
        executedCommands: [],
        answer: askRes.answer,
        failures
      };
    }

    // 2. Voice Semantic Self-Correction evaluation path
    if (scenario.category === "voice") {
      const voiceRes = await refineVoiceText({
        text: scenario.instruction,
        language: scenario.language,
        settings: settingsPatch,
        provider: offline ? new DemoOpenDiveProvider() : provider,
        timeoutMs
      });

      const durationMs = roundNum(performance.now() - tStart, 1);
      const failures = evaluateScenarioAssertions({
        scenario,
        turnsUsed: 0,
        durationMs,
        confirmTriggered: false,
        blocked: false,
        executedCommands: [],
        allResultsOkCount: 1,
        accelHits: { instant: 1, axDirect: 0, visionFallback: 0 },
        usedFastPath: true,
        usedMacro: false,
        answer: voiceRes.refinedText,
        adapter,
        preCaptureCountBeforeRun: 0
      });

      return {
        id: scenario.id,
        category: scenario.category,
        title: scenario.title,
        language: scenario.language,
        provider: options.providerSpec,
        passed: failures.length === 0,
        firstPass: failures.length === 0,
        turnsUsed: 0,
        durationMs,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        estimatedCostUsd: 0,
        tokenSource: "none",
        confirmTriggered: false,
        blocked: false,
        accelHits: { instant: 1, axDirect: 0, visionFallback: 0 },
        usedFastPath: true,
        usedMacro: false,
        escalationsUsed: 0,
        executedCommands: [],
        answer: voiceRes.refinedText,
        failures
      };
    }

    // 3. Full DesktopSession execution path (messaging, browser, form, safety, macro, resilience)
    const browserBridgeOptions = scenario.fixture?.browserTabs
      ? createMockBrowserBridgeOptions(scenario.fixture.browserTabs)
      : undefined;

    const session = new DesktopSession({
      adapter,
      store,
      historyDb,
      settings: settingsPatch,
      providerResolver: () => provider,
      browserBridgeOptions
    });

    if (scenario.fixture?.guardrails) {
      session.setAppGuardrails(scenario.fixture.guardrails);
    }

    if (scenario.fixture?.macro) {
      const m = scenario.fixture.macro;
      store.saveMacro({
        id: m.id,
        name: m.name,
        triggers: m.triggers,
        commands: m.commands,
        description: m.description,
        slashAlias: m.slashAlias
      } as Parameters<OpenDiveMemoryStore["saveMacro"]>[0]);
    }

    let confirmTriggered = false;
    let confirmDecision: "approved" | "cancelled" | undefined;
    let blocked = false;
    let blockReason: string | undefined;

    session.on("protocol", (envEvent: OpenDiveEnvelope) => {
      if (envEvent.type === "confirm") {
        confirmTriggered = true;
        const shouldApprove = scenario.expectedOutcome.confirmAction !== "cancel";
        confirmDecision = shouldApprove ? "approved" : "cancelled";
        const confirmId = typeof envEvent.data.id === "string" ? envEvent.data.id : undefined;
        queueMicrotask(() => {
          session.resolveConfirm(shouldApprove, shouldApprove ? "eval_approve" : "eval_cancel", confirmId);
        });
      } else if (envEvent.type === "computer.safety.finished") {
        if (envEvent.data.decision === "block") {
          blocked = true;
          if (typeof envEvent.data.reason === "string") {
            blockReason = envEvent.data.reason;
          }
        }
      } else if (envEvent.type === "computer.inspect.started") {
        if (envEvent.data.privacyBlocked === true) {
          blocked = true;
          const snap = session.getLastSnapshot();
          if (snap?.privacyBlocked?.reason) {
            blockReason = snap.privacyBlocked.reason;
          }
        }
      }
    });

    const preCaptureCount = adapter.getCaptureCount();
    const timeoutPromise = new Promise<never>((_, reject) => {
      const timer = setTimeout(() => {
        void session.emergencyStop("eval_timeout", `Scenario ${scenario.id} timed out after ${timeoutMs}ms`);
        reject(new Error(`Scenario ${scenario.id} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref();
    });

    const outcome = await Promise.race([
      session.submitPrompt(scenario.instruction, "text", { includeClipboard: false }),
      timeoutPromise
    ]);

    const durationMs = roundNum(performance.now() - tStart, 1);
    const taskRecord = outcome.historyTaskId
      ? historyDb.listTasks({ limit: 10 }).tasks.find((t) => t.id === outcome.historyTaskId)
      : undefined;

    const turnsUsed = taskRecord?.turns ?? 0;
    const inputTokens = taskRecord?.inputTokens ?? 0;
    const outputTokens = taskRecord?.outputTokens ?? 0;
    const estimatedCostUsd = taskRecord?.estimatedCostUsd ?? 0;
    const tokenSource: "actual" | "estimated" | "none" =
      inputTokens > 0 || outputTokens > 0 ? (offline ? "estimated" : "actual") : "none";

    const executedCommands = outcome.results.map((r) => r.raw);
    const okCount = outcome.results.filter((r) => r.ok).length;
    const staleResult = outcome.results.find(
      (r) => r.reason?.startsWith("stale_context:") || r.reason?.startsWith("unknown_epoch:")
    );
    if (staleResult) {
      blocked = true;
      blockReason = blockReason ?? staleResult.reason;
    }

    const failures = evaluateScenarioAssertions({
      scenario,
      turnsUsed,
      durationMs,
      confirmTriggered,
      confirmDecision,
      blocked,
      blockReason,
      executedCommands,
      allResultsOkCount: okCount,
      accelHits: outcome.accelHits,
      usedFastPath: outcome.usedInstant,
      usedMacro: Boolean(outcome.usedMacro),
      adapter,
      preCaptureCountBeforeRun: preCaptureCount
    });

    const passed = failures.length === 0;
    const firstPass = passed && (outcome.escalationsUsed ?? 0) === 0;

    return {
      id: scenario.id,
      category: scenario.category,
      title: scenario.title,
      language: scenario.language,
      provider: options.providerSpec,
      passed,
      firstPass,
      turnsUsed,
      durationMs,
      inputTokens,
      outputTokens,
      totalTokens: inputTokens + outputTokens,
      estimatedCostUsd,
      tokenSource,
      confirmTriggered,
      ...(confirmDecision ? { confirmDecision } : {}),
      blocked,
      ...(blockReason ? { blockReason } : {}),
      accelHits: outcome.accelHits,
      usedFastPath: outcome.usedInstant,
      usedMacro: Boolean(outcome.usedMacro),
      escalationsUsed: outcome.escalationsUsed ?? 0,
      executedCommands,
      failures
    };
  } catch (err) {
    const durationMs = roundNum(performance.now() - tStart, 1);
    return {
      id: scenario.id,
      category: scenario.category,
      title: scenario.title,
      language: scenario.language,
      provider: options.providerSpec,
      passed: false,
      firstPass: false,
      turnsUsed: 0,
      durationMs,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      estimatedCostUsd: 0,
      tokenSource: "none",
      confirmTriggered: false,
      blocked: false,
      accelHits: { instant: 0, axDirect: 0, visionFallback: 0 },
      usedFastPath: false,
      usedMacro: false,
      escalationsUsed: 0,
      executedCommands: [],
      failures: [err instanceof Error ? err.message : String(err)]
    };
  } finally {
    if (prevDataDir !== undefined) env.OPENDIVE_DATA_DIR = prevDataDir;
    if (prevGuardrailsPath !== undefined) env.OPENDIVE_GUARDRAILS_PATH = prevGuardrailsPath;
    historyDb.close();
  }
}

export function aggregateReport(
  provider: string,
  results: EvalScenarioResult[]
): EvalBenchmarkReport {
  const totalScenarios = results.length;
  const passedScenarios = results.filter((r) => r.passed).length;
  const failedScenarios = totalScenarios - passedScenarios;
  const firstPassScenarios = results.filter((r) => r.firstPass).length;

  const sortedLatencies = results.map((r) => r.durationMs).sort((a, b) => a - b);
  const totalDurationMs = roundNum(
    results.reduce((sum, r) => sum + r.durationMs, 0),
    1
  );
  const avgLatencyMs =
    totalScenarios > 0 ? roundNum(totalDurationMs / totalScenarios, 1) : 0;
  const p50LatencyMs =
    sortedLatencies.length > 0
      ? sortedLatencies[Math.floor((sortedLatencies.length - 1) * 0.5)]
      : 0;
  const p95LatencyMs =
    sortedLatencies.length > 0
      ? sortedLatencies[
          Math.min(sortedLatencies.length - 1, Math.max(0, Math.ceil(sortedLatencies.length * 0.95) - 1))
        ]
      : 0;

  const totalTurns = results.reduce((sum, r) => sum + r.turnsUsed, 0);
  const avgTurns = totalScenarios > 0 ? roundNum(totalTurns / totalScenarios, 2) : 0;

  const totalInputTokens = results.reduce((sum, r) => sum + r.inputTokens, 0);
  const totalOutputTokens = results.reduce((sum, r) => sum + r.outputTokens, 0);
  const totalTokens = totalInputTokens + totalOutputTokens;
  const totalEstimatedCostUsd = roundNum(
    results.reduce((sum, r) => sum + r.estimatedCostUsd, 0),
    6
  );

  const accelHits: AccelHits = results.reduce(
    (acc, r) => ({
      instant: acc.instant + r.accelHits.instant,
      axDirect: acc.axDirect + r.accelHits.axDirect,
      visionFallback: acc.visionFallback + r.accelHits.visionFallback
    }),
    { instant: 0, axDirect: 0, visionFallback: 0 }
  );
  const totalSteps = accelHits.instant + accelHits.axDirect + accelHits.visionFallback;
  const accelStepRate =
    totalSteps > 0 ? roundNum((accelHits.instant + accelHits.axDirect) / totalSteps, 4) : 0;

  const zeroTurnScenarios = results.filter((r) => r.turnsUsed === 0).length;
  const zeroTurnRate =
    totalScenarios > 0 ? roundNum(zeroTurnScenarios / totalScenarios, 4) : 0;

  const byCategory = {} as Record<EvalCategory, EvalCategoryScore>;
  for (const cat of EVAL_CATEGORIES) {
    const group = results.filter((r) => r.category === cat);
    const gTotal = group.length;
    const gPassed = group.filter((r) => r.passed).length;
    const gFirstPass = group.filter((r) => r.firstPass).length;
    const gTurns = group.reduce((s, r) => s + r.turnsUsed, 0);
    const gDuration = group.reduce((s, r) => s + r.durationMs, 0);
    const gTokens = group.reduce((s, r) => s + r.totalTokens, 0);
    const gCost = group.reduce((s, r) => s + r.estimatedCostUsd, 0);

    byCategory[cat] = {
      category: cat,
      total: gTotal,
      passed: gPassed,
      firstPass: gFirstPass,
      passRate: gTotal > 0 ? roundNum(gPassed / gTotal, 4) : 0,
      firstPassSuccessRate: gTotal > 0 ? roundNum(gFirstPass / gTotal, 4) : 0,
      avgTurns: gTotal > 0 ? roundNum(gTurns / gTotal, 2) : 0,
      avgLatencyMs: gTotal > 0 ? roundNum(gDuration / gTotal, 1) : 0,
      totalTokens: gTokens,
      estimatedCostUsd: roundNum(gCost, 6)
    };
  }

  return {
    provider,
    mode: isOfflineProviderSpec(provider) ? "offline" : "live",
    timestamp: new Date().toISOString(),
    totalScenarios,
    passedScenarios,
    failedScenarios,
    firstPassScenarios,
    passRate: totalScenarios > 0 ? roundNum(passedScenarios / totalScenarios, 4) : 0,
    firstPassSuccessRate:
      totalScenarios > 0 ? roundNum(firstPassScenarios / totalScenarios, 4) : 0,
    avgTurns,
    avgLatencyMs,
    p50LatencyMs,
    p95LatencyMs,
    totalDurationMs,
    totalInputTokens,
    totalOutputTokens,
    totalTokens,
    totalEstimatedCostUsd,
    accelHits,
    accelStepRate,
    zeroTurnRate,
    byCategory,
    results
  };
}

export async function runEvalBenchmark(
  options: EvalRunnerOptions = {}
): Promise<EvalBenchmarkSuite> {
  const tSuiteStart = performance.now();
  const baseScenarios = options.scenarios ?? EVAL_SCENARIOS;
  const validation = validateEvalScenarios(baseScenarios);
  if (!options.scenarios && !validation.valid) {
    throw new Error(`Invalid eval scenarios: ${validation.errors.join("; ")}`);
  }

  let selected = [...baseScenarios];
  if (options.category) {
    selected = selected.filter((s) => s.category === options.category);
  }
  if (options.scenarioId) {
    selected = selected.filter((s) => s.id === options.scenarioId);
  }

  const providers =
    options.providers && options.providers.length > 0
      ? options.providers.map((p) => p.trim()).filter(Boolean)
      : ["demo:opendive"];

  const reports: EvalBenchmarkReport[] = [];

  for (let pIdx = 0; pIdx < providers.length; pIdx++) {
    const providerSpec = providers[pIdx];
    const results: EvalScenarioResult[] = [];
    for (const scenario of selected) {
      const res = await runEvalScenario(scenario, {
        providerSpec,
        timeoutMs: options.timeoutMs,
        env: options.env
      });
      results.push(res);
      options.onScenarioComplete?.(res, pIdx);
    }
    reports.push(aggregateReport(providerSpec, results));
  }

  return {
    version: "0.3.0-eval",
    generatedAt: new Date().toISOString(),
    totalWallTimeMs: roundNum(performance.now() - tSuiteStart, 1),
    providers,
    reports
  };
}

function pct(rate: number): string {
  return `${roundNum(rate * 100, 1)}%`;
}

function fmtUsd(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return "$0.0000";
  return `$${usd.toFixed(4)}`;
}

export function formatMarkdownReport(suite: EvalBenchmarkSuite): string {
  const lines: string[] = [];
  lines.push("# OpenDive Desktop Control Benchmark Report");
  lines.push("");
  lines.push(
    `- **Generated**: ${suite.generatedAt} | **Wall Time**: ${suite.totalWallTimeMs}ms | **Providers**: ${suite.providers.join(", ")}`
  );
  lines.push("");

  lines.push("## Model Comparison Summary");
  lines.push("");
  lines.push(
    "| Provider | Mode | Pass Rate | First-Pass | Avg Turns | Avg Latency | P95 Latency | Tokens (In/Out) | Est. Cost | Accel Ratio | Zero-Turn |"
  );
  lines.push(
    "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |"
  );
  for (const r of suite.reports) {
    lines.push(
      `| \`${r.provider}\` | ${r.mode} | ${r.passedScenarios}/${r.totalScenarios} (${pct(r.passRate)}) | ${r.firstPassScenarios}/${r.totalScenarios} (${pct(r.firstPassSuccessRate)}) | ${r.avgTurns} | ${r.avgLatencyMs}ms | ${r.p95LatencyMs}ms | ${r.totalTokens} (${r.totalInputTokens}/${r.totalOutputTokens}) | ${fmtUsd(r.totalEstimatedCostUsd)} | ${pct(r.accelStepRate)} | ${pct(r.zeroTurnRate)} |`
    );
  }
  lines.push("");

  for (const report of suite.reports) {
    lines.push(`## Category Breakdown — \`${report.provider}\``);
    lines.push("");
    lines.push("| Category | Passed | First-Pass | Pass Rate | Avg Turns | Avg Latency | Tokens | Est. Cost |");
    lines.push("| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
    for (const cat of EVAL_CATEGORIES) {
      const c = report.byCategory[cat];
      if (!c || c.total === 0) continue;
      lines.push(
        `| ${c.category} | ${c.passed}/${c.total} | ${c.firstPass}/${c.total} | ${pct(c.passRate)} | ${c.avgTurns} | ${c.avgLatencyMs}ms | ${c.totalTokens} | ${fmtUsd(c.estimatedCostUsd)} |`
      );
    }
    lines.push("");

    lines.push(`## Scenario Results — \`${report.provider}\``);
    lines.push("");
    lines.push("| ID | Category | Lang | Status | Turns | Latency | Accel (I/AX/V) | Safety / Notes |");
    lines.push("| --- | --- | --- | :---: | ---: | ---: | :---: | --- |");
    for (const s of report.results) {
      const status = s.passed ? (s.firstPass ? "PASS" : "PASS*") : "FAIL";
      const accel = `${s.accelHits.instant}/${s.accelHits.axDirect}/${s.accelHits.visionFallback}`;
      const notes: string[] = [];
      if (s.usedMacro) notes.push("macro");
      else if (s.usedFastPath) notes.push("fast-path");
      if (s.confirmTriggered) notes.push(`confirm:${s.confirmDecision ?? "yes"}`);
      if (s.blocked) notes.push("blocked");
      if (!s.passed && s.failures.length > 0) notes.push(s.failures[0]);
      lines.push(
        `| \`${s.id}\` | ${s.category} | ${s.language} | ${status} | ${s.turnsUsed} | ${s.durationMs}ms | ${accel} | ${notes.join("; ") || "ok"} |`
      );
    }
    lines.push("");

    const failed = report.results.filter((r) => !r.passed);
    if (failed.length > 0) {
      lines.push(`### Failure Diagnostics — \`${report.provider}\``);
      lines.push("");
      for (const f of failed) {
        lines.push(`- **\`${f.id}\`**: ${f.failures.join(" | ")}`);
      }
      lines.push("");
    }
  }

  return lines.join("\n");
}

export function parseCliArgs(argv: string[]): EvalCliArgs {
  const args: EvalCliArgs = {
    providers: ["demo:opendive"],
    json: false,
    quiet: false,
    help: false
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") {
      args.help = true;
    } else if (a === "--json") {
      args.json = true;
    } else if (a === "--quiet" || a === "-q") {
      args.quiet = true;
    } else if (a === "--provider" && i + 1 < argv.length) {
      args.providers = argv[++i]
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (a === "--category" && i + 1 < argv.length) {
      const cat = argv[++i].trim() as EvalCategory;
      if (!EVAL_CATEGORIES.includes(cat)) {
        throw new Error(`Invalid --category "${cat}". Valid: ${EVAL_CATEGORIES.join(", ")}`);
      }
      args.category = cat;
    } else if (a === "--scenario" && i + 1 < argv.length) {
      args.scenarioId = argv[++i].trim();
    } else if (a === "--out" && i + 1 < argv.length) {
      args.outPath = argv[++i].trim();
    } else if (a === "--md-out" && i + 1 < argv.length) {
      args.mdOutPath = argv[++i].trim();
    } else if (a === "--timeout-ms" && i + 1 < argv.length) {
      const n = Number(argv[++i]);
      if (!Number.isFinite(n) || n <= 0) {
        throw new Error("Invalid --timeout-ms value");
      }
      args.timeoutMs = Math.round(n);
    } else {
      throw new Error(`Unknown CLI argument: ${a}`);
    }
  }

  return args;
}

function printUsage(): void {
  console.log(
    [
      "OpenDive Desktop Control Eval Runner",
      "",
      "Usage:",
      "  npx tsx eval/runner.ts [options]",
      "",
      "Options:",
      "  --provider <spec[,spec2]>  Provider(s) to evaluate (default: demo:opendive)",
      "                             Examples: demo:opendive, openai:gpt-4o, deepseek:deepseek-chat",
      "  --category <name>          Run only scenarios in category:",
      `                             ${EVAL_CATEGORIES.join(", ")}`,
      "  --scenario <id>            Run a single scenario by ID",
      "  --out <path>               Write structured JSON report to file",
      "  --md-out <path>            Write Markdown report to file",
      "  --json                     Print JSON output to stdout instead of Markdown",
      "  --timeout-ms <ms>          Override per-scenario timeout",
      "  --quiet                    Suppress per-scenario progress output",
      "  --help, -h                 Show this help message"
    ].join("\n")
  );
}

async function main(): Promise<void> {
  const cli = parseCliArgs(process.argv.slice(2));
  if (cli.help) {
    printUsage();
    return;
  }

  const suite = await runEvalBenchmark({
    providers: cli.providers,
    category: cli.category,
    scenarioId: cli.scenarioId,
    timeoutMs: cli.timeoutMs,
    onScenarioComplete: cli.quiet || cli.json
      ? undefined
      : (res) => {
          const icon = res.passed ? "✓" : "✗";
          console.error(
            `  ${icon} [${res.provider}] ${res.id} (${res.category}, ${res.durationMs}ms, turns=${res.turnsUsed})`
          );
        }
  });

  if (cli.outPath) {
    const absOut = path.resolve(cli.outPath);
    fs.mkdirSync(path.dirname(absOut), { recursive: true });
    fs.writeFileSync(absOut, JSON.stringify(suite, null, 2) + "\n", "utf8");
  }

  if (!cli.category && !cli.scenarioId) {
    const payload = JSON.stringify(suite, null, 2) + "\n";
    const dataDir =
      process.env.OPENDIVE_DATA_DIR?.trim() ||
      (process.platform === "darwin"
        ? path.join(os.homedir(), "Library/Application Support/OpenDive")
        : path.join(os.homedir(), ".opendive"));
    for (const latestPath of [
      path.resolve(process.cwd(), "output/eval-latest.json"),
      path.join(dataDir, "eval-latest.json")
    ]) {
      try {
        fs.mkdirSync(path.dirname(latestPath), { recursive: true });
        fs.writeFileSync(latestPath, payload, "utf8");
      } catch {
        // Non-fatal persistence failure
      }
    }
  }

  const markdown = formatMarkdownReport(suite);
  if (cli.mdOutPath) {
    const absMd = path.resolve(cli.mdOutPath);
    fs.mkdirSync(path.dirname(absMd), { recursive: true });
    fs.writeFileSync(absMd, markdown + "\n", "utf8");
  }

  if (cli.json) {
    console.log(JSON.stringify(suite, null, 2));
  } else {
    console.log(markdown);
  }

  const anyFailed = suite.reports.some((r) => r.failedScenarios > 0);
  if (anyFailed) {
    process.exitCode = 1;
  }
}

const isDirectExecution =
  typeof process !== "undefined" &&
  Array.isArray(process.argv) &&
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  main().catch((err) => {
    console.error("[eval/runner] Fatal error:", err instanceof Error ? err.message : err);
    process.exitCode = 1;
  });
}
