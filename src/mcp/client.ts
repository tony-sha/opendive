// Lightweight Zero-Dependency External MCP Stdio Client Manager
// Reads external Stdio MCP server configs from `mcp-clients.json` (0600),
// performs standard JSON-RPC 2.0 Stdio handshakes (initialize -> tools/list -> tools/call)
// with strict timeout/command validation and graceful child process cleanup,
// and never exposes `env` secrets/tokens in sanitized responses.

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_MCP_CLIENT_TIMEOUT_MS = 8000;
export const MIN_MCP_CLIENT_TIMEOUT_MS = 200;
export const MAX_MCP_CLIENT_TIMEOUT_MS = 60_000;
export const MCP_PROTOCOL_VERSION = "2024-11-05";

export interface McpServerConfig {
  id: string;
  name: string;
  command: string;
  args: string[];
  env?: Record<string, string>;
  enabled: boolean;
  timeoutMs: number;
}

export interface SanitizedMcpServerConfig {
  id: string;
  name: string;
  command: string;
  args: string[];
  enabled: boolean;
  timeoutMs: number;
  hasEnv: boolean;
  configuredEnvKeys: string[];
}

export interface UpsertMcpServerInput {
  id?: string;
  name: string;
  command: string;
  args?: string[];
  env?: Record<string, string | null> | null;
  enabled?: boolean;
  timeoutMs?: number;
}

export interface McpClientsPathOptions {
  mcpClientsPath?: string | null;
  persistPath?: string | null;
  env?: NodeJS.ProcessEnv;
}

