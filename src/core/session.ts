// Core DesktopSession Orchestrator
// Mirrors Skydive/DesktopSession.swift: real-time streaming DSL execution,
// Inkwash overlay management, confirm countdown gate, physical input interrupts,
// 21-event protocol emission, and Six-Clock profiling.

import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import {
  validateHttpUrl,
  type BrowserBridgeOptions,
  type BrowserTabInfo
} from "../adapters/browser-bridge.js";
import type { CdpBridgeOptions } from "../adapters/cdp-bridge.js";
import type { CaptureSnapshotOptions, DesktopAdapter, ListWindowsOptions } from "../adapters/types.js";
import type { McpClientManager } from "../mcp/client.js";
import { DemoOpenDiveProvider } from "../providers/demo.js";
import type { ProviderDescriptor } from "../providers/discovery.js";
import type { LiveCompanionAgent } from "../providers/live/live-agent.js";
import type { PlannerProvider, PlanUsage } from "../providers/types.js";
import { AdaptiveModelRouter } from "./adaptive-router.js";
import { DesktopMemoryStore } from "./desktop-memory.js";
import { WorkflowEngine } from "./workflow-engine.js";
import {
  evaluateAppGuardrailDetail,
  loadAppGuardrails,
  MCP_DEFAULT_BLOCKED_BUNDLE_IDS,
  MCP_DEFAULT_BLOCKED_EXACT_APP_NAMES,
  normalizeAppGuardrailsConfig,
  PRIVATE_WINDOW_TITLE_SUBSTRINGS,
  PROTECTED_EXACT_APP_NAMES,
  resolveGuardrailsPath,
  type AppGuardrailsConfig
} from "./app-guardrails.js";
import { BACKGROUND_CONTROL_ERROR_CODES } from "./background-errors.js";
import {
  formatPlaybookForPrompt,
  matchAppPlaybook
} from "./app-playbooks.js";
import {
  AxTreeDiffTracker,
  formatAxDiffForPrompt
} from "./ax-diff.js";
import {
  formatClipboardForPrompt,
  readClipboardContext,
  type ClipboardContext,
  type ReadClipboardContextOptions
} from "./clipboard-context.js";
import {
  computeChangeBoundingBox,
  pruneConversationFrames,
  type ConversationMessage
} from "./context-window.js";
import {
  applyHoldTransition,
  createInitialHoldState,
  normalizeStreamedDslLine,
  parseOpenDiveLine,
  StreamingLineSplitter,
  type InputHoldState
} from "./dsl.js";
import {
  DisplayFrameFence,
  type FencedActionKind
} from "./frame-fence.js";
import {
  computeStructuralSnapshotHash,
  computeZoomCropRegion,
  mapZoomCropPointToLogical,
  StallRecoveryTracker
} from "./frame-diff.js";
import {
  downsampleThumbnailDataUrl,
  HistoryDatabase,
  sanitizeThumbnailDataUrl
} from "./history-db.js";
import {
  createEmptyAccelHits,
  doesFrontmostMatchApp,
  evaluateBrowserBridgeGuardrail,
  extractLeadingAppLaunchTarget,
  HybridExecutor,
  INPUT_AX_ROLES,
  isElectronOrBrowserWindow,
  resolveMacOSAppCandidates,
  type BrowserFastPathAction,
  type HybridFastPathMatch
} from "./hybrid-executor.js";
import { InstantCommandMatcher } from "./instant-commands.js";
import {
  bindSlashArgsToParams,
  parseSlashMacroInvocation,
  renderParameterizedMacro,
  type MacroParamDefinition
} from "./macro-recorder.js";
import {
  buildMacroPayloadFromTask,
  matchSlashMacros,
  normalizeMacroTrigger,
  normalizeSlashAlias,
  sanitizeMacroCommands,
  sanitizeMacroCommandsFromResults
} from "./macros.js";
import {
  verifyMessageSent,
  verifyTextEntered,
  type PostActionSnapshot
} from "./post-action-verify.js";
import { listEnrichedMacros } from "../server/macros-routes.js";
import {
  checkPrivacyShield,
  evaluateCommandSafety,
  isMessagingOrMailApp,
  normalizeShortcutChord,
  PhysicalInputGuard,
  PROTECTED_BUNDLE_IDS,
  resolveApprovalPolicy,
  type McpSecurityProfile
} from "./safety.js";
import { formatSteerPromptContext, TaskSteerController } from "./steer-controller.js";
import {
  resolveSemanticTarget,
  type SemanticDeciderCallback,
  type SemanticRoleHint
} from "./target-resolver.js";
import { parseVoiceConfirmDecision } from "./voice-utterance.js";
import { findSmallestAxElementAtPoint, getElementCenter, resolveSomCommand } from "./som.js";
import { mergeProviderKeys, OpenDiveMemoryStore } from "./store.js";
import { SixClockProfiler } from "./telemetry.js";
import {
  DEFAULT_OPENDIVE_SETTINGS,
  normalizeTheme,
  type AccelHits,
  type AxElement,
  type CommandResult,
  type ConfirmPrompt,
  type CropRegion,
  type DesktopSnapshot,
  type GlassAnnotation,
  type HistoryStepChannel,
  type InkStroke,
  type LauncherState,
  type MacroRunResult,
  type OpenDiveCommand,
  type OpenDiveEnvelope,
  type OpenDiveEventType,
  type OpenDiveMacro,
  type OpenDiveSettings,
  type Point,
  type WindowInfo
} from "./types.js";

export type HeadlessConfirmationMode = "interactive" | "fail_closed";

export interface DesktopSessionOptions {
  adapter: DesktopAdapter;
  providerResolver: (spec: string, settings?: OpenDiveSettings) => PlannerProvider;
  store?: OpenDiveMemoryStore;
  historyDb?: HistoryDatabase;
  settings?: Partial<OpenDiveSettings>;
  browserBridgeOptions?: BrowserBridgeOptions;
  cdpOptions?: CdpBridgeOptions;
  clipboardOptions?: ReadClipboardContextOptions;
  mcpManager?: McpClientManager;
  memoryStore?: DesktopMemoryStore;
  workflowEngine?: WorkflowEngine;
  adaptiveRouter?: AdaptiveModelRouter;
  availableProvidersResolver?: () => Array<string | ProviderDescriptor>;
  liveAgent?: LiveCompanionAgent;
  /** Controls confirmation behavior in headless MCP mode (default: "interactive"). */
  headlessConfirmation?: HeadlessConfirmationMode;
  /** Optional MCP security profile enforcing terminal/script/shortcut/allow/deny guardrails. */
  mcpSecurityProfile?: McpSecurityProfile;
}

export interface AtomicActionTargetOptions {
  windowId?: string;
  pid?: number;
  background?: boolean;
  pageId?: string;
}

export type AtomicActionInput =
  | ({
      kind: "click";
      elementId?: string;
      x?: number;
      y?: number;
      button?: "left" | "right" | "middle";
      clicks?: number;
    } & AtomicActionTargetOptions)
  | ({
      kind: "type";
      text: string;
      elementId?: string;
      x?: number;
      y?: number;
      submit?: boolean;
    } & AtomicActionTargetOptions)
  | ({
      kind: "press_key";
      key: string;
      modifiers?: string[];
    } & AtomicActionTargetOptions)
  | ({
      kind: "scroll";
      deltaY: number;
      deltaX?: number;
      x?: number;
      y?: number;
    } & AtomicActionTargetOptions)
  | ({
      kind: "open_app";
      app: string;
    } & AtomicActionTargetOptions)
  | ({
      kind: "open_url";
      url: string;
    } & AtomicActionTargetOptions);

export interface AtomicActionResult {
  ok: boolean;
  action: AtomicActionInput["kind"];
  method?: string;
  channel?: HistoryStepChannel;
  code?: string;
  requiresForeground?: boolean;
  reason?: string;
  durationMs: number;
  target?: Point;
  elementId?: string;
}

interface ConfirmationOutcome {
  approved: boolean;
  code?: "CONFIRMATION_REQUIRED";
  reason?: string;
}

function createAbortError(signal: AbortSignal): Error {
  const reason = signal.reason;
  if (reason instanceof Error) return reason;
  const err = new Error(typeof reason === "string" && reason ? reason : "Operation cancelled");
  err.name = "AbortError";
  return err;
}

export interface OverlayStateSnapshot {
  strokes: InkStroke[];
  annotations: GlassAnnotation[];
  pendingConfirm: ConfirmPrompt | null;
  canvases: string[];
  label: string;
  launcherState: LauncherState;
  paused?: boolean;
  step?: number;
  maxSteps?: number;
  stepLabel?: string;
  bgHighlightEnabled: boolean;
  bgHighlightColor: string;
  cursor?: Point;
}

export class DesktopSession extends EventEmitter {
  readonly sessionId: string;
  private settings: OpenDiveSettings;
  private adapter: DesktopAdapter;
  private providerResolver: (spec: string, settings?: OpenDiveSettings) => PlannerProvider;
  private store: OpenDiveMemoryStore;
  private profiler: SixClockProfiler;
  private instantMatcher: InstantCommandMatcher;
  private hybridExecutor: HybridExecutor;
  private historyDb: HistoryDatabase;
  private inputGuard: PhysicalInputGuard;
  private holdState: InputHoldState;
  private steerController: TaskSteerController;
  private stallTracker: StallRecoveryTracker;
  private frameFence: DisplayFrameFence;
  private mcpManager?: McpClientManager;
  private memoryStore: DesktopMemoryStore;
  private workflowEngine?: WorkflowEngine;
  private adaptiveRouter: AdaptiveModelRouter;
  private availableProvidersResolver?: () => Array<string | ProviderDescriptor>;
  private liveAgent?: LiveCompanionAgent;
  private inMemoryGuardrails: AppGuardrailsConfig | null = null;
  private readonly headlessConfirmation: HeadlessConfirmationMode;
  private mcpSecurityProfile?: McpSecurityProfile;
  private readonly browserBridgeOptions?: BrowserBridgeOptions;
  private readonly cdpOptions?: CdpBridgeOptions;
  private readonly clipboardOptions?: ReadClipboardContextOptions;

  private strokes: InkStroke[] = [];
  private annotations: GlassAnnotation[] = [];
  private canvases: string[] = ["desktop"];
  private bgHighlightEnabled = false;
  private bgHighlightColor = "#fde047";
  private currentLabel = "Ready — press Ctrl+Space or speak";
  private launcherState: LauncherState = "visible";

  private activeAbort: AbortController | null = null;
  private pendingConfirm: ConfirmPrompt | null = null;
  private pendingConfirmResolver: ((approved: boolean) => void) | null = null;
  private pendingConfirmTimer: ReturnType<typeof setTimeout> | null = null;
  private sessionStartMs = Date.now();
  private commandBatchSeq = 0;
  private lastSnapshot: DesktopSnapshot | null = null;
  private readonly windowSnapshots = new Map<string, DesktopSnapshot>();
  private readonly windowFrameFences = new Map<string, DisplayFrameFence>();
  private static readonly MAX_WINDOW_SNAPSHOTS = 16;
  private lastCursor: Point = { x: 640, y: 360 };
  private currentAccelHits: AccelHits = createEmptyAccelHits();
  private activeHistoryTaskId: string | null = null;
  private activeHistoryStepIdx = 0;
  private activeTaskInstruction = "";
  private hasTypedInCurrentTask = false;
  private lastTypedText: string | null = null;
  private textClearedSinceLastType = true;
  private lastRightClickAt: number | undefined = undefined;
  private pendingRestoreFocusApp: string | null = null;
  private lastInputFocusPoint: Point | null = null;

  constructor(options: DesktopSessionOptions) {
    super();
    this.sessionId = `od_${crypto.randomBytes(6).toString("hex")}`;
    this.adapter = options.adapter;
    this.headlessConfirmation = options.headlessConfirmation ?? "interactive";
    this.mcpSecurityProfile = options.mcpSecurityProfile
      ? {
          enabled: options.mcpSecurityProfile.enabled,
          ...(options.mcpSecurityProfile.allowTerminal !== undefined
            ? { allowTerminal: options.mcpSecurityProfile.allowTerminal }
            : {}),
          ...(options.mcpSecurityProfile.allowApps
            ? { allowApps: [...options.mcpSecurityProfile.allowApps] }
            : {}),
          ...(options.mcpSecurityProfile.denyApps
            ? { denyApps: [...options.mcpSecurityProfile.denyApps] }
            : {})
        }
      : undefined;
    this.providerResolver = options.providerResolver;
    this.browserBridgeOptions = options.browserBridgeOptions;
    this.cdpOptions = options.cdpOptions;
    this.clipboardOptions = options.clipboardOptions;
    this.mcpManager = options.mcpManager;
    this.availableProvidersResolver = options.availableProvidersResolver;
    this.liveAgent = options.liveAgent;
    this.workflowEngine = options.workflowEngine;
    this.frameFence = new DisplayFrameFence();
    this.store = options.store ?? new OpenDiveMemoryStore();
    this.historyDb =
      options.historyDb ?? new HistoryDatabase({ persistPath: this.store.getPersistPath() });
    const persistedSettings = this.store.getSettings();
    this.settings = {
      ...DEFAULT_OPENDIVE_SETTINGS,
      ...options.settings,
      ...persistedSettings
    };
    this.settings.approvalPolicy = resolveApprovalPolicy(this.settings);
    this.settings.autoReview = this.settings.approvalPolicy !== "full_access";
    this.settings.theme = normalizeTheme(this.settings.theme, "light");
    if (this.settings.incognitoMode) {
      this.historyDb.setIncognito(true);
    }
    const persistPath = this.store.getPersistPath();
    this.memoryStore =
      options.memoryStore ??
      new DesktopMemoryStore({
        persistPath,
        incognito: Boolean(this.settings.incognitoMode)
      });
    this.memoryStore.setIncognito(Boolean(this.settings.incognitoMode));
    this.adaptiveRouter =
      options.adaptiveRouter ??
      new AdaptiveModelRouter({
        historyDb: this.historyDb,
        configPathOptions: { persistPath },
        leaderboardPathOptions: { persistPath }
      });
    this.profiler = new SixClockProfiler();
    this.instantMatcher = new InstantCommandMatcher();
    this.hybridExecutor = new HybridExecutor();
    this.inputGuard = new PhysicalInputGuard();
    this.holdState = createInitialHoldState();
    this.steerController = new TaskSteerController({ maxTurns: this.settings.maxTurns ?? 8 });
    let lastBroadcastPaused = this.steerController.getState().paused;
    this.steerController.subscribe((st) => {
      if (st.paused !== lastBroadcastPaused) {
        lastBroadcastPaused = st.paused;
        if (this.launcherState === "working") {
          this.emitEvent(st.paused ? "session.paused" : "session.resumed", {
            paused: st.paused,
            step: st.currentTurn,
            maxSteps: st.maxTurns,
            stepLabel: st.stepLabel
          });
          this.emitEvent("overlay.state", { ...this.getOverlayState() });
        }
      }
    });
    this.stallTracker = new StallRecoveryTracker();
    this.currentLabel = this.readyLabel();
  }

  getSettings(): OpenDiveSettings {
    return {
      ...this.settings,
      ...(this.settings.providerKeys ? { providerKeys: { ...this.settings.providerKeys } } : {})
    };
  }

  getPublicSettings(): OpenDiveSettings {
    const {
      customApiKey: _redacted,
      providerKeys: rawKeys,
      configuredProviderKeys: _ignored,
      ...rest
    } = this.settings;
    return {
      ...rest,
      configuredProviderKeys: {
        openai: Boolean(rawKeys?.openai?.trim()),
        anthropic: Boolean(rawKeys?.anthropic?.trim()),
        gemini: Boolean(rawKeys?.gemini?.trim()),
        deepseek: Boolean(rawKeys?.deepseek?.trim()),
        dashscope: Boolean(rawKeys?.dashscope?.trim()),
        custom: Boolean((rawKeys?.custom ?? this.settings.customApiKey)?.trim())
      }
    };
  }

  private isEnglish(): boolean {
    return this.settings.language === "en-US";
  }

  private readyLabel(): string {
    return this.isEnglish()
      ? "Ready — press Ctrl+Space or speak"
      : "就绪 — 按 ⌃Space 呼出或开始语音";
  }

  updateSettings(patch: Partial<OpenDiveSettings>): OpenDiveSettings {
    const prevLang = this.settings.language;
    const {
      configuredProviderKeys: _computed,
      providerKeys: incomingKeys,
      customApiKey: incomingCustomKey,
      customBaseUrl: incomingBaseUrl,
      ...restPatch
    } = patch as Partial<OpenDiveSettings> & { customBaseUrl?: string | null };

    const next: OpenDiveSettings = { ...this.settings, ...restPatch };

    if ("providerKeys" in patch) {
      const merged = mergeProviderKeys(this.settings.providerKeys, incomingKeys);
      if (merged) {
        next.providerKeys = merged;
      } else {
        delete next.providerKeys;
      }
    }

    if ("customApiKey" in patch) {
      const trimmed = typeof incomingCustomKey === "string" ? incomingCustomKey.trim() : "";
      if (incomingCustomKey === null || incomingCustomKey === "") {
        delete next.customApiKey;
      } else if (trimmed && trimmed !== "<redacted>" && !/^[•*]+$/.test(trimmed)) {
        next.customApiKey = trimmed;
      }
    }

    if ("customBaseUrl" in patch) {
      const trimmed = typeof incomingBaseUrl === "string" ? incomingBaseUrl.trim() : "";
      if (!trimmed) {
        delete next.customBaseUrl;
      } else {
        next.customBaseUrl = trimmed;
      }
    }

    if ("theme" in patch) {
      next.theme = normalizeTheme(patch.theme, this.settings.theme ?? "light");
    }

    if ("approvalPolicy" in patch && patch.approvalPolicy) {
      next.approvalPolicy = resolveApprovalPolicy({ ...next, approvalPolicy: patch.approvalPolicy });
      next.autoReview = next.approvalPolicy !== "full_access";
    } else if ("autoReview" in patch) {
      next.approvalPolicy = patch.autoReview === false ? "full_access" : "smart_risk";
    } else {
      next.approvalPolicy = resolveApprovalPolicy(next);
    }

    this.settings = next;
    if ("incognitoMode" in patch) {
      this.historyDb.setIncognito(Boolean(next.incognitoMode));
      this.memoryStore.setIncognito(Boolean(next.incognitoMode));
    }
    if (patch.language && patch.language !== prevLang && this.launcherState === "visible") {
      this.currentLabel = this.readyLabel();
    }
    if (next.approvalPolicy === "full_access" && this.pendingConfirm) {
      this.resolveConfirm(true, "policy_full_access");
    }
    this.store.saveSettings(this.settings);
    const pub = this.getPublicSettings();
    this.emitEvent("settings.updated", { settings: pub });
    return pub;
  }

  getStore(): OpenDiveMemoryStore {
    return this.store;
  }

  getHistoryDb(): HistoryDatabase {
    return this.historyDb;
  }

  getSteerController(): TaskSteerController {
    return this.steerController;
  }

  getFrameFence(): DisplayFrameFence {
    return this.frameFence;
  }

  getMcpManager(): McpClientManager | undefined {
    return this.mcpManager;
  }

  getMemoryStore(): DesktopMemoryStore {
    return this.memoryStore;
  }

  getWorkflowEngine(): WorkflowEngine | undefined {
    return this.workflowEngine;
  }

  setWorkflowEngine(engine: WorkflowEngine): void {
    this.workflowEngine = engine;
  }

  getAdaptiveRouter(): AdaptiveModelRouter {
    return this.adaptiveRouter;
  }

  getLiveAgent(): LiveCompanionAgent | undefined {
    return this.liveAgent;
  }

  setLiveAgent(agent: LiveCompanionAgent): void {
    this.liveAgent = agent;
  }

  async requestConfirmation(options: {
    reason: string;
    title?: string;
    commandRaw?: string;
    timeoutMs?: number;
    x?: number;
    y?: number;
    signal?: AbortSignal;
  }): Promise<boolean> {
    if (options.signal?.aborted || this.pendingConfirm) {
      return false;
    }
    const policy = resolveApprovalPolicy(this.settings);
    if (policy === "full_access") {
      return true;
    }
    const localAbort = new AbortController();
    const onExternalAbort = () => localAbort.abort(options.signal?.reason);
    if (options.signal) {
      options.signal.addEventListener("abort", onExternalAbort, { once: true });
    }
    try {
      const timeoutMs =
        typeof options.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
          ? Math.round(options.timeoutMs)
          : 15000;
      const outcome = await this.awaitConfirmation(
        {
          id: `cfm_${crypto.randomBytes(4).toString("hex")}`,
          x: options.x ?? this.lastCursor.x,
          y: options.y ?? this.lastCursor.y,
          durationMs: timeoutMs,
          timeoutMs,
          startedAt: Date.now(),
          reason: options.title ? `${options.title}: ${options.reason}` : options.reason,
          commandRaw: options.commandRaw ?? "workflow:confirm_gate"
        },
        localAbort.signal
      );
      return outcome.approved;
    } finally {
      if (options.signal) {
        options.signal.removeEventListener("abort", onExternalAbort);
      }
    }
  }

  getHistory(limit = 12): import("./types.js").HistoryEntry[] {
    return this.store.getHistoryPage(0, limit).entries;
  }

  getAppGuardrails(): AppGuardrailsConfig {
    const persistPath = this.store.getPersistPath();
    if (resolveGuardrailsPath({ persistPath })) {
      return loadAppGuardrails({ persistPath });
    }
    return this.inMemoryGuardrails ?? { alwaysConfirmApps: [], blockedApps: [] };
  }

  getHeadlessConfirmation(): HeadlessConfirmationMode {
    return this.headlessConfirmation;
  }

  getMcpSecurityProfile(): McpSecurityProfile | undefined {
    return this.mcpSecurityProfile ? { ...this.mcpSecurityProfile } : undefined;
  }

  setMcpSecurityProfile(profile?: McpSecurityProfile): void {
    this.mcpSecurityProfile = profile
      ? {
          enabled: profile.enabled,
          ...(profile.allowTerminal !== undefined ? { allowTerminal: profile.allowTerminal } : {}),
          ...(profile.allowApps ? { allowApps: [...profile.allowApps] } : {}),
          ...(profile.denyApps ? { denyApps: [...profile.denyApps] } : {})
        }
      : undefined;
  }

  /**
   * Returns effective guardrails combining user `guardrails.json`, permanent protected apps,
   * and MCP security profile rules (terminals, script engines, denyApps) when enabled.
   */
  getEffectiveAppGuardrails(): AppGuardrailsConfig {
    const base = this.getAppGuardrails();
    if (!this.mcpSecurityProfile?.enabled) {
      return base;
    }
    const blockedBundleIds = [
      ...(base.blockedBundleIds ?? []),
      ...Array.from(PROTECTED_BUNDLE_IDS),
      ...(!this.mcpSecurityProfile.allowTerminal ? MCP_DEFAULT_BLOCKED_BUNDLE_IDS : [])
    ];
    const blockedExactAppNames = [
      ...(base.blockedExactAppNames ?? []),
      ...PROTECTED_EXACT_APP_NAMES,
      ...(!this.mcpSecurityProfile.allowTerminal ? MCP_DEFAULT_BLOCKED_EXACT_APP_NAMES : [])
    ];
    const blockedApps = [
      ...(base.blockedApps ?? []),
      ...(this.mcpSecurityProfile.denyApps ?? [])
    ];
    return normalizeAppGuardrailsConfig({
      alwaysConfirmApps: base.alwaysConfirmApps,
      blockedApps,
      blockedBundleIds,
      blockedExactAppNames
    });
  }

