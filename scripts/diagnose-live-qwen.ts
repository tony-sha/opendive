import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import { LiveCompanionAgent } from "../src/providers/live/live-agent.js";
import { DEFAULT_QWEN_OMNI_MODEL } from "../src/providers/live/qwen-omni-live.js";
import { parseRealtimeStyleServerEvents } from "../src/providers/live/types.js";
import type {
  LiveEvent,
  LiveWebSocketConnectOptions,
  LiveWebSocketFactory
} from "../src/providers/live/types.js";

const DEFAULT_STATE_FILE = path.join(
  os.homedir(),
  "Library",
  "Application Support",
  "OpenDive",
  "state.json"
);
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const TEST_ICON_PATH = path.resolve(SCRIPT_DIR, "..", "docs", "assets", "icon.png");
const PUBLIC_TEST_TEXT =
  "这是一条公开合成测试消息。请只用一句中文回复“OpenDive Live 文本链路测试正常”，不要调用工具。";

type ScenarioName = "init" | "text" | "image";

interface CliOptions {
  model: string;
  scenario: "all" | ScenarioName;
  stateFile: string;
  readyTimeoutMs: number;
  turnTimeoutMs: number;
  initObserveMs: number;
  imageObserveMs: number;
}

interface AuthorizedQwenConfig {
  apiKey: string;
  apiKeySource: string;
  stateFileRead: boolean;
  language: string;
  branchBaseUrl?: string;
  baseUrlOverridePresent: boolean;
}

interface StatusSnapshot {
  atMs: number;
  phase: string;
  active: boolean;
  state: string;
  model: string | null;
  micEnabled: boolean;
  framesSent: number;
  framesSkipped: number;
  audioChunksSent: number;
  lastError?: string;
}

interface UpstreamErrorRecord {
  atMs: number;
  code?: string;
  message: string;
  source?: "typed" | "untyped";
}

interface UntypedEventRecord {
  atMs: number;
  topLevelKeys: string[];
  nestedObjectKeys: Record<string, string[]>;
  errorFields: Array<{
    path: string;
    field: string;
    value: string;
  }>;
  requestIdPresent: boolean;
  adapterParsedEventCount: number;
}

interface ProbeResult {
  scenario: ScenarioName;
  model: string;
  language: string;
  auth: {
    apiKeySource: string;
    stateFileRead: boolean;
    baseUrlOverridePresent: boolean;
  };
  timingMs: Record<string, number | null>;
  ready: boolean;
  sessionUpdatedObserved: boolean;
  statuses: StatusSnapshot[];
  upstream: {
    eventCounts: Record<string, number>;
    errors: UpstreamErrorRecord[];
    untypedEvents: UntypedEventRecord[];
    close: { atMs: number; code?: number; reason?: string } | null;
  };
  agent: {
    eventCounts: Record<string, number>;
    errors: Array<{ atMs: number; code?: string; message: string }>;
    closed: { atMs: number; code?: number; reason?: string } | null;
    toolCalls: Array<{ atMs: number; name: string }>;
  };
  response: {
    text: string;
    textChars: number;
    audioChunks: number;
    audioBytes: number;
    audioDurationMs: number;
    sampleRatesHz: number[];
  };
  action?: {
    kind: "text" | "image";
    invokedAtMs: number;
    accepted?: boolean;
    imageBytes?: number;
    imageWidth?: number;
    imageHeight?: number;
    mimeType?: string;
  };
  outcome: {
    completionReason: string;
    timedOut: boolean;
    error?: string;
  };
}

