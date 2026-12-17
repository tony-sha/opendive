// Dynamic Multi-Subscription Model Discovery & Source Grouping
// Probes Magpie gateway, Magpie CLI accounts/providers, local client metadata (~/.codex, ~/.claude,
// ~/.gemini, ~/.dsh), and direct provider APIs (when keys are present).
// Strictly redacts/excludes all API keys, OAuth tokens, refresh tokens, cookies, and PII/emails.

import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { OpenDiveSettings } from "../core/types.js";
import { joinUrlPath, proxyFetch, sanitizeStatusText } from "./http.js";

const execFileAsync = promisify(execFile);

export type ProviderSourceId =
  | "chatgpt"
  | "claude"
  | "agy"
  | "deepseek"
  | "magpie"
  | "custom";

export type ProviderSourceStatus =
  | "connected"
  | "disabled"
  | "unconfigured"
  | "unavailable";

export interface ProviderDescriptor {
  spec: string;
  label: string;
  requiresKey: boolean;
  configured: boolean;
  sourceId?: ProviderSourceId;
  modelId?: string;
  ownedBy?: string;
  contextWindow?: number;
  supportsVision?: boolean;
  viaMagpie?: boolean;
  viaCustomGateway?: boolean;
}

export interface ProviderSourceGroup {
  id: ProviderSourceId;
  label: string;
  status: ProviderSourceStatus;
  statusDetail: string;
  models: ProviderDescriptor[];
}

export interface ProviderCatalog {
  sources: ProviderSourceGroup[];
  models: ProviderDescriptor[];
  fetchedAt: number;
  magpieBaseUrl: string | null;
  magpieReachable: boolean;
  totalModels: number;
}

export interface DiscoveryFs {
  existsSync(p: string): boolean;
  readFileSync(p: string, encoding: BufferEncoding): string;
}

export type ExecCommandFn = (
  cmd: string,
  args: string[],
  timeoutMs: number
) => Promise<{ stdout: string; stderr: string }>;

export interface DiscoveryOptions {
  env?: NodeJS.ProcessEnv;
  settings?: Partial<OpenDiveSettings>;
  homeDir?: string;
  fetchImpl?: typeof fetch;
  execCommand?: ExecCommandFn;
  fsImpl?: DiscoveryFs;
  timeoutMs?: number;
  cacheTtlMs?: number;
  forceRefresh?: boolean;
}

interface MagpieAccountSummary {
  agent: string;
  active: boolean;
  on: boolean;
  plan?: string;
  error?: string;
}

interface MagpieProviderCliSummary {
  id: string;
  label: string;
  state: "signed_in" | "switched_off" | "not_signed_in" | "unknown";
  modelsSummary?: string;
  enableHint?: string;
}

interface DshModelMeta {
  id: string;
  name: string;
  contextWindow?: number;
  supportsVision: boolean;
}

interface LocalMetadataSnapshot {
  magpieGatewayAddr?: string;
  codexLocalAuth: boolean;
  codexAuthMode?: string;
  claudeLocalDir: boolean;
  geminiLocalDir: boolean;
  dshExists: boolean;
  dshModels: Map<string, DshModelMeta>;
}

const DEFAULT_CACHE_TTL_MS = 30_000;
const DEFAULT_LOCAL_TIMEOUT_MS = 2_000;
const DEFAULT_REMOTE_TIMEOUT_MS = 6_000;

let cachedCatalog: { catalog: ProviderCatalog; expiresAt: number; key: string } | null = null;
let inFlightDiscovery: { promise: Promise<ProviderCatalog>; key: string } | null = null;
let lastDiscoveredMagpieBaseUrl: string | null = null;

export function getDiscoveredMagpieBaseUrl(): string | null {
  return lastDiscoveredMagpieBaseUrl;
}

export function clearProviderCatalogCache(): void {
  cachedCatalog = null;
  inFlightDiscovery = null;
  lastDiscoveredMagpieBaseUrl = null;
}

export function getCachedProviderCatalog(): ProviderCatalog | null {
  if (!cachedCatalog) return null;
  return cachedCatalog.catalog;
}

export { sanitizeStatusText };

export function normalizeV1BaseUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    const cleanPath = parsed.pathname.replace(/\/+$/, "");
    if (
      /\/v\d+(?:beta)?$/i.test(cleanPath) ||
      /\/openai(?:\/deployments\/[^/]+)?$/i.test(cleanPath)
    ) {
      parsed.pathname = cleanPath || "/";
    } else {
      parsed.pathname = `${cleanPath}/v1`;
    }
    return parsed.toString().replace(/\/+$/, "");
  } catch {
    const qIdx = trimmed.indexOf("?");
    const basePart = (qIdx === -1 ? trimmed : trimmed.slice(0, qIdx)).replace(/\/+$/, "");
    const queryPart = qIdx === -1 ? "" : trimmed.slice(qIdx);
    if (
      /\/v\d+(?:beta)?$/i.test(basePart) ||
      /\/openai(?:\/deployments\/[^/]+)?$/i.test(basePart)
    ) {
      return `${basePart}${queryPart}`;
    }
    return `${basePart}/v1${queryPart}`;
  }
}

export function isLocalGatewayUrl(raw?: string): boolean {
  if (!raw) return false;
  return (
    /^https?:\/\/(127\.0\.0\.1|localhost|0\.0\.0\.0|\[::1\])(:\d+)?(\/|\?|$)/i.test(raw.trim()) ||
    raw.toLowerCase().includes("magpie")
  );
}

export function isMagpieGatewayUrl(raw?: string): boolean {
  if (!raw) return false;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return false;
  return (
    trimmed.includes("magpie") ||
    /^https?:\/\/(127\.0\.0\.1|localhost|0\.0\.0\.0|\[::1\]):3425(\/|\?|$)/.test(trimmed)
  );
}

function readGatewayAddr(homeDir: string, fsImpl: DiscoveryFs): string | undefined {
  const gwPath = path.join(homeDir, ".config", "magpie", "gateway.json");
  if (!fsImpl.existsSync(gwPath)) return undefined;
  try {
    const raw = JSON.parse(fsImpl.readFileSync(gwPath, "utf8")) as { addr?: unknown };
    if (typeof raw.addr === "string" && raw.addr.trim()) {
      const addr = raw.addr.trim();
      return addr.startsWith("http") ? addr : `http://${addr}`;
    }
  } catch {
    // Ignore invalid gateway.json
  }
  return undefined;
}

