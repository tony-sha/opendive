// Composable Multi-Step Local Workflow Chaining Engine
// Chains heterogeneous capabilities (browser_cdp, ask_screen, mcp_tool, macro,
// desktop_prompt, confirm_gate, notify) with {{prev.output}} / {{steps.<id>.output}} /
// {{vars.<key>}} interpolation, lightweight conditional branching, AbortSignal cancellation,
// and dependency-injected executors. Persists workflows & recent 30 runs in workflows.json (0600).

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { sendMacOSNotification } from "./macro-scheduler.js";
import type { ExecutionMode } from "./types.js";

export type WorkflowStepKind =
  | "browser_cdp"
  | "ask_screen"
  | "mcp_tool"
  | "macro"
  | "dsl_batch"
  | "desktop_prompt"
  | "confirm_gate"
  | "notify";

export const WORKFLOW_STEP_KINDS: ReadonlyArray<WorkflowStepKind> = [
  "browser_cdp",
  "ask_screen",
  "mcp_tool",
  "macro",
  "dsl_batch",
  "desktop_prompt",
  "confirm_gate",
  "notify"
];

export const MAX_WORKFLOW_RUNS = 30;

export interface WorkflowStepCondition {
  ifContains?: string;
  ifNotContains?: string;
  ifRegex?: string;
  /** Optional expression to inspect instead of {{prev.output}} */
  source?: string;
}

export interface WorkflowStepBase {
  id: string;
  name?: string;
  kind: WorkflowStepKind;
  condition?: WorkflowStepCondition;
  continueOnError?: boolean;
}

export interface BrowserCdpWorkflowStep extends WorkflowStepBase {
  kind: "browser_cdp";
  action?: "read" | "open" | "switch" | "list" | "click" | "type" | "reload";
  url?: string;
  target?: string;
  selector?: string;
  text?: string;
  expression?: string;
  browser?: string;
  port?: number;
}

export interface AskScreenWorkflowStep extends WorkflowStepBase {
  kind: "ask_screen";
  question: string;
  app?: string;
}

export interface McpToolWorkflowStep extends WorkflowStepBase {
  kind: "mcp_tool";
  serverId: string;
  toolName: string;
  arguments?: Record<string, unknown>;
}

export interface MacroWorkflowStep extends WorkflowStepBase {
  kind: "macro";
  macroId: string;
  params?: Record<string, string>;
}

export interface DslBatchWorkflowStep extends WorkflowStepBase {
  kind: "dsl_batch";
  commands: string[];
}

export interface DesktopPromptWorkflowStep extends WorkflowStepBase {
  kind: "desktop_prompt";
  prompt: string;
  mode?: ExecutionMode;
  app?: string;
}

export interface ConfirmGateWorkflowStep extends WorkflowStepBase {
  kind: "confirm_gate";
  message: string;
  title?: string;
  timeoutMs?: number;
}

export interface NotifyWorkflowStep extends WorkflowStepBase {
  kind: "notify";
  title?: string;
  message: string;
}

export type WorkflowStep =
  | BrowserCdpWorkflowStep
  | AskScreenWorkflowStep
  | McpToolWorkflowStep
  | MacroWorkflowStep
  | DslBatchWorkflowStep
  | DesktopPromptWorkflowStep
  | ConfirmGateWorkflowStep
  | NotifyWorkflowStep;

export interface WorkflowDefinition {
  id: string;
  name: string;
  description?: string;
  defaultVars?: Record<string, string>;
  steps: WorkflowStep[];
  createdAt: number;
  updatedAt: number;
}

export interface SaveWorkflowInput {
  id?: string;
  name: string;
  description?: string;
  defaultVars?: Record<string, unknown>;
  steps: Array<Record<string, unknown>>;
}

export type WorkflowStepStatus =
  | "completed"
  | "skipped"
  | "rejected"
  | "failed"
  | "cancelled";

export type WorkflowRunStatus = "completed" | "failed" | "aborted" | "cancelled";

export interface WorkflowStepResult {
  stepId: string;
  kind: WorkflowStepKind;
  name?: string;
  status: WorkflowStepStatus;
  startedAt: number;
  finishedAt: number;
  durationMs: number;
  output: string;
  data?: unknown;
  reason?: string;
  error?: string;
}

export interface WorkflowRunResult {
  runId: string;
  workflowId: string;
  workflowName: string;
  status: WorkflowRunStatus;
  ok: boolean;
  startedAt: number;
  finishedAt: number;
  durationMs: number;
  vars: Record<string, string>;
  steps: WorkflowStepResult[];
  finalOutput: string;
  abortedAtStepId?: string;
  error?: string;
}

export interface WorkflowStepExecutionResult {
  ok?: boolean;
  output?: string;
  data?: unknown;
  error?: string;
}

export interface ConfirmGateDecision {
  approved: boolean;
  reason?: string;
}