export interface ExternalMcpTool {
  serverId: string;
  serverName: string;
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

export interface McpServerStatus {
  id: string;
  name: string;
  ok: boolean;
  toolCount: number;
  elapsedMs: number;
  error?: string;
}

export interface ListConnectedToolsResult {
  ok: boolean;
  tools: ExternalMcpTool[];
  servers: McpServerStatus[];
}

export interface McpToolCallResult {
  ok: boolean;
  serverId: string;
  toolName: string;
  content?: unknown;
  isError?: boolean;
  error?: string;
  elapsedMs: number;
}

export type McpSpawnFn = (
  command: string,
  args: readonly string[],
  options: {
    env: NodeJS.ProcessEnv;
    stdio: ["pipe", "pipe", "pipe"];
    shell: false;
  }
) => ChildProcessWithoutNullStreams;

export interface McpClientManagerOptions extends McpClientsPathOptions {
  spawnFn?: McpSpawnFn;
  defaultTimeoutMs?: number;
}

interface JsonRpcResponseMsg {
  jsonrpc?: string;
  id?: string | number | null;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

function isMaskedOrEmptyEnvValue(val: unknown): boolean {
  if (typeof val !== "string") return true;
  const trimmed = val.trim();
  if (!trimmed) return true;
  if (trimmed === "<redacted>") return true;
  return /^[•*]+$/.test(trimmed);
}

function mergeServerEnv(
  existing?: Record<string, string>,
  incoming?: Record<string, string | null> | null
): Record<string, string> | undefined {
  if (incoming === null) {
    return undefined;
  }
  const next: Record<string, string> = {};
  if (existing && typeof existing === "object") {
    for (const [k, v] of Object.entries(existing)) {
      const key = k.trim();
      if (!key || /[\0\r\n=]/.test(key)) continue;
      if (typeof v === "string" && !isMaskedOrEmptyEnvValue(v) && !/\0/.test(v)) {
        next[key] = v;
      }
    }
  }
  if (incoming && typeof incoming === "object" && !Array.isArray(incoming)) {
    for (const [k, rawVal] of Object.entries(incoming)) {
      const key = k.trim();
      if (!key || /[\0\r\n=]/.test(key)) continue;
      if (rawVal === null) {
        delete next[key];
      } else if (typeof rawVal === "string" && !isMaskedOrEmptyEnvValue(rawVal) && !/\0/.test(rawVal)) {
        next[key] = rawVal;
      }
    }
  }
  return Object.keys(next).length > 0 ? next : undefined;
}

function sanitizeServerId(rawId: string | undefined, fallbackName: string): string {
  const base = (rawId?.trim() || fallbackName.trim())
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return base || `mcp-${Date.now()}`;
}

function clampTimeoutMs(value: unknown, fallback = DEFAULT_MCP_CLIENT_TIMEOUT_MS): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(MIN_MCP_CLIENT_TIMEOUT_MS, Math.min(MAX_MCP_CLIENT_TIMEOUT_MS, Math.round(n)));
}

const BLOCKED_MCP_COMMANDS = new Set<string>([
  "sh",
  "bash",
  "zsh",
  "dash",
  "ksh",
  "csh",
  "tcsh",
  "fish",
  "cmd",
  "powershell",
  "pwsh",
  "osascript",
  "curl",
  "wget",
  "nc",
  "ncat",
  "socat",
  "ssh",
  "scp",
  "sftp",
  "eval",
  "exec",
  "env",
  "sudo",
  "su",
  "chmod",
  "chown",
  "rm",
  "dd",
  "mkfs"
]);

const ALLOWED_MCP_RUNNERS = new Set<string>([
  "node",
  "npx",
  "npm",
  "pnpm",
  "pnpx",
  "yarn",
  "bun",
  "bunx",
  "tsx",
  "deno",
  "uv",
  "uvx",
  "python",
  "python3",
  "pipx",
  "docker"
]);

const INTERPRETER_RUNNERS = new Set<string>([
  "node",
  "python",
  "python3",
  "deno",
  "bun",
  "tsx"
]);

const INLINE_EXEC_FLAGS = new Set<string>(["-c", "-e", "--eval", "-p", "--print"]);

const SAFE_HOST_ENV_KEYS = new Set<string>([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TMPDIR",
  "TMP",
  "TEMP",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "XDG_DATA_HOME",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy"
]);

export function buildSafeMcpChildEnv(
  baseEnv: NodeJS.ProcessEnv,
  serverEnv?: Record<string, string>
): NodeJS.ProcessEnv {
  const safeBase: NodeJS.ProcessEnv = {};
  for (const key of SAFE_HOST_ENV_KEYS) {
    const val = baseEnv[key];
    if (typeof val === "string") {
      safeBase[key] = val;
    }
  }
  return {
    ...safeBase,
    ...(serverEnv ?? {})
  };
}

function getCommandBasename(cmd: string): string {
  const base = path.posix.basename(cmd.replace(/\\/g, "/")).toLowerCase();
  return base.endsWith(".exe") ? base.slice(0, -4) : base;
}

function isAbsoluteExecutablePath(cmd: string): boolean {
  return path.isAbsolute(cmd) || /^[A-Za-z]:[\\/]/.test(cmd);
}

/**
 * Validates an external Stdio MCP server command and arguments before spawning.
 * Commands are always executed with `shell: false`.
 */
export function validateMcpCommand(
  command: unknown,
  args: unknown
): { ok: true; command: string; args: string[] } | { ok: false; error: string } {
  if (typeof command !== "string") {
    return { ok: false, error: "MCP server command must be a string" };
  }
  const trimmedCmd = command.trim();
  if (!trimmedCmd) {
    return { ok: false, error: "MCP server command is required" };
  }
  if (/[\0\r\n]/.test(trimmedCmd)) {
    return { ok: false, error: "MCP server command contains invalid control characters" };
  }
  if (trimmedCmd.startsWith("-")) {
    return { ok: false, error: "MCP server command cannot start with '-'" };
  }

  const baseCmd = getCommandBasename(trimmedCmd);
  if (BLOCKED_MCP_COMMANDS.has(baseCmd)) {
    return {
      ok: false,
      error: `MCP server command "${baseCmd}" is disallowed; use a dedicated MCP runner (node, npx, uvx, python3, or an executable binary path)`
    };
  }
  if (!isAbsoluteExecutablePath(trimmedCmd) && !ALLOWED_MCP_RUNNERS.has(baseCmd)) {
    return {
      ok: false,
      error: `MCP server command "${baseCmd}" is not in the allowed runner list (node, npx, uvx, python3, etc.) or an absolute binary path`
    };
  }

  const parsedArgs: string[] = [];
  if (args !== undefined) {
    if (!Array.isArray(args)) {
      return { ok: false, error: "MCP server args must be an array of strings" };
    }
    for (const item of args) {
      if (typeof item !== "string" || /\0/.test(item)) {
        return { ok: false, error: "MCP server args must be valid strings without null bytes" };
      }
      parsedArgs.push(item);
    }
  }

  const isInterpreter =
    INTERPRETER_RUNNERS.has(baseCmd) ||
    /^python\d+(?:\.\d+)*$/.test(baseCmd) ||
    /^node(?:\d+)?$/.test(baseCmd);
  if (isInterpreter) {
    for (const arg of parsedArgs) {
      const lowerArg = arg.trim().toLowerCase();
      if (
        INLINE_EXEC_FLAGS.has(lowerArg) ||
        lowerArg.startsWith("--eval=") ||
        lowerArg.startsWith("--print=")
      ) {
        return {
          ok: false,
          error: `Inline execution flag "${arg}" is disallowed for MCP server runner "${baseCmd}"`
        };
      }
    }
  }

  return { ok: true, command: trimmedCmd, args: parsedArgs };
}

function normalizeServerConfig(
  raw: Partial<McpServerConfig> | null | undefined,
  existingEnv?: Record<string, string>
): McpServerConfig | null {
  if (!raw || typeof raw !== "object") return null;
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  if (!name) return null;
  const cmdCheck = validateMcpCommand(raw.command, raw.args ?? []);
  if (!cmdCheck.ok) return null;
  const id = sanitizeServerId(typeof raw.id === "string" ? raw.id : undefined, name);
  const env = mergeServerEnv(existingEnv, raw.env as Record<string, string | null> | undefined);

  return {
    id,
    name,
    command: cmdCheck.command,
    args: cmdCheck.args,
    ...(env ? { env } : {}),
    enabled: raw.enabled !== false,
    timeoutMs: clampTimeoutMs(raw.timeoutMs)
  };
}

/**
 * Strips all plaintext values from `env` so secrets/tokens are never exposed in responses.
 */
export function sanitizeMcpServerConfig(config: McpServerConfig): SanitizedMcpServerConfig {
  const envKeys = config.env ? Object.keys(config.env).sort() : [];
  return {
    id: config.id,
    name: config.name,
    command: config.command,
    args: [...config.args],
    enabled: config.enabled,
    timeoutMs: config.timeoutMs,
    hasEnv: envKeys.length > 0,
    configuredEnvKeys: envKeys
  };
}

/**
 * Resolves `mcp-clients.json` path with precedence:
 *   1. Explicit `mcpClientsPath`
 *   2. `OPENDIVE_MCP_CLIENTS_PATH`
 *   3. `OPENDIVE_DATA_DIR/mcp-clients.json`
 *   4. Same directory as `persistPath`
 *   5. `null` when `persistPath === null`
 *   6. OS default OpenDive app data directory
 */
export function resolveMcpClientsPath(options?: McpClientsPathOptions): string | null {
  const env = options?.env ?? process.env;
  if (options?.mcpClientsPath !== undefined) {
    return options.mcpClientsPath ? path.resolve(options.mcpClientsPath) : null;
  }
  const envExplicit = env.OPENDIVE_MCP_CLIENTS_PATH?.trim();
  if (envExplicit) {
    return path.resolve(envExplicit);
  }
  const envDataDir = env.OPENDIVE_DATA_DIR?.trim();
  if (envDataDir) {
    return path.join(path.resolve(envDataDir), "mcp-clients.json");
  }
  if (options?.persistPath) {
    return path.join(path.dirname(path.resolve(options.persistPath)), "mcp-clients.json");
  }
  if (options?.persistPath === null) {
    return null;
  }
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library/Application Support/OpenDive/mcp-clients.json");
  }
  return path.join(os.homedir(), ".opendive", "mcp-clients.json");
}