export function resolveMagpieCandidateBaseUrl(
  env: NodeJS.ProcessEnv = process.env,
  settings?: Partial<OpenDiveSettings>,
  homeDir = os.homedir(),
  fsImpl: DiscoveryFs = fs
): string {
  if (env.MAGPIE_BASE_URL?.trim()) {
    return normalizeV1BaseUrl(env.MAGPIE_BASE_URL);
  }
  const gwAddr = readGatewayAddr(homeDir, fsImpl);
  if (gwAddr) {
    return normalizeV1BaseUrl(gwAddr);
  }
  if (isMagpieGatewayUrl(settings?.customBaseUrl)) {
    return normalizeV1BaseUrl(settings!.customBaseUrl!);
  }
  if (isMagpieGatewayUrl(env.OPENAI_BASE_URL)) {
    return normalizeV1BaseUrl(env.OPENAI_BASE_URL!);
  }
  return "http://127.0.0.1:3425/v1";
}

function parseDshSettingsYaml(content: string): Map<string, DshModelMeta> {
  const map = new Map<string, DshModelMeta>();
  const lines = content.split(/\r?\n/);
  let currentId: string | null = null;
  let currentName: string | null = null;
  let currentCtx: number | undefined;
  let currentVision = false;

  const commit = () => {
    if (!currentId) return;
    map.set(currentId, {
      id: currentId,
      name: sanitizeStatusText(currentName || currentId),
      contextWindow: currentCtx,
      supportsVision: currentVision
    });
    currentId = null;
    currentName = null;
    currentCtx = undefined;
    currentVision = false;
  };

  for (const rawLine of lines) {
    // Strictly ignore any line that could reference secrets/tokens/keys
    if (/\b(key|token|secret|password|cookie|auth|bearer)\b/i.test(rawLine)) {
      continue;
    }
    const idMatch = rawLine.match(/^\s*-\s+id:\s*["']?([^"'\s#]+)["']?\s*$/);
    if (idMatch) {
      commit();
      currentId = idMatch[1].trim();
      continue;
    }
    if (!currentId) continue;

    const nameMatch = rawLine.match(/^\s*name:\s*["']?(.+?)["']?\s*$/);
    if (nameMatch) {
      currentName = nameMatch[1].trim();
      continue;
    }

    const ctxMatch = rawLine.match(/^\s*contextWindow:\s*(\d+)\s*$/);
    if (ctxMatch) {
      currentCtx = Number(ctxMatch[1]);
      continue;
    }

    const inputMatch = rawLine.match(/^\s*input:\s*\[([^\]]+)\]/);
    if (inputMatch && /\bimage\b/i.test(inputMatch[1])) {
      currentVision = true;
    }
  }
  commit();
  return map;
}

function readLocalMetadata(homeDir: string, fsImpl: DiscoveryFs): LocalMetadataSnapshot {
  const magpieGatewayAddr = readGatewayAddr(homeDir, fsImpl);

  let codexLocalAuth = false;
  let codexAuthMode: string | undefined;
  const codexAuthPath = path.join(homeDir, ".codex", "auth.json");
  if (fsImpl.existsSync(codexAuthPath)) {
    try {
      const parsed = JSON.parse(fsImpl.readFileSync(codexAuthPath, "utf8")) as Record<string, unknown>;
      codexLocalAuth = Boolean(parsed.auth_mode || parsed.tokens || parsed.OPENAI_API_KEY);
      if (typeof parsed.auth_mode === "string" && /^[a-z0-9_-]{1,24}$/i.test(parsed.auth_mode)) {
        codexAuthMode = parsed.auth_mode;
      }
    } catch {
      codexLocalAuth = true;
    }
  }

  const claudeLocalDir =
    fsImpl.existsSync(path.join(homeDir, ".claude", "settings.json")) ||
    fsImpl.existsSync(path.join(homeDir, ".claude", ".credentials.json")) ||
    fsImpl.existsSync(path.join(homeDir, ".claude"));

  const geminiLocalDir =
    fsImpl.existsSync(path.join(homeDir, ".gemini", "oauth_creds.json")) ||
    fsImpl.existsSync(path.join(homeDir, ".gemini", "settings.json")) ||
    fsImpl.existsSync(path.join(homeDir, ".gemini", "antigravity")) ||
    fsImpl.existsSync(path.join(homeDir, ".gemini"));

  const dshPath = path.join(homeDir, ".dsh", "settings.yaml");
  const dshExists = fsImpl.existsSync(dshPath);
  let dshModels = new Map<string, DshModelMeta>();
  if (dshExists) {
    try {
      dshModels = parseDshSettingsYaml(fsImpl.readFileSync(dshPath, "utf8"));
    } catch {
      dshModels = new Map();
    }
  }

  return {
    magpieGatewayAddr,
    codexLocalAuth,
    codexAuthMode,
    claudeLocalDir,
    geminiLocalDir,
    dshExists,
    dshModels
  };
}

async function defaultExecCommand(
  cmd: string,
  args: string[],
  timeoutMs: number
): Promise<{ stdout: string; stderr: string }> {
  const res = await execFileAsync(cmd, args, {
    timeout: timeoutMs,
    maxBuffer: 2 * 1024 * 1024
  });
  return { stdout: String(res.stdout ?? ""), stderr: String(res.stderr ?? "") };
}

async function runMagpieCli(
  args: string[],
  homeDir: string,
  timeoutMs: number,
  execCommand: ExecCommandFn,
  fsImpl: DiscoveryFs
): Promise<string | null> {
  const candidates = [
    "magpie",
    path.join(homeDir, ".local", "bin", "magpie"),
    "/Applications/magpie.app/Contents/MacOS/magpie",
    path.join(homeDir, "Applications", "magpie.app", "Contents", "MacOS", "magpie")
  ];

  for (const bin of candidates) {
    if (bin !== "magpie" && !fsImpl.existsSync(bin)) continue;
    try {
      const { stdout } = await execCommand(bin, args, timeoutMs);
      if (stdout.trim()) return stdout;
    } catch {
      // Try next binary candidate
    }
  }
  return null;
}

function parseMagpieAccountsJson(raw: string): MagpieAccountSummary[] {
  const jsonStart = raw.indexOf("[");
  if (jsonStart === -1) return [];
  try {
    const parsed = JSON.parse(raw.slice(jsonStart)) as Array<Record<string, unknown>>;
    if (!Array.isArray(parsed)) return [];
    const results: MagpieAccountSummary[] = [];
    for (const item of parsed) {
      if (typeof item.agent !== "string") continue;
      const planRaw = typeof item.plan === "string" ? sanitizeStatusText(item.plan) : undefined;
      const errRaw = typeof item.error === "string" ? sanitizeStatusText(item.error) : undefined;
      results.push({
        agent: item.agent.toLowerCase(),
        active: Boolean(item.active),
        on: Boolean(item.on),
        plan: planRaw && !planRaw.includes("<redacted>") ? planRaw : undefined,
        error: errRaw
      });
    }
    return results;
  } catch {
    return [];
  }
}

function parseMagpieProvidersText(raw: string): MagpieProviderCliSummary[] {
  const results: MagpieProviderCliSummary[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (!/[●○]/.test(trimmed)) continue;

    // Example:
    // Gemini CLI    gemini        cloudcode-pa.googleapis.com  ○ switched off   10 models   magpie provider on gemini
    // Codex         codex         chatgpt.com                  ● signed in as ... 9 of 9 models ...
    const idMatch = trimmed.match(/^(.+?)\s{2,}([a-z0-9-]+)\s{2,}\S+\s+([●○])\s+(.+)$/i);
    if (!idMatch) continue;

    const label = idMatch[1].trim();
    const id = idMatch[2].trim().toLowerCase();
    const marker = idMatch[3];
    const rest = idMatch[4].trim();

    let state: MagpieProviderCliSummary["state"] = "unknown";
    if (/switched off/i.test(rest)) {
      state = "switched_off";
    } else if (/signed in/i.test(rest) || marker === "●") {
      state = "signed_in";
    } else if (/not signed in|signed out|logged out/i.test(rest)) {
      state = "not_signed_in";
    }

    const modelsMatch = rest.match(/(\d+(?:\s+of\s+\d+)?\s+models?)/i);
    const hintMatch = rest.match(/(magpie\s+provider\s+on\s+[a-z0-9-]+)/i);

    results.push({
      id,
      label,
      state,
      modelsSummary: modelsMatch?.[1],
      enableHint: hintMatch?.[1]
    });
  }
  return results;
}

async function fetchJsonWithTimeout(
  url: string,
  headers: Record<string, string>,
  timeoutMs: number,
  env: NodeJS.ProcessEnv,
  customFetchImpl?: typeof fetch
): Promise<{ ok: boolean; status: number; data?: unknown; error?: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await proxyFetch(
      url,
      {
        method: "GET",
        headers,
        signal: controller.signal
      },
      { env, fetchImpl: customFetchImpl }
    );
    if (!res.ok) {
      return { ok: false, status: res.status, error: `HTTP ${res.status}` };
    }
    const data: unknown = await res.json();
    return { ok: true, status: res.status, data };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      error: sanitizeStatusText(err instanceof Error ? err.message : String(err))
    };
  } finally {
    clearTimeout(timer);
  }
}