function printHelp(): void {
  console.log(`OpenDive Qwen Live isolated diagnostic

Usage:
  npx tsx scripts/diagnose-live-qwen.ts [options]

Options:
  --model <id>               Qwen realtime model
                             (default: ${DEFAULT_QWEN_OMNI_MODEL})
  --scenario <name>          all | init | text | image (default: all)
  --state-file <path>        Existing OpenDive state.json to read
  --ready-timeout-ms <ms>    Wait for upstream session.updated (default: 8000)
  --turn-timeout-ms <ms>     Wait for a text response to settle (default: 12000)
  --init-observe-ms <ms>     Idle observation after session.updated (default: 3000)
  --image-observe-ms <ms>    Observation after one image frame (default: 3000)
  --help                     Show this help

The script reads an existing authorized DashScope key from OpenDive state or
DASHSCOPE_API_KEY/QWEN_API_KEY. It never prints keys or raw upstream payloads,
never captures the desktop, never opens microphone input, and never connects to
the running OpenDive service.
`);
}

function parseDuration(raw: string, flag: string): number {
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 100 || parsed > 60_000) {
    throw new Error(`${flag} must be a number between 100 and 60000`);
  }
  return Math.round(parsed);
}

function parseArgs(argv: string[]): CliOptions | null {
  const envStateFile = process.env.OPENDIVE_STATE_PATH?.trim();
  const options: CliOptions = {
    model: DEFAULT_QWEN_OMNI_MODEL,
    scenario: "all",
    stateFile: envStateFile || DEFAULT_STATE_FILE,
    readyTimeoutMs: 8_000,
    turnTimeoutMs: 12_000,
    initObserveMs: 3_000,
    imageObserveMs: 3_000
  };

  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === "--help" || flag === "-h") return null;
    const value = argv[i + 1];
    if (!value || value.startsWith("--")) {
      throw new Error(`Missing value for ${flag}`);
    }
    i += 1;
    switch (flag) {
      case "--model":
        options.model = value.trim();
        if (!options.model) throw new Error("--model cannot be empty");
        break;
      case "--scenario":
        if (value !== "all" && value !== "init" && value !== "text" && value !== "image") {
          throw new Error("--scenario must be one of: all, init, text, image");
        }
        options.scenario = value;
        break;
      case "--state-file":
        options.stateFile = path.resolve(value);
        break;
      case "--ready-timeout-ms":
        options.readyTimeoutMs = parseDuration(value, flag);
        break;
      case "--turn-timeout-ms":
        options.turnTimeoutMs = parseDuration(value, flag);
        break;
      case "--init-observe-ms":
        options.initObserveMs = parseDuration(value, flag);
        break;
      case "--image-observe-ms":
        options.imageObserveMs = parseDuration(value, flag);
        break;
      default:
        throw new Error(`Unknown option: ${flag}`);
    }
  }
  return options;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function cleanString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function loadAuthorizedQwenConfig(stateFile: string): AuthorizedQwenConfig {
  let settings: Record<string, unknown> = {};
  let stateFileRead = false;
  try {
    const parsed = JSON.parse(fs.readFileSync(stateFile, "utf8")) as unknown;
    settings = asRecord(asRecord(parsed).settings);
    stateFileRead = true;
  } catch {
    settings = {};
  }

  const providerKeys = asRecord(settings.providerKeys);
  const candidates: Array<[string, unknown]> = [
    ["settings.providerKeys.dashscope", providerKeys.dashscope],
    ["settings.providerKeys.qwen", providerKeys.qwen],
    ["env.DASHSCOPE_API_KEY", process.env.DASHSCOPE_API_KEY],
    ["env.QWEN_API_KEY", process.env.QWEN_API_KEY]
  ];
  const selected = candidates.find(([, value]) => cleanString(value).length > 0);
  const apiKey = selected ? cleanString(selected[1]) : "";
  if (!apiKey) {
    throw new Error(
      "No authorized Qwen/DashScope key found in OpenDive state or supported environment variables."
    );
  }

  const language = cleanString(settings.language) || "zh-CN";
  const branchBaseUrl = process.env.DASHSCOPE_REALTIME_BASE_URL?.trim() || undefined;
  return {
    apiKey,
    apiKeySource: selected?.[0] ?? "unknown",
    stateFileRead,
    language,
    branchBaseUrl,
    baseUrlOverridePresent: Boolean(branchBaseUrl)
  };
}