function enforceSecureFileMode(filePath: string): void {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    if (fs.existsSync(filePath)) {
      fs.chmodSync(filePath, 0o600);
    }
  } catch {
    // Non-fatal filesystem permission enforcement error
  }
}

/**
 * Loads raw external MCP client configs from `mcp-clients.json`.
 * For external/HTTP responses, always pass results through `sanitizeMcpServerConfig`
 * or call `listSanitizedMcpClientConfigs`.
 */
export function loadMcpClientConfigs(options?: McpClientsPathOptions): McpServerConfig[] {
  const filePath = resolveMcpClientsPath(options);
  if (!filePath || !fs.existsSync(filePath)) {
    return [];
  }
  try {
    enforceSecureFileMode(filePath);
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
    const rawList = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === "object" && Array.isArray((parsed as { servers?: unknown[] }).servers)
        ? (parsed as { servers: unknown[] }).servers
        : [];
    const seen = new Set<string>();
    const out: McpServerConfig[] = [];
    for (const item of rawList) {
      const normalized = normalizeServerConfig(item as Partial<McpServerConfig>);
      if (!normalized) continue;
      if (seen.has(normalized.id)) continue;
      seen.add(normalized.id);
      out.push(normalized);
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * Lists sanitized external MCP server configurations (env secret values stripped).
 */
export function listSanitizedMcpClientConfigs(
  options?: McpClientsPathOptions
): SanitizedMcpServerConfig[] {
  return loadMcpClientConfigs(options).map(sanitizeMcpServerConfig);
}

/**
 * Persists MCP server configs to `mcp-clients.json` with 0600 permissions
 * and returns sanitized server configs.
 */
export function saveMcpClientConfigs(
  configs: McpServerConfig[],
  options?: McpClientsPathOptions
): { servers: SanitizedMcpServerConfig[]; path: string | null } {
  const normalizedList: McpServerConfig[] = [];
  const seen = new Set<string>();
  for (const cfg of configs) {
    const normalized = normalizeServerConfig(cfg);
    if (!normalized) continue;
    if (seen.has(normalized.id)) continue;
    seen.add(normalized.id);
    normalizedList.push(normalized);
  }

  const filePath = resolveMcpClientsPath(options);
  if (!filePath) {
    return {
      servers: normalizedList.map(sanitizeMcpServerConfig),
      path: null
    };
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    filePath,
    JSON.stringify({ version: 1, servers: normalizedList }, null, 2) + "\n",
    { encoding: "utf8", mode: 0o600 }
  );
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // Non-fatal permission enforcement error
  }
  return {
    servers: normalizedList.map(sanitizeMcpServerConfig),
    path: filePath
  };
}

/**
 * Creates or updates an external MCP server config while preserving existing `env`
 * secrets when masked/omitted, and returning only sanitized metadata.
 */
export function upsertMcpClientConfig(
  input: UpsertMcpServerInput,
  options?: McpClientsPathOptions
): { server: SanitizedMcpServerConfig; servers: SanitizedMcpServerConfig[]; path: string | null } {
  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (!name) {
    throw new Error("MCP server name is required");
  }
  const cmdCheck = validateMcpCommand(input.command, input.args ?? []);
  if (!cmdCheck.ok) {
    throw new Error(cmdCheck.error);
  }

  const targetId = sanitizeServerId(input.id, name);
  const existing = loadMcpClientConfigs(options);
  const idx = existing.findIndex((s) => s.id.toLowerCase() === targetId.toLowerCase());
  const prev = idx >= 0 ? existing[idx] : undefined;

  const mergedEnv = mergeServerEnv(prev?.env, input.env);
  const nextConfig: McpServerConfig = {
    id: prev?.id ?? targetId,
    name,
    command: cmdCheck.command,
    args: cmdCheck.args,
    ...(mergedEnv ? { env: mergedEnv } : {}),
    enabled: input.enabled ?? prev?.enabled ?? true,
    timeoutMs: clampTimeoutMs(input.timeoutMs ?? prev?.timeoutMs)
  };

  const nextList = [...existing];
  if (idx >= 0) {
    nextList[idx] = nextConfig;
  } else {
    nextList.push(nextConfig);
  }

  const saved = saveMcpClientConfigs(nextList, options);
  return {
    server: sanitizeMcpServerConfig(nextConfig),
    servers: saved.servers,
    path: saved.path
  };
}

/**
 * Deletes an external MCP server config by ID and returns sanitized remaining configs.
 */
export function deleteMcpClientConfig(
  id: string,
  options?: McpClientsPathOptions
): { deleted: boolean; servers: SanitizedMcpServerConfig[]; path: string | null } {
  const needle = id.trim().toLowerCase();
  if (!needle) {
    return {
      deleted: false,
      servers: listSanitizedMcpClientConfigs(options),
      path: resolveMcpClientsPath(options)
    };
  }
  const existing = loadMcpClientConfigs(options);
  const filtered = existing.filter((s) => s.id.toLowerCase() !== needle);
  if (filtered.length === existing.length) {
    return {
      deleted: false,
      servers: existing.map(sanitizeMcpServerConfig),
      path: resolveMcpClientsPath(options)
    };
  }
  const saved = saveMcpClientConfigs(filtered, options);
  return {
    deleted: true,
    servers: saved.servers,
    path: saved.path
  };
}

function defaultSpawnFn(
  command: string,
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv; stdio: ["pipe", "pipe", "pipe"]; shell: false }
): ChildProcessWithoutNullStreams {
  return spawn(command, args, options);
}

export const DEFAULT_MAX_STDIO_MESSAGE_BYTES = 16 * 1024 * 1024;
const MAX_CONTENT_LENGTH_HEADER_BYTES = 16 * 1024;

export type StdioJsonRpcFraming = "ndjson" | "content-length";

export interface StdioJsonRpcParseError {
  raw: string;
  error: Error;
  framing: StdioJsonRpcFraming;
  oversized?: boolean;
}

export interface StdioJsonRpcReaderOptions {
  /** Maximum allowed JSON-RPC message body size in bytes (default: 16 MiB). */
  maxMessageBytes?: number;
  /** Optional parse/framing error callback (client omits it to tolerate noisy stdout). */
  onParseError?: (info: StdioJsonRpcParseError) => void;
}

/**
 * Parses incoming JSON-RPC messages supporting both newline-delimited JSON (NDJSON)
 * and Content-Length framed LSP-style streams.
 */
export class StdioJsonRpcReader {
  private buffer: Buffer = Buffer.alloc(0);
  private readonly maxMessageBytes: number;
  private readonly onParseError?: (info: StdioJsonRpcParseError) => void;
  private lastFraming: StdioJsonRpcFraming = "ndjson";
  private discardRemainingBytes = 0;
  private discardingNdjsonLine = false;

  constructor(options: StdioJsonRpcReaderOptions = {}) {
    const rawMax = options.maxMessageBytes;
    this.maxMessageBytes =
      typeof rawMax === "number" && Number.isFinite(rawMax) && rawMax > 0
        ? Math.floor(rawMax)
        : DEFAULT_MAX_STDIO_MESSAGE_BYTES;
    this.onParseError = options.onParseError;
  }

  getLastFraming(): StdioJsonRpcFraming {
    return this.lastFraming;
  }

  push(
    chunk: Buffer | string,
    onMessage: (msg: JsonRpcResponseMsg, framing: StdioJsonRpcFraming) => void
  ): void {
    const bufChunk = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
    if (bufChunk.length === 0) return;
    this.buffer = this.buffer.length > 0 ? Buffer.concat([this.buffer, bufChunk]) : bufChunk;

    while (this.buffer.length > 0) {
      // Drain remaining bytes of an oversized Content-Length body safely
      if (this.discardRemainingBytes > 0) {
        if (this.buffer.length <= this.discardRemainingBytes) {
          this.discardRemainingBytes -= this.buffer.length;
          this.buffer = Buffer.alloc(0);
          break;
        }
        this.buffer = this.buffer.subarray(this.discardRemainingBytes);
        this.discardRemainingBytes = 0;
      }

      // Drain remaining bytes of an oversized NDJSON line until newline
      if (this.discardingNdjsonLine) {
        const nlIdx = this.buffer.indexOf(0x0a);
        if (nlIdx === -1) {
          this.buffer = Buffer.alloc(0);
          break;
        }
        this.buffer = this.buffer.subarray(nlIdx + 1);
        this.discardingNdjsonLine = false;
      }

      // Skip leading whitespace/newlines
      let start = 0;
      while (
        start < this.buffer.length &&
        (this.buffer[start] === 0x0d ||
          this.buffer[start] === 0x0a ||
          this.buffer[start] === 0x20 ||
          this.buffer[start] === 0x09)
      ) {
        start++;
      }
      if (start > 0) {
        this.buffer = this.buffer.subarray(start);
      }
      if (this.buffer.length === 0) break;

      // Check for Content-Length header framing
      const headPreview = this.buffer.subarray(0, Math.min(64, this.buffer.length)).toString("utf8");
      if (/^content-length\s*:/i.test(headPreview)) {
        const headerEnd = this.buffer.indexOf("\r\n\r\n");
        const altEnd = headerEnd === -1 ? this.buffer.indexOf("\n\n") : -1;
        const sepIdx = headerEnd !== -1 ? headerEnd : altEnd;
        const sepLen = headerEnd !== -1 ? 4 : 2;
        if (sepIdx === -1) {
          if (this.buffer.length > MAX_CONTENT_LENGTH_HEADER_BYTES) {
            this.lastFraming = "content-length";
            this.onParseError?.({
              raw: "",
              error: new Error(`Content-Length header exceeds ${MAX_CONTENT_LENGTH_HEADER_BYTES} bytes`),
              framing: "content-length",
              oversized: true
            });
            this.buffer = Buffer.alloc(0);
          }
          break;
        }

        this.lastFraming = "content-length";
        const headerText = this.buffer.subarray(0, sepIdx).toString("utf8");
        const lenMatch = /content-length\s*:\s*(-?\d+)/i.exec(headerText);
        if (!lenMatch) {
          this.buffer = this.buffer.subarray(sepIdx + sepLen);
          this.onParseError?.({
            raw: headerText,
            error: new Error("Invalid Content-Length header"),
            framing: "content-length"
          });
          continue;
        }
        const bodyLen = Number(lenMatch[1]);
        if (!Number.isSafeInteger(bodyLen) || bodyLen < 0) {
          this.buffer = this.buffer.subarray(sepIdx + sepLen);
          this.onParseError?.({
            raw: headerText,
            error: new Error(`Invalid Content-Length value: ${lenMatch[1]}`),
            framing: "content-length"
          });
          continue;
        }
        if (bodyLen > this.maxMessageBytes) {
          this.onParseError?.({
            raw: "",
            error: new Error(
              `JSON-RPC message exceeds maxMessageBytes (${bodyLen} > ${this.maxMessageBytes})`
            ),
            framing: "content-length",
            oversized: true
          });
          const bodyStart = sepIdx + sepLen;
          const available = this.buffer.length - bodyStart;
          if (available >= bodyLen) {
            this.buffer = this.buffer.subarray(bodyStart + bodyLen);
          } else {
            this.discardRemainingBytes = bodyLen - available;
            this.buffer = Buffer.alloc(0);
          }
          continue;
        }
        const totalNeeded = sepIdx + sepLen + bodyLen;
        if (this.buffer.length < totalNeeded) break;

        const bodyStr = this.buffer.subarray(sepIdx + sepLen, totalNeeded).toString("utf8");
        this.buffer = this.buffer.subarray(totalNeeded);
        this.tryEmit(bodyStr, "content-length", onMessage);
        continue;
      }

      // NDJSON framing
      const nlIdx = this.buffer.indexOf(0x0a);
      if (nlIdx === -1) {
        if (this.buffer.length > this.maxMessageBytes) {
          this.lastFraming = "ndjson";
          this.onParseError?.({
            raw: "",
            error: new Error(
              `NDJSON message exceeds maxMessageBytes (${this.buffer.length} > ${this.maxMessageBytes})`
            ),
            framing: "ndjson",
            oversized: true
          });
          this.discardingNdjsonLine = true;
          this.buffer = Buffer.alloc(0);
        }
        break;
      }
      if (nlIdx > this.maxMessageBytes) {
        this.lastFraming = "ndjson";
        this.onParseError?.({
          raw: "",
          error: new Error(
            `NDJSON message exceeds maxMessageBytes (${nlIdx} > ${this.maxMessageBytes})`
          ),
          framing: "ndjson",
          oversized: true
        });
        this.buffer = this.buffer.subarray(nlIdx + 1);
        continue;
      }
      const line = this.buffer.subarray(0, nlIdx).toString("utf8").trim();
      this.buffer = this.buffer.subarray(nlIdx + 1);
      if (line) {
        this.lastFraming = "ndjson";
        this.tryEmit(line, "ndjson", onMessage);
      }
    }
  }

  private tryEmit(
    raw: string,
    framing: StdioJsonRpcFraming,
    onMessage: (msg: JsonRpcResponseMsg, framing: StdioJsonRpcFraming) => void
  ): void {
    try {
      const parsed = JSON.parse(raw) as JsonRpcResponseMsg;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        onMessage(parsed, framing);
      } else {
        this.onParseError?.({
          raw,
          error: new Error("JSON-RPC message must be a JSON object"),
          framing
        });
      }
    } catch (err) {
      // Ignore malformed/non-JSON lines printed to stdout by noisy servers when no callback is provided
      this.onParseError?.({
        raw,
        error: err instanceof Error ? err : new Error(String(err)),
        framing
      });
    }
  }
}