  async syncAdapterBlockedApps(): Promise<void> {
    if (typeof this.adapter.setBlockedApps !== "function") return;
    const effective = this.getEffectiveAppGuardrails();
    await this.adapter.setBlockedApps({
      blockedBundleIds: effective.blockedBundleIds ?? [],
      blockedAppNames: Array.from(
        new Set([...(effective.blockedExactAppNames ?? []), ...(effective.blockedApps ?? [])])
      ),
      blockedTitlePatterns: [...PRIVATE_WINDOW_TITLE_SUBSTRINGS]
    });
  }

  private setWindowSnapshot(windowId: string, snapshot: DesktopSnapshot): void {
    const key = windowId.trim();
    if (!key) return;
    if (this.windowSnapshots.has(key)) {
      this.windowSnapshots.delete(key);
    }
    this.windowSnapshots.set(key, snapshot);
    while (this.windowSnapshots.size > DesktopSession.MAX_WINDOW_SNAPSHOTS) {
      const oldestKey = this.windowSnapshots.keys().next().value;
      if (oldestKey === undefined) break;
      this.windowSnapshots.delete(oldestKey);
    }
  }

  private getWindowSnapshot(windowId: string): DesktopSnapshot | undefined {
    const key = windowId.trim();
    if (!key) return undefined;
    const existing = this.windowSnapshots.get(key);
    if (!existing) return undefined;
    // Refresh LRU position
    this.windowSnapshots.delete(key);
    this.windowSnapshots.set(key, existing);
    return existing;
  }

  private getOrCreateWindowFrameFence(windowId: string): DisplayFrameFence {
    const key = windowId.trim();
    const existing = this.windowFrameFences.get(key);
    if (existing) {
      this.windowFrameFences.delete(key);
      this.windowFrameFences.set(key, existing);
      return existing;
    }
    const created = new DisplayFrameFence();
    this.windowFrameFences.set(key, created);
    while (this.windowFrameFences.size > DesktopSession.MAX_WINDOW_SNAPSHOTS) {
      const oldestKey = this.windowFrameFences.keys().next().value;
      if (oldestKey === undefined) break;
      this.windowFrameFences.delete(oldestKey);
    }
    return created;
  }

  /**
   * Lists desktop windows with secondary filtering through `getEffectiveAppGuardrails()`
   * and `checkPrivacyShield()`, masking protected window titles and bounds.
   */
  async listWindows(options?: ListWindowsOptions): Promise<WindowInfo[]> {
    const rawWindows: WindowInfo[] = this.adapter.listWindows
      ? await this.adapter.listWindows(options)
      : this.lastSnapshot?.windows
        ? [...this.lastSnapshot.windows]
        : this.adapter.getFrontmostWindow
          ? (() => [])()
          : [];

    if (!this.adapter.listWindows && rawWindows.length === 0 && this.adapter.getFrontmostWindow) {
      const fm = await this.adapter.getFrontmostWindow().catch(() => null);
      if (fm) rawWindows.push(fm);
    }

    const guardrails = this.getEffectiveAppGuardrails();
    const appFilter = options?.app?.trim().toLowerCase() ?? "";
    const includeMinimized = options?.includeMinimized !== false;
    const includePrivacyBlocked = Boolean(options?.includePrivacyBlocked);
    const mcpProfile = this.mcpSecurityProfile;

    const out: WindowInfo[] = [];
    for (const win of rawWindows) {
      if (!includeMinimized && win.minimized) {
        continue;
      }
      if (appFilter) {
        const appLower = (win.app ?? "").toLowerCase();
        const bidLower = (win.bundleId ?? "").toLowerCase();
        if (!appLower.includes(appFilter) && !bidLower.includes(appFilter)) {
          continue;
        }
      }

      const privacy = checkPrivacyShield(win, this.settings.privacyShield);
      const guardrail = evaluateAppGuardrailDetail(
        {
          appName: win.app,
          bundleId: win.bundleId,
          windowTitle: win.title
        },
        guardrails
      );
      const allowListBlocked =
        Boolean(mcpProfile?.enabled && mcpProfile.allowApps && mcpProfile.allowApps.length > 0) &&
        !mcpProfile!.allowApps!.some((rule) => {
          const r = rule.trim().toLowerCase();
          if (!r) return false;
          const b = (win.bundleId ?? "").trim().toLowerCase();
          const a = (win.app ?? "").trim().toLowerCase().replace(/\.app$/i, "");
          return (b && (b === r || (r.includes(".") && b.includes(r)))) || (a && a === r.replace(/\.app$/i, ""));
        });

      const isBlocked =
        Boolean(win.privacyBlocked) ||
        privacy.blocked ||
        guardrail.decision === "block" ||
        allowListBlocked;

      if (isBlocked) {
        if (includePrivacyBlocked) {
          out.push({
            ...win,
            title: "",
            x: 0,
            y: 0,
            width: 0,
            height: 0,
            privacyBlocked: true
          });
        }
        continue;
      }

      out.push({ ...win });
    }
    return out;
  }

  setAppGuardrails(config: AppGuardrailsConfig): void {
    this.inMemoryGuardrails = normalizeAppGuardrailsConfig(config);
  }

  getHybridExecutor(): HybridExecutor {
    return this.hybridExecutor;
  }

  getProfiler(): SixClockProfiler {
    return this.profiler;
  }

  getAdapter(): DesktopAdapter {
    return this.adapter;
  }

  getLastSnapshot(): DesktopSnapshot | null {
    return this.lastSnapshot;
  }

  hasPendingConfirm(): boolean {
    return Boolean(this.pendingConfirm);
  }

  getOverlayState(): OverlayStateSnapshot {
    const steer = this.steerController.getState();
    const isWorking = this.launcherState === "working";
    return {
      strokes: [...this.strokes],
      annotations: [...this.annotations],
      pendingConfirm: this.pendingConfirm ? { ...this.pendingConfirm } : null,
      canvases: [...this.canvases],
      label: this.currentLabel,
      launcherState: this.launcherState,
      ...(isWorking ? { paused: steer.paused } : {}),
      ...(isWorking && steer.currentTurn > 0 ? { step: steer.currentTurn } : {}),
      ...(isWorking && steer.maxTurns > 0 ? { maxSteps: steer.maxTurns } : {}),
      ...(isWorking && steer.stepLabel ? { stepLabel: steer.stepLabel } : {}),
      bgHighlightEnabled: this.bgHighlightEnabled,
      bgHighlightColor: this.bgHighlightColor,
      cursor: { ...this.lastCursor }
    };
  }

  emitEvent<T extends Record<string, unknown>>(type: OpenDiveEventType, data: T): OpenDiveEnvelope<T> {
    const envelope: OpenDiveEnvelope<T> = {
      id: `evt_${crypto.randomBytes(4).toString("hex")}`,
      session: this.sessionId,
      ts: Date.now(),
      type,
      data
    };
    this.emit("protocol", envelope);
    return envelope;
  }

  async bootstrap(): Promise<OpenDiveEnvelope> {
    const snap = await this.observe();
    const created = this.emitEvent("session.created", {
      sessionId: this.sessionId,
      platform: this.adapter.platform,
      settings: this.getPublicSettings(),
      capabilities: [
        "live_video",
        "cursor_arrow_composite",
        "voice_stream",
        "inkwash_draw",
        "glass_annotations",
        "confirm_gate",
        "privacy_shield",
        "instant_grammar",
        "vfs_memory",
        "mcp"
      ],
      dimensions: snap.dimensions
    });
    this.emitEvent("overlay.state", { ...this.getOverlayState() });
    this.emitEvent("desktop.state", {
      snapshot: snap,
      sandboxState: this.adapter.getCustomState?.() ?? null
    });
    return created;
  }

  async observe(
    overrideOptions?: Partial<CaptureSnapshotOptions> & { signal?: AbortSignal }
  ): Promise<DesktopSnapshot> {
    const signal = overrideOptions?.signal;
    if (signal?.aborted) {
      throw createAbortError(signal);
    }
    const { signal: _signal, ...captureOverrides } = overrideOptions ?? {};
    const guardrails = this.getEffectiveAppGuardrails();
    const isBackground =
      Boolean(captureOverrides.background) ||
      Boolean(
        (captureOverrides.windowId || captureOverrides.pid !== undefined) &&
          captureOverrides.background !== false
      );
    const targetWindowKey = captureOverrides.windowId?.trim() || "";

    // Only run foreground preFrontmost probe for foreground captures
    if (!isBackground && this.adapter.getFrontmostWindow) {
      const preFrontmost = await this.adapter.getFrontmostWindow().catch(() => null);
      if (signal?.aborted) {
        throw createAbortError(signal);
      }
      if (preFrontmost) {
        const prePrivacy = checkPrivacyShield(preFrontmost, this.settings.privacyShield);
        const preGuardrail = !prePrivacy.blocked
          ? evaluateAppGuardrailDetail(
              {
                appName: preFrontmost.app,
                bundleId: preFrontmost.bundleId,
                windowTitle: preFrontmost.title
              },
              guardrails
            )
          : null;
        if (prePrivacy.blocked || preGuardrail?.decision === "block") {
          const blockedSnap: DesktopSnapshot = {
            timestamp: Date.now(),
            dimensions: {
              width: preFrontmost.width || 1440,
              height: preFrontmost.height || 900,
              scaleFactor: 2
            },
            cursor: { ...this.lastCursor },
            frontmostWindow: preFrontmost,
            windows: [preFrontmost],
            elements: [],
            frameDataUrl: undefined,
            frameSeq: (this.lastSnapshot?.frameSeq ?? 0) + 1,
            cursorComposited: false,
            privacyBlocked: {
              reason:
                (prePrivacy.blocked ? prePrivacy.reason : preGuardrail?.reason) ??
                "Privacy Shield active",
              app: (prePrivacy.blocked ? prePrivacy.app : preFrontmost.app) ?? "Unknown",
              bundleId: prePrivacy.blocked ? prePrivacy.bundleId : preFrontmost.bundleId
            }
          };
          this.lastSnapshot = blockedSnap;
          return blockedSnap;
        }
      }
    }

    const isFastest = this.settings.modelSpeed === "Fastest";
    const snap = await this.adapter.captureSnapshot(
      isBackground ? false : this.settings.drawCursorInVideo,
      {
        maxImageEdge: isFastest ? 1280 : 1440,
        jpegQuality: isFastest ? 0.55 : 0.68,
        somEnabled: this.settings.somEnabled ?? true,
        focusWindowCrop: isBackground
          ? false
          : captureOverrides.cropRegion
            ? (captureOverrides.focusWindowCrop ?? false)
            : (this.settings.focusWindowCrop ?? true),
        includeSecondaryDisplays: isBackground
          ? false
          : Boolean(this.settings.includeSecondaryDisplays),
        privacyShield: this.settings.privacyShield,
        guardrails,
        ...captureOverrides,
        ...(isBackground ? { background: true, allowGlobalFallback: false } : {})
      }
    );
    if (signal?.aborted) {
      throw createAbortError(signal);
    }
    const effectiveTargetWindow = isBackground
      ? (snap.targetWindow ?? snap.frontmostWindow)
      : snap.frontmostWindow;
    const privacy = checkPrivacyShield(effectiveTargetWindow, this.settings.privacyShield);
    const guardrail = !privacy.blocked
      ? evaluateAppGuardrailDetail(
          {
            appName: effectiveTargetWindow?.app,
            bundleId: effectiveTargetWindow?.bundleId,
            windowTitle: effectiveTargetWindow?.title
          },
          guardrails
        )
      : null;

    if (privacy.blocked || guardrail?.decision === "block") {
      snap.privacyBlocked = {
        reason:
          (privacy.blocked ? privacy.reason : guardrail?.reason) ?? "Privacy Shield active",
        app: (privacy.blocked ? privacy.app : effectiveTargetWindow?.app) ?? "Unknown",
        bundleId: privacy.blocked ? privacy.bundleId : effectiveTargetWindow?.bundleId
      };
      // Redact frame & elements when privacy shield or app guardrail block is active
      snap.frameDataUrl = undefined;
      snap.thumbnailDataUrl = undefined;
      snap.elements = [];
      snap.cropRegion = undefined;
    } else if (captureOverrides.cropRegion && !snap.cropRegion) {
      snap.cropRegion = captureOverrides.cropRegion;
    }

    if (isBackground) {
      const slotKey = targetWindowKey || snap.targetWindow?.id || "";
      if (slotKey) {
        this.setWindowSnapshot(slotKey, snap);
        if (!snap.privacyBlocked) {
          this.getOrCreateWindowFrameFence(slotKey).recordSnapshot(snap);
        }
      }
      // Strictly never overwrite foreground lastSnapshot, lastCursor, or frameFence
      return snap;
    }

    if (!snap.privacyBlocked) {
      this.frameFence.recordSnapshot(snap);
    }
    this.lastSnapshot = snap;
    this.lastCursor = { ...snap.cursor };
    return snap;
  }

  private getCachedOrSyntheticSnapshot(): DesktopSnapshot {
    if (this.lastSnapshot) {
      return {
        ...this.lastSnapshot,
        timestamp: Date.now(),
        cursor: { ...this.lastCursor }
      };
    }
    return {
      timestamp: Date.now(),
      dimensions: { width: 1440, height: 900, scaleFactor: 2 },
      cursor: { ...this.lastCursor },
      frontmostWindow: null,
      windows: [],
      elements: [],
      frameSeq: 0,
      cursorComposited: false
    };
  }

  setLabel(text: string, cursor?: Point): void {
    if (cursor) {
      this.lastCursor = { x: Math.round(cursor.x), y: Math.round(cursor.y) };
    }
    this.currentLabel = text;
    this.emitEvent("computer.label.updated", {
      label: text,
      cursor: { ...this.lastCursor }
    });
    this.emitEvent("overlay.state", { ...this.getOverlayState() });
  }

  clearAnnotations(source: "user" | "model" | "escape" = "user"): void {
    this.strokes = [];
    this.annotations = [];
    this.emitEvent("annotations.clear", { source });
    this.emitEvent("overlay.state", { ...this.getOverlayState() });
  }

  dismissAnnotation(id: string): boolean {
    return this.dismissAnnotations([id]).length > 0;
  }

  dismissAnnotations(ids: string[]): string[] {
    const cleanIds = Array.from(new Set(ids.map((v) => v.trim()).filter(Boolean)));
    if (cleanIds.length === 0) return [];
    const removeSet = new Set(cleanIds);

    const existingIds = new Set<string>();
    for (const a of this.annotations) {
      if (removeSet.has(a.id)) existingIds.add(a.id);
    }
    for (const s of this.strokes) {
      if (removeSet.has(s.id)) existingIds.add(s.id);
    }
    if (existingIds.size === 0) return [];

    this.annotations = this.annotations.filter((a) => !removeSet.has(a.id));
    this.strokes = this.strokes.filter((s) => !removeSet.has(s.id));
    const removed = Array.from(existingIds);

    const payload =
      removed.length > 1
        ? { id: removed[0], ids: removed }
        : { id: removed[0] };
    this.emitEvent("annotations.remove", payload);
    this.emitEvent("annotation.dismiss", payload);
    this.emitEvent("overlay.state", { ...this.getOverlayState() });
    return removed;
  }

  /**
   * Hardware-priority Escape handler:
   * 1st Escape -> clears active drawings/annotations (or cancels pending confirm)
   * 2nd Escape within 1s -> emergency stop, kills run, releases all held keys/buttons
   */
  async handleEscapePress(now = Date.now()): Promise<"clear_annotations" | "emergency_stop"> {
    if (this.pendingConfirm) {
      this.resolveConfirm(false, "escape");
    }
    const action = this.inputGuard.handleEscape(now);
    if (action === "clear_annotations") {
      this.clearAnnotations("escape");
      this.setLabel(
        this.isEnglish()
          ? "Annotations cleared (press Esc again to emergency stop)"
          : "已清除屏幕标注（连按两次 Esc 可急停）"
      );
      return action;
    }
    await this.emergencyStop(
      "escape",
      this.isEnglish() ? "Stop shortcut pressed (Esc × 2)" : "已触发急停快捷键 (Esc × 2)"
    );
    return "emergency_stop";
  }

  /**
   * Hardware-priority physical mouse override handler
   */
  async handlePhysicalMouseMove(x: number, y: number, now = Date.now()): Promise<boolean> {
    const isWorking = this.launcherState === "working";
    if (!this.inputGuard.checkPhysicalMouseOverride(x, y, isWorking, now)) {
      return false;
    }
    await this.emergencyStop(
      "mouse_override",
      this.isEnglish()
        ? "Yielded control — physical mouse movement detected"
        : "检测到物理鼠标移动，已让出控制权"
    );
    return true;
  }

  async emergencyStop(scope: string, reason: string): Promise<void> {
    if (this.activeAbort) {
      this.activeAbort.abort(new Error(reason));
      this.activeAbort = null;
    }
    this.workflowEngine?.cancelActiveRuns(reason);
    if (this.liveAgent?.getStatus().active) {
      void this.liveAgent.stop(scope).catch(() => {});
      const liveStatus = this.liveAgent.getStatus();
      this.emitEvent("live.stopped", {
        ...liveStatus,
        active: false,
        scope,
        reason
      });
    }
    this.steerController.finishRun(reason);
    if (this.pendingConfirm) {
      this.resolveConfirm(false, scope);
    }
    // Always release held keys & mouse buttons on stop
    this.holdState.heldKeys.clear();
    this.holdState.heldMouseButtons.clear();
    await this.adapter.releaseAll().catch(() => {});

    const activeTask = this.store.getActiveTask();
    if (activeTask) {
      this.store.updateTaskState(activeTask.id, "aborted", reason);
    }
    if (this.activeHistoryTaskId) {
      try {
        this.historyDb.finishTask({
          id: this.activeHistoryTaskId,
          status: "cancelled",
          accelHits: { ...this.currentAccelHits },
          error: reason
        });
      } catch {
        // Non-blocking history persistence
      }
      this.activeHistoryTaskId = null;
    }

    this.launcherState = "visible";
    this.emitEvent("computer.input.nack", {
      scope,
      reason,
      releasedAllHolds: true
    });
    this.setLabel(reason);
  }

  async resetSession(reason?: string): Promise<void> {
    const msg = reason ?? (this.isEnglish() ? "Session reset by user" : "用户已重置会话");
    if (this.pendingConfirm) {
      this.resolveConfirm(false, "reset");
    }
    await this.emergencyStop("reset", msg);
    this.strokes = [];
    this.annotations = [];
    this.bgHighlightEnabled = false;
    this.store.abortAllActiveTasks(msg);
    this.launcherState = "visible";
    this.currentLabel = this.readyLabel();
    this.emitEvent("annotations.clear", { source: "user" });
    this.emitEvent("overlay.state", { ...this.getOverlayState() });
  }

  resolveConfirm(approved: boolean, reason?: string, expectedId?: string): void {
    if (!this.pendingConfirm) return;
    if (expectedId && this.pendingConfirm.id !== expectedId) return;
    if (this.pendingConfirmTimer) {
      clearTimeout(this.pendingConfirmTimer);
      this.pendingConfirmTimer = null;
    }
    const prompt = this.pendingConfirm;
    const resolver = this.pendingConfirmResolver;
    this.pendingConfirm = null;
    this.pendingConfirmResolver = null;
    if (!approved) {
      this.emitEvent("confirm.cancel", { id: prompt.id, reason: reason ?? "user_cancelled" });
    } else {
      this.emitEvent("confirm.approve", { id: prompt.id });
    }
    this.emitEvent("overlay.state", { ...this.getOverlayState() });
    resolver?.(approved);
  }