function sanitizeText(raw: string, apiKey: string, maxLength = 2_000): string {
  let text = raw;
  if (apiKey) {
    text = text.split(apiKey).join("[REDACTED]");
  }
  text = text
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{6,}/gi, "Bearer [REDACTED]")
    .replace(/\bsk-[A-Za-z0-9_-]{6,}\b/g, "[REDACTED]")
    .replace(
      /\b(api[_-]?key|access[_-]?token|authorization)\b\s*[:=]\s*\S+/gi,
      "$1=[REDACTED]"
    )
    .replace(/https?:\/\/[^/\s@]+@/gi, "https://[REDACTED]@");
  return text.length > maxLength ? `${text.slice(0, maxLength)}…` : text;
}

function messageFromUnknown(value: unknown): string {
  if (value instanceof Error) return value.message;
  if (typeof value === "string") return value;
  return String(value ?? "");
}

const SAFE_SCHEMA_KEY = /^[A-Za-z0-9_.-]{1,64}$/;
const ERROR_FIELD_NAMES = new Set([
  "error",
  "code",
  "message",
  "msg",
  "reason",
  "status",
  "status_code",
  "statusCode",
  "type",
  "param",
  "category"
]);
const REQUEST_ID_FIELD_NAMES = new Set(["request_id", "requestId"]);

function safeSchemaKey(raw: string, apiKey: string): string {
  const sanitized = sanitizeText(raw, apiKey, 80);
  return SAFE_SCHEMA_KEY.test(sanitized) ? sanitized : "<other-key>";
}

function describeUntypedPayload(
  payload: Record<string, unknown>,
  parsedEventCount: number,
  atMs: number,
  apiKey: string
): UntypedEventRecord {
  const topLevelKeys = Object.keys(payload)
    .map((key) => safeSchemaKey(key, apiKey))
    .sort();
  const nestedObjectKeys: Record<string, string[]> = {};
  const errorFields: UntypedEventRecord["errorFields"] = [];
  let requestIdPresent = false;

  const walk = (value: unknown, pathParts: string[], depth: number): void => {
    if (depth > 4 || errorFields.length >= 40) return;
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) return;

    const record = value as Record<string, unknown>;
    for (const [rawKey, child] of Object.entries(record)) {
      const key = safeSchemaKey(rawKey, apiKey);
      const nextPath = [...pathParts, key];
      if (REQUEST_ID_FIELD_NAMES.has(rawKey)) {
        requestIdPresent = true;
      }
      if (
        ERROR_FIELD_NAMES.has(rawKey) &&
        (typeof child === "string" ||
          typeof child === "number" ||
          typeof child === "boolean")
      ) {
        errorFields.push({
          path: nextPath.join("."),
          field: key,
          value: sanitizeText(String(child), apiKey, 500)
        });
      }
      if (child && typeof child === "object" && !Array.isArray(child)) {
        const childKeys = Object.keys(child as Record<string, unknown>)
          .map((item) => safeSchemaKey(item, apiKey))
          .sort();
        if (Object.keys(nestedObjectKeys).length < 12) {
          nestedObjectKeys[nextPath.join(".")] = childKeys;
        }
        walk(child, nextPath, depth + 1);
      }
    }
  };

  walk(payload, [], 0);
  return {
    atMs,
    topLevelKeys,
    nestedObjectKeys,
    errorFields,
    requestIdPresent,
    adapterParsedEventCount: parsedEventCount
  };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntil(
  predicate: () => boolean,
  timeoutMs: number
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await delay(25);
  }
  return predicate();
}

class ProbeCollector {
  private readonly startedAt = Date.now();
  private readonly apiKey: string;
  readonly eventCounts: Record<string, number> = {};
  readonly upstreamErrors: UpstreamErrorRecord[] = [];
  readonly untypedEvents: UntypedEventRecord[] = [];
  readonly agentErrors: Array<{ atMs: number; code?: string; message: string }> = [];
  readonly agentEventCounts: Record<string, number> = {};
  readonly toolCalls: Array<{ atMs: number; name: string }> = [];
  readonly sampleRates = new Set<number>();
  sessionUpdatedAt: number | null = null;
  responseDoneAt: number | null = null;
  firstAssistantTextAt: number | null = null;
  firstAudioAt: number | null = null;
  upstreamClosed: { atMs: number; code?: number; reason?: string } | null = null;
  agentClosed: { atMs: number; code?: number; reason?: string } | null = null;
  assistantText = "";
  audioChunks = 0;
  audioBytes = 0;
  audioDurationMs = 0;