export interface WorkflowStepContext {
  runId: string;
  workflow: WorkflowDefinition;
  stepIndex: number;
  prevOutput: string;
  stepOutputs: Readonly<Record<string, string>>;
  vars: Readonly<Record<string, string>>;
  signal: AbortSignal;
}

export interface WorkflowStepExecutors {
  browserCdp?: (
    step: BrowserCdpWorkflowStep,
    ctx: WorkflowStepContext
  ) => Promise<WorkflowStepExecutionResult | string> | WorkflowStepExecutionResult | string;
  askScreen?: (
    step: AskScreenWorkflowStep,
    ctx: WorkflowStepContext
  ) => Promise<WorkflowStepExecutionResult | string> | WorkflowStepExecutionResult | string;
  mcpTool?: (
    step: McpToolWorkflowStep,
    ctx: WorkflowStepContext
  ) => Promise<WorkflowStepExecutionResult | string> | WorkflowStepExecutionResult | string;
  macro?: (
    step: MacroWorkflowStep,
    ctx: WorkflowStepContext
  ) => Promise<WorkflowStepExecutionResult | string> | WorkflowStepExecutionResult | string;
  dslBatch?: (
    step: DslBatchWorkflowStep,
    ctx: WorkflowStepContext
  ) => Promise<WorkflowStepExecutionResult | string> | WorkflowStepExecutionResult | string;
  desktopPrompt?: (
    step: DesktopPromptWorkflowStep,
    ctx: WorkflowStepContext
  ) => Promise<WorkflowStepExecutionResult | string> | WorkflowStepExecutionResult | string;
  confirmGate?: (
    step: ConfirmGateWorkflowStep,
    ctx: WorkflowStepContext
  ) => Promise<boolean | ConfirmGateDecision> | boolean | ConfirmGateDecision;
  notify?: (
    step: NotifyWorkflowStep,
    ctx: WorkflowStepContext
  ) => Promise<WorkflowStepExecutionResult | string | void> | WorkflowStepExecutionResult | string | void;
}

export interface WorkflowEngineOptions {
  workflowsPath?: string | null;
  persistPath?: string | null;
  env?: NodeJS.ProcessEnv;
  executors?: WorkflowStepExecutors;
  maxRuns?: number;
}

export interface RunWorkflowOptions {
  vars?: Record<string, unknown>;
  signal?: AbortSignal;
  executors?: WorkflowStepExecutors;
}

export class WorkflowValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkflowValidationError";
  }
}

export function resolveWorkflowsPath(options?: {
  workflowsPath?: string | null;
  persistPath?: string | null;
  env?: NodeJS.ProcessEnv;
}): string | null {
  if (options?.workflowsPath !== undefined) {
    return options.workflowsPath === null ? null : path.resolve(options.workflowsPath);
  }
  const env = options?.env ?? process.env;
  const envPath = env.OPENDIVE_WORKFLOWS_PATH?.trim();
  if (envPath) {
    return path.resolve(envPath);
  }
  const envDataDir = env.OPENDIVE_DATA_DIR?.trim();
  if (envDataDir) {
    return path.join(path.resolve(envDataDir), "workflows.json");
  }
  if (options?.persistPath) {
    return path.join(path.dirname(path.resolve(options.persistPath)), "workflows.json");
  }
  if (options?.persistPath === null) {
    return null;
  }
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library/Application Support/OpenDive/workflows.json");
  }
  return path.join(os.homedir(), ".opendive", "workflows.json");
}

function isWorkflowStepKind(value: unknown): value is WorkflowStepKind {
  return (
    typeof value === "string" &&
    (WORKFLOW_STEP_KINDS as ReadonlyArray<string>).includes(value)
  );
}

function parseConditionRegex(raw: string): RegExp | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    if (trimmed.startsWith("/") && trimmed.lastIndexOf("/") > 0) {
      const lastSlash = trimmed.lastIndexOf("/");
      const pattern = trimmed.slice(1, lastSlash);
      const flags = trimmed.slice(lastSlash + 1);
      return new RegExp(pattern, flags);
    }
    return new RegExp(trimmed);
  } catch {
    return null;
  }
}

function normalizeCondition(raw: unknown): WorkflowStepCondition | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const ifContains = typeof obj.ifContains === "string" ? obj.ifContains : undefined;
  const ifNotContains = typeof obj.ifNotContains === "string" ? obj.ifNotContains : undefined;
  const ifRegex = typeof obj.ifRegex === "string" ? obj.ifRegex : undefined;
  const source = typeof obj.source === "string" && obj.source.trim() ? obj.source.trim() : undefined;

  if (ifRegex !== undefined && ifRegex.trim() && !parseConditionRegex(ifRegex)) {
    throw new WorkflowValidationError(`Invalid condition regex: ${ifRegex}`);
  }

  if (
    ifContains === undefined &&
    ifNotContains === undefined &&
    ifRegex === undefined &&
    source === undefined
  ) {
    return undefined;
  }

  return {
    ...(ifContains !== undefined ? { ifContains } : {}),
    ...(ifNotContains !== undefined ? { ifNotContains } : {}),
    ...(ifRegex !== undefined ? { ifRegex } : {}),
    ...(source !== undefined ? { source } : {})
  };
}