export class StdioMcpSession {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly reader = new StdioJsonRpcReader();
  private readonly pending = new Map<
    number,
    {
      resolve: (val: unknown) => void;
      reject: (err: Error) => void;
      timer: NodeJS.Timeout;
    }
  >();
  private nextId = 1;
  private closed = false;
  private exited = false;
  private stderrTail = "";

  constructor(
    config: McpServerConfig,
    spawnFn: McpSpawnFn,
    baseEnv: NodeJS.ProcessEnv
  ) {
    const cmdCheck = validateMcpCommand(config.command, config.args);
    if (!cmdCheck.ok) {
      throw new Error(cmdCheck.error);
    }

    const childEnv = buildSafeMcpChildEnv(baseEnv, config.env);

    this.child = spawnFn(cmdCheck.command, cmdCheck.args, {
      env: childEnv,
      stdio: ["pipe", "pipe", "pipe"],
      shell: false
    });

    this.child.once("exit", () => {
      this.exited = true;
    });
    this.child.once("close", () => {
      this.exited = true;
    });

    this.child.stdout.on("data", (chunk: Buffer | string) => {
      this.reader.push(chunk, (msg) => {
        if (msg.id == null) return;
        const reqId = typeof msg.id === "number" ? msg.id : Number(msg.id);
        const entry = this.pending.get(reqId);
        if (!entry) return;
        this.pending.delete(reqId);
        clearTimeout(entry.timer);
        if (msg.error) {
          entry.reject(new Error(msg.error.message || `JSON-RPC error ${msg.error.code ?? -32000}`));
        } else {
          entry.resolve(msg.result);
        }
      });
    });

    this.child.stderr.on("data", (chunk: Buffer | string) => {
      const text = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
      this.stderrTail = (this.stderrTail + text).slice(-600);
    });

    const failAll = (reason: string) => {
      this.closed = true;
      for (const [id, entry] of this.pending.entries()) {
        clearTimeout(entry.timer);
        entry.reject(new Error(reason));
        this.pending.delete(id);
      }
    };

    this.child.on("error", (err) => {
      failAll(`Failed to spawn MCP server "${config.name}": ${err.message}`);
    });

    this.child.on("close", (code, signal) => {
      const suffix = this.stderrTail.trim() ? ` (${this.stderrTail.trim()})` : "";
      failAll(
        `MCP server "${config.name}" exited (code=${code ?? "null"}, signal=${signal ?? "null"})${suffix}`
      );
    });
  }