  constructor(apiKey: string) {
    this.apiKey = apiKey;
  }

  nowMs(): number {
    return Date.now() - this.startedAt;
  }

  makeWsFactory(): LiveWebSocketFactory {
    return (url: string, options?: LiveWebSocketConnectOptions) => {
      const ws = new WebSocket(url, {
        headers: options?.headers,
        handshakeTimeout: options?.handshakeTimeoutMs ?? 8_000
      });
      ws.on("message", (raw) => this.recordUpstreamMessage(raw));
      ws.on("close", (code, reason) => {
        this.upstreamClosed = {
          atMs: this.nowMs(),
          ...(typeof code === "number" ? { code } : {}),
          ...(reason?.length
            ? { reason: sanitizeText(reason.toString(), this.apiKey, 500) }
            : {})
        };
      });
      ws.on("error", () => {
        // The adapter owns error reporting; this listener prevents an unhandled error event.
      });
      return ws;
    };
  }

  private recordUpstreamMessage(raw: unknown): void {
    let text = "";
    if (typeof raw === "string") {
      text = raw;
    } else if (Buffer.isBuffer(raw)) {
      text = raw.toString("utf8");
    } else if (Array.isArray(raw)) {
      text = Buffer.concat(raw as Buffer[]).toString("utf8");
    } else {
      text = String(raw ?? "");
    }

    let payload: Record<string, unknown>;
    try {
      payload = asRecord(JSON.parse(text));
    } catch {
      const count = (this.eventCounts["<non-json>"] ?? 0) + 1;
      this.eventCounts["<non-json>"] = count;
      return;
    }

    const rawType = cleanString(payload.type);
    if (!rawType) {
      const parsedEventCount = parseRealtimeStyleServerEvents(payload, [
        this.apiKey
      ]).length;
      const summary = describeUntypedPayload(
        payload,
        parsedEventCount,
        this.nowMs(),
        this.apiKey
      );
      this.untypedEvents.push(summary);
      this.eventCounts["<missing-type>"] =
        (this.eventCounts["<missing-type>"] ?? 0) + 1;
      const codeField = summary.errorFields.find(
        (item) => item.field === "code" || item.path.endsWith(".code")
      );
      const messageField = summary.errorFields.find(
        (item) =>
          item.field === "message" ||
          item.field === "msg" ||
          item.path.endsWith(".message") ||
          item.path.endsWith(".msg")
      );
      if (codeField || messageField) {
        this.upstreamErrors.push({
          atMs: summary.atMs,
          ...(codeField ? { code: codeField.value } : {}),
          message:
            messageField?.value ||
            "Untyped upstream event carried an error code without a message.",
          source: "untyped"
        });
      }
      return;
    }

    const type = sanitizeText(rawType, this.apiKey, 120);
    this.eventCounts[type] = (this.eventCounts[type] ?? 0) + 1;
    if (type === "session.updated" && this.sessionUpdatedAt === null) {
      this.sessionUpdatedAt = this.nowMs();
    }
    if (type === "response.done" && this.responseDoneAt === null) {
      this.responseDoneAt = this.nowMs();
    }
    if (type === "error") {
      const errObject = asRecord(payload.error ?? payload);
      const rawMessage =
        cleanString(errObject.message) ||
        cleanString(payload.message) ||
        "Upstream error";
      const code =
        cleanString(errObject.code) ||
        cleanString(payload.code) ||
        undefined;
      this.upstreamErrors.push({
        atMs: this.nowMs(),
        ...(code ? { code: sanitizeText(code, this.apiKey, 120) } : {}),
        message: sanitizeText(rawMessage, this.apiKey, 1_000),
        source: "typed"
      });
    }
  }