  /**
   * Primary user entry point: handles voice or text instruction.
   * 1. Tries <1ms Instant Local Command Grammar first.
   * 2. Checks saved Local Macros / Workflows for zero-LLM replay.
   * 3. Otherwise streams DSL commands line-by-line from the configured multimodal planner
   *    with Fast + Smart Dual-Model Auto Escalation on stalls or failures.
   */
  async submitPrompt(
    prompt: string,
    source: "text" | "voice" | "mcp" = "text",
    options?: {
      includeClipboard?: boolean;
      clipboardContext?: ClipboardContext;
      signal?: AbortSignal;
    }
  ): Promise<{
    taskId: number;
    historyTaskId?: string;
    results: CommandResult[];
    usedInstant: boolean;
    usedMacro?: boolean;
    macroId?: string;
    modelsUsed?: string[];
    escalationsUsed?: number;
    accelHits: AccelHits;
    browserData?: Record<string, unknown>;
  }> {
    const trimmed = prompt.trim();
    if (!trimmed || options?.signal?.aborted) {
      return {
        taskId: 0,
        results: [],
        usedInstant: false,
        usedMacro: false,
        accelHits: createEmptyAccelHits()
      };
    }

    // Voice Confirm Guard: when a safety confirm prompt is pending, route voice
    // transcripts to approve/cancel and never treat "允许"/"确认" as a new task.
    if (source === "voice" && this.pendingConfirm) {
      const decision = parseVoiceConfirmDecision(trimmed);
      if (decision === "approve") {
        this.resolveConfirm(true, "voice_approve");
      } else if (decision === "cancel") {
        this.resolveConfirm(false, "voice_cancel");
      }
      return {
        taskId: 0,
        results: [],
        usedInstant: false,
        usedMacro: false,
        accelHits: createEmptyAccelHits()
      };
    }

    // Cancel any previous in-flight run cleanly
    if (this.activeAbort) {
      this.activeAbort.abort(new Error("Superseded by new user instruction"));
      this.activeAbort = null;
    }

    const abort = new AbortController();
    const externalSignal = options?.signal;
    const onExternalAbort = () => {
      if (!abort.signal.aborted) {
        abort.abort(externalSignal?.reason ?? new Error("Live delegation cancelled"));
      }
    };
    if (externalSignal) {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
    const cleanupExternalAbort = () => {
      externalSignal?.removeEventListener("abort", onExternalAbort);
    };
    this.activeAbort = abort;
    this.launcherState = "working";
    this.currentAccelHits = createEmptyAccelHits();
    this.activeHistoryStepIdx = 0;
    this.activeTaskInstruction = trimmed;
    this.hasTypedInCurrentTask = false;
    this.lastTypedText = null;
    this.textClearedSinceLastType = true;
    this.lastRightClickAt = undefined;
    this.pendingRestoreFocusApp = null;
    this.lastInputFocusPoint = null;
    this.stallTracker.reset();

    // 1. Probe deterministic zero-screenshot fast-path BEFORE taking any screenshot
    const fastMatch: HybridFastPathMatch | null = this.hybridExecutor.matchFastPath(
      trimmed,
      this.lastCursor
    );
    const skipScreenshots = Boolean(fastMatch?.zeroScreenshot);

    let snapshot: DesktopSnapshot;
    let observationMs = 0;
    let availProviders: Array<string | ProviderDescriptor> = [];
    const routerCfg = this.adaptiveRouter.getConfig();
    let routedPrimarySpec = this.settings.provider;
    let routedReason: string | undefined;
    try {
      if (skipScreenshots) {
        snapshot = this.getCachedOrSyntheticSnapshot();
      } else {
        const tObsStart = performance.now();
        snapshot = await this.observe();
        const leadingApp = extractLeadingAppLaunchTarget(trimmed);
        if (
          leadingApp &&
          !abort.signal.aborted &&
          !snapshot.privacyBlocked &&
          !doesFrontmostMatchApp(
            snapshot.frontmostWindow?.app,
            snapshot.frontmostWindow?.bundleId,
            leadingApp
          )
        ) {
          const launchSafety = evaluateCommandSafety(
            { kind: "open_app", raw: `open ${leadingApp}`, app: leadingApp },
            this.settings.mode,
            this.settings,
            snapshot,
            {
              guardrails: this.getEffectiveAppGuardrails(),
              mcpSecurityProfile: this.mcpSecurityProfile,
              targetAppCandidates: resolveMacOSAppCandidates(leadingApp)
            }
          );
          if (launchSafety.decision === "block") {
            const reason = launchSafety.reason ?? `Blocked launching "${leadingApp}"`;
            this.setLabel(reason);
            if (source === "mcp") {
              cleanupExternalAbort();
              if (this.activeAbort === abort) {
                this.activeAbort = null;
                this.launcherState = "visible";
              }
              const blockedResult: CommandResult & { code?: string } = {
                index: 0,
                raw: `open ${leadingApp}`,
                ok: false,
                skipped: true,
                reason,
                code: launchSafety.code ?? "PRIVACY_BLOCKED",
                durationMs: 0
              };
              return {
                taskId: 0,
                results: [blockedResult],
                usedInstant: false,
                usedMacro: false,
                accelHits: createEmptyAccelHits()
              };
            }
          } else if (launchSafety.decision === "allow") {
            await this.adapter.openApp(leadingApp).catch(() => {});
            await this.sleepInterruptible(260, abort.signal);
            if (!abort.signal.aborted) {
              snapshot = await this.observe();
            }
          }
        }
        observationMs = Math.round((performance.now() - tObsStart) * 10) / 10;
      }
      if (abort.signal.aborted) {
        cleanupExternalAbort();
        if (this.activeAbort === abort) {
          this.activeAbort = null;
          this.launcherState = "visible";
        }
        return {
          taskId: 0,
          results: [],
          usedInstant: false,
          usedMacro: false,
          accelHits: createEmptyAccelHits()
        };
      }
      availProviders = this.availableProvidersResolver
        ? this.availableProvidersResolver()
        : [
            this.settings.provider,
            ...(this.settings.fallbackProvider?.trim() ? [this.settings.fallbackProvider.trim()] : [])
          ];
      if (!fastMatch && routerCfg.enabled) {
        const rec = this.adaptiveRouter.recommendModel({
          instruction: trimmed,
          foregroundApp: snapshot.frontmostWindow?.app ?? null,
          availableProviders: availProviders,
          currentProvider: this.settings.provider,
          fallbackProvider: this.settings.fallbackProvider?.trim() || undefined,
          context: {
            foregroundApp: snapshot.frontmostWindow?.app ?? null,
            bundleId: snapshot.frontmostWindow?.bundleId ?? null,
            windowTitle: snapshot.frontmostWindow?.title ?? null,
            mode: this.settings.mode,
            elementCount: snapshot.elements.length
          }
        });
        if (rec.selectedProvider) {
          routedPrimarySpec = rec.selectedProvider;
          routedReason = rec.reason;
        }
      }
    } catch (err) {
      cleanupExternalAbort();
      if (this.activeAbort === abort) {
        this.activeAbort = null;
        this.launcherState = "visible";
      }
      throw err;
    }

    const task = this.store.createTask(trimmed);
    const tTaskStart = performance.now();
    let historyTaskId: string | null = null;
    try {
      historyTaskId = this.historyDb.startTask({
        instruction: trimmed,
        mode: this.settings.mode,
        provider: fastMatch ? "instant:fast-path" : routedPrimarySpec
      });
    } catch {
      historyTaskId = null;
    }
    this.activeHistoryTaskId = historyTaskId;

    this.store.appendHistory({
      runId: this.sessionId,
      role: "user",
      text: trimmed,
      taskId: task.id
    });
    this.emitEvent("task.activate", { task, historyTaskId });
    this.emitEvent("input.text.append", { text: trimmed, source });
    this.emitEvent("computer.inspect.started", {
      taskId: task.id,
      historyTaskId,
      frontmostApp: snapshot.frontmostWindow?.app ?? null,
      privacyBlocked: Boolean(snapshot.privacyBlocked),
      zeroScreenshot: skipScreenshots
    });

    const results: CommandResult[] = [];
    let usedInstant = false;
    let usedMacro = false;
    let macroId: string | undefined;
    let cancelledByConfirm = false;
    const modelsUsed: string[] = [];
    let escalationsUsed = 0;
    let turnsUsed = 0;
    let actualInputTokens = 0;
    let actualOutputTokens = 0;
    let hasActualUsage = false;
    let browserData: Record<string, unknown> | undefined;

    try {
      if (fastMatch?.category === "browser" && fastMatch.browserAction) {
        usedInstant = true;
        const browserOutcome = await this.executeBrowserFastPath(
          fastMatch.browserAction,
          fastMatch.label,
          task.id,
          observationMs,
          abort.signal
        );
        results.push(browserOutcome.result);
        browserData = browserOutcome.data;
        if (browserOutcome.result.confirmCancelled) {
          cancelledByConfirm = true;
        }
        this.store.appendHistory({
          runId: this.sessionId,
          role: "assistant",
          text: browserOutcome.summaryText,
          commands: fastMatch.commands,
          taskId: task.id,
          model: "instant:browser-bridge",
          escalated: false
        });
      } else if (fastMatch) {
        usedInstant = true;
        this.setLabel(fastMatch.label);
        this.emitEvent("computer.commands", {
          batchId: ++this.commandBatchSeq,
          source: "instant",
          lines: fastMatch.commands
        });
        for (let i = 0; i < fastMatch.commands.length; i++) {
          if (abort.signal.aborted) break;
          const res = await this.executeRawLine(
            fastMatch.commands[i],
            i,
            observationMs,
            0.2,
            0,
            source === "mcp" ? "mcp" : "instant",
            abort.signal,
            { skipObserve: skipScreenshots, channelOverride: "instant" }
          );
          results.push(res);
          if (res.confirmCancelled) {
            cancelledByConfirm = true;
            break;
          }
        }
        this.store.appendHistory({
          runId: this.sessionId,
          role: "assistant",
          text: fastMatch.label,
          commands: fastMatch.commands,
          taskId: task.id,
          model: "instant:grammar",
          escalated: false
        });
      } else {
        // 2. Saved local macros / workflows (<1ms replay, full safety gate)
        // Supports exact prompt/trigger match, `/<slashAlias>` 0ms match, and `/宏名 参数1 参数2` parameterized invocation
        let matchedMacro = this.store.findMacroByPrompt(trimmed);
        const slashInvocation = trimmed.startsWith("/") ? parseSlashMacroInvocation(trimmed) : null;
        if (!matchedMacro && trimmed.startsWith("/")) {
          const enriched = listEnrichedMacros(this.store);
          const aliasCandidate = slashInvocation?.isSlash && slashInvocation.alias
            ? `/${slashInvocation.alias}`
            : trimmed;
          const slashMatches = matchSlashMacros(aliasCandidate, enriched);
          const needleAlias = normalizeSlashAlias(aliasCandidate);
          const needleNorm = normalizeMacroTrigger(aliasCandidate.slice(1));
          matchedMacro =
            slashMatches.find(
              (m) =>
                (needleAlias && normalizeSlashAlias(m.slashAlias) === needleAlias) ||
                (needleNorm && normalizeMacroTrigger(m.name) === needleNorm) ||
                (needleNorm && m.triggers.some((t) => normalizeMacroTrigger(t) === needleNorm))
            ) ?? (slashMatches.length === 1 && aliasCandidate.slice(1).trim().length >= 2 ? slashMatches[0] : null);
        }
        if (matchedMacro) {
          usedMacro = true;
          macroId = matchedMacro.id;
          let effectiveMacro = matchedMacro;
          const templateLines =
            matchedMacro.templateCommands && matchedMacro.templateCommands.length > 0
              ? matchedMacro.templateCommands
              : matchedMacro.commands.some((c) => /{{\s*[a-zA-Z_][a-zA-Z0-9_]*\s*}}/.test(c))
                ? matchedMacro.commands
                : null;

          if (templateLines) {
            const paramDefs: MacroParamDefinition[] =
              Array.isArray(matchedMacro.params) && matchedMacro.params.length > 0
                ? matchedMacro.params
                    .filter((p): p is Exclude<typeof p, string> => typeof p !== "string")
                    .map((p) => ({
                      name: String(p.name ?? p.key ?? "").trim(),
                      label: String(p.label ?? p.name ?? p.key ?? "").trim(),
                      defaultValue: String(p.defaultValue ?? p.default ?? ""),
                      kind: p.kind
                    }))
                    .filter((p) => p.name.length > 0)
                : extractInferredMacroParams(templateLines);
            const inv = slashInvocation ?? parseSlashMacroInvocation(`/${matchedMacro.name}`);
            const boundValues = bindSlashArgsToParams(inv, paramDefs);
            try {
              const renderedCommands = renderParameterizedMacro(
                templateLines,
                boundValues,
                paramDefs
              );
              effectiveMacro = { ...matchedMacro, commands: renderedCommands };
            } catch (err) {
              const reason = err instanceof Error ? err.message : String(err);
              this.setLabel(`Macro parameter error: ${reason}`);
              results.push({
                index: 0,
                raw: trimmed,
                ok: false,
                reason,
                durationMs: 0
              });
              effectiveMacro = { ...matchedMacro, commands: [] };
            }
          }

          if (effectiveMacro.commands.length > 0) {
            const macroResults = await this.executeMacroSequence(
              effectiveMacro,
              task.id,
              observationMs,
              source,
              abort.signal
            );
            results.push(...macroResults);
          }
        } else {
          // 3. Closed-loop multi-turn streaming planner with Adaptive Model Routing & Auto Escalation
          const primarySpec = routedPrimarySpec;
          const fallbackSpec = this.settings.fallbackProvider?.trim();
          const canEscalateViaRouter = Boolean(routerCfg.enabled && routerCfg.autoEscalateOnStall);
          const resolveEscalationTarget = (stallCount: number): string | null => {
            if (canEscalateViaRouter) {
              const esc = this.adaptiveRouter.selectEscalationModel({
                currentProvider: primarySpec,
                availableProviders: availProviders,
                fallbackProvider: fallbackSpec || undefined,
                stallCount
              });
              if (esc.changed && esc.selectedProvider && esc.selectedProvider !== primarySpec) {
                return esc.selectedProvider;
              }
            }
            if (this.settings.autoEscalate && fallbackSpec && fallbackSpec !== primarySpec) {
              return fallbackSpec;
            }
            return null;
          };
          const canUseFallback = Boolean(
            (this.settings.autoEscalate && fallbackSpec && fallbackSpec !== primarySpec) ||
              canEscalateViaRouter
          );
          if (routedReason && primarySpec !== this.settings.provider) {
            this.setLabel(
              this.isEnglish()
                ? `Routed to ${primarySpec}: ${routedReason}`
                : `智能路由已选择 ${primarySpec}：${routedReason}`
            );
          }
          const maxEscalations = 2;
          const maxTurns = Math.max(1, Math.min(20, this.settings.maxTurns ?? 8));
          this.steerController.startRun({ maxTurns, stepLabel: trimmed });

          let lineIdx = 0;
          let turnSnapshot = snapshot;
          let turnObsMs = observationMs;
          const axTracker = new AxTreeDiffTracker({
            screenWidth: snapshot.dimensions.width,
            screenHeight: snapshot.dimensions.height
          });
          let prevTurnElements: AxElement[] = [];
          let diffBoxPrompt = "";
          const conversationFrames: ConversationMessage[] = [];

          let escalateNextTurn = false;
          let pendingReasonEn = "";
          let pendingReasonZh = "";
          let consecutiveFailureTurns = 0;
          let consecutiveStagnantScreenTurns = 0;
          let lastActionSignature: string | null = null;
          let sameActionStreak = 0;
          let prevScreenHash = computeSnapshotFingerprint(snapshot);
          let lastTurnSignature = "";
          let consecutiveRepeatCount = 0;
          let repeatWarning = "";
          let forceCgEventNextTurn = false;
          let activeZoomCrop:
            | (CropRegion & { zoomFactor?: number; screenWidth?: number; screenHeight?: number })
            | undefined;
          const turnLogs: Array<{
            turn: number;
            commands: Array<{ raw: string; ok: boolean; reason?: string }>;
          }> = [];

          // On-demand sanitized clipboard injection for Turn 1 (protected by privacyShield & incognitoMode)
          let turn1ClipboardBlock = "";
          if (
            !this.settings.incognitoMode &&
            !snapshot.privacyBlocked &&
            (options?.includeClipboard === true ||
              (options?.includeClipboard !== false && shouldInjectClipboardForPrompt(trimmed)))
          ) {
            const clipCtx =
              options?.clipboardContext ??
              (await readClipboardContext({
                ...this.clipboardOptions,
                frontmostWindow: snapshot.frontmostWindow,
                privacyShield: this.settings.privacyShield,
                guardrails: this.getEffectiveAppGuardrails()
              }));
            if (clipCtx.available) {
              turn1ClipboardBlock = formatClipboardForPrompt(clipCtx);
            }
          }

          // On-demand Personal Desktop Memory injection (strictly skipped in incognito mode or privacyBlocked)
          let desktopMemoryPrompt: string | undefined;
          if (
            !this.settings.incognitoMode &&
            !snapshot.privacyBlocked &&
            !this.memoryStore.isIncognito()
          ) {
            const memRes = this.memoryStore.resolveMemoryContextForPrompt(
              trimmed,
              snapshot.frontmostWindow?.app,
              { language: this.settings.language }
            );
            if (!memRes.blockedByIncognito && memRes.promptText) {
              desktopMemoryPrompt = memRes.promptText;
            }
          }

          let mcpToolsPrompt: string | undefined;
          if (this.mcpManager) {
            try {
              const connected = await this.mcpManager.listConnectedTools({ useCache: true });
              if (connected.tools.length > 0) {
                mcpToolsPrompt = connected.tools
                  .slice(0, 25)
                  .map(
                    (t) =>
                      `- ${t.serverId} ${t.name}${
                        t.description ? ` — ${t.description.replace(/\s+/g, " ").slice(0, 100)}` : ""
                      }`
                  )
                  .join("\n");
              }
            } catch {
              // Non-fatal external MCP discovery failure
            }
          }

          for (let turn = 1; turn <= maxTurns; turn++) {
            if (abort.signal.aborted) break;
            this.steerController.setProgress({
              currentTurn: turn,
              maxTurns,
              stepLabel: this.currentLabel
            });
            this.emitEvent("task.step", {
              step: turn,
              maxSteps: maxTurns,
              stepLabel: this.currentLabel,
              paused: this.steerController.getState().paused
            });
            const shouldProceed = await this.steerController.waitIfPaused(abort.signal);
            if (!shouldProceed || abort.signal.aborted) break;
            turnsUsed = turn;

            const pendingSteer = this.steerController.consumePendingSteer();
            const steerBlock = pendingSteer
              ? formatSteerPromptContext(pendingSteer, this.steerController.getState().steerHistory)
              : "";

            const escalationTarget =
              escalateNextTurn && canUseFallback && escalationsUsed < maxEscalations
                ? resolveEscalationTarget(escalationsUsed + 1)
                : null;
            const useFallbackThisTurn = Boolean(escalationTarget);
            const activeSpec = escalationTarget ?? primarySpec;
            let isEscalatedTurn = useFallbackThisTurn;
            escalateNextTurn = false;

            if (useFallbackThisTurn) {
              escalationsUsed += 1;
              this.emitEscalationNotice(
                trimmed,
                task.id,
                turn,
                primarySpec,
                activeSpec,
                pendingReasonEn,
                pendingReasonZh,
                escalationsUsed
              );
            }

            const recentFeedback = turnLogs
              .slice(-3)
              .map(
                (log) =>
                  `Turn ${log.turn}:\n` +
                  log.commands
                    .map((c) => `  ${c.ok ? "✓" : "✗"} ${c.raw}${c.reason ? ` (${c.reason})` : ""}`)
                    .join("\n")
              )
              .join("\n");

            const frontmostDesc = turnSnapshot.frontmostWindow
              ? `${turnSnapshot.frontmostWindow.app}${turnSnapshot.frontmostWindow.bundleId ? ` (${turnSnapshot.frontmostWindow.bundleId})` : ""} — "${turnSnapshot.frontmostWindow.title}"`
              : "None";

            const turnPrompt =
              turn === 1
                ? [trimmed, turn1ClipboardBlock, steerBlock].filter(Boolean).join("\n\n")
                : [
                    `Continue task: "${trimmed}".`,
                    `Current frontmost window: ${frontmostDesc}.`,
                    steerBlock,
                    recentFeedback ? `Execution results from previous turns:\n${recentFeedback}` : "",
                    repeatWarning,
                    `Fresh desktop frame captured. Batch deterministic next actions on this screen into one turn (short sleeps 150-350ms, no sleep-only turns). End with ONE "continue" if another frame is needed, or "done [summary]" immediately if the goal is already achieved.`
                  ]
                    .filter(Boolean)
                    .join("\n\n");

            const turnEpoch =
              this.frameFence.currentEpoch > 0
                ? this.frameFence.currentEpoch
                : this.frameFence.recordSnapshot(turnSnapshot).epoch;
            const axDiff = axTracker.update(turnSnapshot.elements);
            const axDiffPrompt = formatAxDiffForPrompt(axDiff, this.settings.language);
            const activePlaybook = !turnSnapshot.privacyBlocked
              ? matchAppPlaybook(
                  turnSnapshot.frontmostWindow?.app,
                  turnSnapshot.frontmostWindow?.bundleId,
                  { persistPath: this.store.getPersistPath() }
                )
              : null;
            const playbookPrompt = activePlaybook
              ? formatPlaybookForPrompt(activePlaybook, this.settings.language)
              : undefined;
            const prunedConversationMessages =
              conversationFrames.length > 0
                ? pruneConversationFrames(conversationFrames, 0, {
                    language: this.settings.language
                  })
                : undefined;

            const useForceCgEvent = forceCgEventNextTurn;
            forceCgEventNextTurn = false;
            const turnZoomCrop = activeZoomCrop;
            const onUsage = (usage: PlanUsage) => {
              if (Number.isFinite(usage.inputTokens) && usage.inputTokens > 0) {
                actualInputTokens += Math.round(usage.inputTokens);
                hasActualUsage = true;
              }
              if (Number.isFinite(usage.outputTokens) && usage.outputTokens > 0) {
                actualOutputTokens += Math.round(usage.outputTokens);
                hasActualUsage = true;
              }
            };

            let outcome = await this.runPlannerTurn({
              providerSpec: activeSpec,
              escalated: isEscalatedTurn,
              turn,
              maxTurns,
              turnPrompt,
              turnSnapshot,
              turnObsMs,
              source,
              startLineIdx: lineIdx,
              signal: abort.signal,
              showThinkingLabel: !isEscalatedTurn,
              activeZoomCrop: turnZoomCrop,
              forceCgEvent: useForceCgEvent,
              expectedFrameEpoch: turnEpoch,
              playbookPrompt,
              desktopMemoryPrompt,
              mcpToolsPrompt,
              axDiffPrompt,
              diffBoxPrompt: diffBoxPrompt || undefined,
              conversationMessages: prunedConversationMessages,
              onUsage
            });
            lineIdx = outcome.nextLineIdx;
            results.push(...outcome.results);
            if (!modelsUsed.includes(outcome.providerSpec)) {
              modelsUsed.push(outcome.providerSpec);
            }

            // Condition 2: Primary model threw HTTP/timeout error or returned empty/unparseable DSL -> immediate fallback
            const primaryFailedHard =
              !outcome.cancelledByConfirm &&
              !isEscalatedTurn &&
              !abort.signal.aborted &&
              (Boolean(outcome.error) || outcome.validParsedCount === 0);

            if (primaryFailedHard) {
              const hardFallbackTarget =
                canUseFallback && escalationsUsed < maxEscalations
                  ? resolveEscalationTarget(escalationsUsed + 1)
                  : null;
              if (hardFallbackTarget) {
                const reasonEn = outcome.error
                  ? `model error: ${outcome.error.message}`
                  : outcome.streamedLines.length === 0
                    ? "empty model output"
                    : "no valid DSL output";
                const reasonZh = outcome.error
                  ? `模型请求异常: ${outcome.error.message}`
                  : outcome.streamedLines.length === 0
                    ? "主模型返回空输出"
                    : "主模型未输出有效指令";

                this.store.appendHistory({
                  runId: this.sessionId,
                  role: "assistant",
                  text: `Primary model stalled (${reasonEn})`,
                  commands: outcome.streamedLines,
                  taskId: task.id,
                  model: primarySpec,
                  escalated: false
                });

                escalationsUsed += 1;
                isEscalatedTurn = true;
                this.emitEscalationNotice(
                  trimmed,
                  task.id,
                  turn,
                  primarySpec,
                  hardFallbackTarget,
                  reasonEn,
                  reasonZh,
                  escalationsUsed
                );

                outcome = await this.runPlannerTurn({
                  providerSpec: hardFallbackTarget,
                  escalated: true,
                  turn,
                  maxTurns,
                  turnPrompt,
                  turnSnapshot,
                  turnObsMs,
                  source,
                  startLineIdx: lineIdx,
                  signal: abort.signal,
                  showThinkingLabel: false,
                  activeZoomCrop: turnZoomCrop,
                  forceCgEvent: useForceCgEvent,
                  expectedFrameEpoch: turnEpoch,
                  playbookPrompt,
                  desktopMemoryPrompt,
                  mcpToolsPrompt,
                  axDiffPrompt,
                  diffBoxPrompt: diffBoxPrompt || undefined,
                  conversationMessages: prunedConversationMessages,
                  onUsage
                });
                lineIdx = outcome.nextLineIdx;
                results.push(...outcome.results);
                if (!modelsUsed.includes(outcome.providerSpec)) {
                  modelsUsed.push(outcome.providerSpec);
                }
                if (outcome.error && !abort.signal.aborted) {
                  throw outcome.error;
                }
              } else if (outcome.error) {
                throw outcome.error;
              }
            } else if (outcome.error && !abort.signal.aborted) {
              throw outcome.error;
            }

            this.store.appendHistory({
              runId: this.sessionId,
              role: "assistant",
              text: this.currentLabel,
              commands: outcome.streamedLines,
              taskId: task.id,
              model: outcome.providerSpec,
              escalated: outcome.escalated
            });
            turnLogs.push({
              turn,
              commands: outcome.results.map((r) => ({
                raw: r.raw,
                ok: r.ok,
                reason: r.reason
              }))
            });
            conversationFrames.push(
              {
                role: "user",
                content: [
                  { type: "text", text: turnPrompt },
                  ...(turnSnapshot.frameDataUrl && !turnSnapshot.privacyBlocked
                    ? [{ type: "image_url", image_url: { url: turnSnapshot.frameDataUrl } }]
                    : [])
                ],
                meta: {
                  turn,
                  app: turnSnapshot.frontmostWindow?.app,
                  windowTitle: turnSnapshot.frontmostWindow?.title,
                  action: outcome.actionLines[0]
                }
              },
              {
                role: "assistant",
                content: outcome.streamedLines.join("\n") || this.currentLabel,
                meta: { turn, action: outcome.actionLines[0] }
              }
            );

            if (outcome.cancelledByConfirm) {
              cancelledByConfirm = true;
              break;
            }
            if (!outcome.requestedContinue || outcome.reachedDone || abort.signal.aborted) {
              break;
            }

            // Capture fresh visual frame + AX tree for next closed-loop turn
            const prevFrameDataUrl = turnSnapshot.frameDataUrl;
            const prevFrameHash = turnSnapshot.frameHash ?? null;
            const prevStructuralHash = computeStructuralSnapshotHash(turnSnapshot);
            const prevFrontmostKey = `${turnSnapshot.frontmostWindow?.bundleId ?? turnSnapshot.frontmostWindow?.app ?? ""}|${turnSnapshot.frontmostWindow?.title ?? ""}`;
            prevTurnElements = turnSnapshot.elements;
            const tNextObs = performance.now();
            turnSnapshot = await this.observe();
            turnObsMs = Math.round((performance.now() - tNextObs) * 10) / 10;
            const nextFrontmostKey = `${turnSnapshot.frontmostWindow?.bundleId ?? turnSnapshot.frontmostWindow?.app ?? ""}|${turnSnapshot.frontmostWindow?.title ?? ""}`;
            const diffBoxEval = computeChangeBoundingBox(
              prevTurnElements,
              turnSnapshot.elements,
              turnSnapshot.dimensions.width,
              turnSnapshot.dimensions.height,
              {
                lastActionPoint: this.lastCursor,
                language: this.settings.language
              }
            );
            diffBoxPrompt = diffBoxEval.diffBox ? diffBoxEval.promptHint : "";

            const stallEval = this.stallTracker.recordActionOutcome({
              prevDataUrl: prevFrameDataUrl,
              nextDataUrl: turnSnapshot.frameDataUrl,
              prevFrameHash,
              nextFrameHash: turnSnapshot.frameHash ?? null,
              prevStructuralHash,
              nextStructuralHash: computeStructuralSnapshotHash(turnSnapshot),
              action: outcome.actionLines[0],
              targetX: this.lastCursor.x,
              targetY: this.lastCursor.y
            });

            // Condition 1: Consecutive 2 turns of failure, repeated identical actions, or stagnant screen/window
            const nextScreenHash = computeSnapshotFingerprint(turnSnapshot);
            const screenUnchanged = nextScreenHash === prevScreenHash;
            prevScreenHash = nextScreenHash;

            const turnFailed = outcome.results.some((r) => !r.ok);
            const turnSig = outcome.results
              .map((r) => normalizeLoopCommand(r.raw))
              .filter((l) => l && !/^(?:sleep|continue|wait)\b/i.test(l))
              .join(" | ");
            const windowUnchanged = prevFrontmostKey === nextFrontmostKey;
            if (turnSig && turnSig === lastTurnSignature && (turnFailed || windowUnchanged)) {
              consecutiveRepeatCount += 1;
            } else {
              lastTurnSignature = turnSig;
              consecutiveRepeatCount = 0;
            }

            if (
              consecutiveRepeatCount >= 2 &&
              (outcome.escalated ||
                !canUseFallback ||
                escalationsUsed >= maxEscalations ||
                !resolveEscalationTarget(escalationsUsed + 1))
            ) {
              const firstErr = outcome.results.find((r) => !r.ok && r.reason)?.reason;
              this.setLabel(
                firstErr
                  ? this.isEnglish()
                    ? `Stopped retrying after failure: ${firstErr}`
                    : `操作未成功，已停止重复重试：${firstErr}`
                  : this.isEnglish()
                    ? "Stopped retrying after repeated turns with no screen change"
                    : "连续多轮未产生界面变化，已自动停止重试"
              );
              break;
            }

            let stallWarning = "";
            activeZoomCrop = undefined;
            if (stallEval.stalled) {
              if (stallEval.strategy === "zoom_crop_2x" && turnSnapshot.dimensions && !turnSnapshot.privacyBlocked) {
                const zoomRegion = computeZoomCropRegion(
                  this.lastCursor.x,
                  this.lastCursor.y,
                  turnSnapshot.dimensions.width,
                  turnSnapshot.dimensions.height,
                  2
                );
                turnSnapshot = await this.observe({ cropRegion: zoomRegion });
                activeZoomCrop = turnSnapshot.cropRegion ?? zoomRegion;
                stallWarning = `SELF-HEAL (2x Zoom Re-Focus around (${zoomRegion.targetX},${zoomRegion.targetY})): Previous click/action caused no screen change. Attached image is zoomed 2x on x=${zoomRegion.x}..${zoomRegion.x + zoomRegion.width}, y=${zoomRegion.y}..${zoomRegion.y + zoomRegion.height}. Inspect element #N or click directly inside the zoomed image.`;
              } else if (stallEval.strategy === "retry_cgevent") {
                forceCgEventNextTurn = true;
                stallWarning = `SELF-HEAL: Frame unchanged after previous action (${stallEval.similarity.toFixed(2)} similarity). Next turn will force direct CGEvent click/typing bypass; prefer direct coordinate click or keyboard shortcut.`;
              } else if (stallEval.strategy === "ask_user") {
                stallWarning = `SELF-HEAL: Multiple consecutive stalls detected. If blocked or uncertain, finish with 'done <explain blocker>' rather than looping.`;
              }
            }

            repeatWarning = [
              consecutiveRepeatCount === 1
                ? "WARNING: Your previous turn repeated the exact same commands without changing the screen or failed. Do NOT repeat the same command or click near those coordinates again — inspect ## Visible UI Elements and use click #N on a specific labeled button (or shortcut like press cmd+k for Search), or finish with 'done <reason>'."
                : "",
              stallWarning
            ]
              .filter(Boolean)
              .join("\n");

            if (outcome.escalated) {
              // Reset stall streaks after escalation so next turn cleanly switches back to primary
              consecutiveFailureTurns = 0;
              consecutiveStagnantScreenTurns = 0;
              sameActionStreak = 0;
              lastActionSignature = null;
            } else {
              consecutiveFailureTurns = turnFailed ? consecutiveFailureTurns + 1 : 0;
              consecutiveStagnantScreenTurns = screenUnchanged
                ? consecutiveStagnantScreenTurns + 1
                : 0;

              const actionSig = computeActionSignature(outcome.actionLines);
              if (lastActionSignature !== null && actionSig === lastActionSignature) {
                sameActionStreak += 1;
              } else {
                sameActionStreak = 1;
                lastActionSignature = actionSig;
              }

              if (canUseFallback && escalationsUsed < maxEscalations) {
                if (consecutiveFailureTurns >= 2) {
                  escalateNextTurn = true;
                  pendingReasonEn = "2 consecutive turns with command failures";
                  pendingReasonZh = "连续 2 轮命令执行失败";
                } else if (sameActionStreak >= 2) {
                  escalateNextTurn = true;
                  pendingReasonEn = "2 consecutive turns repeating identical actions";
                  pendingReasonZh = "连续 2 轮动作重复停滞";
                } else if (consecutiveStagnantScreenTurns >= 2) {
                  escalateNextTurn = true;
                  pendingReasonEn = "screen and frontmost window unchanged for 2 turns";
                  pendingReasonZh = "连续 2 轮画面与前台窗口无变化";
                }
              }
            }
          }
        }
      }

      const cleanCommands = sanitizeMacroCommandsFromResults(results);
      if (cleanCommands.length > 0) {
        this.store.setTaskCommands(task.id, cleanCommands);
      }
      const accelHits = { ...this.currentAccelHits };
      const durationMs = Math.round((performance.now() - tTaskStart) * 10) / 10;
      const inputTokens = hasActualUsage
        ? actualInputTokens
        : turnsUsed > 0
          ? turnsUsed * 1200 + Math.round(trimmed.length * 1.5)
          : 0;
      const outputTokens = hasActualUsage
        ? actualOutputTokens
        : turnsUsed > 0
          ? Math.max(40, results.length * 35)
          : 0;
      const estimatedCostUsd =
        inputTokens > 0 || outputTokens > 0
          ? Math.round((inputTokens * 0.0000015 + outputTokens * 0.000006) * 1_000_000) /
            1_000_000
          : 0;

      if (cancelledByConfirm) {
        const cancelMsg = this.isEnglish() ? "Cancelled during confirmation" : "确认已取消";
        this.store.updateTaskState(task.id, "aborted", cancelMsg);
        this.setLabel(cancelMsg);
        if (historyTaskId && this.activeHistoryTaskId === historyTaskId) {
          try {
            this.historyDb.finishTask({
              id: historyTaskId,
              status: "cancelled",
              durationMs,
              turns: turnsUsed,
              accelHits,
              summary: cancelMsg,
              dslCommands: cleanCommands,
              inputTokens,
              outputTokens,
              estimatedCostUsd
            });
          } catch {
            // Non-blocking history persistence
          }
          this.activeHistoryTaskId = null;
        }
        this.emitEvent("task.finish", {
          taskId: task.id,
          historyTaskId,
          cancelled: true,
          reason: "confirm_cancelled",
          commandCount: results.length,
          okCount: results.filter((r) => r.ok).length,
          modelsUsed,
          escalationsUsed,
          usedMacro,
          usedInstant,
          accelHits
        });
      } else if (!abort.signal.aborted) {
        this.store.updateTaskState(task.id, "completed");
        if (historyTaskId && this.activeHistoryTaskId === historyTaskId) {
          try {
            this.historyDb.finishTask({
              id: historyTaskId,
              status: "completed",
              durationMs,
              turns: turnsUsed,
              accelHits,
              summary: this.currentLabel,
              dslCommands: cleanCommands,
              inputTokens,
              outputTokens,
              estimatedCostUsd
            });
          } catch {
            // Non-blocking history persistence
          }
          this.activeHistoryTaskId = null;
        }
        this.emitEvent("task.finish", {
          taskId: task.id,
          historyTaskId,
          commandCount: results.length,
          okCount: results.filter((r) => r.ok).length,
          modelsUsed,
          escalationsUsed,
          usedMacro,
          usedInstant,
          accelHits
        });
      }
    } catch (err) {
      if (!abort.signal.aborted) {
        const msg = err instanceof Error ? err.message : String(err);
        this.store.updateTaskState(task.id, "aborted", msg);
        this.setLabel(`Error: ${msg}`);
        if (historyTaskId && this.activeHistoryTaskId === historyTaskId) {
          const inputTokens = hasActualUsage
            ? actualInputTokens
            : turnsUsed > 0
              ? turnsUsed * 1200 + Math.round(trimmed.length * 1.5)
              : 0;
          const outputTokens = hasActualUsage
            ? actualOutputTokens
            : turnsUsed > 0
              ? Math.max(40, results.length * 35)
              : 0;
          const estimatedCostUsd =
            inputTokens > 0 || outputTokens > 0
              ? Math.round((inputTokens * 0.0000015 + outputTokens * 0.000006) * 1_000_000) /
                1_000_000
              : 0;
          try {
            this.historyDb.finishTask({
              id: historyTaskId,
              status: "failed",
              durationMs: Math.round((performance.now() - tTaskStart) * 10) / 10,
              turns: turnsUsed,
              accelHits: { ...this.currentAccelHits },
              error: msg,
              dslCommands: sanitizeMacroCommandsFromResults(results),
              inputTokens,
              outputTokens,
              estimatedCostUsd
            });
          } catch {
            // Non-blocking history persistence
          }
          this.activeHistoryTaskId = null;
        }
      }
    } finally {
      cleanupExternalAbort();
      const isActiveOwner = this.activeAbort === abort;
      if (isActiveOwner) {
        this.steerController.finishRun();
        this.activeAbort = null;
        this.launcherState = "visible";
      }
      if (historyTaskId && this.activeHistoryTaskId === historyTaskId) {
        const inputTokens = hasActualUsage
          ? actualInputTokens
          : turnsUsed > 0
            ? turnsUsed * 1200 + Math.round(trimmed.length * 1.5)
            : 0;
        const outputTokens = hasActualUsage
          ? actualOutputTokens
          : turnsUsed > 0
            ? Math.max(40, results.length * 35)
            : 0;
        const estimatedCostUsd =
          inputTokens > 0 || outputTokens > 0
            ? Math.round((inputTokens * 0.0000015 + outputTokens * 0.000006) * 1_000_000) /
              1_000_000
            : 0;
        try {
          this.historyDb.finishTask({
            id: historyTaskId,
            status: abort.signal.aborted || cancelledByConfirm ? "cancelled" : "completed",
            durationMs: Math.round((performance.now() - tTaskStart) * 10) / 10,
            turns: turnsUsed,
            accelHits: { ...this.currentAccelHits },
            summary: this.currentLabel,
            dslCommands: sanitizeMacroCommandsFromResults(results),
            inputTokens,
            outputTokens,
            estimatedCostUsd
          });
        } catch {
          // Non-blocking history persistence
        }
        this.activeHistoryTaskId = null;
      }
      const accelHits = { ...this.currentAccelHits };
      this.emitEvent("computer.command.results", {
        taskId: task.id,
        historyTaskId,
        results,
        accelHits
      });
      this.emitEvent("telemetry.report", {
        summary: this.profiler.getSummary(),
        modelsUsed,
        escalationsUsed,
        accelHits
      });
      if (isActiveOwner) {
        const finalSnap = skipScreenshots ? (this.lastSnapshot ?? snapshot) : await this.observe();
        this.emitEvent("desktop.state", {
          snapshot: finalSnap,
          sandboxState: this.adapter.getCustomState?.() ?? null,
          tasks: this.store.listTasks(),
          notes: this.store.listNotes()
        });
        this.emitEvent("overlay.state", { ...this.getOverlayState() });
      }
    }

    return {
      taskId: task.id,
      historyTaskId: historyTaskId ?? undefined,
      results,
      usedInstant,
      usedMacro,
      macroId,
      modelsUsed,
      escalationsUsed,
      accelHits: { ...this.currentAccelHits },
      ...(browserData ? { browserData } : {})
    };
  }

  /**
   * Replays a saved local macro by ID through the full Safety Gate & Confirm Review flow
   * with zero LLM latency. Accepts optional pre-rendered commands for parameterized macros.
   */
  async runMacro(
    macroId: string,
    overrideCommands?: string[],
    options?: { signal?: AbortSignal }
  ): Promise<MacroRunResult> {
    const storedMacro = this.store.getMacro(macroId);
    if (!storedMacro) {
      throw new Error(`Macro not found: ${macroId}`);
    }
    const macro: OpenDiveMacro = overrideCommands
      ? { ...storedMacro, commands: overrideCommands }
      : storedMacro;

    if (options?.signal?.aborted) {
      return {
        macro,
        taskId: 0,
        results: [
          {
            index: 0,
            raw: `macro:${macro.id}`,
            ok: false,
            skipped: true,
            reason: "Operation cancelled",
            durationMs: 0
          }
        ],
        okCount: 0,
        totalDurationMs: 0
      };
    }

    if (this.activeAbort) {
      this.activeAbort.abort(new Error("Superseded by macro execution"));
      this.activeAbort = null;
    }

    const tStart = performance.now();
    const abort = new AbortController();
    const onExternalAbort = () => abort.abort(options?.signal?.reason);
    if (options?.signal) {
      options.signal.addEventListener("abort", onExternalAbort, { once: true });
    }
    this.activeAbort = abort;
    this.launcherState = "working";
    this.steerController.startRun({ maxTurns: 1, stepLabel: `[Macro] ${macro.name}` });
    this.currentAccelHits = createEmptyAccelHits();
    this.activeHistoryStepIdx = 0;
    this.activeTaskInstruction = macro.name;
    this.hasTypedInCurrentTask = false;
    this.lastTypedText = null;
    this.textClearedSinceLastType = true;
    this.lastRightClickAt = undefined;

    const tObsStart = performance.now();
    const snapshot = await this.observe({ signal: abort.signal }).catch(() => null);
    if (!snapshot || abort.signal.aborted) {
      if (options?.signal) {
        options.signal.removeEventListener("abort", onExternalAbort);
      }
      if (this.activeAbort === abort) {
        this.steerController.finishRun("aborted");
        this.activeAbort = null;
        this.launcherState = "visible";
      }
      return {
        macro,
        taskId: 0,
        results: [
          {
            index: 0,
            raw: `macro:${macro.id}`,
            ok: false,
            skipped: true,
            reason: "Operation cancelled",
            durationMs: Math.round((performance.now() - tStart) * 10) / 10
          }
        ],
        okCount: 0,
        totalDurationMs: Math.round((performance.now() - tStart) * 10) / 10
      };
    }
    const observationMs = Math.round((performance.now() - tObsStart) * 10) / 10;

    const task = this.store.createTask(`Macro: ${macro.name}`);
    let historyTaskId: string | null = null;
    try {
      historyTaskId = this.historyDb.startTask({
        instruction: `[Macro] ${macro.name}`,
        mode: this.settings.mode,
        provider: `macro:${macro.id}`
      });
    } catch {
      historyTaskId = null;
    }
    this.activeHistoryTaskId = historyTaskId;

    this.store.appendHistory({
      runId: this.sessionId,
      role: "user",
      text: `[Macro] ${macro.name}`,
      taskId: task.id
    });
    this.emitEvent("task.activate", { task, historyTaskId });
    this.emitEvent("computer.inspect.started", {
      taskId: task.id,
      historyTaskId,
      frontmostApp: snapshot.frontmostWindow?.app ?? null,
      privacyBlocked: Boolean(snapshot.privacyBlocked),
      macroId: macro.id
    });

    const results: CommandResult[] = [];
    try {
      const executed = await this.executeMacroSequence(
        macro,
        task.id,
        observationMs,
        "instant",
        abort.signal
      );
      results.push(...executed);
      const cleanCommands = sanitizeMacroCommandsFromResults(results);
      if (cleanCommands.length > 0) {
        this.store.setTaskCommands(task.id, cleanCommands);
      }
      if (!abort.signal.aborted) {
        this.store.updateTaskState(task.id, "completed");
        if (historyTaskId && this.activeHistoryTaskId === historyTaskId) {
          try {
            this.historyDb.finishTask({
              id: historyTaskId,
              status: "completed",
              durationMs: Math.round((performance.now() - tStart) * 10) / 10,
              turns: 0,
              accelHits: { ...this.currentAccelHits },
              summary: this.currentLabel,
              dslCommands: cleanCommands,
              inputTokens: 0,
              outputTokens: 0,
              estimatedCostUsd: 0
            });
          } catch {
            // Non-blocking history persistence
          }
          this.activeHistoryTaskId = null;
        }
        this.emitEvent("task.finish", {
          taskId: task.id,
          historyTaskId,
          commandCount: results.length,
          okCount: results.filter((r) => r.ok).length,
          usedMacro: true,
          macroId: macro.id,
          accelHits: { ...this.currentAccelHits }
        });
      }
    } catch (err) {
      if (!abort.signal.aborted) {
        const msg = err instanceof Error ? err.message : String(err);
        this.store.updateTaskState(task.id, "aborted", msg);
        this.setLabel(`Error: ${msg}`);
        if (historyTaskId && this.activeHistoryTaskId === historyTaskId) {
          try {
            this.historyDb.finishTask({
              id: historyTaskId,
              status: "failed",
              durationMs: Math.round((performance.now() - tStart) * 10) / 10,
              turns: 0,
              accelHits: { ...this.currentAccelHits },
              error: msg,
              dslCommands: sanitizeMacroCommandsFromResults(results),
              inputTokens: 0,
              outputTokens: 0,
              estimatedCostUsd: 0
            });
          } catch {
            // Non-blocking history persistence
          }
          this.activeHistoryTaskId = null;
        }
      }
    } finally {
      const isActiveOwner = this.activeAbort === abort;
      if (isActiveOwner) {
        this.steerController.finishRun();
        this.activeAbort = null;
        this.launcherState = "visible";
      }
      if (historyTaskId && this.activeHistoryTaskId === historyTaskId) {
        try {
          this.historyDb.finishTask({
            id: historyTaskId,
            status: abort.signal.aborted ? "cancelled" : "completed",
            durationMs: Math.round((performance.now() - tStart) * 10) / 10,
            turns: 0,
            accelHits: { ...this.currentAccelHits },
            summary: this.currentLabel,
            dslCommands: sanitizeMacroCommandsFromResults(results),
            inputTokens: 0,
            outputTokens: 0,
            estimatedCostUsd: 0
          });
        } catch {
          // Non-blocking history persistence
        }
        this.activeHistoryTaskId = null;
      }
      this.emitEvent("computer.command.results", {
        taskId: task.id,
        historyTaskId,
        results,
        accelHits: { ...this.currentAccelHits }
      });
      this.emitEvent("telemetry.report", {
        summary: this.profiler.getSummary(),
        usedMacro: true,
        macroId: macro.id,
        accelHits: { ...this.currentAccelHits }
      });
      if (isActiveOwner) {
        const finalSnap = await this.observe();
        this.emitEvent("desktop.state", {
          snapshot: finalSnap,
          sandboxState: this.adapter.getCustomState?.() ?? null,
          tasks: this.store.listTasks(),
          notes: this.store.listNotes()
        });
        this.emitEvent("overlay.state", { ...this.getOverlayState() });
      }
    }

    const updatedMacro = this.store.getMacro(macro.id) ?? macro;
    return {
      macro: updatedMacro,
      taskId: task.id,
      results,
      okCount: results.filter((r) => r.ok).length,
      totalDurationMs: Math.round((performance.now() - tStart) * 10) / 10
    };
  }

  /**
   * Replays a recorded SQLite history task by ID through the full Safety Gate.
   * Uses recorded DSL commands for 0-LLM replay when present, or re-submits instruction.
   */
  async replayHistoryTask(historyId: string): Promise<{
    ok: boolean;
    taskId: number;
    historyTaskId?: string;
    results: CommandResult[];
    okCount: number;
    accelHits: AccelHits;
  }> {
    const record = this.historyDb.getTask(historyId);
    if (!record) {
      throw new Error(`History task not found: ${historyId}`);
    }

    const rawDsl =
      record.task.dslCommands.length > 0
        ? record.task.dslCommands
        : record.steps.filter((s) => s.ok).map((s) => s.command);
    const commands = sanitizeMacroCommands(rawDsl);
    if (commands.length === 0) {
      const out = await this.submitPrompt(record.task.instruction, "text");
      return {
        ok: true,
        taskId: out.taskId,
        historyTaskId: out.historyTaskId,
        results: out.results,
        okCount: out.results.filter((r) => r.ok).length,
        accelHits: out.accelHits
      };
    }

    if (this.activeAbort) {
      this.activeAbort.abort(new Error("Superseded by history replay"));
      this.activeAbort = null;
    }

    const tStart = performance.now();
    const abort = new AbortController();
    this.activeAbort = abort;
    this.launcherState = "working";
    this.steerController.startRun({ maxTurns: 1, stepLabel: `Replaying: ${record.task.instruction}` });
    this.currentAccelHits = createEmptyAccelHits();
    this.activeHistoryStepIdx = 0;
    this.activeTaskInstruction = record.task.instruction;
    this.hasTypedInCurrentTask = false;
    this.lastTypedText = null;
    this.textClearedSinceLastType = true;
    this.lastRightClickAt = undefined;

    const task = this.store.createTask(`Replay: ${record.task.instruction}`);
    let historyTaskId: string | null = null;
    try {
      historyTaskId = this.historyDb.startTask({
        instruction: record.task.instruction,
        mode: this.settings.mode,
        provider: "history:replay"
      });
    } catch {
      historyTaskId = null;
    }
    this.activeHistoryTaskId = historyTaskId;

    this.setLabel(`Replaying: ${record.task.instruction}`);
    this.emitEvent("task.activate", { task, historyTaskId });
    this.emitEvent("computer.commands", {
      batchId: ++this.commandBatchSeq,
      source: "instant",
      lines: commands
    });

    const results: CommandResult[] = [];
    let cancelledByConfirm = false;
    try {
      for (let i = 0; i < commands.length; i++) {
        if (abort.signal.aborted) break;
        const shouldProceed = await this.steerController.waitIfPaused(abort.signal);
        if (!shouldProceed || abort.signal.aborted) break;
        const res = await this.executeRawLine(
          commands[i],
          i,
          0,
          0.2,
          0,
          "instant",
          abort.signal,
          { channelOverride: "macro" }
        );
        results.push(res);
        if (res.confirmCancelled) {
          cancelledByConfirm = true;
          break;
        }
      }
      const cleanCommands = sanitizeMacroCommandsFromResults(results);
      if (cleanCommands.length > 0) {
        this.store.setTaskCommands(task.id, cleanCommands);
      }
      if (cancelledByConfirm) {
        const cancelMsg = this.isEnglish() ? "Cancelled during confirmation" : "确认已取消";
        this.store.updateTaskState(task.id, "aborted", cancelMsg);
        this.setLabel(cancelMsg);
        if (historyTaskId && this.activeHistoryTaskId === historyTaskId) {
          this.historyDb.finishTask({
            id: historyTaskId,
            status: "cancelled",
            durationMs: Math.round((performance.now() - tStart) * 10) / 10,
            turns: 0,
            accelHits: { ...this.currentAccelHits },
            summary: cancelMsg,
            dslCommands: cleanCommands,
            inputTokens: 0,
            outputTokens: 0,
            estimatedCostUsd: 0
          });
          this.activeHistoryTaskId = null;
        }
        this.emitEvent("task.finish", {
          taskId: task.id,
          historyTaskId,
          cancelled: true,
          reason: "confirm_cancelled",
          commandCount: results.length,
          okCount: results.filter((r) => r.ok).length,
          usedReplay: true,
          accelHits: { ...this.currentAccelHits }
        });
      } else if (!abort.signal.aborted) {
        this.store.updateTaskState(task.id, "completed");
        if (historyTaskId && this.activeHistoryTaskId === historyTaskId) {
          this.historyDb.finishTask({
            id: historyTaskId,
            status: "completed",
            durationMs: Math.round((performance.now() - tStart) * 10) / 10,
            turns: 0,
            accelHits: { ...this.currentAccelHits },
            summary: this.currentLabel,
            dslCommands: cleanCommands,
            inputTokens: 0,
            outputTokens: 0,
            estimatedCostUsd: 0
          });
          this.activeHistoryTaskId = null;
        }
        this.emitEvent("task.finish", {
          taskId: task.id,
          historyTaskId,
          commandCount: results.length,
          okCount: results.filter((r) => r.ok).length,
          usedReplay: true,
          accelHits: { ...this.currentAccelHits }
        });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.store.updateTaskState(task.id, "aborted", msg);
      if (historyTaskId && this.activeHistoryTaskId === historyTaskId) {
        this.historyDb.finishTask({
          id: historyTaskId,
          status: "failed",
          durationMs: Math.round((performance.now() - tStart) * 10) / 10,
          turns: 0,
          accelHits: { ...this.currentAccelHits },
          error: msg,
          dslCommands: sanitizeMacroCommandsFromResults(results),
          inputTokens: 0,
          outputTokens: 0,
          estimatedCostUsd: 0
        });
        this.activeHistoryTaskId = null;
      }
    } finally {
      const isActiveOwner = this.activeAbort === abort;
      if (isActiveOwner) {
        this.steerController.finishRun();
        this.activeAbort = null;
        this.launcherState = "visible";
      }
      if (historyTaskId && this.activeHistoryTaskId === historyTaskId) {
        try {
          this.historyDb.finishTask({
            id: historyTaskId,
            status: abort.signal.aborted || cancelledByConfirm ? "cancelled" : "completed",
            durationMs: Math.round((performance.now() - tStart) * 10) / 10,
            turns: 0,
            accelHits: { ...this.currentAccelHits },
            summary: this.currentLabel,
            dslCommands: sanitizeMacroCommandsFromResults(results),
            inputTokens: 0,
            outputTokens: 0,
            estimatedCostUsd: 0
          });
        } catch {
          // Non-blocking history persistence
        }
        this.activeHistoryTaskId = null;
      }
      this.emitEvent("computer.command.results", {
        taskId: task.id,
        historyTaskId,
        results,
        accelHits: { ...this.currentAccelHits }
      });
      if (isActiveOwner) {
        this.emitEvent("overlay.state", { ...this.getOverlayState() });
      }
    }

    return {
      ok: !cancelledByConfirm && !abort.signal.aborted,
      taskId: task.id,
      historyTaskId: historyTaskId ?? undefined,
      results,
      okCount: results.filter((r) => r.ok).length,
      accelHits: { ...this.currentAccelHits }
    };
  }

  /**
   * Converts a completed (or recorded) task's sanitized DSL sequence into a persistent macro.
   */
  saveTaskAsMacro(
    taskId: number,
    options?: {
      name?: string;
      triggers?: string[];
      description?: string;
    }
  ): OpenDiveMacro {
    const task = this.store.getTask(taskId);
    if (!task) {
      throw new Error(`Task #${taskId} not found`);
    }
    const rawCommands = this.store.getTaskCommands(taskId);
    const payload = buildMacroPayloadFromTask(task, rawCommands, options);
    if (payload.commands.length === 0) {
      throw new Error(`Task #${taskId} has no replayable DSL commands`);
    }
    const macro = this.store.saveMacro(payload);
    this.emitEvent("macros.updated", { macros: listEnrichedMacros(this.store) });
    return macro;
  }

  private async executeMacroSequence(
    macro: OpenDiveMacro,
    taskId: number,
    observationMs: number,
    source: "text" | "voice" | "mcp" | "instant",
    signal: AbortSignal
  ): Promise<CommandResult[]> {
    const results: CommandResult[] = [];
    this.setLabel(`Running macro: ${macro.name}`);
    this.emitEvent("computer.commands", {
      batchId: ++this.commandBatchSeq,
      source: "instant",
      macroId: macro.id,
      macroName: macro.name,
      lines: macro.commands
    });
    const profilerSource = source === "mcp" ? "mcp" : "instant";
    for (let i = 0; i < macro.commands.length; i++) {
      if (signal.aborted) break;
      const shouldProceed = await this.steerController.waitIfPaused(signal);
      if (!shouldProceed || signal.aborted) break;
      const res = await this.executeRawLine(
        macro.commands[i],
        i,
        observationMs,
        0.2,
        0,
        profilerSource,
        signal,
        { channelOverride: "macro" }
      );
      results.push(res);
      if (res.confirmCancelled) break;
    }
    const updatedMacro = this.store.recordMacroRun(macro.id) ?? macro;
    this.store.appendHistory({
      runId: this.sessionId,
      role: "assistant",
      text: `Macro "${macro.name}" (${results.filter((r) => r.ok).length}/${results.length} ok)`,
      commands: macro.commands,
      taskId,
      model: `macro:${macro.id}`,
      escalated: false
    });
    this.emitEvent("macro.executed", {
      macroId: macro.id,
      name: macro.name,
      taskId,
      runCount: updatedMacro.runCount,
      lastRunAt: updatedMacro.lastRunAt,
      okCount: results.filter((r) => r.ok).length
    });
    this.emitEvent("macros.updated", { macros: listEnrichedMacros(this.store) });
    return results;
  }

  private emitEscalationNotice(
    prompt: string,
    taskId: number,
    turn: number,
    fromModel: string,
    toModel: string,
    reasonEn: string,
    reasonZh: string,
    escalationCount: number
  ): void {
    const isZh = /[\u4e00-\u9fa5]/.test(prompt);
    const label = isZh
      ? `检测到卡顿，临时升级强模型破局 (${toModel} · ${reasonZh})`
      : `Stall detected, escalating to ${toModel} (${reasonEn})`;
    this.setLabel(label);
    this.emitEvent("model.escalated", {
      taskId,
      turn,
      fromModel,
      toModel,
      reason: isZh ? reasonZh : reasonEn,
      escalationCount,
      label
    });
  }

  private async runPlannerTurn(params: {
    providerSpec: string;
    escalated: boolean;
    turn: number;
    maxTurns: number;
    turnPrompt: string;
    turnSnapshot: DesktopSnapshot;
    turnObsMs: number;
    source: "text" | "voice" | "mcp";
    startLineIdx: number;
    signal: AbortSignal;
    showThinkingLabel: boolean;
    activeZoomCrop?: CropRegion & { zoomFactor?: number; screenWidth?: number; screenHeight?: number };
    forceCgEvent?: boolean;
    expectedFrameEpoch?: number;
    playbookPrompt?: string;
    desktopMemoryPrompt?: string;
    mcpToolsPrompt?: string;
    axDiffPrompt?: string;
    diffBoxPrompt?: string;
    conversationMessages?: ConversationMessage[];
    onUsage?: (usage: PlanUsage) => void;
  }): Promise<{
    providerSpec: string;
    escalated: boolean;
    streamedLines: string[];
    actionLines: string[];
    results: CommandResult[];
    validParsedCount: number;
    requestedContinue: boolean;
    reachedDone: boolean;
    cancelledByConfirm: boolean;
    nextLineIdx: number;
    error?: Error;
  }> {
    const turnSettings: OpenDiveSettings = { ...this.settings, provider: params.providerSpec };
    const provider = this.providerResolver(params.providerSpec, turnSettings);
    if (params.showThinkingLabel) {
      this.setLabel(
        params.turn === 1
          ? this.isEnglish()
            ? `Thinking (${provider.name} · ${this.settings.modelSpeed})...`
            : `正在思考 (${provider.name} · ${this.settings.modelSpeed})...`
          : this.isEnglish()
            ? `Turn ${params.turn}/${params.maxTurns} (${provider.name})...`
            : `第 ${params.turn}/${params.maxTurns} 轮 (${provider.name})...`
      );
    }

    const splitter = new StreamingLineSplitter();
    const tInferStart = performance.now();
    let firstLineLatencyMs: number | null = null;
    let requestedContinue = false;
    let reachedDone = false;
    let cancelledByConfirm = false;
    let turnExplicitConfirmApproved = false;
    let validParsedCount = 0;
    let lineIdx = params.startLineIdx;
    const streamedLines: string[] = [];
    const actionLines: string[] = [];
    const results: CommandResult[] = [];

    let turnTerminal = false;
    let currentTurnEpoch = params.expectedFrameEpoch;
    let hasMutatedScreenInTurn = false;

    const runLine = async (rawLine: string, inferMs: number) => {
      const shouldProceed = await this.steerController.waitIfPaused(params.signal);
      if (!shouldProceed || params.signal.aborted) {
        turnTerminal = true;
        if (!turnAbort.signal.aborted) {
          turnAbort.abort(new Error("Paused or aborted"));
        }
        return;
      }
      streamedLines.push(rawLine);
      const parsedCheck = parseOpenDiveLine(rawLine);
      const parsedKind = parsedCheck.command?.kind;
      const isPassiveKind =
        parsedKind === "continue" ||
        parsedKind === "done" ||
        parsedKind === "label" ||
        parsedKind === "speak" ||
        parsedKind === "sleep" ||
        parsedKind === "wait" ||
        parsedKind === "move";
      if (!parsedCheck.ignored && !parsedCheck.error && parsedCheck.command) {
        validParsedCount += 1;
        if (parsedKind !== "continue" && parsedKind !== "done" && parsedKind !== "label" && parsedKind !== "speak") {
          actionLines.push(rawLine.trim().replace(/\s+/g, " "));
        }
      }
      if (/^continue(\s+.*)?$/i.test(rawLine.trim())) requestedContinue = true;
      if (/^done(\s+.*)?$/i.test(rawLine.trim())) reachedDone = true;

      this.emitEvent("computer.commands", {
        batchId: ++this.commandBatchSeq,
        source: "model",
        model: params.providerSpec,
        escalated: params.escalated,
        turn: params.turn,
        lines: [rawLine]
      });
      const canUseApprovedConfirm =
        this.headlessConfirmation !== "fail_closed" &&
        turnExplicitConfirmApproved &&
        parsedKind !== "confirm" &&
        !isPassiveKind;
      const res = await this.executeRawLine(
        rawLine,
        lineIdx++,
        params.turnObsMs,
        1.4,
        inferMs,
        params.source === "mcp" ? "mcp" : "model",
        params.signal,
        {
          ...(canUseApprovedConfirm ? { justApprovedExplicitConfirm: true } : {}),
          ...(params.activeZoomCrop ? { activeZoomCrop: params.activeZoomCrop } : {}),
          ...(params.forceCgEvent ? { forceCgEvent: true } : {}),
          ...(currentTurnEpoch !== undefined ? { expectedFrameEpoch: currentTurnEpoch } : {}),
          strictFenceHashCheck: !hasMutatedScreenInTurn
        }
      );
      results.push(res);
      if (
        res.reason?.startsWith("stale_context:") ||
        res.reason?.startsWith("unknown_epoch:") ||
        (!res.ok && res.reason?.startsWith("vision_fallback:"))
      ) {
        requestedContinue = true;
        turnTerminal = true;
        if (!turnAbort.signal.aborted) {
          turnAbort.abort(new Error(res.reason));
        }
        return;
      }
      if (res.ok && !res.skipped) {
        if (parsedKind && !isPassiveKind) {
          currentTurnEpoch = this.frameFence.currentEpoch || currentTurnEpoch;
          hasMutatedScreenInTurn = parsedKind !== "open_app" && parsedKind !== "open_url";
        }
      }
      if (res.confirmCancelled) {
        cancelledByConfirm = true;
        reachedDone = true;
        turnTerminal = true;
        turnAbort.abort(new Error("Confirmation cancelled"));
      } else if (
        this.headlessConfirmation !== "fail_closed" &&
        parsedKind === "confirm" &&
        res.ok
      ) {
        turnExplicitConfirmApproved = true;
      } else if (parsedKind && !isPassiveKind) {
        turnExplicitConfirmApproved = false;
      }
    };

    const processRawLines = async (rawLines: string[]): Promise<boolean> => {
      for (const rawLine of rawLines) {
        if (params.signal.aborted || cancelledByConfirm) return true;
        const normalizedLines = normalizeStreamedDslLine(rawLine);
        for (const line of normalizedLines) {
          if (params.signal.aborted || cancelledByConfirm) return true;
          const inferMs: number =
            firstLineLatencyMs === null
              ? Math.round((performance.now() - tInferStart) * 10) / 10
              : 0;
          if (firstLineLatencyMs === null) firstLineLatencyMs = inferMs;
          await runLine(line, inferMs);
          if (requestedContinue || reachedDone || cancelledByConfirm) {
            return true;
          }
        }
      }
      return false;
    };

    const turnAbort = new AbortController();
    const onParentAbort = () => turnAbort.abort(params.signal.reason);
    params.signal.addEventListener("abort", onParentAbort, { once: true });

    try {
      const recentTaskMemories =
        params.turn === 1 && this.settings.crossSessionMemory !== false
          ? this.historyDb.getRecentSuccessSummaries(3, this.activeHistoryTaskId ?? undefined)
          : undefined;

      for await (const chunk of provider.streamPlan({
        prompt: params.turnPrompt,
        snapshot: params.turnSnapshot,
        settings: turnSettings,
        history: this.store.getHistoryPage(0, 12).entries,
        recentTaskMemories,
        ...(params.desktopMemoryPrompt ? { desktopMemoryPrompt: params.desktopMemoryPrompt } : {}),
        ...(params.playbookPrompt ? { playbookPrompt: params.playbookPrompt } : {}),
        ...(params.mcpToolsPrompt ? { mcpToolsPrompt: params.mcpToolsPrompt } : {}),
        ...(params.axDiffPrompt ? { axDiffPrompt: params.axDiffPrompt } : {}),
        ...(params.diffBoxPrompt ? { diffBoxPrompt: params.diffBoxPrompt } : {}),
        ...(params.conversationMessages ? { conversationMessages: params.conversationMessages } : {}),
        onUsage: params.onUsage,
        signal: turnAbort.signal
      })) {
        if (params.signal.aborted || turnTerminal) break;
        const lines = splitter.push(chunk);
        if (await processRawLines(lines)) {
          turnTerminal = true;
          break;
        }
      }

      if (!params.signal.aborted && !turnTerminal && !cancelledByConfirm) {
        const rem = splitter.flush();
        if (rem.length > 0 && (await processRawLines(rem))) {
          turnTerminal = true;
        }
      }

      return {
        providerSpec: params.providerSpec,
        escalated: params.escalated,
        streamedLines,
        actionLines,
        results,
        validParsedCount,
        requestedContinue,
        reachedDone,
        cancelledByConfirm,
        nextLineIdx: lineIdx
      };
    } catch (err) {
      return {
        providerSpec: params.providerSpec,
        escalated: params.escalated,
        streamedLines,
        actionLines,
        results,
        validParsedCount,
        requestedContinue,
        reachedDone,
        cancelledByConfirm,
        nextLineIdx: lineIdx,
        error:
          cancelledByConfirm || (turnTerminal && !params.signal.aborted)
            ? undefined
            : err instanceof Error
              ? err
              : new Error(String(err))
      };
    } finally {
      params.signal.removeEventListener("abort", onParentAbort);
      if (!turnAbort.signal.aborted) {
        turnAbort.abort();
      }
    }
  }

  /**
   * Executes a raw batch of DSL lines directly (used by MCP server, CLI, or manual DSL console).
   */
  async executeDslBatch(
    lines: string[],
    source: "instant" | "model" | "mcp" = "mcp",
    options?: { signal?: AbortSignal }
  ): Promise<CommandResult[]> {
    if (options?.signal?.aborted) {
      return [];
    }
    const abort = new AbortController();
    const onExternalAbort = () => abort.abort(options?.signal?.reason);
    if (options?.signal) {
      options.signal.addEventListener("abort", onExternalAbort, { once: true });
    }
    this.activeAbort = abort;
    this.launcherState = "working";
    this.activeTaskInstruction = "";
    this.hasTypedInCurrentTask = false;
    this.lastTypedText = null;
    this.textClearedSinceLastType = true;
    this.lastRightClickAt = undefined;
    this.pendingRestoreFocusApp = null;
    this.lastInputFocusPoint = null;
    const results: CommandResult[] = [];
    this.emitEvent("overlay.state", { ...this.getOverlayState() });
    this.emitEvent("computer.commands", {
      batchId: ++this.commandBatchSeq,
      source,
      lines
    });
    try {
      let batchExplicitConfirmApproved = false;
      for (let i = 0; i < lines.length; i++) {
        if (abort.signal.aborted) break;
        const parsedCheck = parseOpenDiveLine(lines[i]);
        const parsedKind = parsedCheck.command?.kind;
        const isPassiveKind =
          parsedKind === "continue" ||
          parsedKind === "done" ||
          parsedKind === "label" ||
          parsedKind === "speak" ||
          parsedKind === "sleep" ||
          parsedKind === "wait" ||
          parsedKind === "move";
        const canUseApprovedConfirm =
          this.headlessConfirmation !== "fail_closed" &&
          batchExplicitConfirmApproved &&
          parsedKind !== "confirm" &&
          !isPassiveKind;
        const res = await this.executeRawLine(
          lines[i],
          i,
          1.0,
          0.5,
          0,
          source,
          abort.signal,
          canUseApprovedConfirm ? { justApprovedExplicitConfirm: true } : undefined
        );
        results.push(res);
        if (res.confirmCancelled) {
          this.setLabel(this.isEnglish() ? "Cancelled during confirmation" : "确认已取消");
          break;
        }
        if (
          this.headlessConfirmation !== "fail_closed" &&
          parsedKind === "confirm" &&
          res.ok
        ) {
          batchExplicitConfirmApproved = true;
        } else if (parsedKind && !isPassiveKind) {
          batchExplicitConfirmApproved = false;
        }
      }
    } finally {
      if (options?.signal) {
        options.signal.removeEventListener("abort", onExternalAbort);
      }
      if (this.activeAbort === abort) {
        this.activeAbort = null;
        this.launcherState = "visible";
      }
      this.emitEvent("computer.command.results", { results });
      this.emitEvent("overlay.state", { ...this.getOverlayState() });
      if (!abort.signal.aborted) {
        this.emitEvent("desktop.state", {
          snapshot: await this.observe(),
          sandboxState: this.adapter.getCustomState?.() ?? null
        });
      }
    }
    return results;
  }

  private recordHistoryStep(
    commandRaw: string,
    channel: HistoryStepChannel,
    latencyMs: number,
    ok: boolean,
    detail?: string,
    thumbnailDataUrl?: string | null
  ): void {
    if (!this.activeHistoryTaskId || this.settings.incognitoMode) return;
    try {
      this.historyDb.recordStep({
        taskId: this.activeHistoryTaskId,
        stepIndex: this.activeHistoryStepIdx++,
        command: commandRaw,
        channel,
        latencyMs,
        ok,
        detail: detail ?? null,
        thumbnailDataUrl: sanitizeThumbnailDataUrl(thumbnailDataUrl)
      });
    } catch {
      // Non-blocking history persistence
    }
  }

  private async resolveStepThumbnail(snap?: DesktopSnapshot | null): Promise<string | null> {
    if (!this.activeHistoryTaskId || this.settings.incognitoMode) return null;
    if (!snap || snap.privacyBlocked) return null;
    if (snap.thumbnailDataUrl) {
      const clean = sanitizeThumbnailDataUrl(snap.thumbnailDataUrl);
      if (clean) return clean;
    }
    if (!snap.frameDataUrl) return null;
    return await downsampleThumbnailDataUrl(snap.frameDataUrl);
  }

  private async executeBrowserFastPath(
    actionSpec: BrowserFastPathAction,
    label: string,
    taskId: number,
    observationMs: number,
    signal: AbortSignal
  ): Promise<{ result: CommandResult; summaryText: string; data?: Record<string, unknown> }> {
    const tStart = performance.now();
    const rawDesc = `browser.${actionSpec.action}${actionSpec.browser ? `:${actionSpec.browser}` : ""}`;
    this.setLabel(label);
    const guardrails = this.getEffectiveAppGuardrails();
    const frontmostWindow = this.lastSnapshot?.frontmostWindow ?? null;
    const guardEval = evaluateBrowserBridgeGuardrail({
      browser: actionSpec.browser,
      targetUrl: actionSpec.action === "open" ? actionSpec.url : undefined,
      targetTitle:
        actionSpec.action === "switch"
          ? String(actionSpec.queryOrIndex)
          : actionSpec.action === "close"
            ? actionSpec.query
            : undefined,
      frontmostWindow,
      privacyShield: this.settings.privacyShield,
      guardrails
    });

    const isMutating = actionSpec.action !== "list" && actionSpec.action !== "active";
    this.emitEvent("computer.safety.started", { command: rawDesc, mode: this.settings.mode });

    if (!guardEval.allowed) {
      const reason = guardEval.reason ?? "Blocked by Privacy Shield / App Guardrail";
      this.emitEvent("computer.safety.finished", { command: rawDesc, decision: "block", reason });
      this.setLabel(reason);
      const durationMs = Math.round((performance.now() - tStart) * 10) / 10;
      this.recordHistoryStep(rawDesc, "instant", durationMs, false, reason);
      return {
        result: { index: 0, raw: rawDesc, ok: false, skipped: true, reason, durationMs },
        summaryText: reason
      };
    }

    if (this.settings.mode === "guide" && isMutating) {
      const reason = "Guide mode is read-only — browser tab mutation blocked.";
      this.emitEvent("computer.safety.finished", { command: rawDesc, decision: "block", reason });
      this.setLabel(reason);
      const durationMs = Math.round((performance.now() - tStart) * 10) / 10;
      this.recordHistoryStep(rawDesc, "instant", durationMs, false, reason);
      return {
        result: { index: 0, raw: rawDesc, ok: false, skipped: true, reason, durationMs },
        summaryText: reason
      };
    }

    if (this.settings.mode === "dry-run" && isMutating) {
      const reason = "Dry-run mode: skipped browser mutation.";
      this.emitEvent("computer.safety.finished", { command: rawDesc, decision: "dry_run", reason });
      const durationMs = Math.round((performance.now() - tStart) * 10) / 10;
      return {
        result: { index: 0, raw: rawDesc, ok: true, skipped: true, reason, durationMs },
        summaryText: reason
      };
    }

    const policy = resolveApprovalPolicy(this.settings);
    const needsConfirm =
      policy !== "full_access" &&
      (guardEval.decision === "always_confirm" ||
        (policy === "always_ask" && isMutating) ||
        actionSpec.action === "close");

    if (needsConfirm) {
      const reason = guardEval.reason ?? `Confirm browser action: ${rawDesc}`;
      this.emitEvent("computer.safety.finished", { command: rawDesc, decision: "confirm", reason });
      const confirmOutcome = await this.awaitConfirmation(
        {
          id: `cfm_${crypto.randomBytes(4).toString("hex")}`,
          x: this.lastCursor.x,
          y: this.lastCursor.y,
          durationMs: 6000,
          timeoutMs: 6000,
          startedAt: Date.now(),
          reason,
          commandRaw: rawDesc
        },
        signal
      );
      if (!confirmOutcome.approved) {
        const cancelReason = confirmOutcome.code
          ? `${confirmOutcome.code}: ${confirmOutcome.reason ?? reason}`
          : "Action cancelled during confirmation review";
        const durationMs = Math.round((performance.now() - tStart) * 10) / 10;
        this.recordHistoryStep(rawDesc, "instant", durationMs, false, cancelReason);
        const cancelledRes: CommandResult & { code?: string } = {
          index: 0,
          raw: rawDesc,
          ok: false,
          skipped: true,
          confirmCancelled: true,
          ...(confirmOutcome.code ? { code: confirmOutcome.code } : {}),
          reason: cancelReason,
          durationMs
        };
        return {
          result: cancelledRes,
          summaryText: cancelReason
        };
      }
    } else {
      this.emitEvent("computer.safety.finished", { command: rawDesc, decision: "allow" });
    }

    const browserExec = await this.hybridExecutor.executeBrowserAction(actionSpec, {
      cdpOptions: this.cdpOptions,
      browserBridgeOptions: this.browserBridgeOptions,
      allowedBrowsers: guardEval.allowedBrowsers,
      blockedBrowsers: guardEval.blockedBrowsers,
      isTabAllowed: (t) =>
        evaluateBrowserBridgeGuardrail({
          browser: t.browser,
          targetTitle: t.title,
          targetUrl: t.url,
          privacyShield: this.settings.privacyShield,
          guardrails
        }),
      onFallbackOpenUrl: this.adapter.openUrl ? (u) => this.adapter.openUrl!(u) : undefined
    });
    const ok = browserExec.ok;
    const summaryText = browserExec.summaryText;
    const data = browserExec.data;
    const errorReason = browserExec.error;

    const durationMs = Math.round((performance.now() - tStart) * 10) / 10;
    if (ok) {
      this.currentAccelHits.instant += 1;
      const activeTask = this.store.getActiveTask();
      if (activeTask && activeTask.id === taskId) {
        this.store.incrementTaskCommands(activeTask.id);
      }
    }
    this.setLabel(summaryText);
    this.profiler.createSample({
      commandId: `cmd_browser_${Date.now().toString(36)}`,
      commandRaw: rawDesc,
      observationMs,
      transportMs: 0.2,
      inferenceMs: 0,
      dispatchMs: durationMs,
      appResponseMs: Math.max(1, Math.round(durationMs * 0.4 * 10) / 10),
      feedbackMs: 0,
      mode: this.settings.mode,
      source: "instant"
    });
    this.recordHistoryStep(rawDesc, "browser", durationMs, ok, ok ? summaryText : errorReason);
    return {
      result: {
        index: 0,
        raw: rawDesc,
        ok,
        ...(ok ? {} : { reason: errorReason }),
        durationMs
      },
      summaryText,
      data
    };
  }

  private mapCommandZoomCropCoords(
    cmd: OpenDiveCommand,
    region: CropRegion & { zoomFactor?: number; screenWidth?: number; screenHeight?: number }
  ): OpenDiveCommand {
    if (!region.zoomFactor || region.zoomFactor <= 1) return cmd;
    switch (cmd.kind) {
      case "move": {
        if (cmd.relativeX || cmd.relativeY) return cmd;
        if (cmd.somId !== undefined) return cmd;
        const mapped = mapZoomCropPointToLogical(cmd.x, cmd.y, region);
        return { ...cmd, x: mapped.x, y: mapped.y };
      }
      case "click": {
        if (cmd.somId !== undefined || cmd.x === undefined || cmd.y === undefined) return cmd;
        const mapped = mapZoomCropPointToLogical(cmd.x, cmd.y, region);
        return { ...cmd, x: mapped.x, y: mapped.y };
      }
      case "down":
      case "up": {
        if (cmd.x === undefined || cmd.y === undefined) return cmd;
        const mapped = mapZoomCropPointToLogical(cmd.x, cmd.y, region);
        return { ...cmd, x: mapped.x, y: mapped.y };
      }
      case "drag": {
        const from =
          cmd.fromSomId === undefined ? mapZoomCropPointToLogical(cmd.from.x, cmd.from.y, region) : cmd.from;
        const to =
          cmd.toSomId === undefined ? mapZoomCropPointToLogical(cmd.to.x, cmd.to.y, region) : cmd.to;
        return { ...cmd, from, to };
      }
      case "text": {
        if (cmd.somId !== undefined || cmd.x === undefined || cmd.y === undefined) return cmd;
        const mapped = mapZoomCropPointToLogical(cmd.x, cmd.y, region);
        return { ...cmd, x: mapped.x, y: mapped.y };
      }
      case "confirm": {
        const mapped = mapZoomCropPointToLogical(cmd.x, cmd.y, region);
        return { ...cmd, x: mapped.x, y: mapped.y };
      }
      case "selection": {
        if (cmd.x === undefined || cmd.y === undefined) return cmd;
        const mapped = mapZoomCropPointToLogical(cmd.x, cmd.y, region);
        return { ...cmd, x: mapped.x, y: mapped.y };
      }
      default:
        return cmd;
    }
  }

  private buildSemanticDeciderCallback(
    snapshot: DesktopSnapshot,
    signal: AbortSignal
  ): SemanticDeciderCallback | undefined {
    try {
      const provider = this.providerResolver(this.settings.provider, this.settings);
      if (provider instanceof DemoOpenDiveProvider) {
        return undefined;
      }
      return async (deciderPrompt) => {
        let out = "";
        const textOnlySnapshot: DesktopSnapshot = {
          ...snapshot,
          frameDataUrl: undefined,
          thumbnailDataUrl: undefined
        };
        for await (const chunk of provider.streamPlan({
          prompt: deciderPrompt,
          systemPromptOverride:
            'You are a UI target disambiguation decider. Select the single best matching candidate and reply ONLY with JSON: {"candidateIndex": <1-based integer>, "reason": "<short reason>"} or {"candidateIndex": null}.',
          maxTokens: 120,
          snapshot: textOnlySnapshot,
          settings: { ...this.settings, mode: "dry-run" },
          history: [],
          signal
        })) {
          out += chunk;
          if (out.length > 1024) break;
        }
        const trimmed = out.trim();
        const jsonMatch = trimmed.match(/\{[\s\S]*\}/);
        if (jsonMatch) {
          try {
            return JSON.parse(jsonMatch[0]);
          } catch {
            // Fall through to raw string
          }
        }
        return trimmed;
      };
    } catch {
      return undefined;
    }
  }

  private async executeRawLine(
    rawLine: string,
    index: number,
    observationMs: number,
    transportMs: number,
    inferenceMs: number,
    source: "instant" | "model" | "mcp",
    signal: AbortSignal,
    execOptions?: {
      skipObserve?: boolean;
      channelOverride?: HistoryStepChannel;
      justApprovedExplicitConfirm?: boolean;
      activeZoomCrop?: CropRegion & { zoomFactor?: number; screenWidth?: number; screenHeight?: number };
      forceCgEvent?: boolean;
      expectedFrameEpoch?: number;
      strictFenceHashCheck?: boolean;
      focusByClick?: boolean;
    }
  ): Promise<CommandResult> {
    const tStart = performance.now();
    if (signal.aborted) {
      return {
        index,
        raw: rawLine,
        ok: false,
        skipped: true,
        reason: "aborted",
        durationMs: 0
      };
    }
    const skipObserve = Boolean(execOptions?.skipObserve);
    const snapshot = skipObserve ? this.getCachedOrSyntheticSnapshot() : await this.observe();
    if (signal.aborted) {
      return {
        index,
        raw: rawLine,
        ok: false,
        skipped: true,
        reason: "aborted",
        durationMs: Math.round((performance.now() - tStart) * 10) / 10
      };
    }
    const parsed = parseOpenDiveLine(rawLine, this.holdState, snapshot.dimensions);

    if (parsed.ignored) {
      return { index, raw: rawLine, ok: true, skipped: true, durationMs: 0 };
    }
    if (parsed.error || !parsed.command) {
      const durationMs = Math.round((performance.now() - tStart) * 10) / 10;
      const reason = parsed.error ?? "Invalid OpenDive command.";
      const thumb = await this.resolveStepThumbnail(snapshot);
      this.recordHistoryStep(rawLine, execOptions?.channelOverride ?? "vision", durationMs, false, reason, thumb);
      return {
        index,
        raw: rawLine,
        ok: false,
        reason,
        durationMs
      };
    }

    const somResolved = resolveSomCommand(parsed.command, snapshot);
    if (somResolved.error || !somResolved.command) {
      const durationMs = Math.round((performance.now() - tStart) * 10) / 10;
      const reason = somResolved.error ?? "Failed to resolve SoM element reference.";
      const thumb = await this.resolveStepThumbnail(snapshot);
      this.recordHistoryStep(rawLine, execOptions?.channelOverride ?? "vision", durationMs, false, reason, thumb);
      return {
        index,
        raw: rawLine,
        ok: false,
        reason,
        durationMs
      };
    }

    const activeZoom =
      execOptions?.activeZoomCrop && execOptions.activeZoomCrop.zoomFactor && execOptions.activeZoomCrop.zoomFactor > 1
        ? execOptions.activeZoomCrop
        : snapshot.cropRegion && snapshot.cropRegion.zoomFactor && snapshot.cropRegion.zoomFactor > 1
          ? snapshot.cropRegion
          : undefined;
    let cmd = activeZoom
      ? this.mapCommandZoomCropCoords(somResolved.command, activeZoom)
      : somResolved.command;
    let resolvedElement = somResolved.resolvedElements?.[0];
    let semanticFocusByClick = Boolean(execOptions?.focusByClick);

    // Three-Tier Semantic Target Resolver (`click_target` / `type_target`: L1 AX Fuzzy -> L2 Text Decider -> L3 Vision Fallback)
    if (cmd.kind === "click_target" || cmd.kind === "type_target") {
      const roleHint: SemanticRoleHint | undefined =
        cmd.kind === "type_target" ? "input" : undefined;
      const decideWithLlm = this.buildSemanticDeciderCallback(snapshot, signal);
      const resolved = await resolveSemanticTarget({
        query: cmd.target,
        elements: snapshot.elements,
        roleHint,
        screenWidth: snapshot.dimensions.width,
        screenHeight: snapshot.dimensions.height,
        windowBounds: snapshot.frontmostWindow ?? undefined,
        decideWithLlm
      });
      if (resolved.tier === "vision_fallback") {
        const durationMs = Math.round((performance.now() - tStart) * 10) / 10;
        const reason = `vision_fallback: ${resolved.reason} (hints: ${resolved.hints.join(",")})`;
        const thumb = await this.resolveStepThumbnail(snapshot);
        this.recordHistoryStep(
          cmd.raw,
          execOptions?.channelOverride ?? "vision",
          durationMs,
          false,
          reason,
          thumb
        );
        return {
          index,
          raw: rawLine,
          ok: false,
          reason,
          durationMs
        };
      }
      resolvedElement = resolved.element;
      if (cmd.kind === "click_target") {
        cmd = {
          kind: "click",
          raw: cmd.raw,
          button: "left",
          count: 1,
          x: resolved.x,
          y: resolved.y,
          somId: resolved.element.somId
        };
      } else {
        cmd = {
          kind: "text",
          raw: cmd.raw,
          content: cmd.text,
          x: resolved.x,
          y: resolved.y,
          somId: resolved.element.somId
        };
        semanticFocusByClick = true;
      }
    }

    // DisplayFrameFence pre-action guard against stale window/frame context
    if (
      execOptions?.expectedFrameEpoch !== undefined &&
      !skipObserve &&
      (cmd.kind === "click" ||
        cmd.kind === "down" ||
        cmd.kind === "drag" ||
        cmd.kind === "text" ||
        cmd.kind === "press" ||
        cmd.kind === "scroll")
    ) {
      const fenceKind: FencedActionKind =
        cmd.kind === "click"
          ? cmd.somId !== undefined
            ? "element_click"
            : "coordinate_click"
          : cmd.kind === "drag"
            ? "drag"
            : cmd.kind === "text"
              ? "text_input"
              : cmd.kind === "press"
                ? "key_press"
                : cmd.kind === "scroll"
                  ? "scroll"
                  : "other";
      const fenceCheck = this.frameFence.validateBeforeAction(
        execOptions.expectedFrameEpoch,
        {
          appName: snapshot.frontmostWindow?.app ?? "",
          windowTitle: snapshot.frontmostWindow?.title ?? "",
          bundleId: snapshot.frontmostWindow?.bundleId,
          windowId: snapshot.frontmostWindow?.id,
          frameHash: snapshot.frameHash,
          displayId: snapshot.displayId,
          timestamp: snapshot.timestamp
        },
        {
          actionKind: fenceKind,
          ...(execOptions.strictFenceHashCheck !== undefined
            ? { strictHashCheck: execOptions.strictFenceHashCheck }
            : {}),
          hashSimilarity: compareFrameHashes
        }
      );
      if (!fenceCheck.ok) {
        const reason = `${fenceCheck.code ?? "stale_context"}: ${fenceCheck.reason}`;
        const durationMs = Math.round((performance.now() - tStart) * 10) / 10;
        this.setLabel(
          this.isEnglish()
            ? "Context changed — re-observing screen"
            : "前台画面已变化，已熔断过期操作并重新观察"
        );
        const thumb = await this.resolveStepThumbnail(snapshot);
        this.recordHistoryStep(
          cmd.raw,
          execOptions?.channelOverride ?? "vision",
          durationMs,
          false,
          reason,
          thumb
        );
        return {
          index,
          raw: rawLine,
          ok: false,
          skipped: true,
          reason,
          durationMs
        };
      }
    }

    // Safety evaluation (ALWAYS enforced before any hybrid/AX/vision dispatch)
    this.emitEvent("computer.safety.started", { command: cmd.raw, mode: this.settings.mode });
    const effectiveGuardrails = this.getEffectiveAppGuardrails();
    const targetAppCandidates =
      cmd.kind === "open_app" ? resolveMacOSAppCandidates(cmd.app) : undefined;
    let verdict = evaluateCommandSafety(cmd, this.settings.mode, this.settings, snapshot, {
      taskInstruction: this.activeTaskInstruction,
      hasTypedInTask: this.hasTypedInCurrentTask,
      lastRightClickAt: this.lastRightClickAt,
      lastCursor: this.lastCursor,
      resolvedElement,
      justApprovedExplicitConfirm:
        this.headlessConfirmation === "fail_closed" ? false : execOptions?.justApprovedExplicitConfirm,
      guardrails: effectiveGuardrails,
      mcpSecurityProfile: this.mcpSecurityProfile,
      targetAppCandidates
    });

    const guardrail = evaluateAppGuardrailDetail(
      {
        appName: snapshot.frontmostWindow?.app,
        bundleId: snapshot.frontmostWindow?.bundleId,
        windowTitle: snapshot.frontmostWindow?.title
      },
      effectiveGuardrails
    );
    const exemptFromGuardrail =
      cmd.kind === "release" ||
      cmd.kind === "erase" ||
      cmd.kind === "label" ||
      cmd.kind === "speak";
    if (!exemptFromGuardrail && guardrail.decision === "block") {
      verdict = {
        decision: "block",
        code: "PRIVACY_BLOCKED",
        reason: guardrail.reason ?? "Blocked by app guardrail"
      };
    } else if (
      guardrail.decision === "always_confirm" &&
      verdict.decision === "allow" &&
      (cmd.kind === "click" ||
        cmd.kind === "down" ||
        cmd.kind === "drag" ||
        cmd.kind === "text" ||
        cmd.kind === "press" ||
        cmd.kind === "keydown" ||
        cmd.kind === "selection" ||
        cmd.kind === "open_app" ||
        cmd.kind === "open_url")
    ) {
      verdict = {
        decision: "confirm",
        code: "CONFIRMATION_REQUIRED",
        reason: guardrail.reason ?? "App guardrail requires confirmation",
        confirmMs: 6000,
        target:
          cmd.kind === "click" && cmd.x !== undefined && cmd.y !== undefined
            ? { x: Math.round(cmd.x), y: Math.round(cmd.y) }
            : snapshot.cursor
      };
    }

    this.emitEvent("computer.safety.finished", {
      command: cmd.raw,
      decision: verdict.decision,
      reason: verdict.reason
    });

    if (verdict.decision === "block") {
      this.setLabel(verdict.reason ?? "Action blocked by safety gate");
      const durationMs = Math.round((performance.now() - tStart) * 10) / 10;
      const thumb = await this.resolveStepThumbnail(snapshot);
      this.recordHistoryStep(cmd.raw, execOptions?.channelOverride ?? "vision", durationMs, false, verdict.reason, thumb);
      const blockedRes: CommandResult & { code?: string } = {
        index,
        raw: rawLine,
        ok: false,
        skipped: true,
        ...(verdict.code ? { code: verdict.code } : {}),
        reason: verdict.reason,
        durationMs
      };
      return blockedRes;
    }

    if (verdict.decision === "dry_run") {
      // Visually animate cursor / highlight without sending OS input
      if (cmd.kind === "move" || (cmd.kind === "click" && cmd.x !== undefined && cmd.y !== undefined)) {
        const tx = cmd.kind === "move" ? (cmd.relativeX ? snapshot.cursor.x + cmd.x : cmd.x) : cmd.x!;
        const ty = cmd.kind === "move" ? (cmd.relativeY ? snapshot.cursor.y + cmd.y : cmd.y) : cmd.y!;
        this.annotations.push({
          id: `dry_${Date.now().toString(36)}_${index}`,
          x: tx,
          y: ty,
          text: `[Dry-run] ${cmd.raw}`,
          color: "#a855f7",
          size: 13,
          createdAt: Date.now(),
          canvasId: "desktop"
        });
        this.emitEvent("overlay.state", { ...this.getOverlayState() });
      }
      return {
        index,
        raw: rawLine,
        ok: true,
        skipped: true,
        reason: verdict.reason,
        durationMs: Math.round((performance.now() - tStart) * 10) / 10
      };
    }

    if (verdict.decision === "confirm") {
      const target = verdict.target ?? snapshot.cursor;
      const ms = verdict.confirmMs ?? 5000;
      const preConfirmApp = snapshot.frontmostWindow?.app ?? snapshot.frontmostWindow?.bundleId ?? null;
      const confirmOutcome = await this.awaitConfirmation({
        id: `cfm_${crypto.randomBytes(4).toString("hex")}`,
        x: target.x,
        y: target.y,
        durationMs: ms,
        timeoutMs: ms,
        startedAt: Date.now(),
        reason: verdict.reason ?? "Confirm sensitive action",
        commandRaw: cmd.raw
      }, signal);

      if (!confirmOutcome.approved) {
        this.pendingRestoreFocusApp = null;
        this.holdState.heldKeys.clear();
        this.holdState.heldMouseButtons.clear();
        await this.adapter.releaseAll().catch(() => {});
        const durationMs = Math.round((performance.now() - tStart) * 10) / 10;
        const reason = confirmOutcome.code
          ? `${confirmOutcome.code}: ${confirmOutcome.reason ?? verdict.reason ?? "Confirmation required"}`
          : "Action cancelled during confirmation review";
        const thumb = await this.resolveStepThumbnail(snapshot);
        this.recordHistoryStep(cmd.raw, execOptions?.channelOverride ?? "vision", durationMs, false, reason, thumb);
        const cancelledRes: CommandResult & { code?: string } = {
          index,
          raw: rawLine,
          ok: false,
          skipped: true,
          confirmCancelled: true,
          ...(confirmOutcome.code ? { code: confirmOutcome.code } : {}),
          reason,
          durationMs
        };
        return cancelledRes;
      }
      if (preConfirmApp && !/opendive/i.test(preConfirmApp)) {
        this.pendingRestoreFocusApp = preConfirmApp;
      }
      // If the command itself was `confirm MILLISECONDS X,Y`, confirmation is now complete
      if (cmd.kind === "confirm") {
        const durationMs = Math.round((performance.now() - tStart) * 10) / 10;
        const thumb = await this.resolveStepThumbnail(snapshot);
        this.recordHistoryStep(cmd.raw, execOptions?.channelOverride ?? "vision", durationMs, true, "approved", thumb);
        return {
          index,
          raw: rawLine,
          ok: true,
          durationMs
        };
      }
      await this.sleepInterruptible(35, signal);
    }

    // Ensure target application still holds foreground focus before dispatching after a confirm prompt
    if (
      this.pendingRestoreFocusApp &&
      (cmd.kind === "press" || cmd.kind === "text" || cmd.kind === "click")
    ) {
      const targetApp = this.pendingRestoreFocusApp;
      this.pendingRestoreFocusApp = null;
      const currentApp = snapshot.frontmostWindow?.app ?? "";
      const currentBundle = snapshot.frontmostWindow?.bundleId ?? "";
      if (
        !currentApp ||
        /opendive/i.test(currentApp) ||
        /opendive/i.test(currentBundle) ||
        (currentApp.toLowerCase() !== targetApp.toLowerCase() &&
          currentBundle.toLowerCase() !== targetApp.toLowerCase())
      ) {
        await this.adapter.openApp(targetApp).catch(() => {});
        await this.sleepInterruptible(45, signal);
      }
      // In Electron/browser messaging apps, pressing Enter after a confirmation panel click
      // can miss if WebView DOM focus blurred while the confirmation ring was shown.
      if (
        cmd.kind === "press" &&
        /^(?:cmd\+|command\+|ctrl\+)?(?:enter|return)$/i.test(cmd.chord) &&
        this.hasTypedInCurrentTask &&
        this.lastInputFocusPoint &&
        isElectronOrBrowserWindow(snapshot.frontmostWindow)
      ) {
        await this.adapter.click(this.lastInputFocusPoint.x, this.lastInputFocusPoint.y, "left", 1).catch(() => {});
        await this.sleepInterruptible(30, signal);
      }
    }

    // Anti-duplicate text guardrail: if the model re-emits the exact same `text` literal
    // in the same task without having cleared/selected-all/submitted in between, select-all
    // before pasting/typing so the phrase is never appended twice.
    if (
      cmd.kind === "text" &&
      !this.textClearedSinceLastType &&
      this.lastTypedText !== null &&
      cmd.content === this.lastTypedText
    ) {
      await this.adapter.pressKey("cmd+a").catch(() => {});
      await this.sleepInterruptible(30, signal);
    }

    // Dispatch execution (catch OS/adapter errors cleanly so the planner receives real failure feedback)
    const isSendChordPre =
      (cmd.kind === "press" || cmd.kind === "keydown") &&
      /^(?:(?:cmd|command|ctrl)\+)?(?:enter|return)$/.test(
        (cmd.kind === "press" ? cmd.chord : cmd.key).trim().toLowerCase()
      );
    const shouldVerifyPostAction =
      !skipObserve &&
      (cmd.kind === "text" ||
        (isSendChordPre && isMessagingOrMailApp(snapshot.frontmostWindow)));
    const blockedAppsForFocus = this.getEffectiveAppGuardrails().blockedApps;
    const focusedStateOpts = blockedAppsForFocus.length > 0 ? { blockedApps: blockedAppsForFocus } : undefined;
    const preFocusedState: PostActionSnapshot | null =
      shouldVerifyPostAction && this.adapter.getFocusedState
        ? await this.adapter.getFocusedState(focusedStateOpts).catch(() => null)
        : null;

    const tDispatchStart = performance.now();
    let dispatchMeta: {
      channel: HistoryStepChannel;
      method: string;
      countForAccel: boolean;
      outputNote?: string;
    };
    let pendingEnterClearCheck = false;
    const forceCgEvent =
      Boolean(execOptions?.forceCgEvent) ||
      Boolean(activeZoom && resolvedElement === undefined);
    if (signal.aborted) {
      const durationMs = Math.round((performance.now() - tStart) * 10) / 10;
      this.recordHistoryStep(
        cmd.raw,
        execOptions?.channelOverride ?? "vision",
        durationMs,
        false,
        "aborted",
        undefined
      );
      return {
        index,
        raw: rawLine,
        ok: false,
        skipped: true,
        reason: "aborted",
        durationMs
      };
    }
    try {
      dispatchMeta = await this.dispatchCommand(
        cmd,
        snapshot,
        signal,
        resolvedElement,
        forceCgEvent,
        semanticFocusByClick
      );
      if (dispatchMeta.method === "aborted") {
        const durationMs = Math.round((performance.now() - tStart) * 10) / 10;
        this.recordHistoryStep(
          cmd.raw,
          execOptions?.channelOverride ?? "vision",
          durationMs,
          false,
          "aborted",
          undefined
        );
        return {
          index,
          raw: rawLine,
          ok: false,
          skipped: true,
          reason: "aborted",
          durationMs
        };
      }
      if (cmd.kind === "text") {
        this.hasTypedInCurrentTask = true;
        this.lastTypedText = cmd.content;
        this.textClearedSinceLastType = Boolean(cmd.submit);
      } else if (cmd.kind === "click" && cmd.button === "right") {
        this.lastRightClickAt = Date.now();
      } else if (cmd.kind === "press" || cmd.kind === "keydown") {
        const chord = (cmd.kind === "press" ? cmd.chord : cmd.key).trim().toLowerCase();
        if (
          /^(?:cmd|command|ctrl)\+a$/.test(chord) ||
          /^(?:cmd|command|ctrl)\+x$/.test(chord) ||
          /^(?:(?:cmd|command|ctrl)\+)?(?:backspace|delete)$/.test(chord)
        ) {
          this.textClearedSinceLastType = true;
        } else if (/^(?:(?:cmd|command|ctrl)\+)?(?:enter|return)$/.test(chord)) {
          if (isMessagingOrMailApp(snapshot.frontmostWindow) && this.lastTypedText !== null) {
            // Defer clearing until post-action observation confirms the draft is no longer sitting in the composer
            pendingEnterClearCheck = true;
          } else {
            this.textClearedSinceLastType = true;
          }
        }
      } else if (cmd.kind === "selection" && cmd.op === "cut") {
        this.textClearedSinceLastType = true;
      }
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      const durationMs = Math.round((performance.now() - tStart) * 10) / 10;
      this.setLabel(`Failed: ${reason}`);
      const thumb = await this.resolveStepThumbnail(snapshot);
      this.recordHistoryStep(
        cmd.raw,
        execOptions?.channelOverride ?? "vision",
        durationMs,
        false,
        reason,
        thumb
      );
      return {
        index,
        raw: rawLine,
        ok: false,
        reason,
        durationMs
      };
    }
    const dispatchMs = Math.round((performance.now() - tDispatchStart) * 10) / 10;

    // Tally acceleration hits & step channel
    const effectiveChannel: HistoryStepChannel =
      execOptions?.channelOverride ?? dispatchMeta.channel;
    if (effectiveChannel === "instant" || effectiveChannel === "macro") {
      this.currentAccelHits.instant += 1;
    } else if (effectiveChannel === "ax_direct") {
      this.currentAccelHits.axDirect += 1;
    } else if (dispatchMeta.countForAccel) {
      this.currentAccelHits.visionFallback += 1;
    }

    applyHoldTransition(this.holdState, cmd);
    const activeTask = this.store.getActiveTask();
    if (activeTask) {
      this.store.incrementTaskCommands(activeTask.id);
    }

    const tFeedbackStart = performance.now();
    const afterSnap = skipObserve ? this.getCachedOrSyntheticSnapshot() : await this.observe();
    const feedbackMs = Math.round((performance.now() - tFeedbackStart) * 10) / 10;

    let postVerifyNote: string | undefined;
    if (shouldVerifyPostAction) {
      const postFocusedState: PostActionSnapshot | null = this.adapter.getFocusedState
        ? await this.adapter.getFocusedState(focusedStateOpts).catch(() => null)
        : null;
      const preVerify: PostActionSnapshot = preFocusedState
        ? {
            ...preFocusedState,
            frameHash: preFocusedState.frameHash ?? snapshot.frameHash,
            elements: preFocusedState.elements ?? snapshot.elements
          }
        : snapshot;
      const postVerify: PostActionSnapshot = postFocusedState
        ? {
            ...postFocusedState,
            frameHash: postFocusedState.frameHash ?? afterSnap.frameHash,
            elements: postFocusedState.elements ?? afterSnap.elements
          }
        : afterSnap;
      if (cmd.kind === "text") {
        const verified = verifyTextEntered(preVerify, postVerify, cmd.content);
        if (verified.shouldAvoidRetyping) {
          this.textClearedSinceLastType = false;
        }
        postVerifyNote = `[verify:${verified.status}] ${verified.advice}`;
      } else if (pendingEnterClearCheck && this.lastTypedText !== null) {
        const sentVerify = verifyMessageSent(preVerify, postVerify, this.lastTypedText);
        if (sentVerify.status === "sent") {
          this.textClearedSinceLastType = true;
          this.lastTypedText = null;
        }
        postVerifyNote = `[verify:${sentVerify.status}] ${sentVerify.advice}`;
      }
    }

    if (pendingEnterClearCheck && this.lastTypedText !== null) {
      const typedStillInInput = afterSnap.elements.some(
        (el) =>
          INPUT_AX_ROLES.has(el.role.toLowerCase()) &&
          typeof el.value === "string" &&
          el.value.includes(this.lastTypedText!)
      );
      if (!typedStillInInput) {
        this.textClearedSinceLastType = true;
      }
    }

    if (!skipObserve) {
      this.emitEvent("desktop.state", {
        snapshot: afterSnap,
        sandboxState: this.adapter.getCustomState?.() ?? null
      });
    }
    this.emitEvent("overlay.state", { ...this.getOverlayState() });

    const sample = this.profiler.createSample({
      commandId: `cmd_${index}_${Date.now().toString(36)}`,
      commandRaw: cmd.raw,
      observationMs,
      transportMs,
      inferenceMs,
      dispatchMs,
      appResponseMs: Math.max(1.2, Math.round(dispatchMs * 0.35 * 10) / 10),
      feedbackMs,
      mode: this.settings.mode,
      source
    });

    const stepNote = postVerifyNote ?? dispatchMeta.outputNote;
    const stepThumb = await this.resolveStepThumbnail(afterSnap);
    this.recordHistoryStep(
      cmd.raw,
      effectiveChannel,
      sample.totalMs,
      true,
      stepNote ? `${dispatchMeta.method} | ${stepNote}` : dispatchMeta.method,
      stepThumb
    );

    return {
      index,
      raw: rawLine,
      ok: true,
      ...(stepNote ? { reason: stepNote } : {}),
      durationMs: sample.totalMs
    };
  }

  /**
   * Executes a single atomic MCP desktop action (click, type, press_key, scroll, open_app, open_url)
   * through the full Safety Gate, effective guardrails, MCP security profile, headless confirmation,
   * and HybridExecutor AX-first dispatch path.
   */
  async executeAtomicAction(
    action: AtomicActionInput,
    options?: { signal?: AbortSignal }
  ): Promise<AtomicActionResult> {
    const tStart = performance.now();
    const signal = options?.signal ?? new AbortController().signal;
    const elapsed = () => Math.round((performance.now() - tStart) * 10) / 10;

    if (signal.aborted) {
      return {
        ok: false,
        action: action.kind,
        code: "ABORTED",
        reason: "Operation cancelled",
        durationMs: elapsed()
      };
    }

    const isBackground =
      Boolean(action.background) ||
      Boolean((action.windowId || action.pid !== undefined) && action.background !== false);
    const requestedWindowId =
      typeof action.windowId === "string" && action.windowId.trim()
        ? action.windowId.trim()
        : undefined;
    const requestedPid =
      typeof action.pid === "number" && Number.isInteger(action.pid) ? action.pid : undefined;

    // Background open_app / open_url steal focus — fail closed immediately
    if (isBackground && (action.kind === "open_app" || action.kind === "open_url")) {
      return {
        ok: false,
        action: action.kind,
        method: "requires_foreground",
        code: BACKGROUND_CONTROL_ERROR_CODES.REQUIRES_FOREGROUND,
        requiresForeground: true,
        reason: `${action.kind} requires foreground activation and cannot run in background mode`,
        durationMs: elapsed()
      };
    }

    // Look up unredacted element strictly from the matching window cache BEFORE fresh observe
    const requestedElementId =
      "elementId" in action && typeof action.elementId === "string" && action.elementId.trim()
        ? action.elementId.trim()
        : undefined;
    const cachedElement = requestedElementId
      ? isBackground
        ? requestedWindowId
          ? this.getWindowSnapshot(requestedWindowId)?.elements.find(
              (e) => e.id === requestedElementId
            )
          : undefined
        : this.lastSnapshot?.elements.find((e) => e.id === requestedElementId)
      : undefined;

    if (requestedElementId) {
      if (!cachedElement) {
        return {
          ok: false,
          action: action.kind,
          code: isBackground
            ? BACKGROUND_CONTROL_ERROR_CODES.STALE_OR_MISMATCHED_ELEMENT
            : "EXECUTION_ERROR",
          reason: isBackground
            ? `Element ID "${requestedElementId}" not found in background window "${requestedWindowId ?? "unknown"}" snapshot`
            : `Element ID not found in current snapshot: ${requestedElementId}`,
          durationMs: elapsed()
        };
      }
      if (
        isBackground &&
        requestedWindowId &&
        cachedElement.windowId !== requestedWindowId
      ) {
        return {
          ok: false,
          action: action.kind,
          code: BACKGROUND_CONTROL_ERROR_CODES.STALE_OR_MISMATCHED_ELEMENT,
          reason: `Element ID "${requestedElementId}" belongs to window "${cachedElement.windowId ?? "unknown"}", not "${requestedWindowId}"`,
          durationMs: elapsed()
        };
      }
    }

    let snapshot: DesktopSnapshot;
    try {
      snapshot = await this.observe({
        signal,
        ...(requestedWindowId ? { windowId: requestedWindowId } : {}),
        ...(requestedPid !== undefined ? { pid: requestedPid } : {}),
        ...(isBackground ? { background: true, allowGlobalFallback: false } : {})
      });
    } catch (err) {
      if (signal.aborted) {
        return {
          ok: false,
          action: action.kind,
          code: "ABORTED",
          reason: err instanceof Error ? err.message : "Operation cancelled",
          durationMs: elapsed()
        };
      }
      throw err;
    }

    const effectiveTargetWindow = isBackground
      ? (snapshot.targetWindow ?? snapshot.frontmostWindow)
      : snapshot.frontmostWindow;
    const resolvedWindowId = requestedWindowId ?? effectiveTargetWindow?.id;
    const resolvedPid = requestedPid ?? effectiveTargetWindow?.pid;

    if (
      isBackground &&
      requestedWindowId &&
      effectiveTargetWindow?.id &&
      effectiveTargetWindow.id !== requestedWindowId
    ) {
      return {
        ok: false,
        action: action.kind,
        code: BACKGROUND_CONTROL_ERROR_CODES.STALE_OR_MISMATCHED_ELEMENT,
        reason: `Observed target window "${effectiveTargetWindow.id}" did not match requested "${requestedWindowId}"`,
        durationMs: elapsed()
      };
    }

    // Prefer fresh element with the same ID if still present (raw unredacted), strictly enforcing windowId in background mode
    let resolvedElement = cachedElement;
    if (cachedElement) {
      const freshMatch = snapshot.elements.find((e) => e.id === cachedElement.id);
      if (freshMatch) {
        if (isBackground && resolvedWindowId && freshMatch.windowId !== resolvedWindowId) {
          return {
            ok: false,
            action: action.kind,
            code: BACKGROUND_CONTROL_ERROR_CODES.STALE_OR_MISMATCHED_ELEMENT,
            reason: `Element ID "${cachedElement.id}" matched different window "${freshMatch.windowId ?? "unknown"}"`,
            durationMs: elapsed()
          };
        }
        resolvedElement = freshMatch;
      } else if (isBackground) {
        return {
          ok: false,
          action: action.kind,
          code: BACKGROUND_CONTROL_ERROR_CODES.STALE_OR_MISMATCHED_ELEMENT,
          reason: `Element ID "${cachedElement.id}" is stale in background window "${resolvedWindowId ?? "unknown"}"`,
          durationMs: elapsed()
        };
      }
    }

    const effectiveGuardrails = this.getEffectiveAppGuardrails();
    let cmd: OpenDiveCommand;
    let targetPoint: Point | undefined;
    let targetAppCandidates: string[] | undefined;

    switch (action.kind) {
      case "click": {
        const button = action.button ?? "left";
        const count =
          typeof action.clicks === "number" && Number.isFinite(action.clicks)
            ? Math.max(1, Math.min(3, Math.round(action.clicks)))
            : 1;
        if (resolvedElement) {
          targetPoint = getElementCenter(resolvedElement);
        } else if (action.x !== undefined && action.y !== undefined) {
          targetPoint = { x: Math.round(action.x), y: Math.round(action.y) };
        } else {
          targetPoint = { ...snapshot.cursor };
        }
        cmd = {
          kind: "click",
          raw: `click ${button} ${targetPoint.x},${targetPoint.y}`,
          button,
          count,
          x: targetPoint.x,
          y: targetPoint.y,
          ...(resolvedElement?.somId !== undefined ? { somId: resolvedElement.somId } : {})
        };
        break;
      }
      case "type": {
        if (resolvedElement) {
          targetPoint = getElementCenter(resolvedElement);
        } else if (action.x !== undefined && action.y !== undefined) {
          targetPoint = { x: Math.round(action.x), y: Math.round(action.y) };
        }
        cmd = {
          kind: "text",
          raw: `text ${action.text}`,
          content: action.text,
          ...(resolvedElement?.somId !== undefined ? { somId: resolvedElement.somId } : {}),
          ...(targetPoint ? { x: targetPoint.x, y: targetPoint.y } : {}),
          ...(action.submit ? { submit: true } : {})
        };
        break;
      }
      case "press_key": {
        const rawKey = action.key.trim();
        const mods = Array.isArray(action.modifiers)
          ? action.modifiers.map((m) => String(m).trim()).filter(Boolean)
          : [];
        const rawChord = mods.length > 0 ? `${mods.join("+")}+${rawKey}` : rawKey;
        const normalized = normalizeShortcutChord(rawChord) || rawChord.toLowerCase();
        const adapterChord = normalized.replace(/\bbacktick\b/g, "`");
        cmd = {
          kind: "press",
          raw: `press ${rawChord}`,
          chord: adapterChord
        };
        break;
      }
      case "scroll": {
        const dy = Math.round(action.deltaY);
        const dx = Math.round(action.deltaX ?? 0);
        if (action.x !== undefined && action.y !== undefined) {
          targetPoint = { x: Math.round(action.x), y: Math.round(action.y) };
        }
        cmd = {
          kind: "scroll",
          raw: `scroll ${dy}${dx !== 0 ? ` ${dx}` : ""}`,
          dy,
          dx
        };
        break;
      }
      case "open_app": {
        const appName = action.app.trim();
        targetAppCandidates = resolveMacOSAppCandidates(appName);
        cmd = {
          kind: "open_app",
          raw: `open ${appName}`,
          app: appName
        };
        break;
      }
      case "open_url": {
        const validated = validateHttpUrl(action.url);
        if (!validated.ok) {
          return {
            ok: false,
            action: "open_url",
            code: "PRIVACY_BLOCKED",
            reason: `Blocked unsafe URL scheme in open_url: ${validated.error}`,
            durationMs: elapsed()
          };
        }
        cmd = {
          kind: "open_url",
          raw: `open_url ${validated.url}`,
          url: validated.url
        };
        break;
      }
    }

    this.emitEvent("computer.safety.started", { command: cmd.raw, mode: this.settings.mode });
    let verdict = evaluateCommandSafety(cmd, this.settings.mode, this.settings, snapshot, {
      lastCursor: isBackground ? undefined : this.lastCursor,
      resolvedElement,
      guardrails: effectiveGuardrails,
      mcpSecurityProfile: this.mcpSecurityProfile,
      targetAppCandidates,
      targetWindow: isBackground ? effectiveTargetWindow : undefined,
      background: isBackground
    });

    // For opendive_type({ submit: true }) or text containing \n / \r, explicitly evaluate
    // Enter-key submit safety BEFORE dispatching to native adapter / post-text-to-pid.
    if (
      action.kind === "type" &&
      (action.submit === true || /[\r\n]/.test(action.text)) &&
      verdict.decision === "allow"
    ) {
      const enterVerdict = evaluateCommandSafety(
        { kind: "press", raw: "press enter", chord: "enter" },
        this.settings.mode,
        this.settings,
        snapshot,
        {
          lastCursor: isBackground ? undefined : this.lastCursor,
          resolvedElement,
          guardrails: effectiveGuardrails,
          mcpSecurityProfile: this.mcpSecurityProfile,
          targetWindow: isBackground ? effectiveTargetWindow : undefined,
          background: isBackground
        }
      );
      if (enterVerdict.decision === "block" || enterVerdict.decision === "confirm") {
        verdict = enterVerdict;
      }
    }

    this.emitEvent("computer.safety.finished", {
      command: cmd.raw,
      decision: verdict.decision,
      reason: verdict.reason
    });

    if (verdict.decision === "block") {
      return {
        ok: false,
        action: action.kind,
        code: verdict.code ?? "PRIVACY_BLOCKED",
        reason: verdict.reason ?? "Blocked by safety gate",
        durationMs: elapsed(),
        ...(targetPoint ? { target: targetPoint } : {}),
        ...(resolvedElement ? { elementId: resolvedElement.id } : {})
      };
    }

    if (verdict.decision === "dry_run") {
      return {
        ok: true,
        action: action.kind,
        method: "dry_run",
        reason: verdict.reason,
        durationMs: elapsed(),
        ...(targetPoint ? { target: targetPoint } : {}),
        ...(resolvedElement ? { elementId: resolvedElement.id } : {})
      };
    }

    if (verdict.decision === "confirm") {
      const confirmTarget = verdict.target ?? targetPoint ?? snapshot.cursor;
      const confirmOutcome = await this.awaitConfirmation(
        {
          id: `cfm_${crypto.randomBytes(4).toString("hex")}`,
          x: confirmTarget.x,
          y: confirmTarget.y,
          durationMs: verdict.confirmMs ?? 6000,
          timeoutMs: verdict.confirmMs ?? 6000,
          startedAt: Date.now(),
          reason: verdict.reason ?? "Confirm sensitive action",
          commandRaw: cmd.raw
        },
        signal
      );
      if (!confirmOutcome.approved) {
        return {
          ok: false,
          action: action.kind,
          code: confirmOutcome.code ?? "CONFIRMATION_REQUIRED",
          reason: confirmOutcome.reason ?? verdict.reason ?? "Confirmation required",
          durationMs: elapsed(),
          ...(targetPoint ? { target: targetPoint } : {}),
          ...(resolvedElement ? { elementId: resolvedElement.id } : {})
        };
      }
    }

    if (signal.aborted) {
      return {
        ok: false,
        action: action.kind,
        code: "ABORTED",
        reason: "Operation cancelled",
        durationMs: elapsed()
      };
    }

    try {
      switch (cmd.kind) {
        case "click": {
          const tx = cmd.x ?? snapshot.cursor.x;
          const ty = cmd.y ?? snapshot.cursor.y;
          if (!isBackground) {
            this.inputGuard.recordSyntheticMove(tx, ty);
            this.lastCursor = { x: Math.round(tx), y: Math.round(ty) };
          }
          const res = await this.hybridExecutor.dispatchClick(
            this.adapter,
            cmd,
            snapshot,
            resolvedElement,
            {
              ...(resolvedWindowId ? { windowId: resolvedWindowId } : {}),
              ...(resolvedPid !== undefined ? { pid: resolvedPid } : {}),
              ...(isBackground ? { background: true, allowGlobalFallback: false } : {}),
              targetWindow: effectiveTargetWindow,
              ...(action.pageId ? { pageId: action.pageId } : {})
            }
          );
          if (res.ok === false) {
            return {
              ok: false,
              action: "click",
              method: res.method,
              channel: res.channel,
              code: res.code ?? BACKGROUND_CONTROL_ERROR_CODES.REQUIRES_FOREGROUND,
              ...(res.requiresForeground !== undefined ? { requiresForeground: res.requiresForeground } : {}),
              reason: res.error ?? "Background click requires foreground activation",
              target: { x: Math.round(tx), y: Math.round(ty) },
              ...(resolvedElement ? { elementId: resolvedElement.id } : {}),
              durationMs: elapsed()
            };
          }
          return {
            ok: true,
            action: "click",
            method: res.method,
            channel: res.channel,
            target: { x: Math.round(tx), y: Math.round(ty) },
            ...(resolvedElement ? { elementId: resolvedElement.id } : {}),
            durationMs: elapsed()
          };
        }
        case "text": {
          const res = await this.hybridExecutor.dispatchText(
            this.adapter,
            cmd,
            snapshot,
            this.settings.textEventDelayMs,
            resolvedElement,
            {
              focusByClick: isBackground ? false : Boolean(targetPoint && !resolvedElement),
              ...(resolvedWindowId ? { windowId: resolvedWindowId } : {}),
              ...(resolvedPid !== undefined ? { pid: resolvedPid } : {}),
              ...(isBackground ? { background: true, allowGlobalFallback: false } : {}),
              targetWindow: effectiveTargetWindow,
              ...(action.pageId ? { pageId: action.pageId } : {})
            }
          );
          if (res.ok === false) {
            return {
              ok: false,
              action: "type",
              method: res.method,
              channel: res.channel,
              code: res.code ?? BACKGROUND_CONTROL_ERROR_CODES.REQUIRES_FOREGROUND,
              ...(res.requiresForeground !== undefined ? { requiresForeground: res.requiresForeground } : {}),
              reason: res.error ?? "Background text input requires foreground activation",
              ...(targetPoint ? { target: targetPoint } : {}),
              ...(resolvedElement ? { elementId: resolvedElement.id } : {}),
              durationMs: elapsed()
            };
          }
          return {
            ok: true,
            action: "type",
            method: res.method,
            channel: res.channel,
            ...(targetPoint ? { target: targetPoint } : {}),
            ...(resolvedElement ? { elementId: resolvedElement.id } : {}),
            durationMs: elapsed()
          };
        }
        case "press": {
          if (isBackground) {
            if (!this.adapter.postKeyToPid || !(typeof resolvedPid === "number" && resolvedPid > 1)) {
              return {
                ok: false,
                action: "press_key",
                method: "requires_foreground",
                code: BACKGROUND_CONTROL_ERROR_CODES.REQUIRES_FOREGROUND,
                requiresForeground: true,
                reason: "Background key press requires postKeyToPid and a valid target PID",
                durationMs: elapsed()
              };
            }
            const rawKey = action.kind === "press_key" ? action.key.trim() : cmd.chord;
            const modifiers =
              action.kind === "press_key" && Array.isArray(action.modifiers)
                ? action.modifiers.map((m) => String(m).trim()).filter(Boolean)
                : [];
            const postRes = await this.adapter.postKeyToPid({
              pid: resolvedPid,
              ...(resolvedWindowId ? { windowId: resolvedWindowId } : {}),
              key: rawKey,
              ...(modifiers.length > 0 ? { modifiers } : {})
            });
            if (!postRes.ok) {
              return {
                ok: false,
                action: "press_key",
                method: postRes.method ?? "requires_foreground",
                code: postRes.code ?? BACKGROUND_CONTROL_ERROR_CODES.REQUIRES_FOREGROUND,
                ...(postRes.requiresForeground !== undefined
                  ? { requiresForeground: postRes.requiresForeground }
                  : {}),
                reason: postRes.error ?? "Background key press failed",
                durationMs: elapsed()
              };
            }
            return {
              ok: true,
              action: "press_key",
              method: postRes.method ?? "post_to_pid",
              channel: "ax_direct",
              durationMs: elapsed()
            };
          }
          await this.adapter.pressKey(cmd.chord);
          return {
            ok: true,
            action: "press_key",
            method: "press",
            channel: "vision",
            durationMs: elapsed()
          };
        }
        case "scroll": {
          if (isBackground) {
            // Strictly never call adapter.move / recordSyntheticMove / lastCursor in background mode
            await this.adapter.scroll(cmd.dy, cmd.dx, {
              ...(resolvedWindowId ? { windowId: resolvedWindowId } : {}),
              ...(resolvedPid !== undefined ? { pid: resolvedPid } : {}),
              background: true,
              allowGlobalFallback: false,
              ...(action.pageId ? { pageId: action.pageId } : {})
            });
            return {
              ok: true,
              action: "scroll",
              method: "scroll",
              channel: "ax_direct",
              ...(targetPoint ? { target: targetPoint } : {}),
              durationMs: elapsed()
            };
          }
          if (targetPoint) {
            this.inputGuard.recordSyntheticMove(targetPoint.x, targetPoint.y);
            this.lastCursor = { ...targetPoint };
            await this.adapter.move(targetPoint.x, targetPoint.y);
          }
          await this.adapter.scroll(cmd.dy, cmd.dx);
          return {
            ok: true,
            action: "scroll",
            method: "scroll",
            channel: "vision",
            ...(targetPoint ? { target: targetPoint } : {}),
            durationMs: elapsed()
          };
        }
        case "open_app": {
          if (isBackground) {
            return {
              ok: false,
              action: "open_app",
              method: "requires_foreground",
              code: BACKGROUND_CONTROL_ERROR_CODES.REQUIRES_FOREGROUND,
              requiresForeground: true,
              reason: "open_app requires foreground activation",
              durationMs: elapsed()
            };
          }
          await this.adapter.openApp(cmd.app);
          return {
            ok: true,
            action: "open_app",
            method: "open_app",
            channel: "vision",
            durationMs: elapsed()
          };
        }
        case "open_url": {
          if (isBackground) {
            return {
              ok: false,
              action: "open_url",
              method: "requires_foreground",
              code: BACKGROUND_CONTROL_ERROR_CODES.REQUIRES_FOREGROUND,
              requiresForeground: true,
              reason: "open_url requires foreground activation",
              durationMs: elapsed()
            };
          }
          if (this.adapter.openUrl) {
            await this.adapter.openUrl(cmd.url);
          } else {
            await this.adapter.openApp(cmd.url);
          }
          return {
            ok: true,
            action: "open_url",
            method: "open_url",
            channel: "instant",
            durationMs: elapsed()
          };
        }
        default:
          return {
            ok: false,
            action: action.kind,
            code: "EXECUTION_ERROR",
            reason: `Unsupported atomic action: ${action.kind}`,
            durationMs: elapsed()
          };
      }
    } catch (err) {
      const errCode =
        err && typeof err === "object" && typeof (err as { code?: unknown }).code === "string"
          ? (err as { code: string }).code
          : undefined;
      const errMsg = err instanceof Error ? err.message : String(err);
      const isRequiresFg =
        errCode === BACKGROUND_CONTROL_ERROR_CODES.REQUIRES_FOREGROUND ||
        errMsg.includes(BACKGROUND_CONTROL_ERROR_CODES.REQUIRES_FOREGROUND);
      return {
        ok: false,
        action: action.kind,
        code: signal.aborted
          ? "ABORTED"
          : isRequiresFg
            ? BACKGROUND_CONTROL_ERROR_CODES.REQUIRES_FOREGROUND
            : errCode ?? "EXECUTION_ERROR",
        ...(isRequiresFg ? { requiresForeground: true } : {}),
        reason: errMsg,
        durationMs: elapsed()
      };
    }
  }

  private awaitConfirmation(prompt: ConfirmPrompt, signal: AbortSignal): Promise<ConfirmationOutcome> {
    if (this.headlessConfirmation === "fail_closed") {
      const reason = prompt.reason || "Interactive confirmation is unavailable in headless MCP mode";
      this.emitEvent("confirm.cancel", {
        id: prompt.id,
        reason,
        code: "CONFIRMATION_REQUIRED"
      });
      return Promise.resolve({
        approved: false,
        code: "CONFIRMATION_REQUIRED",
        reason
      });
    }

    this.pendingConfirm = { ...prompt, timeoutMs: prompt.timeoutMs ?? prompt.durationMs };

    return new Promise<ConfirmationOutcome>((resolve) => {
      this.pendingConfirmResolver = (approved: boolean) => {
        resolve({
          approved,
          ...(approved ? {} : { reason: "Action cancelled during confirmation review" })
        });
      };

      const onAbort = () => this.resolveConfirm(false, "aborted");
      signal.addEventListener("abort", onAbort, { once: true });

      this.pendingConfirmTimer = setTimeout(() => {
        signal.removeEventListener("abort", onAbort);
        // Auto-cancel on timeout for safety (fail-closed)
        this.resolveConfirm(false, "timeout");
      }, prompt.durationMs);

      this.setLabel(
        this.isEnglish() ? `Review required: ${prompt.reason}` : `安全确认：${prompt.reason}`,
        { x: prompt.x, y: prompt.y }
      );
      this.emitEvent("confirm", {
        id: prompt.id,
        x: prompt.x,
        y: prompt.y,
        timeoutMs: prompt.timeoutMs ?? prompt.durationMs,
        durationMs: prompt.durationMs,
        startedAt: prompt.startedAt,
        reason: prompt.reason,
        commandRaw: prompt.commandRaw
      });
      this.emitEvent("overlay.state", { ...this.getOverlayState() });
    });
  }

  private getCursorPacingMs(distancePx: number, explicitSpeed?: number): number {
    const presetSpeed: Record<OpenDiveSettings["cursorSpeed"], number> = {
      Slow: 900,
      Default: 1800,
      Fast: 3400,
      Instant: 25000
    };
    const speedMultiplier =
      this.settings.modelSpeed === "Fastest" ? 1.45 : this.settings.modelSpeed === "Fast" ? 1.15 : 1.0;
    const ptsPerSec = explicitSpeed ?? presetSpeed[this.settings.cursorSpeed] * speedMultiplier;
    const ms = Math.round((distancePx / Math.max(1, ptsPerSec)) * 1000);
    return Math.min(420, Math.max(12, ms));
  }

  private async sleepInterruptible(ms: number, signal: AbortSignal): Promise<void> {
    if (ms <= 0 || signal.aborted) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      signal.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true }
      );
    });
  }

  private async dispatchCommand(
    cmd: OpenDiveCommand,
    snapshot: DesktopSnapshot,
    signal: AbortSignal,
    resolvedElement?: AxElement,
    forceCgEvent?: boolean,
    focusByClick?: boolean
  ): Promise<{
    channel: HistoryStepChannel;
    method: string;
    countForAccel: boolean;
    outputNote?: string;
  }> {
    if (signal.aborted) {
      return {
        channel: "vision",
        method: "aborted",
        countForAccel: false,
        outputNote: "aborted"
      };
    }
    switch (cmd.kind) {
      case "move": {
        const tx = cmd.relativeX ? snapshot.cursor.x + cmd.x : cmd.x;
        const ty = cmd.relativeY ? snapshot.cursor.y + cmd.y : cmd.y;
        const dist = Math.hypot(tx - snapshot.cursor.x, ty - snapshot.cursor.y);
        this.inputGuard.recordSyntheticMove(tx, ty);
        this.lastCursor = { x: Math.round(tx), y: Math.round(ty) };
        this.emitEvent("computer.label.updated", {
          label: this.currentLabel,
          cursor: { ...this.lastCursor }
        });
        await this.adapter.move(tx, ty);
        await this.sleepInterruptible(this.getCursorPacingMs(dist, cmd.speed), signal);
        return { channel: "vision", method: "move", countForAccel: true };
      }
      case "click": {
        const tx = cmd.x ?? snapshot.cursor.x;
        const ty = cmd.y ?? snapshot.cursor.y;
        this.inputGuard.recordSyntheticMove(tx, ty);
        this.lastCursor = { x: Math.round(tx), y: Math.round(ty) };
        this.emitEvent("computer.label.updated", {
          label: this.currentLabel,
          cursor: { ...this.lastCursor }
        });
        const res = await this.hybridExecutor.dispatchClick(
          this.adapter,
          cmd,
          snapshot,
          resolvedElement,
          {
            ...(forceCgEvent ? { forceCgEvent: true } : {}),
            signal,
            isCurrent: () => this.activeAbort?.signal === signal
          }
        );
        if (res.method === "aborted") {
          return { channel: res.channel, method: "aborted", countForAccel: false };
        }
        const clickedEl = resolvedElement ?? findSmallestAxElementAtPoint(snapshot.elements, tx, ty);
        if (clickedEl && INPUT_AX_ROLES.has(clickedEl.role.toLowerCase())) {
          this.lastInputFocusPoint = resolvedElement
            ? getElementCenter(resolvedElement)
            : { x: Math.round(tx), y: Math.round(ty) };
        }
        await this.sleepInterruptible(this.settings.clickQuietPeriodMs, signal);
        return { channel: res.channel, method: res.method, countForAccel: true };
      }
      case "down": {
        const tx = cmd.x ?? snapshot.cursor.x;
        const ty = cmd.y ?? snapshot.cursor.y;
        this.inputGuard.recordSyntheticMove(tx, ty);
        this.lastCursor = { x: Math.round(tx), y: Math.round(ty) };
        this.emitEvent("computer.label.updated", {
          label: this.currentLabel,
          cursor: { ...this.lastCursor }
        });
        await this.adapter.mouseDown(tx, ty, cmd.button);
        return { channel: "vision", method: "mouse-down", countForAccel: true };
      }
      case "up": {
        const tx = cmd.x ?? snapshot.cursor.x;
        const ty = cmd.y ?? snapshot.cursor.y;
        this.inputGuard.recordSyntheticMove(tx, ty);
        this.lastCursor = { x: Math.round(tx), y: Math.round(ty) };
        this.emitEvent("computer.label.updated", {
          label: this.currentLabel,
          cursor: { ...this.lastCursor }
        });
        await this.adapter.mouseUp(tx, ty, cmd.button);
        return { channel: "vision", method: "mouse-up", countForAccel: true };
      }
      case "drag": {
        this.inputGuard.recordSyntheticMove(cmd.to.x, cmd.to.y);
        this.lastCursor = { x: Math.round(cmd.to.x), y: Math.round(cmd.to.y) };
        this.emitEvent("computer.label.updated", {
          label: this.currentLabel,
          cursor: { ...this.lastCursor }
        });
        await this.adapter.drag(cmd.from, cmd.to);
        await this.sleepInterruptible(80, signal);
        return { channel: "vision", method: "drag", countForAccel: true };
      }
      case "scroll": {
        await this.adapter.scroll(cmd.dy, cmd.dx);
        return { channel: "vision", method: "scroll", countForAccel: true };
      }
      case "text": {
        const res = await this.hybridExecutor.dispatchText(
          this.adapter,
          cmd,
          snapshot,
          this.settings.textEventDelayMs,
          resolvedElement,
          {
            ...(forceCgEvent ? { forceCgEvent: true } : {}),
            ...(focusByClick ? { focusByClick: true } : {}),
            signal,
            isCurrent: () => this.activeAbort?.signal === signal
          }
        );
        if (res.method === "aborted") {
          return { channel: res.channel, method: "aborted", countForAccel: false };
        }
        if (resolvedElement && INPUT_AX_ROLES.has(resolvedElement.role.toLowerCase())) {
          this.lastInputFocusPoint = getElementCenter(resolvedElement);
        } else {
          const hoveredEl = findSmallestAxElementAtPoint(
            snapshot.elements,
            this.lastCursor.x,
            this.lastCursor.y
          );
          if (hoveredEl && INPUT_AX_ROLES.has(hoveredEl.role.toLowerCase())) {
            this.lastInputFocusPoint = getElementCenter(hoveredEl);
          }
        }
        return { channel: res.channel, method: res.method, countForAccel: true };
      }
      case "press": {
        await this.adapter.pressKey(cmd.chord);
        return { channel: "vision", method: "press", countForAccel: true };
      }
      case "keydown": {
        await this.adapter.keyDown(cmd.key);
        return { channel: "vision", method: "keydown", countForAccel: false };
      }
      case "keyup": {
        await this.adapter.keyUp(cmd.key);
        return { channel: "vision", method: "keyup", countForAccel: false };
      }
      case "release": {
        await this.adapter.releaseAll();
        return { channel: "vision", method: "release", countForAccel: false };
      }
      case "sleep": {
        await this.sleepInterruptible(Math.min(cmd.ms, 5000), signal);
        return { channel: "vision", method: "sleep", countForAccel: false };
      }
      case "wait": {
        const elapsedSec = (Date.now() - this.sessionStartMs) / 1000;
        const waitMs = Math.max(0, Math.min(3000, (cmd.timestampSec - elapsedSec) * 1000));
        await this.sleepInterruptible(waitMs, signal);
        return { channel: "vision", method: "wait", countForAccel: false };
      }
      case "confirm_cancel": {
        this.resolveConfirm(false, "model_cancel");
        return { channel: "vision", method: "confirm_cancel", countForAccel: false };
      }
      case "pen": {
        this.strokes.push({
          id: cmd.drawingId ?? `ink_${Date.now().toString(36)}`,
          tool: "pen",
          color: cmd.color ?? this.settings.overlayColor,
          width: cmd.width ?? 4,
          points: cmd.points,
          speed: cmd.speed ?? 4,
          createdAt: Date.now(),
          canvasId: "desktop"
        });
        return { channel: "vision", method: "pen", countForAccel: false };
      }
      case "bg_move": {
        if (this.holdState.bgMarkerDown && this.holdState.bgMarkerPos) {
          const last = this.strokes[this.strokes.length - 1];
          if (last && last.tool === "highlighter") {
            last.points.push({ x: cmd.x, y: cmd.y });
          }
        }
        return { channel: "vision", method: "bg_move", countForAccel: false };
      }
      case "bg_down": {
        const startPt = this.holdState.bgMarkerPos ?? snapshot.cursor;
        this.strokes.push({
          id: `bg_${Date.now().toString(36)}_${this.strokes.length}`,
          tool: "highlighter",
          color: cmd.color ?? this.bgHighlightColor,
          width: cmd.width ?? 22,
          points: [{ ...startPt }],
          speed: 4,
          createdAt: Date.now(),
          canvasId: "desktop"
        });
        return { channel: "vision", method: "bg_down", countForAccel: false };
      }
      case "bg_up": {
        return { channel: "vision", method: "bg_up", countForAccel: false };
      }
      case "bg_toggle": {
        this.bgHighlightEnabled = cmd.on;
        if (cmd.color) this.bgHighlightColor = cmd.color;
        return { channel: "vision", method: "bg_toggle", countForAccel: false };
      }
      case "text_annotation": {
        this.annotations.push({
          id: cmd.id,
          x: cmd.x,
          y: cmd.y,
          text: cmd.text,
          color: cmd.color ?? this.settings.overlayColor,
          size: cmd.size ?? 15,
          createdAt: Date.now(),
          canvasId: "desktop"
        });
        return { channel: "vision", method: "text_annotation", countForAccel: false };
      }
      case "erase": {
        if (cmd.target === "all") {
          this.clearAnnotations("model");
        } else {
          this.dismissAnnotation(cmd.target);
        }
        return { channel: "vision", method: "erase", countForAccel: false };
      }
      case "selection": {
        if (cmd.op === "copy") await this.adapter.pressKey("cmd+c");
        else if (cmd.op === "cut") await this.adapter.pressKey("cmd+x");
        else if (cmd.op === "paste") {
          if (cmd.x !== undefined && cmd.y !== undefined) {
            await this.adapter.click(cmd.x, cmd.y, "left", 1);
          }
          await this.adapter.pressKey("cmd+v");
        }
        return { channel: "vision", method: `selection_${cmd.op}`, countForAccel: true };
      }
      case "label": {
        this.setLabel(cmd.text);
        return { channel: "vision", method: "label", countForAccel: false };
      }
      case "speak": {
        this.setLabel(cmd.text);
        this.emitEvent("tool.result.submit", { kind: "speech_reply", text: cmd.text });
        return { channel: "vision", method: "speak", countForAccel: false };
      }
      case "open_app": {
        await this.adapter.openApp(cmd.app);
        return { channel: "vision", method: "open_app", countForAccel: true };
      }
      case "open_url": {
        if (this.adapter.openUrl) {
          await this.adapter.openUrl(cmd.url);
        } else {
          await this.adapter.openApp(cmd.url);
        }
        return { channel: "instant", method: "open_url", countForAccel: false };
      }
      case "note_write": {
        this.store.writeNote(cmd.path, cmd.content);
        return { channel: "vision", method: "note_write", countForAccel: false };
      }
      case "mcp": {
        if (!this.mcpManager) {
          throw new Error("External MCP manager is not configured");
        }
        const callRes = await this.mcpManager.callExternalTool(cmd.serverId, cmd.toolName, cmd.args);
        if (!callRes.ok) {
          throw new Error(callRes.error ?? `External MCP tool "${cmd.serverId}:${cmd.toolName}" failed`);
        }
        const rawText = Array.isArray(callRes.content)
          ? (callRes.content as Array<{ text?: unknown }>)
              .map((part) => (typeof part?.text === "string" ? part.text : JSON.stringify(part)))
              .join(" ")
              .trim()
          : typeof callRes.content === "string"
            ? callRes.content.trim()
            : callRes.content !== undefined
              ? JSON.stringify(callRes.content)
              : "";
        const truncated = rawText.slice(0, 1200);
        this.emitEvent("tool.result.submit", {
          kind: "mcp_external",
          serverId: cmd.serverId,
          toolName: cmd.toolName,
          content: callRes.content,
          text: truncated
        });
        return {
          channel: "instant",
          method: `mcp:${cmd.serverId}:${cmd.toolName}`,
          countForAccel: true,
          ...(truncated ? { outputNote: `[mcp:result] ${truncated}` } : {})
        };
      }
      case "continue": {
        if (cmd.reason) this.setLabel(cmd.reason);
        return { channel: "vision", method: "continue", countForAccel: false };
      }
      case "done": {
        if (cmd.summary) this.setLabel(cmd.summary);
        return { channel: "vision", method: "done", countForAccel: false };
      }
      case "confirm": {
        return { channel: "vision", method: "confirm", countForAccel: false };
      }
      case "click_target":
      case "type_target": {
        return { channel: "vision", method: cmd.kind, countForAccel: false };
      }
    }
  }
}