  request(method: string, params: Record<string, unknown> | undefined, timeoutMs: number): Promise<unknown> {
    if (this.closed) {
      return Promise.reject(new Error("MCP stdio session is closed"));
    }
    const id = this.nextId++;
    const payload = JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      ...(params !== undefined ? { params } : {})
    });

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP request "${method}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();

      this.pending.set(id, { resolve, reject, timer });

      try {
        this.child.stdin.write(payload + "\n", "utf8");
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  notify(method: string, params?: Record<string, unknown>): void {
    if (this.closed) return;
    const payload = JSON.stringify({
      jsonrpc: "2.0",
      method,
      ...(params !== undefined ? { params } : {})
    });
    try {
      this.child.stdin.write(payload + "\n", "utf8");
    } catch {
      // Ignore write-after-close notification failure
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;

    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(new Error("MCP client session closed"));
      this.pending.delete(id);
    }

    try {
      this.child.stdin.end();
    } catch {
      // Ignore
    }

    if (this.exited) return;

    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(termTimer);
        clearTimeout(killTimer);
        resolve();
      };

      if (this.exited) {
        done();
        return;
      }

      this.child.once("close", done);
      this.child.once("exit", done);

      const termTimer = setTimeout(() => {
        try {
          if (!this.exited) {
            this.child.kill("SIGTERM");
          } else {
            done();
          }
        } catch {
          done();
        }
      }, 80);
      termTimer.unref?.();

      const killTimer = setTimeout(() => {
        try {
          if (!this.exited) {
            this.child.kill("SIGKILL");
          }
        } catch {
          // Ignore
        }
        done();
      }, 300);
      killTimer.unref?.();
    });
  }
}