  recordAgentEvent(event: LiveEvent): void {
    this.agentEventCounts[event.type] =
      (this.agentEventCounts[event.type] ?? 0) + 1;

    if (event.type === "assistant_text") {
      if (event.final && event.text.trim()) {
        this.assistantText = event.text;
      } else {
        this.assistantText += event.text;
      }
      if (this.firstAssistantTextAt === null && event.text.length > 0) {
        this.firstAssistantTextAt = this.nowMs();
      }
      return;
    }
    if (event.type === "audio_out") {
      const bytes = Buffer.from(event.audioBase64, "base64").length;
      this.audioChunks += 1;
      this.audioBytes += bytes;
      this.sampleRates.add(event.sampleRateHz);
      if (event.sampleRateHz > 0) {
        this.audioDurationMs +=
          ((bytes / 2) / event.sampleRateHz) * 1_000;
      }
      if (this.firstAudioAt === null) {
        this.firstAudioAt = this.nowMs();
      }
      return;
    }
    if (event.type === "error") {
      const clean = sanitizeText(event.message, this.apiKey, 1_000);
      this.agentErrors.push({
        atMs: this.nowMs(),
        ...(event.code ? { code: sanitizeText(event.code, this.apiKey, 120) } : {}),
        message: clean
      });
      return;
    }
    if (event.type === "closed" && !this.agentClosed) {
      this.agentClosed = {
        atMs: this.nowMs(),
        ...(event.code !== undefined ? { code: event.code } : {}),
        ...(event.reason
          ? { reason: sanitizeText(event.reason, this.apiKey, 500) }
          : {})
      };
      return;
    }
    if (event.type === "tool_call") {
      this.toolCalls.push({
        atMs: this.nowMs(),
        name: sanitizeText(event.name, this.apiKey, 120)
      });
    }
  }

  hasTerminalEvent(): boolean {
    return Boolean(this.upstreamClosed || this.agentClosed);
  }

  snapshot() {
    return {
      upstreamEventCounts: { ...this.eventCounts },
      upstreamErrors: this.upstreamErrors.map((item) => ({ ...item })),
      untypedEvents: this.untypedEvents.map((item) => ({
        ...item,
        topLevelKeys: [...item.topLevelKeys],
        nestedObjectKeys: Object.fromEntries(
          Object.entries(item.nestedObjectKeys).map(([key, values]) => [
            key,
            [...values]
          ])
        ),
        errorFields: item.errorFields.map((field) => ({ ...field }))
      })),
      agentEventCounts: { ...this.agentEventCounts },
      agentErrors: this.agentErrors.map((item) => ({ ...item })),
      agentClosed: this.agentClosed ? { ...this.agentClosed } : null,
      upstreamClosed: this.upstreamClosed ? { ...this.upstreamClosed } : null,
      toolCalls: this.toolCalls.map((item) => ({ ...item })),
      sampleRatesHz: [...this.sampleRates].sort((a, b) => a - b),
      sessionUpdatedAt: this.sessionUpdatedAt,
      responseDoneAt: this.responseDoneAt,
      firstAssistantTextAt: this.firstAssistantTextAt,
      firstAudioAt: this.firstAudioAt,
      assistantText: this.assistantText,
      audioChunks: this.audioChunks,
      audioBytes: this.audioBytes,
      audioDurationMs: this.audioDurationMs,
      finishedAtMs: this.nowMs()
    };
  }
}

function snapshotStatus(
  agent: LiveCompanionAgent,
  phase: string,
  startedAt: number,
  apiKey: string
): StatusSnapshot {
  const status = agent.getStatus();
  return {
    atMs: Date.now() - startedAt,
    phase,
    active: status.active,
    state: status.state,
    model: status.model,
    micEnabled: status.micEnabled,
    framesSent: status.framesSent,
    framesSkipped: status.framesSkipped,
    audioChunksSent: status.audioChunksSent,
    ...(status.lastError
      ? { lastError: sanitizeText(status.lastError, apiKey, 1_000) }
      : {})
  };
}