function normalizeStringRecord(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!k || k === "__proto__" || k === "constructor" || k === "prototype") continue;
    if (v === undefined || v === null) continue;
    out[k] = typeof v === "string" ? v : String(v);
  }
  return out;
}

function normalizeObjectRecord(raw: unknown): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
    out[k] = v;
  }
  return out;
}

function normalizeWorkflowStep(raw: Record<string, unknown>, index: number): WorkflowStep {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new WorkflowValidationError(`Step at index ${index} must be an object.`);
  }
  const kind = raw.kind;
  if (!isWorkflowStepKind(kind)) {
    throw new WorkflowValidationError(
      `Invalid step kind at index ${index}: ${String(kind)}`
    );
  }
  const id =
    typeof raw.id === "string" && raw.id.trim()
      ? raw.id.trim()
      : `step_${index + 1}`;
  const name =
    typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : undefined;
  const condition = normalizeCondition(raw.condition);
  const continueOnError = typeof raw.continueOnError === "boolean" ? raw.continueOnError : undefined;

  const base: WorkflowStepBase = {
    id,
    kind,
    ...(name ? { name } : {}),
    ...(condition ? { condition } : {}),
    ...(continueOnError !== undefined ? { continueOnError } : {})
  };

  switch (kind) {
    case "browser_cdp": {
      const actionRaw = typeof raw.action === "string" ? raw.action.trim() : undefined;
      const validActions = new Set(["read", "open", "switch", "list", "click", "type", "reload"]);
      const action =
        actionRaw && validActions.has(actionRaw)
          ? (actionRaw as BrowserCdpWorkflowStep["action"])
          : "read";
      return {
        ...base,
        kind: "browser_cdp",
        action,
        ...(typeof raw.url === "string" ? { url: raw.url } : {}),
        ...(typeof raw.target === "string" ? { target: raw.target } : {}),
        ...(typeof raw.selector === "string" ? { selector: raw.selector } : {}),
        ...(typeof raw.text === "string" ? { text: raw.text } : {}),
        ...(typeof raw.expression === "string" ? { expression: raw.expression } : {}),
        ...(typeof raw.browser === "string" ? { browser: raw.browser } : {}),
        ...(typeof raw.port === "number" && Number.isInteger(raw.port) ? { port: raw.port } : {})
      };
    }
    case "ask_screen": {
      const question =
        typeof raw.question === "string" && raw.question.trim()
          ? raw.question.trim()
          : typeof raw.prompt === "string" && raw.prompt.trim()
            ? raw.prompt.trim()
            : "";
      if (!question) {
        throw new WorkflowValidationError(`ask_screen step '${id}' requires 'question'.`);
      }
      return {
        ...base,
        kind: "ask_screen",
        question,
        ...(typeof raw.app === "string" ? { app: raw.app } : {})
      };
    }
    case "mcp_tool": {
      const serverId = typeof raw.serverId === "string" ? raw.serverId.trim() : "";
      const toolName = typeof raw.toolName === "string" ? raw.toolName.trim() : "";
      if (!serverId || !toolName) {
        throw new WorkflowValidationError(
          `mcp_tool step '${id}' requires 'serverId' and 'toolName'.`
        );
      }
      const args = normalizeObjectRecord(raw.arguments ?? raw.args);
      return {
        ...base,
        kind: "mcp_tool",
        serverId,
        toolName,
        ...(args ? { arguments: args } : {})
      };
    }
    case "macro": {
      const macroId = typeof raw.macroId === "string" ? raw.macroId.trim() : "";
      if (!macroId) {
        throw new WorkflowValidationError(`macro step '${id}' requires 'macroId'.`);
      }
      const params = normalizeStringRecord(raw.params);
      return {
        ...base,
        kind: "macro",
        macroId,
        ...(params ? { params } : {})
      };
    }
    case "dsl_batch": {
      const commands = Array.isArray(raw.commands)
        ? raw.commands
            .filter((item): item is string => typeof item === "string")
            .map((item) => item.trim())
            .filter(Boolean)
        : [];
      if (commands.length === 0) {
        throw new WorkflowValidationError(`dsl_batch step '${id}' requires non-empty 'commands'.`);
      }
      return {
        ...base,
        kind: "dsl_batch",
        commands
      };
    }
    case "desktop_prompt": {
      const prompt = typeof raw.prompt === "string" ? raw.prompt.trim() : "";
      if (!prompt) {
        throw new WorkflowValidationError(`desktop_prompt step '${id}' requires 'prompt'.`);
      }
      const modeRaw = typeof raw.mode === "string" ? raw.mode.trim() : undefined;
      const mode =
        modeRaw === "drive" ||
        modeRaw === "guide" ||
        modeRaw === "background" ||
        modeRaw === "dry-run"
          ? modeRaw
          : undefined;
      return {
        ...base,
        kind: "desktop_prompt",
        prompt,
        ...(mode ? { mode } : {}),
        ...(typeof raw.app === "string" ? { app: raw.app } : {})
      };
    }
    case "confirm_gate": {
      const message =
        typeof raw.message === "string" && raw.message.trim()
          ? raw.message.trim()
          : "Confirm continuing workflow execution?";
      return {
        ...base,
        kind: "confirm_gate",
        message,
        ...(typeof raw.title === "string" && raw.title.trim() ? { title: raw.title.trim() } : {}),
        ...(typeof raw.timeoutMs === "number" && Number.isFinite(raw.timeoutMs) && raw.timeoutMs > 0
          ? { timeoutMs: Math.round(raw.timeoutMs) }
          : {})
      };
    }
    case "notify": {
      const message = typeof raw.message === "string" ? raw.message : "";
      if (!message.trim()) {
        throw new WorkflowValidationError(`notify step '${id}' requires 'message'.`);
      }
      return {
        ...base,
        kind: "notify",
        message,
        ...(typeof raw.title === "string" && raw.title.trim() ? { title: raw.title.trim() } : {})
      };
    }
  }
}