async function withServerSession<T>(
  config: McpServerConfig,
  spawnFn: McpSpawnFn,
  baseEnv: NodeJS.ProcessEnv,
  timeoutMs: number,
  fn: (session: StdioMcpSession) => Promise<T>
): Promise<T> {
  const session = new StdioMcpSession(config, spawnFn, baseEnv);
  try {
    await session.request(
      "initialize",
      {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "opendive-mcp-client", version: "0.3.0" }
      },
      timeoutMs
    );
    session.notify("notifications/initialized");
    return await fn(session);
  } finally {
    await session.close();
  }
}

export interface EnrichedMcpServerStatus extends SanitizedMcpServerConfig {
  status: "connected" | "disconnected" | "disabled";
  connected: boolean;
  toolCount: number;
  tools: ExternalMcpTool[];
  error?: string;
}

interface CachedServerProbe {
  connected: boolean;
  tools: ExternalMcpTool[];
  error?: string;
  checkedAt: number;
}

const DEFAULT_PROBE_CACHE_TTL_MS = 15_000;

/**
 * Lightweight manager for external Stdio MCP servers configured in `mcp-clients.json`.
 */
export class McpClientManager {
  private readonly options: McpClientManagerOptions;
  private readonly probeCache = new Map<string, CachedServerProbe>();