function parsePngDimensions(bytes: Buffer): { width?: number; height?: number } {
  const pngSignature = "89504e470d0a1a0a";
  if (bytes.length < 24 || bytes.subarray(0, 8).toString("hex") !== pngSignature) {
    return {};
  }
  return {
    width: bytes.readUInt32BE(16),
    height: bytes.readUInt32BE(20)
  };
}

async function runScenario(
  scenario: ScenarioName,
  options: CliOptions,
  config: AuthorizedQwenConfig
): Promise<ProbeResult> {
  const starterAt = Date.now();
  const collector = new ProbeCollector(config.apiKey);
  const wsFactory = collector.makeWsFactory();
  const agent = new LiveCompanionAgent({
    wsFactory
  });
  const unsubscribe = agent.onEvent((event) => collector.recordAgentEvent(event));
  const statuses: StatusSnapshot[] = [];
  let captured: ReturnType<ProbeCollector["snapshot"]> | null = null;
  let action: ProbeResult["action"];
  let startError: string | undefined;
  let completionReason = "completed";
  let timedOut = false;
  let imageBytes: number | undefined;

  try {
    try {
      await agent.start({
        provider: "qwen-omni-realtime",
        apiKey: config.apiKey,
        model: options.model,
        language: config.language,
        ...(config.branchBaseUrl ? { baseUrl: config.branchBaseUrl } : {}),
        wsFactory
      });
      statuses.push(snapshotStatus(agent, "after-start", starterAt, config.apiKey));
    } catch (err) {
      startError = sanitizeText(messageFromUnknown(err), config.apiKey, 1_000);
      completionReason = "start-error";
      statuses.push(snapshotStatus(agent, "after-start-error", starterAt, config.apiKey));
    }

    if (!startError) {
      await waitUntil(
        () => collector.sessionUpdatedAt !== null || collector.hasTerminalEvent(),
        options.readyTimeoutMs
      );
      if (collector.sessionUpdatedAt !== null) {
        statuses.push(snapshotStatus(agent, "session-updated", starterAt, config.apiKey));
      }

      if (collector.sessionUpdatedAt === null) {
        completionReason = collector.hasTerminalEvent()
          ? "terminal-before-ready"
          : "ready-timeout";
        timedOut = completionReason === "ready-timeout";
      } else if (scenario === "init") {
        const sawEvent = await waitUntil(
          () => collector.hasTerminalEvent() || collector.responseDoneAt !== null,
          options.initObserveMs
        );
        if (sawEvent) {
          completionReason = collector.hasTerminalEvent()
            ? "terminal-during-observe"
            : "unexpected-response";
        } else {
          completionReason = "observed-clean";
        }
        statuses.push(snapshotStatus(agent, "end", starterAt, config.apiKey));
      } else if (scenario === "text") {
        const invokedAtMs = collector.nowMs();
        action = { kind: "text", invokedAtMs };
        try {
          await agent.sendText(PUBLIC_TEST_TEXT);
          statuses.push(snapshotStatus(agent, "after-send-text", starterAt, config.apiKey));
        } catch (err) {
          startError = sanitizeText(messageFromUnknown(err), config.apiKey, 1_000);
          completionReason = "send-error";
        }

        if (!startError) {
          const completed = await waitUntil(
            () => collector.responseDoneAt !== null || collector.hasTerminalEvent(),
            options.turnTimeoutMs
          );
          if (completed && !collector.hasTerminalEvent()) {
            await delay(100);
          }
          if (collector.hasTerminalEvent()) {
            completionReason = "terminal";
          } else if (collector.responseDoneAt !== null) {
            completionReason = "response-done";
          } else {
            completionReason = "turn-timeout";
            timedOut = true;
          }
          statuses.push(snapshotStatus(agent, "end", starterAt, config.apiKey));
        }
      } else {
        try {
          const image = fs.readFileSync(TEST_ICON_PATH);
          const dimensions = parsePngDimensions(image);
          imageBytes = image.length;
          const invokedAtMs = collector.nowMs();
          const accepted = await agent.pushVideoFrame({
            data: `data:image/png;base64,${image.toString("base64")}`,
            mimeType: "image/png"
          });
          action = {
            kind: "image",
            invokedAtMs,
            accepted,
            imageBytes,
            mimeType: "image/png",
            ...dimensions
          };
          statuses.push(snapshotStatus(agent, "after-push-image", starterAt, config.apiKey));

          const sawCompletion = await waitUntil(
            () => collector.responseDoneAt !== null || collector.hasTerminalEvent(),
            options.imageObserveMs
          );
          if (collector.hasTerminalEvent()) {
            completionReason = "terminal";
          } else if (collector.responseDoneAt !== null) {
            completionReason = "response-done";
          } else {
            completionReason = sawCompletion ? "observed-clean" : "observed-no-error";
          }
          statuses.push(snapshotStatus(agent, "end", starterAt, config.apiKey));
        } catch (err) {
          startError = sanitizeText(messageFromUnknown(err), config.apiKey, 1_000);
          completionReason = "image-read-error";
          statuses.push(snapshotStatus(agent, "image-read-error", starterAt, config.apiKey));
        }
      }
    }
  } finally {
    captured = collector.snapshot();
    try {
      await agent.stop("isolated_diagnostic_complete");
    } catch {
      // Preserve the primary diagnostic result.
    }
    unsubscribe();
  }

  const resultState = captured ?? collector.snapshot();
  return {
    scenario,
    model: options.model,
    language: config.language,
    auth: {
      apiKeySource: config.apiKeySource,
      stateFileRead: config.stateFileRead,
      baseUrlOverridePresent: config.baseUrlOverridePresent
    },
    timingMs: {
      startReturned: statuses.find((item) => item.phase === "after-start")?.atMs ?? null,
      sessionUpdated: resultState.sessionUpdatedAt,
      actionInvoked: action?.invokedAtMs ?? null,
      firstAssistantText: resultState.firstAssistantTextAt,
      firstAudio: resultState.firstAudioAt,
      responseDone: resultState.responseDoneAt,
      finished: resultState.finishedAtMs
    },
    ready: resultState.sessionUpdatedAt !== null,
    sessionUpdatedObserved: resultState.sessionUpdatedAt !== null,
    statuses,
    upstream: {
      eventCounts: resultState.upstreamEventCounts,
      errors: resultState.upstreamErrors,
      untypedEvents: resultState.untypedEvents,
      close: resultState.upstreamClosed
    },
    agent: {
      eventCounts: resultState.agentEventCounts,
      errors: resultState.agentErrors,
      closed: resultState.agentClosed,
      toolCalls: resultState.toolCalls
    },
    response: {
      text: sanitizeText(resultState.assistantText, config.apiKey, 4_000),
      textChars: resultState.assistantText.length,
      audioChunks: resultState.audioChunks,
      audioBytes: resultState.audioBytes,
      audioDurationMs: Math.round(resultState.audioDurationMs),
      sampleRatesHz: resultState.sampleRatesHz
    },
    ...(action ? { action } : {}),
    outcome: {
      completionReason,
      timedOut,
      ...(startError ? { error: startError } : {})
    }
  };
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  if (!options) {
    printHelp();
    return;
  }
  const config = loadAuthorizedQwenConfig(options.stateFile);
  const scenarios: ScenarioName[] =
    options.scenario === "all"
      ? ["init", "text", "image"]
      : [options.scenario];

  for (const scenario of scenarios) {
    const result = await runScenario(scenario, options, config);
    console.log(JSON.stringify(result, null, 2));
  }
}

main().catch((err) => {
  const safeMessage = sanitizeText(messageFromUnknown(err), "", 1_000);
  console.error(`diagnostic-error: ${safeMessage}`);
  process.exitCode = 1;
});