const TEMPLATE_TOKEN_REGEX = /\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function resolveTemplateVariable(
  token: string,
  prevOutput: string,
  stepOutputs: Readonly<Record<string, string>>,
  vars: Readonly<Record<string, string>>
): string {
  if (token === "prev.output") {
    return prevOutput;
  }
  if (token.startsWith("steps.") && token.endsWith(".output")) {
    const stepId = token.slice("steps.".length, -".output".length);
    if (!stepId || FORBIDDEN_KEYS.has(stepId)) return "";
    return Object.prototype.hasOwnProperty.call(stepOutputs, stepId) ? stepOutputs[stepId] : "";
  }
  if (token.startsWith("vars.")) {
    const key = token.slice("vars.".length);
    if (!key || FORBIDDEN_KEYS.has(key)) return "";
    return Object.prototype.hasOwnProperty.call(vars, key) ? vars[key] : "";
  }
  return "";
}

/**
 * Interpolates {{prev.output}}, {{steps.<stepId>.output}}, and {{vars.<key>}} in a string.
 */
export function interpolateWorkflowString(
  template: string,
  prevOutput: string,
  stepOutputs: Readonly<Record<string, string>>,
  vars: Readonly<Record<string, string>>
): string {
  if (!template.includes("{{")) return template;
  return template.replace(TEMPLATE_TOKEN_REGEX, (_match, expr: string) =>
    resolveTemplateVariable(expr, prevOutput, stepOutputs, vars)
  );
}

function interpolateValue<T>(
  value: T,
  prevOutput: string,
  stepOutputs: Readonly<Record<string, string>>,
  vars: Readonly<Record<string, string>>
): T {
  if (typeof value === "string") {
    return interpolateWorkflowString(value, prevOutput, stepOutputs, vars) as unknown as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) =>
      interpolateValue(item, prevOutput, stepOutputs, vars)
    ) as unknown as T;
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_KEYS.has(k)) continue;
      out[k] = interpolateValue(v, prevOutput, stepOutputs, vars);
    }
    return out as T;
  }
  return value;
}

/**
 * Evaluates a step's lightweight condition against previous step output (or custom source).
 */
export function evaluateStepCondition(
  condition: WorkflowStepCondition | undefined,
  prevOutput: string,
  stepOutputs: Readonly<Record<string, string>>,
  vars: Readonly<Record<string, string>>
): { matched: boolean; reason?: string } {
  if (!condition) return { matched: true };

  const targetText = condition.source
    ? interpolateWorkflowString(condition.source, prevOutput, stepOutputs, vars)
    : prevOutput;

  if (condition.ifContains !== undefined && condition.ifContains.length > 0) {
    const needle = interpolateWorkflowString(condition.ifContains, prevOutput, stepOutputs, vars);
    if (!targetText.toLowerCase().includes(needle.toLowerCase())) {
      return {
        matched: false,
        reason: `Skipped: condition ifContains("${needle}") not met`
      };
    }
  }

  if (condition.ifNotContains !== undefined && condition.ifNotContains.length > 0) {
    const needle = interpolateWorkflowString(
      condition.ifNotContains,
      prevOutput,
      stepOutputs,
      vars
    );
    if (targetText.toLowerCase().includes(needle.toLowerCase())) {
      return {
        matched: false,
        reason: `Skipped: condition ifNotContains("${needle}") matched`
      };
    }
  }

  if (condition.ifRegex !== undefined && condition.ifRegex.trim().length > 0) {
    const regex = parseConditionRegex(condition.ifRegex);
    if (!regex || !regex.test(targetText)) {
      return {
        matched: false,
        reason: `Skipped: condition ifRegex(${condition.ifRegex}) not matched`
      };
    }
  }

  return { matched: true };
}