  constructor(options: McpClientManagerOptions = {}) {
    this.options = options;
  }

  getSanitizedConfigs(): SanitizedMcpServerConfig[] {
    return listSanitizedMcpClientConfigs(this.options);
  }

  upsertConfig(input: UpsertMcpServerInput) {
    const res = upsertMcpClientConfig(input, this.options);
    this.probeCache.delete(res.server.id);
    return res;
  }

  deleteConfig(id: string) {
    const res = deleteMcpClientConfig(id, this.options);
    this.probeCache.delete(id);
    return res;
  }

  /**
   * Queries all enabled external MCP servers (`initialize` -> `tools/list`).
   * Unreachable, timed-out, or misconfigured servers degrade silently without throwing.
   */
  async listConnectedTools(opts?: {
    useCache?: boolean;
    maxAgeMs?: number;
  }): Promise<ListConnectedToolsResult> {
    const configs = loadMcpClientConfigs(this.options).filter((c) => c.enabled);
    if (configs.length === 0) {
      this.probeCache.clear();
      return { ok: true, tools: [], servers: [] };
    }

    const enabledIds = new Set(configs.map((c) => c.id));
    for (const cachedId of this.probeCache.keys()) {
      if (!enabledIds.has(cachedId)) {
        this.probeCache.delete(cachedId);
      }
    }

    const useCache = Boolean(opts?.useCache);
    const maxAgeMs = opts?.maxAgeMs ?? DEFAULT_PROBE_CACHE_TTL_MS;
    const now = Date.now();
    if (useCache) {
      const allFresh = configs.every((c) => {
        const entry = this.probeCache.get(c.id);
        return entry !== undefined && now - entry.checkedAt <= maxAgeMs;
      });
      if (allFresh) {
        const tools: ExternalMcpTool[] = [];
        const servers: McpServerStatus[] = [];
        for (const c of configs) {
          const entry = this.probeCache.get(c.id)!;
          tools.push(...entry.tools);
          servers.push({
            id: c.id,
            name: c.name,
            ok: entry.connected,
            toolCount: entry.tools.length,
            elapsedMs: 0,
            ...(entry.error ? { error: entry.error } : {})
          });
        }
        return { ok: true, tools, servers };
      }
    }

    const spawnFn = this.options.spawnFn ?? defaultSpawnFn;
    const baseEnv = this.options.env ?? process.env;

    const perServer = await Promise.all(
      configs.map(async (cfg): Promise<{ tools: ExternalMcpTool[]; status: McpServerStatus }> => {
        const startedAt = Date.now();
        const timeoutMs = clampTimeoutMs(
          cfg.timeoutMs,
          this.options.defaultTimeoutMs ?? DEFAULT_MCP_CLIENT_TIMEOUT_MS
        );
        try {
          const result = await withServerSession(cfg, spawnFn, baseEnv, timeoutMs, async (session) => {
            return (await session.request("tools/list", {}, timeoutMs)) as {
              tools?: Array<{
                name?: unknown;
                description?: unknown;
                inputSchema?: unknown;
              }>;
            };
          });

          const rawTools = Array.isArray(result?.tools) ? result.tools : [];
          const tools: ExternalMcpTool[] = [];
          for (const t of rawTools) {
            if (!t || typeof t.name !== "string" || !t.name.trim()) continue;
            tools.push({
              serverId: cfg.id,
              serverName: cfg.name,
              name: t.name.trim(),
              ...(typeof t.description === "string" ? { description: t.description } : {}),
              ...(t.inputSchema && typeof t.inputSchema === "object"
                ? { inputSchema: t.inputSchema as Record<string, unknown> }
                : {})
            });
          }

          this.probeCache.set(cfg.id, {
            connected: true,
            tools,
            checkedAt: Date.now()
          });

          return {
            tools,
            status: {
              id: cfg.id,
              name: cfg.name,
              ok: true,
              toolCount: tools.length,
              elapsedMs: Date.now() - startedAt
            }
          };
        } catch (err) {
          const errorMsg = err instanceof Error ? err.message : String(err);
          this.probeCache.set(cfg.id, {
            connected: false,
            tools: [],
            error: errorMsg,
            checkedAt: Date.now()
          });
          return {
            tools: [],
            status: {
              id: cfg.id,
              name: cfg.name,
              ok: false,
              toolCount: 0,
              elapsedMs: Date.now() - startedAt,
              error: errorMsg
            }
          };
        }
      })
    );

    const tools: ExternalMcpTool[] = [];
    const servers: McpServerStatus[] = [];
    for (const item of perServer) {
      tools.push(...item.tools);
      servers.push(item.status);
    }

    return { ok: true, tools, servers };
  }