function extractInferredMacroParams(templateLines: string[]): MacroParamDefinition[] {
  const seen = new Set<string>();
  const out: MacroParamDefinition[] = [];
  const regex = /{{\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*}}/g;
  for (const line of templateLines) {
    for (const match of line.matchAll(regex)) {
      const name = match[1];
      if (!seen.has(name)) {
        seen.add(name);
        out.push({ name, label: name, defaultValue: "" });
      }
    }
  }
  return out;
}

export function compareFrameHashes(expectedHash: string, currentHash: string): number {
  if (expectedHash === currentHash) return 1;
  // Perceptual 16x8 4-bit grayscale grid hash (`pgrid1:<128 hex nibbles>`)
  if (expectedHash.startsWith("pgrid1:") && currentHash.startsWith("pgrid1:")) {
    const expGrid = expectedHash.slice("pgrid1:".length);
    const curGrid = currentHash.slice("pgrid1:".length);
    if (expGrid.length > 0 && expGrid.length === curGrid.length) {
      let scoreSum = 0;
      for (let i = 0; i < expGrid.length; i++) {
        const a = parseInt(expGrid[i], 16);
        const b = parseInt(curGrid[i], 16);
        if (!Number.isFinite(a) || !Number.isFinite(b)) {
          scoreSum += expGrid[i].toLowerCase() === curGrid[i].toLowerCase() ? 1 : 0;
        } else {
          const diff = Math.abs(a - b);
          scoreSum += diff === 0 ? 1 : diff === 1 ? 0.75 : 0;
        }
      }
      return scoreSum / expGrid.length;
    }
  }
  // ScreenCaptureKit sequential counter (`sck:<display>:<framesCaptured>`) increments per snapshot
  if (expectedHash.startsWith("sck:") && currentHash.startsWith("sck:")) {
    const expParts = expectedHash.split(":");
    const curParts = currentHash.split(":");
    if (expParts[1] !== curParts[1]) return 0;
    const expFrame = Number(expParts[2]);
    const curFrame = Number(curParts[2]);
    if (!Number.isFinite(expFrame) || !Number.isFinite(curFrame)) return 0.5;
    const delta = Math.abs(curFrame - expFrame);
    if (delta === 0) return 1;
    if (delta === 1) return 0.85;
    return Math.max(0.2, 0.85 - (delta - 1) * 0.2);
  }
  if (/^[0-9a-f]+$/i.test(expectedHash) && /^[0-9a-f]+$/i.test(currentHash) && expectedHash.length === currentHash.length) {
    let matches = 0;
    for (let i = 0; i < expectedHash.length; i++) {
      if (expectedHash[i].toLowerCase() === currentHash[i].toLowerCase()) matches += 1;
    }
    return matches / expectedHash.length;
  }
  return 0;
}