function normalizeExecutorResult(
  raw: WorkflowStepExecutionResult | string | void
): { ok: boolean; output: string; data?: unknown; error?: string } {
  if (raw === undefined || raw === null) {
    return { ok: true, output: "" };
  }
  if (typeof raw === "string") {
    return { ok: true, output: raw };
  }
  const ok = raw.ok !== false;
  const output =
    typeof raw.output === "string"
      ? raw.output
      : raw.data !== undefined
        ? JSON.stringify(raw.data)
        : "";
  return {
    ok,
    output,
    ...(raw.data !== undefined ? { data: raw.data } : {}),
    ...(raw.error ? { error: raw.error } : {})
  };
}

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(new DOMException("Workflow aborted", "AbortError"));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(new DOMException("Workflow aborted", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener("abort", onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      }
    );
  });
}

function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const name = (err as { name?: string }).name;
  return name === "AbortError";
}

interface PersistedWorkflowsFile {
  version: number;
  workflows: WorkflowDefinition[];
  runs: WorkflowRunResult[];
}

function isWorkflowDefinitionEntry(raw: unknown): raw is WorkflowDefinition {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const rec = raw as Record<string, unknown>;
  if (typeof rec.id !== "string" || typeof rec.name !== "string") return false;
  if (!Array.isArray(rec.steps)) return false;
  // SkillPackWorkflow items have string[] commands and optional string[] steps
  if (Array.isArray(rec.commands) && rec.steps.every((s) => typeof s === "string")) {
    return false;
  }
  return rec.steps.every((s) => Boolean(s && typeof s === "object" && "kind" in (s as object)));
}

function isSkillPackWorkflowEntry(raw: unknown): boolean {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const rec = raw as Record<string, unknown>;
  return Array.isArray(rec.commands) && (!Array.isArray(rec.steps) || rec.steps.every((s) => typeof s === "string"));
}

export class WorkflowEngine {
  readonly filePath: string | null;
  private readonly maxRuns: number;
  private readonly defaultExecutors: WorkflowStepExecutors;
  private readonly activeRunControllers = new Set<AbortController>();
  private workflows: WorkflowDefinition[] = [];
  private runs: WorkflowRunResult[] = [];

  constructor(options: WorkflowEngineOptions = {}) {
    this.filePath = resolveWorkflowsPath(options);
    this.maxRuns = Math.max(1, Math.min(200, Math.floor(options.maxRuns ?? MAX_WORKFLOW_RUNS)));
    this.defaultExecutors = options.executors ?? {};
    this.loadFromDisk();
  }