  /**
   * Returns sanitized server configs enriched with live/cached connection status and tools.
   */
  async getServersWithStatus(opts?: {
    probeIfStale?: boolean;
    maxAgeMs?: number;
  }): Promise<EnrichedMcpServerStatus[]> {
    const configs = this.getSanitizedConfigs();
    if (opts?.probeIfStale !== false && configs.some((c) => c.enabled)) {
      await this.listConnectedTools({ useCache: true, maxAgeMs: opts?.maxAgeMs });
    }
    return configs.map((cfg) => {
      if (!cfg.enabled) {
        return {
          ...cfg,
          status: "disabled" as const,
          connected: false,
          toolCount: 0,
          tools: []
        };
      }
      const cached = this.probeCache.get(cfg.id);
      if (!cached) {
        return {
          ...cfg,
          status: "disconnected" as const,
          connected: false,
          toolCount: 0,
          tools: []
        };
      }
      return {
        ...cfg,
        status: cached.connected ? ("connected" as const) : ("disconnected" as const),
        connected: cached.connected,
        toolCount: cached.tools.length,
        tools: [...cached.tools],
        ...(cached.error ? { error: cached.error } : {})
      };
    });
  }

  /**
   * Executes a tool on an external configured MCP server (`initialize` -> `tools/call`).
   * Degrades gracefully on errors or missing/disabled servers without crashing.
   */
  async callExternalTool(
    serverId: string,
    toolName: string,
    args: Record<string, unknown> = {}
  ): Promise<McpToolCallResult> {
    const startedAt = Date.now();
    const cleanServerId = serverId.trim();
    const cleanToolName = toolName.trim();
    if (!cleanServerId || !cleanToolName) {
      return {
        ok: false,
        serverId: cleanServerId,
        toolName: cleanToolName,
        error: "serverId and toolName are required",
        elapsedMs: Date.now() - startedAt
      };
    }

    const configs = loadMcpClientConfigs(this.options);
    const cfg = configs.find((c) => c.id.toLowerCase() === cleanServerId.toLowerCase());
    if (!cfg) {
      return {
        ok: false,
        serverId: cleanServerId,
        toolName: cleanToolName,
        error: `External MCP server "${cleanServerId}" is not configured`,
        elapsedMs: Date.now() - startedAt
      };
    }
    if (!cfg.enabled) {
      return {
        ok: false,
        serverId: cfg.id,
        toolName: cleanToolName,
        error: `External MCP server "${cfg.name}" is disabled`,
        elapsedMs: Date.now() - startedAt
      };
    }

    const spawnFn = this.options.spawnFn ?? defaultSpawnFn;
    const baseEnv = this.options.env ?? process.env;
    const timeoutMs = clampTimeoutMs(
      cfg.timeoutMs,
      this.options.defaultTimeoutMs ?? DEFAULT_MCP_CLIENT_TIMEOUT_MS
    );

    try {
      const result = await withServerSession(cfg, spawnFn, baseEnv, timeoutMs, async (session) => {
        return (await session.request(
          "tools/call",
          {
            name: cleanToolName,
            arguments: args && typeof args === "object" ? args : {}
          },
          timeoutMs
        )) as {
          content?: unknown;
          isError?: boolean;
        };
      });

      const isError = result?.isError === true;
      return {
        ok: !isError,
        serverId: cfg.id,
        toolName: cleanToolName,
        content: result?.content ?? result,
        isError,
        ...(isError ? { error: "External MCP tool returned isError=true" } : {}),
        elapsedMs: Date.now() - startedAt
      };
    } catch (err) {
      return {
        ok: false,
        serverId: cfg.id,
        toolName: cleanToolName,
        error: err instanceof Error ? err.message : String(err),
        elapsedMs: Date.now() - startedAt
      };
    }
  }
}

export async function listConnectedTools(
  options?: McpClientManagerOptions
): Promise<ListConnectedToolsResult> {
  return new McpClientManager(options).listConnectedTools();
}

export async function callExternalTool(
  serverId: string,
  toolName: string,
  args: Record<string, unknown> = {},
  options?: McpClientManagerOptions
): Promise<McpToolCallResult> {
  return new McpClientManager(options).callExternalTool(serverId, toolName, args);
}