interface ParsedModelEntry {
  id: string;
  ownedBy?: string;
  displayName?: string;
  contextWindow?: number;
  raw?: Record<string, unknown>;
}

export function extractRawModelEntries(payload: unknown): ParsedModelEntry[] {
  let rawList: unknown[] = [];
  if (Array.isArray(payload)) {
    rawList = payload;
  } else if (payload && typeof payload === "object") {
    const obj = payload as Record<string, unknown>;
    if (Array.isArray(obj.data)) {
      rawList = obj.data;
    } else if (Array.isArray(obj.models)) {
      rawList = obj.models;
    }
  }

  const out: ParsedModelEntry[] = [];
  for (const item of rawList) {
    if (typeof item === "string") {
      const id = item.trim();
      if (id) out.push({ id });
      continue;
    }
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const rawId =
      typeof rec.id === "string"
        ? rec.id
        : typeof rec.model === "string"
          ? rec.model
          : typeof rec.name === "string"
            ? rec.name.replace(/^models\//, "")
            : "";
    const id = rawId.trim();
    if (!id) continue;

    const ownedBy =
      typeof rec.owned_by === "string"
        ? rec.owned_by
        : typeof rec.ownedBy === "string"
          ? rec.ownedBy
          : undefined;
    const displayName =
      typeof rec.display_name === "string" && rec.display_name.trim()
        ? rec.display_name.trim()
        : typeof rec.displayName === "string" && rec.displayName.trim()
          ? rec.displayName.trim()
          : undefined;
    const contextWindow =
      typeof rec.context_length === "number" && Number.isFinite(rec.context_length)
        ? rec.context_length
        : typeof rec.contextWindow === "number" && Number.isFinite(rec.contextWindow)
          ? rec.contextWindow
          : undefined;

    out.push({ id, ownedBy, displayName, contextWindow, raw: rec });
  }
  return out;
}

const NON_CHAT_MODEL_RE =
  /(?:text-embedding|(?:^|[-_/:])embedding(?:$|[-_/:0-9])|embed-|whisper|(?:^|[-_/:])tts(?:$|[-_/:0-9])|text-to-speech|dall-e|gpt-image|imagen|omni-moderation|moderation|babbage|davinci|realtime|transcribe|diarize|rerank|sora|veo|(?:^|[-_/:])aqa(?:$|[-_/:]))/i;

export function isNonChatUtilityModel(modelId: string): boolean {
  return NON_CHAT_MODEL_RE.test(modelId.trim());
}

export function inferModelSupportsVision(opts: {
  modelId: string;
  vendor: "openai" | "anthropic" | "gemini" | "deepseek" | "custom" | "magpie";
  rawItem?: Record<string, unknown>;
  dshMeta?: DshModelMeta;
}): boolean {
  if (opts.vendor === "magpie") {
    return opts.dshMeta?.supportsVision ?? true;
  }

  // Check explicit multimodal metadata if provided by gateway (e.g. OpenRouter architecture)
  const arch =
    opts.rawItem?.architecture && typeof opts.rawItem.architecture === "object"
      ? (opts.rawItem.architecture as Record<string, unknown>)
      : undefined;
  const inputModalities = Array.isArray(arch?.input_modalities)
    ? arch!.input_modalities
    : Array.isArray(opts.rawItem?.input_modalities)
      ? (opts.rawItem!.input_modalities as unknown[])
      : Array.isArray(opts.rawItem?.modalities)
        ? (opts.rawItem!.modalities as unknown[])
        : null;
  if (inputModalities && inputModalities.length > 0) {
    return inputModalities.some((m) => /image|vision/i.test(String(m)));
  }
  if (typeof arch?.modality === "string" && arch.modality.includes("->")) {
    const inputSide = arch.modality.split("->")[0] ?? "";
    return /image|vision/i.test(inputSide);
  }

  const lower = opts.modelId.trim().toLowerCase();
  const bare = lower.includes("/") ? lower.split("/").pop()! : lower;

  // Explicit vision / multimodal markers always support vision
  if (
    /(?:vision|[-_]vl(?:[-_]|$)|4v|pixtral|llava|internvl|cogvlm|minicpm-v)/i.test(bare)
  ) {
    return true;
  }

  // Direct official DeepSeek API models (deepseek-chat / deepseek-reasoner) do not accept image_url
  if (opts.vendor === "deepseek") {
    return false;
  }

  // Known text-only models on direct/custom APIs
  if (/^deepseek-(?:chat|reasoner|coder|r1|v3)(?:$|[-_:])/i.test(bare)) {
    return false;
  }
  if (/^gpt-3\.5/i.test(bare)) return false;
  if (/^(?:o1-mini|o1-preview|o3-mini)(?:$|[-_:])/i.test(bare)) return false;
  if (/^gpt-4(?:-\d{4}|-32k(?:-\d{4})?)?$/i.test(bare)) return false;
  if (/^(?:claude-2|claude-instant)/i.test(bare)) return false;
  if (/^(?:gemini-1\.0-pro|gemini-pro)$/i.test(bare)) return false;

  return true;
}

function classifyMagpieModelSource(modelId: string, ownedBy?: string): ProviderSourceId {
  const lower = modelId.toLowerCase();
  const owner = (ownedBy ?? "").toLowerCase();
  if (lower.includes("deepseek") || owner === "deepseek") {
    return "deepseek";
  }
  if (lower.includes("claude") || lower.includes("anthropic") || owner === "anthropic" || owner === "claude") {
    return "claude";
  }
  if (lower.includes("gemini") || lower.includes("antigravity") || owner === "gemini" || owner === "antigravity") {
    return "agy";
  }
  if (
    lower.startsWith("codex/") ||
    lower.startsWith("chatgpt/") ||
    owner === "chatgpt" ||
    (owner === "codex" && !lower.startsWith("auto/")) ||
    (lower.includes("gpt-") && owner === "codex" && !lower.startsWith("auto/"))
  ) {
    return "chatgpt";
  }
  return "magpie";
}

export function classifyCustomGatewayModelSource(modelId: string, ownedBy?: string): ProviderSourceId {
  const lower = modelId.toLowerCase();
  const owner = (ownedBy ?? "").toLowerCase();
  if (lower.includes("claude") || lower.includes("anthropic") || owner === "anthropic" || owner === "claude") {
    return "claude";
  }
  if (
    lower.includes("gemini") ||
    lower.includes("antigravity") ||
    owner === "google" ||
    owner === "gemini" ||
    owner === "antigravity"
  ) {
    return "agy";
  }
  if (lower.includes("deepseek") || owner === "deepseek") {
    return "deepseek";
  }
  if (
    /(?:^|\/)(?:gpt-|chatgpt|o[134](?:-|$))/.test(lower) ||
    owner === "openai" ||
    owner === "chatgpt"
  ) {
    return "chatgpt";
  }
  return "custom";
}

function formatCustomGatewayLabel(baseUrl: string): string {
  const lower = baseUrl.toLowerCase();
  if (lower.includes("openrouter.ai")) return "OpenRouter";
  if (lower.includes("siliconflow")) return "SiliconFlow";
  if (lower.includes("volces.com") || lower.includes("ark.")) return "Volcengine Ark";
  if (lower.includes("azure.com")) return "Azure";
  if (lower.includes(":11434")) return "Ollama";
  if (lower.includes(":1234")) return "LM Studio";
  try {
    const parsed = new URL(baseUrl);
    return parsed.hostname || "Custom Gateway";
  } catch {
    return "Custom Gateway";
  }
}

function inferProviderSourceId(spec: string): ProviderSourceId | undefined {
  const lower = spec.trim().toLowerCase();
  if (lower.startsWith("magpie:")) {
    return "magpie";
  }
  if (lower.startsWith("custom:")) {
    const model = lower.slice(lower.indexOf(":") + 1);
    return classifyCustomGatewayModelSource(model);
  }
  if (lower.startsWith("chatgpt:") || lower.startsWith("openai:") || lower.startsWith("openai-responses:")) {
    const model = lower.slice(lower.indexOf(":") + 1);
    if (model.includes("deepseek")) return "deepseek";
    if (model.includes("claude")) return "claude";
    if (model.includes("gemini") || model.includes("antigravity")) return "agy";
    if (model.includes("/") && !model.startsWith("codex/") && !model.startsWith("chatgpt/")) return "magpie";
    return "chatgpt";
  }
  if (lower.startsWith("claude:") || lower.startsWith("anthropic:")) return "claude";
  if (lower.startsWith("agy:") || lower.startsWith("gemini:")) return "agy";
  if (lower.startsWith("deepseek:")) return "deepseek";
  return undefined;
}

export { inferProviderSourceId };

function formatMagpieModelLabel(modelId: string, dshMeta?: DshModelMeta): string {
  if (dshMeta?.name) {
    return `${dshMeta.name} (${modelId})`;
  }
  return `${modelId} (Magpie)`;
}

function computeSecretsDigest(
  settings: Partial<OpenDiveSettings> | undefined,
  env: NodeJS.ProcessEnv
): string {
  const hash = crypto.createHash("sha256");
  const secretFields = [
    settings?.customApiKey ?? "",
    settings?.providerKeys?.openai ?? "",
    settings?.providerKeys?.anthropic ?? "",
    settings?.providerKeys?.gemini ?? "",
    settings?.providerKeys?.deepseek ?? "",
    settings?.providerKeys?.dashscope ?? "",
    settings?.providerKeys?.custom ?? "",
    env.MAGPIE_API_KEY ?? "",
    env.OPENAI_API_KEY ?? "",
    env.ANTHROPIC_API_KEY ?? "",
    env.GEMINI_API_KEY ?? "",
    env.DEEPSEEK_API_KEY ?? "",
    env.DASHSCOPE_API_KEY ?? "",
    env.HTTPS_PROXY ?? env.https_proxy ?? "",
    env.HTTP_PROXY ?? env.http_proxy ?? "",
    env.ALL_PROXY ?? env.all_proxy ?? "",
    env.NO_PROXY ?? env.no_proxy ?? ""
  ];
  for (const item of secretFields) {
    hash.update(item);
    hash.update("\0");
  }
  return hash.digest("hex");
}

function checkMagpieSubStatus(
  candidateIds: string[],
  accounts: MagpieAccountSummary[],
  cliProviders: MagpieProviderCliSummary[]
): {
  signedIn: boolean;
  switchedOff: boolean;
  plan?: string;
  modelsSummary?: string;
  enableHint?: string;
} {
  const acc = accounts.find((a) => candidateIds.includes(a.agent));
  const cli = cliProviders.find((p) => candidateIds.includes(p.id));

  const switchedOff =
    cli?.state === "switched_off" ||
    Boolean(acc?.error && /switched off/i.test(acc.error));

  const signedIn =
    cli?.state === "signed_in" ||
    Boolean(acc && acc.active && !switchedOff) ||
    switchedOff; // in Magpie, switched off subscriptions can still have local login

  return {
    signedIn,
    switchedOff,
    plan: acc?.plan,
    modelsSummary: cli?.modelsSummary,
    enableHint: cli?.enableHint ?? (switchedOff ? `magpie provider on ${cli?.id ?? candidateIds[0]}` : undefined)
  };
}

function dedupeDescriptors(list: ProviderDescriptor[]): ProviderDescriptor[] {
  const seen = new Set<string>();
  const out: ProviderDescriptor[] = [];
  for (const item of list) {
    if (seen.has(item.spec)) continue;
    seen.add(item.spec);
    out.push(item);
  }
  return out;
}

export async function discoverProviderCatalog(
  options: DiscoveryOptions = {}
): Promise<ProviderCatalog> {
  const env = options.env ?? process.env;
  const settings = options.settings;
  const homeDir = options.homeDir ?? os.homedir();
  const customFetchImpl = options.fetchImpl;
  const execCommand = options.execCommand ?? defaultExecCommand;
  const fsImpl = options.fsImpl ?? fs;
  const localTimeoutMs = options.timeoutMs ?? DEFAULT_LOCAL_TIMEOUT_MS;
  const remoteTimeoutMs = options.timeoutMs ?? DEFAULT_REMOTE_TIMEOUT_MS;
  const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;

  const isCustomHarness = Boolean(
    options.fetchImpl || options.execCommand || options.fsImpl || options.homeDir || options.env
  );
  const secretsDigest = computeSecretsDigest(settings, env);
  const cacheKey = [
    settings?.provider ?? "",
    settings?.customBaseUrl ?? "",
    env.MAGPIE_BASE_URL ?? "",
    env.OPENAI_BASE_URL ?? "",
    env.ANTHROPIC_BASE_URL ?? "",
    env.GEMINI_BASE_URL ?? "",
    env.DEEPSEEK_BASE_URL ?? "",
    secretsDigest
  ].join("|");
  if (!isCustomHarness && !options.forceRefresh && cachedCatalog && Date.now() < cachedCatalog.expiresAt && cachedCatalog.key === cacheKey) {
    return cachedCatalog.catalog;
  }
  if (!isCustomHarness && !options.forceRefresh && inFlightDiscovery && inFlightDiscovery.key === cacheKey) {
    return inFlightDiscovery.promise;
  }

  const timeoutForUrl = (url: string): number =>
    isLocalGatewayUrl(url) ? localTimeoutMs : remoteTimeoutMs;

  const runDiscovery = async (): Promise<ProviderCatalog> => {

  const localMeta = readLocalMetadata(homeDir, fsImpl);
  const magpieCandidate = resolveMagpieCandidateBaseUrl(env, settings, homeDir, fsImpl);

  const rawCustomBase = (settings?.customBaseUrl || "").trim();
  const customGatewayBase = rawCustomBase ? normalizeV1BaseUrl(rawCustomBase) : "";
  const hasIndependentCustomGateway = Boolean(
    customGatewayBase &&
      !isMagpieGatewayUrl(customGatewayBase) &&
      customGatewayBase !== magpieCandidate
  );
  const customGatewayKey = (
    settings?.providerKeys?.custom ||
    settings?.customApiKey ||
    ""
  ).trim();

  const openaiKey = (
    settings?.providerKeys?.openai ||
    (!hasIndependentCustomGateway && !isMagpieGatewayUrl(rawCustomBase) ? settings?.customApiKey : "") ||
    env.OPENAI_API_KEY ||
    ""
  ).trim();
  const hasRealOpenAIKey = Boolean(openaiKey && openaiKey.toLowerCase() !== "magpie");
  const openaiDirectBase = normalizeV1BaseUrl(
    (!isLocalGatewayUrl(env.OPENAI_BASE_URL) && env.OPENAI_BASE_URL) ||
      "https://api.openai.com/v1"
  );

  const anthropicKey = (settings?.providerKeys?.anthropic || env.ANTHROPIC_API_KEY || "").trim();
  const anthropicBase = normalizeV1BaseUrl(env.ANTHROPIC_BASE_URL || "https://api.anthropic.com/v1");

  const geminiKey = (settings?.providerKeys?.gemini || env.GEMINI_API_KEY || "").trim();
  const geminiBase = (env.GEMINI_BASE_URL || "https://generativelanguage.googleapis.com/v1beta").replace(/\/+$/, "");

  const deepseekKey = (settings?.providerKeys?.deepseek || env.DEEPSEEK_API_KEY || "").trim();
  const deepseekBase = normalizeV1BaseUrl(env.DEEPSEEK_BASE_URL || "https://api.deepseek.com/v1");

  const magpieProbeKey =
    env.MAGPIE_API_KEY ||
    (isMagpieGatewayUrl(rawCustomBase) ? customGatewayKey : "") ||
    "magpie";

  const customGatewayHeaders: Record<string, string> = {};
  if (customGatewayKey) {
    customGatewayHeaders.Authorization = `Bearer ${customGatewayKey}`;
    if (/azure\.com/i.test(customGatewayBase)) {
      customGatewayHeaders["api-key"] = customGatewayKey;
    }
  }

  // Run all probes in parallel with bounded local vs remote timeouts
  const [
    magpieRes,
    magpieAccountsRaw,
    magpieProvidersRaw,
    openaiRes,
    anthropicRes,
    geminiRes,
    deepseekRes,
    customGatewayRes
  ] = await Promise.all([
    fetchJsonWithTimeout(
      joinUrlPath(magpieCandidate, "/models"),
      { Authorization: `Bearer ${magpieProbeKey}` },
      timeoutForUrl(magpieCandidate),
      env,
      customFetchImpl
    ),
    runMagpieCli(["accounts", "--json"], homeDir, localTimeoutMs, execCommand, fsImpl),
    runMagpieCli(["providers"], homeDir, localTimeoutMs, execCommand, fsImpl),
    hasRealOpenAIKey
      ? fetchJsonWithTimeout(
          joinUrlPath(openaiDirectBase, "/models"),
          { Authorization: `Bearer ${openaiKey}` },
          timeoutForUrl(openaiDirectBase),
          env,
          customFetchImpl
        )
      : Promise.resolve(null),
    anthropicKey
      ? fetchJsonWithTimeout(
          joinUrlPath(anthropicBase, "/models"),
          { "x-api-key": anthropicKey, "anthropic-version": "2023-06-01" },
          timeoutForUrl(anthropicBase),
          env,
          customFetchImpl
        )
      : Promise.resolve(null),
    geminiKey
      ? fetchJsonWithTimeout(
          `${joinUrlPath(geminiBase, "/models")}${geminiBase.includes("?") ? "&" : "?"}key=${encodeURIComponent(geminiKey)}`,
          {},
          timeoutForUrl(geminiBase),
          env,
          customFetchImpl
        )
      : Promise.resolve(null),
    deepseekKey
      ? fetchJsonWithTimeout(
          joinUrlPath(deepseekBase, "/models"),
          { Authorization: `Bearer ${deepseekKey}` },
          timeoutForUrl(deepseekBase),
          env,
          customFetchImpl
        )
      : Promise.resolve(null),
    hasIndependentCustomGateway
      ? fetchJsonWithTimeout(
          joinUrlPath(customGatewayBase, "/models"),
          customGatewayHeaders,
          timeoutForUrl(customGatewayBase),
          env,
          customFetchImpl
        )
      : Promise.resolve(null)
  ]);

  const accounts = magpieAccountsRaw ? parseMagpieAccountsJson(magpieAccountsRaw) : [];
  const cliProviders = magpieProvidersRaw ? parseMagpieProvidersText(magpieProvidersRaw) : [];

  const magpieEntries = magpieRes.ok ? extractRawModelEntries(magpieRes.data) : [];
  const magpieReachable =
    magpieRes.ok &&
    (Array.isArray(magpieRes.data) ||
      Boolean(
        magpieRes.data &&
          typeof magpieRes.data === "object" &&
          (Array.isArray((magpieRes.data as Record<string, unknown>).data) ||
            Array.isArray((magpieRes.data as Record<string, unknown>).models))
      ));
  const magpieBaseUrl = magpieReachable ? magpieCandidate : null;
  if (!isCustomHarness && magpieBaseUrl) {
    lastDiscoveredMagpieBaseUrl = magpieBaseUrl;
  }

  const magpieDescriptors: ProviderDescriptor[] = [];
  for (const item of magpieEntries) {
    const modelId = item.id;
    if (isNonChatUtilityModel(modelId)) continue;
    const ownedBy = item.ownedBy;
    const sourceId = classifyMagpieModelSource(modelId, ownedBy);
    const dshMeta = localMeta.dshModels.get(modelId);
    magpieDescriptors.push({
      spec: `magpie:${modelId}`,
      label: formatMagpieModelLabel(modelId, dshMeta),
      requiresKey: false,
      configured: true,
      sourceId,
      modelId,
      ownedBy,
      contextWindow: dshMeta?.contextWindow ?? item.contextWindow,
      supportsVision: inferModelSupportsVision({
        modelId,
        vendor: "magpie",
        rawItem: item.raw,
        dshMeta
      }),
      viaMagpie: true
    });
  }

  // Custom OpenAI-compatible gateway models (OpenRouter / OneAPI / SiliconFlow / Ark / Ollama / LM Studio / Azure)
  const customGatewayModels: ProviderDescriptor[] = [];
  if (hasIndependentCustomGateway && customGatewayRes?.ok) {
    const gwLabel = formatCustomGatewayLabel(customGatewayBase);
    const entries = extractRawModelEntries(customGatewayRes.data);
    for (const item of entries) {
      const id = item.id;
      if (isNonChatUtilityModel(id)) continue;
      const sourceId = classifyCustomGatewayModelSource(id, item.ownedBy);
      const display = item.displayName || id;
      customGatewayModels.push({
        spec: `custom:${id}`,
        label: `${display} (${gwLabel})`,
        requiresKey: !isLocalGatewayUrl(customGatewayBase),
        configured: Boolean(customGatewayKey) || isLocalGatewayUrl(customGatewayBase),
        sourceId,
        modelId: id,
        ownedBy: item.ownedBy,
        contextWindow: item.contextWindow,
        supportsVision: inferModelSupportsVision({
          modelId: id,
          vendor: "custom",
          rawItem: item.raw
        }),
        viaMagpie: false,
        viaCustomGateway: true
      });
    }
  }

  // 1. ChatGPT Subscription Group
  const chatgptModels: ProviderDescriptor[] = [
    ...magpieDescriptors.filter((m) => m.sourceId === "chatgpt"),
    ...customGatewayModels.filter((m) => m.sourceId === "chatgpt")
  ];
  if (openaiRes?.ok) {
    for (const item of extractRawModelEntries(openaiRes.data)) {
      const id = item.id;
      if (isNonChatUtilityModel(id)) continue;
      chatgptModels.push({
        spec: `openai:${id}`,
        label: `${item.displayName || id} (OpenAI API)`,
        requiresKey: true,
        configured: true,
        sourceId: "chatgpt",
        modelId: id,
        ownedBy: item.ownedBy ?? "openai",
        contextWindow: item.contextWindow,
        supportsVision: inferModelSupportsVision({
          modelId: id,
          vendor: "openai",
          rawItem: item.raw
        }),
        viaMagpie: false
      });
    }
  } else if (hasRealOpenAIKey && !openaiRes) {
    chatgptModels.push({
      spec: "openai:gpt-4o",
      label: "gpt-4o (OpenAI API)",
      requiresKey: true,
      configured: true,
      sourceId: "chatgpt",
      modelId: "gpt-4o",
      ownedBy: "openai",
      supportsVision: true,
      viaMagpie: false
    });
  }

  const codexSub = checkMagpieSubStatus(["codex", "chatgpt"], accounts, cliProviders);
  let chatgptStatus: ProviderSourceStatus = "unconfigured";
  let chatgptDetail = "未检测到 Codex / ChatGPT 订阅登录或 OpenAI API Key";
  if (chatgptModels.length > 0) {
    chatgptStatus = "connected";
    const parts: string[] = [];
    const magpieCount = chatgptModels.filter((m) => m.viaMagpie).length;
    const customCount = chatgptModels.filter((m) => m.viaCustomGateway).length;
    const directCount = chatgptModels.filter((m) => !m.viaMagpie && !m.viaCustomGateway).length;
    if (magpieCount > 0) {
      parts.push(`Magpie Codex 已连接 (${magpieCount} 个模型${codexSub.plan ? ` · ${codexSub.plan}` : ""})`);
    }
    if (directCount > 0) {
      parts.push(`OpenAI API 已连接 (${directCount} 个模型)`);
    }
    if (customCount > 0) {
      parts.push(`自定义网关 (${customCount} 个模型)`);
    }
    if (localMeta.codexLocalAuth) {
      parts.push(`检测到本地 ~/.codex${localMeta.codexAuthMode ? ` (${localMeta.codexAuthMode})` : ""}`);
    }
    chatgptDetail = parts.join(" · ");
  } else if (codexSub.switchedOff) {
    chatgptStatus = "disabled";
    chatgptDetail = `Codex 订阅已在 Magpie 中关闭${codexSub.modelsSummary ? ` (${codexSub.modelsSummary})` : ""}，可运行: ${codexSub.enableHint}`;
  } else if (hasRealOpenAIKey && openaiRes && !openaiRes.ok) {
    chatgptStatus = "unavailable";
    chatgptDetail = `已配置 OpenAI API Key，但拉取模型失败 (${openaiRes.error ?? "unreachable"})`;
  } else if (localMeta.codexLocalAuth) {
    chatgptStatus = "disabled";
    chatgptDetail = "检测到本机 ~/.codex 已登录，但未连接 Magpie 网关且未配置直连 OpenAI API Key";
  }

  // 2. Claude Subscription Group
  const claudeModels: ProviderDescriptor[] = [
    ...magpieDescriptors.filter((m) => m.sourceId === "claude"),
    ...customGatewayModels.filter((m) => m.sourceId === "claude")
  ];
  if (anthropicRes?.ok) {
    for (const item of extractRawModelEntries(anthropicRes.data)) {
      const id = item.id;
      if (isNonChatUtilityModel(id)) continue;
      const display = item.displayName || id;
      claudeModels.push({
        spec: `anthropic:${id}`,
        label: `${display} (Anthropic API)`,
        requiresKey: true,
        configured: true,
        sourceId: "claude",
        modelId: id,
        ownedBy: item.ownedBy ?? "anthropic",
        contextWindow: item.contextWindow,
        supportsVision: inferModelSupportsVision({
          modelId: id,
          vendor: "anthropic",
          rawItem: item.raw
        }),
        viaMagpie: false
      });
    }
  } else if (anthropicKey && !anthropicRes) {
    claudeModels.push({
      spec: "anthropic:claude-sonnet-4-20250514",
      label: "Claude Sonnet 4 (Anthropic API)",
      requiresKey: true,
      configured: true,
      sourceId: "claude",
      modelId: "claude-sonnet-4-20250514",
      ownedBy: "anthropic",
      supportsVision: true,
      viaMagpie: false
    });
  }

  const claudeSub = checkMagpieSubStatus(["claude", "anthropic"], accounts, cliProviders);
  let claudeStatus: ProviderSourceStatus = "unconfigured";
  let claudeDetail = "未检测到 Claude 订阅或 Anthropic API Key";
  if (claudeModels.length > 0) {
    claudeStatus = "connected";
    claudeDetail = `已连接 (${claudeModels.length} 个模型)`;
  } else if (claudeSub.switchedOff) {
    claudeStatus = "disabled";
    claudeDetail = `Claude 订阅已在 Magpie 中关闭，可运行: ${claudeSub.enableHint}`;
  } else if (anthropicKey && anthropicRes && !anthropicRes.ok) {
    claudeStatus = "unavailable";
    claudeDetail = `已配置 Anthropic API Key，但拉取模型失败 (${anthropicRes.error ?? "unreachable"})`;
  } else if (localMeta.claudeLocalDir) {
    claudeStatus = "unconfigured";
    claudeDetail = "检测到本机 ~/.claude (Claude Code)，未登录 Magpie Claude 订阅且未配置 Anthropic API Key";
  }

  // 3. AGY Subscription Group (Antigravity / Gemini)
  const agyModels: ProviderDescriptor[] = [
    ...magpieDescriptors.filter((m) => m.sourceId === "agy"),
    ...customGatewayModels.filter((m) => m.sourceId === "agy")
  ];
  if (geminiRes?.ok) {
    for (const item of extractRawModelEntries(geminiRes.data)) {
      const methods = Array.isArray(item.raw?.supportedGenerationMethods)
        ? (item.raw!.supportedGenerationMethods as unknown[]).map(String)
        : [];
      if (methods.length > 0 && !methods.includes("generateContent")) continue;
      const id = item.id;
      if (!id || isNonChatUtilityModel(id)) continue;
      const display = item.displayName || id;
      agyModels.push({
        spec: `gemini:${id}`,
        label: `${display} (Gemini API)`,
        requiresKey: true,
        configured: true,
        sourceId: "agy",
        modelId: id,
        ownedBy: item.ownedBy ?? "google",
        contextWindow: item.contextWindow,
        supportsVision: inferModelSupportsVision({
          modelId: id,
          vendor: "gemini",
          rawItem: item.raw
        }),
        viaMagpie: false
      });
    }
  } else if (geminiKey && !geminiRes) {
    agyModels.push({
      spec: "gemini:gemini-2.5-flash",
      label: "Gemini 2.5 Flash (Gemini API)",
      requiresKey: true,
      configured: true,
      sourceId: "agy",
      modelId: "gemini-2.5-flash",
      ownedBy: "google",
      supportsVision: true,
      viaMagpie: false
    });
  }

  const agySub = checkMagpieSubStatus(["antigravity", "gemini", "agy"], accounts, cliProviders);
  let agyStatus: ProviderSourceStatus = "unconfigured";
  let agyDetail = "未检测到 AGY (Antigravity / Gemini) 订阅或 Gemini API Key";
  if (agyModels.length > 0) {
    agyStatus = "connected";
    agyDetail = `已连接 (${agyModels.length} 个模型)`;
  } else if (agySub.switchedOff) {
    agyStatus = "disabled";
    agyDetail = `已检测到 Gemini/AGY 登录，但在 Magpie 中处于关闭状态${agySub.modelsSummary ? ` (${agySub.modelsSummary})` : ""}，可运行: ${agySub.enableHint}`;
  } else if (geminiKey && geminiRes && !geminiRes.ok) {
    agyStatus = "unavailable";
    agyDetail = `已配置 Gemini API Key，但拉取模型失败 (${geminiRes.error ?? "unreachable"})`;
  } else if (localMeta.geminiLocalDir) {
    agyStatus = "unconfigured";
    agyDetail = "检测到本机 ~/.gemini，未开启 Magpie Gemini/AGY 且未配置 Gemini API Key";
  }

  // 4. DeepSeek Subscription Group
  const deepseekModels: ProviderDescriptor[] = [
    ...magpieDescriptors.filter((m) => m.sourceId === "deepseek"),
    ...customGatewayModels.filter((m) => m.sourceId === "deepseek")
  ];
  if (deepseekRes?.ok) {
    for (const item of extractRawModelEntries(deepseekRes.data)) {
      const id = item.id;
      if (isNonChatUtilityModel(id)) continue;
      deepseekModels.push({
        spec: `deepseek:${id}`,
        label: `${item.displayName || id} (DeepSeek API)`,
        requiresKey: true,
        configured: true,
        sourceId: "deepseek",
        modelId: id,
        ownedBy: item.ownedBy ?? "deepseek",
        contextWindow: item.contextWindow,
        supportsVision: inferModelSupportsVision({
          modelId: id,
          vendor: "deepseek",
          rawItem: item.raw
        }),
        viaMagpie: false
      });
    }
  } else if (deepseekKey && !deepseekRes) {
    deepseekModels.push({
      spec: "deepseek:deepseek-chat",
      label: "deepseek-chat (DeepSeek API)",
      requiresKey: true,
      configured: true,
      sourceId: "deepseek",
      modelId: "deepseek-chat",
      ownedBy: "deepseek",
      supportsVision: false,
      viaMagpie: false
    });
  }

  // If neither Magpie nor direct DeepSeek key exposed models, surface ~/.dsh DeepSeek metadata as unconfigured/disabled
  if (deepseekModels.length === 0 && localMeta.dshModels.size > 0) {
    for (const meta of localMeta.dshModels.values()) {
      if (!/deepseek/i.test(meta.id)) continue;
      deepseekModels.push({
        spec: `magpie:${meta.id}`,
        label: `${meta.name} (本地 ~/.dsh 元数据)`,
        requiresKey: true,
        configured: false,
        sourceId: "deepseek",
        modelId: meta.id,
        contextWindow: meta.contextWindow,
        supportsVision: meta.supportsVision,
        viaMagpie: true
      });
    }
  }

  const deepseekSub = checkMagpieSubStatus(["deepseek"], accounts, cliProviders);
  let deepseekStatus: ProviderSourceStatus = "unconfigured";
  let deepseekDetail = "未检测到 DeepSeek 订阅或 DeepSeek API Key";
  const usableDeepseek = deepseekModels.filter((m) => m.configured);
  if (usableDeepseek.length > 0) {
    deepseekStatus = "connected";
    const viaMagpieCount = usableDeepseek.filter((m) => m.viaMagpie).length;
    const viaCustomCount = usableDeepseek.filter((m) => m.viaCustomGateway).length;
    const directCount = usableDeepseek.filter((m) => !m.viaMagpie && !m.viaCustomGateway).length;
    const parts: string[] = [];
    if (viaMagpieCount > 0) parts.push(`Magpie 已连接 (${viaMagpieCount} 个 DeepSeek 模型)`);
    if (directCount > 0) parts.push(`DeepSeek 直连 API (${directCount} 个模型)`);
    if (viaCustomCount > 0) parts.push(`自定义网关 (${viaCustomCount} 个模型)`);
    if (localMeta.dshExists) parts.push("已同步 ~/.dsh 模型元数据");
    deepseekDetail = parts.join(" · ");
  } else if (deepseekSub.switchedOff) {
    deepseekStatus = "disabled";
    deepseekDetail = `DeepSeek 订阅在 Magpie 中已关闭，可运行: ${deepseekSub.enableHint}`;
  } else if (deepseekKey && deepseekRes && !deepseekRes.ok) {
    deepseekStatus = "unavailable";
    deepseekDetail = `已配置 DeepSeek API Key，但拉取模型失败 (${deepseekRes.error ?? "unreachable"})`;
  } else if (localMeta.dshExists) {
    deepseekStatus = "disabled";
    deepseekDetail = "检测到本机 ~/.dsh/settings.yaml，但未连接 Magpie 且未配置 DeepSeek API Key";
  }

  // 5. Magpie All Available Models Group
  const magpieAllModels = magpieDescriptors.map((m) => ({
    ...m,
    sourceId: "magpie" as const
  }));
  let magpieStatus: ProviderSourceStatus = "unavailable";
  let magpieDetail = `未检测到运行中的 Magpie 网关 (${magpieCandidate})`;
  if (magpieReachable) {
    if (magpieAllModels.length > 0) {
      magpieStatus = "connected";
      const owners = Array.from(
        new Set(magpieAllModels.map((m) => m.ownedBy || m.modelId?.split("/")[0]).filter(Boolean))
      );
      magpieDetail = `已连接 ${magpieBaseUrl} · ${magpieAllModels.length} 个模型 (${owners.join(", ")})`;
    } else {
      magpieStatus = "disabled";
      magpieDetail = `Magpie 网关已响应 (${magpieBaseUrl})，但当前无启用模型`;
    }
  }

  const sources: ProviderSourceGroup[] = [
    {
      id: "chatgpt",
      label: "ChatGPT 订阅",
      status: chatgptStatus,
      statusDetail: chatgptDetail,
      models: dedupeDescriptors(chatgptModels)
    },
    {
      id: "claude",
      label: "Claude 订阅",
      status: claudeStatus,
      statusDetail: claudeDetail,
      models: dedupeDescriptors(claudeModels)
    },
    {
      id: "agy",
      label: "AGY 订阅 (Antigravity / Gemini)",
      status: agyStatus,
      statusDetail: agyDetail,
      models: dedupeDescriptors(agyModels)
    },
    {
      id: "deepseek",
      label: "DeepSeek 订阅",
      status: deepseekStatus,
      statusDetail: deepseekDetail,
      models: dedupeDescriptors(deepseekModels)
    },
    {
      id: "magpie",
      label: "Magpie 可用模型",
      status: magpieStatus,
      statusDetail: magpieDetail,
      models: dedupeDescriptors(magpieAllModels)
    }
  ];

  // 6. Optional Custom OpenAI-Compatible Gateway Group (only added when customBaseUrl is configured independently)
  if (hasIndependentCustomGateway) {
    let customStatus: ProviderSourceStatus = "unavailable";
    let customDetail = `自定义网关拉取失败 (${customGatewayBase})`;
    if (customGatewayRes?.ok) {
      if (customGatewayModels.length > 0) {
        customStatus = "connected";
        customDetail = `已连接 ${formatCustomGatewayLabel(customGatewayBase)} (${customGatewayModels.length} 个模型)`;
      } else {
        customStatus = "disabled";
        customDetail = `自定义网关已响应 (${formatCustomGatewayLabel(customGatewayBase)})，但未返回可用对话模型`;
      }
    } else if (customGatewayRes && !customGatewayRes.ok) {
      customDetail = `自定义网关连接失败 (${customGatewayRes.error ?? "unreachable"})`;
    }
    sources.push({
      id: "custom",
      label: "自定义网关",
      status: customStatus,
      statusDetail: customDetail,
      models: dedupeDescriptors(customGatewayModels)
    });
  }

  // Build deduplicated flat model list; also preserve active/env custom spec if not present (excluding demo/ollama)
  const flatModels = dedupeDescriptors(sources.flatMap((s) => s.models));
  const seenSpecs = new Set(flatModels.map((m) => m.spec));
  for (const extraRaw of [settings?.provider, env.OPENDIVE_PROVIDER, env.SKYDIVE_PROVIDER]) {
    const spec = extraRaw?.trim();
    if (!spec || seenSpecs.has(spec)) continue;
    if (/^(?:demo|fake|ollama):/i.test(spec)) continue;
    seenSpecs.add(spec);
    flatModels.unshift({
      spec,
      label: `Current (${spec})`,
      requiresKey: true,
      configured: true,
      sourceId: inferProviderSourceId(spec),
      viaMagpie: spec.startsWith("magpie:") || /^openai:[^/\s]+\/[^/\s]+/i.test(spec),
      viaCustomGateway: spec.startsWith("custom:")
    });
  }

  const catalog: ProviderCatalog = {
    sources,
    models: flatModels,
    fetchedAt: Date.now(),
    magpieBaseUrl,
    magpieReachable,
    totalModels: flatModels.length
  };

  if (!isCustomHarness) {
    cachedCatalog = {
      catalog,
      expiresAt: Date.now() + cacheTtlMs,
      key: cacheKey
    };
  }

  return catalog;
  };

  if (!isCustomHarness && !options.forceRefresh) {
    const promise = runDiscovery().finally(() => {
      if (inFlightDiscovery?.promise === promise) {
        inFlightDiscovery = null;
      }
    });
    inFlightDiscovery = { promise, key: cacheKey };
    return promise;
  }

  return runDiscovery();
}