  private loadFromDisk(): void {
    if (!this.filePath || !fs.existsSync(this.filePath)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, "utf8")) as
        | Partial<PersistedWorkflowsFile>
        | WorkflowDefinition[];
      const rawList = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === "object" && Array.isArray(parsed.workflows)
          ? parsed.workflows
          : [];
      this.workflows = rawList.filter(isWorkflowDefinitionEntry);
      this.runs =
        parsed && !Array.isArray(parsed) && Array.isArray(parsed.runs)
          ? parsed.runs.slice(0, this.maxRuns)
          : [];
    } catch {
      this.workflows = [];
      this.runs = [];
    }
  }

  private flushToDisk(): void {
    if (!this.filePath) return;
    let preservedPackWorkflows: unknown[] = [];
    if (fs.existsSync(this.filePath)) {
      try {
        const existing = JSON.parse(fs.readFileSync(this.filePath, "utf8")) as {
          workflows?: unknown[];
        };
        if (Array.isArray(existing?.workflows)) {
          preservedPackWorkflows = existing.workflows.filter(isSkillPackWorkflowEntry);
        }
      } catch {
        // Ignore unreadable existing file
      }
    }
    const payload = {
      version: 1,
      workflows: [...this.workflows, ...preservedPackWorkflows],
      runs: this.runs.slice(0, this.maxRuns)
    };
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
      fs.writeFileSync(this.filePath, JSON.stringify(payload, null, 2), {
        encoding: "utf8",
        mode: 0o600
      });
      fs.chmodSync(this.filePath, 0o600);
    } catch {
      // Non-fatal persistence error
    }
  }

  /**
   * Aborts all currently executing workflow runs (e.g. on Esc x 2 emergencyStop).
   */
  cancelActiveRuns(reason = "Workflow aborted"): number {
    let count = 0;
    for (const ac of this.activeRunControllers) {
      if (!ac.signal.aborted) {
        ac.abort(new Error(reason));
        count += 1;
      }
    }
    return count;
  }

  listWorkflows(): WorkflowDefinition[] {
    return this.workflows.map((wf) => ({
      ...wf,
      ...(wf.defaultVars ? { defaultVars: { ...wf.defaultVars } } : {}),
      steps: wf.steps.map((s) => ({ ...s }))
    }));
  }

  getWorkflow(id: string): WorkflowDefinition | null {
    const trimmed = typeof id === "string" ? id.trim() : "";
    if (!trimmed) return null;
    const found = this.workflows.find((w) => w.id === trimmed);
    if (!found) return null;
    return {
      ...found,
      ...(found.defaultVars ? { defaultVars: { ...found.defaultVars } } : {}),
      steps: found.steps.map((s) => ({ ...s }))
    };
  }

  saveWorkflow(input: SaveWorkflowInput): WorkflowDefinition {
    const name = typeof input?.name === "string" ? input.name.trim() : "";
    if (!name) {
      throw new WorkflowValidationError("Workflow 'name' is required.");
    }
    if (!Array.isArray(input.steps) || input.steps.length === 0) {
      throw new WorkflowValidationError("Workflow 'steps' must be a non-empty array.");
    }

    const steps = input.steps.map((s, idx) => normalizeWorkflowStep(s, idx));
    const seenIds = new Set<string>();
    for (const s of steps) {
      if (seenIds.has(s.id)) {
        throw new WorkflowValidationError(`Duplicate workflow step id: '${s.id}'`);
      }
      seenIds.add(s.id);
    }

    const now = Date.now();
    const id =
      typeof input.id === "string" && input.id.trim()
        ? input.id.trim()
        : `wf_${now.toString(36)}_${crypto.randomBytes(4).toString("hex")}`;
    const existing = this.workflows.find((w) => w.id === id);
    const defaultVars = normalizeStringRecord(input.defaultVars);
    const description =
      typeof input.description === "string" && input.description.trim()
        ? input.description.trim()
        : undefined;

    const workflow: WorkflowDefinition = {
      id,
      name,
      ...(description ? { description } : {}),
      ...(defaultVars && Object.keys(defaultVars).length > 0 ? { defaultVars } : {}),
      steps,
      createdAt: existing?.createdAt ?? now,
      updatedAt: existing ? Math.max(now, existing.updatedAt + 1) : now
    };

    this.workflows = [
      workflow,
      ...this.workflows.filter((w) => w.id !== workflow.id)
    ];
    this.flushToDisk();
    return this.getWorkflow(workflow.id)!;
  }

  deleteWorkflow(id: string): boolean {
    const trimmed = typeof id === "string" ? id.trim() : "";
    if (!trimmed) return false;
    const before = this.workflows.length;
    this.workflows = this.workflows.filter((w) => w.id !== trimmed);
    if (this.workflows.length < before) {
      this.flushToDisk();
      return true;
    }
    return false;
  }

  listRuns(filter: { workflowId?: string; limit?: number } = {}): WorkflowRunResult[] {
    let list = [...this.runs];
    if (filter.workflowId && filter.workflowId.trim()) {
      const targetId = filter.workflowId.trim();
      list = list.filter((r) => r.workflowId === targetId);
    }
    if (typeof filter.limit === "number" && Number.isFinite(filter.limit) && filter.limit > 0) {
      list = list.slice(0, Math.floor(filter.limit));
    }
    return list;
  }

  private recordRun(result: WorkflowRunResult): void {
    this.runs = [result, ...this.runs].slice(0, this.maxRuns);
    this.flushToDisk();
  }

  async runWorkflow(
    idOrDefinition: string | WorkflowDefinition,
    options: RunWorkflowOptions = {}
  ): Promise<WorkflowRunResult> {
    const workflow =
      typeof idOrDefinition === "string"
        ? this.getWorkflow(idOrDefinition)
        : idOrDefinition;
    if (!workflow) {
      throw new WorkflowValidationError(`Workflow not found: ${String(idOrDefinition)}`);
    }

    const executors: WorkflowStepExecutors = {
      ...this.defaultExecutors,
      ...(options.executors ?? {})
    };
    const mergedVars: Record<string, string> = {
      ...(workflow.defaultVars ?? {}),
      ...(normalizeStringRecord(options.vars) ?? {})
    };

    const runId = `wfrun_${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}`;
    const runStartedAt = Date.now();
    const internalAbort = new AbortController();
    this.activeRunControllers.add(internalAbort);
    const externalSignal = options.signal;
    const onExternalAbort = () => internalAbort.abort(externalSignal?.reason);
    if (externalSignal) {
      if (externalSignal.aborted) {
        internalAbort.abort(externalSignal.reason);
      } else {
        externalSignal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }

    const stepResults: WorkflowStepResult[] = [];
    const stepOutputs: Record<string, string> = Object.create(null);
    let prevOutput = "";
    let finalStatus: WorkflowRunStatus = "completed";
    let abortedAtStepId: string | undefined;
    let runError: string | undefined;

    try {
      for (let i = 0; i < workflow.steps.length; i++) {
        const rawStep = workflow.steps[i];
        const stepStartedAt = Date.now();

        if (internalAbort.signal.aborted) {
          finalStatus = "cancelled";
          abortedAtStepId = rawStep.id;
          runError = "Workflow aborted by signal";
          stepResults.push({
            stepId: rawStep.id,
            kind: rawStep.kind,
            ...(rawStep.name ? { name: rawStep.name } : {}),
            status: "cancelled",
            startedAt: stepStartedAt,
            finishedAt: stepStartedAt,
            durationMs: 0,
            output: "",
            error: runError
          });
          break;
        }

        const condCheck = evaluateStepCondition(
          rawStep.condition,
          prevOutput,
          stepOutputs,
          mergedVars
        );
        if (!condCheck.matched) {
          stepOutputs[rawStep.id] = "";
          stepResults.push({
            stepId: rawStep.id,
            kind: rawStep.kind,
            ...(rawStep.name ? { name: rawStep.name } : {}),
            status: "skipped",
            startedAt: stepStartedAt,
            finishedAt: stepStartedAt,
            durationMs: 0,
            output: "",
            ...(condCheck.reason ? { reason: condCheck.reason } : {})
          });
          continue;
        }

        const resolvedStep = interpolateValue(
          rawStep,
          prevOutput,
          stepOutputs,
          mergedVars
        );
        const ctx: WorkflowStepContext = {
          runId,
          workflow,
          stepIndex: i,
          prevOutput,
          stepOutputs: { ...stepOutputs },
          vars: { ...mergedVars },
          signal: internalAbort.signal
        };

        try {
          if (resolvedStep.kind === "confirm_gate") {
            const gateFn = executors.confirmGate;
            const rawDecision = gateFn
              ? await raceWithAbort(Promise.resolve(gateFn(resolvedStep, ctx)), internalAbort.signal)
              : { approved: false, reason: "No confirmation handler configured" };
            const approved =
              typeof rawDecision === "boolean" ? rawDecision : Boolean(rawDecision?.approved);
            const reason =
              typeof rawDecision === "object" && rawDecision?.reason
                ? rawDecision.reason
                : approved
                  ? "Approved"
                  : "Confirmation rejected by user";
            const stepFinishedAt = Date.now();

            if (!approved) {
              stepOutputs[resolvedStep.id] = "";
              stepResults.push({
                stepId: resolvedStep.id,
                kind: resolvedStep.kind,
                ...(resolvedStep.name ? { name: resolvedStep.name } : {}),
                status: "rejected",
                startedAt: stepStartedAt,
                finishedAt: stepFinishedAt,
                durationMs: stepFinishedAt - stepStartedAt,
                output: "",
                reason,
                error: reason
              });
              finalStatus = "aborted";
              abortedAtStepId = resolvedStep.id;
              runError = reason;
              break;
            }

            stepOutputs[resolvedStep.id] = reason;
            prevOutput = reason;
            stepResults.push({
              stepId: resolvedStep.id,
              kind: resolvedStep.kind,
              ...(resolvedStep.name ? { name: resolvedStep.name } : {}),
              status: "completed",
              startedAt: stepStartedAt,
              finishedAt: stepFinishedAt,
              durationMs: stepFinishedAt - stepStartedAt,
              output: reason,
              reason
            });
            continue;
          }

          let rawOut: WorkflowStepExecutionResult | string | void;
          switch (resolvedStep.kind) {
            case "browser_cdp": {
              if (!executors.browserCdp) {
                throw new Error("Missing executor for step kind 'browser_cdp'");
              }
              rawOut = await raceWithAbort(
                Promise.resolve(executors.browserCdp(resolvedStep, ctx)),
                internalAbort.signal
              );
              break;
            }
            case "ask_screen": {
              if (!executors.askScreen) {
                throw new Error("Missing executor for step kind 'ask_screen'");
              }
              rawOut = await raceWithAbort(
                Promise.resolve(executors.askScreen(resolvedStep, ctx)),
                internalAbort.signal
              );
              break;
            }
            case "mcp_tool": {
              if (!executors.mcpTool) {
                throw new Error("Missing executor for step kind 'mcp_tool'");
              }
              rawOut = await raceWithAbort(
                Promise.resolve(executors.mcpTool(resolvedStep, ctx)),
                internalAbort.signal
              );
              break;
            }
            case "macro": {
              if (!executors.macro) {
                throw new Error("Missing executor for step kind 'macro'");
              }
              rawOut = await raceWithAbort(
                Promise.resolve(executors.macro(resolvedStep, ctx)),
                internalAbort.signal
              );
              break;
            }
            case "dsl_batch": {
              if (!executors.dslBatch) {
                throw new Error("Missing executor for step kind 'dsl_batch'");
              }
              rawOut = await raceWithAbort(
                Promise.resolve(executors.dslBatch(resolvedStep, ctx)),
                internalAbort.signal
              );
              break;
            }
            case "desktop_prompt": {
              if (!executors.desktopPrompt) {
                throw new Error("Missing executor for step kind 'desktop_prompt'");
              }
              rawOut = await raceWithAbort(
                Promise.resolve(executors.desktopPrompt(resolvedStep, ctx)),
                internalAbort.signal
              );
              break;
            }
            case "notify": {
              if (executors.notify) {
                rawOut = await raceWithAbort(
                  Promise.resolve(executors.notify(resolvedStep, ctx)),
                  internalAbort.signal
                );
              } else {
                const res = await raceWithAbort(
                  sendMacOSNotification(
                    resolvedStep.title ?? `OpenDive · ${workflow.name}`,
                    resolvedStep.message
                  ),
                  internalAbort.signal
                );
                rawOut = {
                  ok: res.ok,
                  output: resolvedStep.message,
                  ...(res.error ? { error: res.error } : {})
                };
              }
              break;
            }
          }

          const normalized = normalizeExecutorResult(rawOut);
          const stepFinishedAt = Date.now();
          if (!normalized.ok) {
            const errMsg = normalized.error ?? `Step '${resolvedStep.id}' failed`;
            stepOutputs[resolvedStep.id] = normalized.output;
            stepResults.push({
              stepId: resolvedStep.id,
              kind: resolvedStep.kind,
              ...(resolvedStep.name ? { name: resolvedStep.name } : {}),
              status: "failed",
              startedAt: stepStartedAt,
              finishedAt: stepFinishedAt,
              durationMs: stepFinishedAt - stepStartedAt,
              output: normalized.output,
              ...(normalized.data !== undefined ? { data: normalized.data } : {}),
              error: errMsg
            });
            if (!resolvedStep.continueOnError) {
              finalStatus = "failed";
              abortedAtStepId = resolvedStep.id;
              runError = errMsg;
              break;
            }
            continue;
          }

          stepOutputs[resolvedStep.id] = normalized.output;
          prevOutput = normalized.output;
          stepResults.push({
            stepId: resolvedStep.id,
            kind: resolvedStep.kind,
            ...(resolvedStep.name ? { name: resolvedStep.name } : {}),
            status: "completed",
            startedAt: stepStartedAt,
            finishedAt: stepFinishedAt,
            durationMs: stepFinishedAt - stepStartedAt,
            output: normalized.output,
            ...(normalized.data !== undefined ? { data: normalized.data } : {})
          });
        } catch (err) {
          const stepFinishedAt = Date.now();
          if (isAbortError(err) || internalAbort.signal.aborted) {
            const msg = "Workflow aborted by signal";
            stepResults.push({
              stepId: resolvedStep.id,
              kind: resolvedStep.kind,
              ...(resolvedStep.name ? { name: resolvedStep.name } : {}),
              status: "cancelled",
              startedAt: stepStartedAt,
              finishedAt: stepFinishedAt,
              durationMs: stepFinishedAt - stepStartedAt,
              output: "",
              error: msg
            });
            finalStatus = "cancelled";
            abortedAtStepId = resolvedStep.id;
            runError = msg;
            break;
          }

          const errMsg = err instanceof Error ? err.message : String(err);
          stepOutputs[resolvedStep.id] = "";
          stepResults.push({
            stepId: resolvedStep.id,
            kind: resolvedStep.kind,
            ...(resolvedStep.name ? { name: resolvedStep.name } : {}),
            status: "failed",
            startedAt: stepStartedAt,
            finishedAt: stepFinishedAt,
            durationMs: stepFinishedAt - stepStartedAt,
            output: "",
            error: errMsg
          });
          if (!resolvedStep.continueOnError) {
            finalStatus = "failed";
            abortedAtStepId = resolvedStep.id;
            runError = errMsg;
            break;
          }
        }
      }
    } finally {
      this.activeRunControllers.delete(internalAbort);
      if (externalSignal) {
        externalSignal.removeEventListener("abort", onExternalAbort);
      }
    }

    const runFinishedAt = Date.now();
    const result: WorkflowRunResult = {
      runId,
      workflowId: workflow.id,
      workflowName: workflow.name,
      status: finalStatus,
      ok: finalStatus === "completed",
      startedAt: runStartedAt,
      finishedAt: runFinishedAt,
      durationMs: runFinishedAt - runStartedAt,
      vars: mergedVars,
      steps: stepResults,
      finalOutput: prevOutput,
      ...(abortedAtStepId ? { abortedAtStepId } : {}),
      ...(runError ? { error: runError } : {})
    };

    this.recordRun(result);
    return result;
  }
}