function shouldInjectClipboardForPrompt(prompt: string): boolean {
  return /剪贴板|剪切板|刚复制|复制的|粘贴|clipboard|copied|paste|报错|错误日志|stack\s*trace|error\s*log/i.test(
    prompt
  );
}

function computeSnapshotFingerprint(snap: DesktopSnapshot): string {
  const hash = crypto.createHash("sha1");
  if (snap.frameDataUrl) {
    hash.update(snap.frameDataUrl);
  }
  const win = snap.frontmostWindow;
  hash.update(
    win ? `|win:${win.id}:${win.app}:${win.title}:${win.x},${win.y},${win.width},${win.height}` : "|win:none"
  );
  if (snap.privacyBlocked) {
    hash.update(`|priv:${snap.privacyBlocked.app}:${snap.privacyBlocked.reason}`);
  }
  const els = snap.elements
    .slice(0, 40)
    .map((e) => `${e.id}:${e.role}:${e.label}:${e.value ?? ""}:${e.x},${e.y},${e.width},${e.height}`)
    .join(";");
  hash.update(`|els:${snap.elements.length}:${els}`);
  return hash.digest("hex");
}

function normalizeLoopCommand(rawLine: string): string {
  const trimmed = rawLine.trim();
  const clickCoordMatch = trimmed.match(/^(click(?:\s+(?:left|right|double|triple))?)\s+(-?\d+)\s*,\s*(-?\d+)$/i);
  if (clickCoordMatch) {
    const bx = Math.round(Number(clickCoordMatch[2]) / 120) * 120;
    const by = Math.round(Number(clickCoordMatch[3]) / 36) * 36;
    return `${clickCoordMatch[1].toLowerCase()} ~${bx},${by}`;
  }
  return trimmed;
}

function computeActionSignature(actionLines: string[]): string {
  if (actionLines.length === 0) return "__noop__";
  return actionLines.map(normalizeLoopCommand).join(" | ");
}
