#!/usr/bin/env node
// Standalone CLI entry for the OpenDive MCP Server (`opendive-mcp` / `opendive mcp`).

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  startMcpStdioServer,
  type McpTransportMode,
  type OpenDiveMcpServerOptions
} from "./server.js";

export type McpPlatformMode = "auto" | "macos" | "sandbox";

export interface ParsedMcpCliArgs {
  mode: McpTransportMode;
  platform: McpPlatformMode;
  readOnly: boolean;
  allowApps?: string[];
  denyApps?: string[];
  allowTerminal: boolean;
  bridgePath?: string;
  dataDir?: string;
  serverUrl?: string;
  help: boolean;
  version: boolean;
}

/**
 * Frozen cross-workstream OpenDiveMcpServerOptions contract (design v2 §5.1).
 * Extended fields align with WS-B's implementation during integration.
 */
export interface FrozenMcpServerOptions
  extends Pick<OpenDiveMcpServerOptions, "mode" | "serverUrl"> {
  platform?: McpPlatformMode;
  readOnly?: boolean;
  allowApps?: string[];
  denyApps?: string[];
  allowTerminal?: boolean;
  bridgePath?: string;
  dataDir?: string;
}

const VALID_MODES = new Set<McpTransportMode>(["session", "http", "auto"]);
const VALID_PLATFORMS = new Set<McpPlatformMode>(["auto", "macos", "sandbox"]);

function splitCsvUnique(raw: string, existing?: string[]): string[] {
  const seen = new Set<string>(existing ?? []);
  const out = [...(existing ?? [])];
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function consumeOptionValue(
  argv: string[],
  index: number,
  flag: string,
  inlineValue: string | undefined
): { value: string; nextIndex: number } {
  if (inlineValue !== undefined) {
    if (!inlineValue.trim()) {
      throw new Error(`Flag ${flag} requires a non-empty value.`);
    }
    return { value: inlineValue, nextIndex: index };
  }
  const next = argv[index + 1];
  if (next === undefined || next.startsWith("-")) {
    throw new Error(`Flag ${flag} requires a value.`);
  }
  if (!next.trim()) {
    throw new Error(`Flag ${flag} requires a non-empty value.`);
  }
  return { value: next, nextIndex: index + 1 };
}

function validateServerUrl(raw: string): string {
  const trimmed = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid --server-url "${raw}": expected an http:// or https:// URL.`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `Invalid --server-url "${raw}": only http:// and https:// protocols are supported.`
    );
  }
  return trimmed.replace(/\/+$/, "");
}

export function parseMcpCliArgs(argv: string[]): ParsedMcpCliArgs {
  let explicitMode: McpTransportMode | undefined;
  let platform: McpPlatformMode = "auto";
  let readOnly = false;
  let allowApps: string[] | undefined;
  let denyApps: string[] | undefined;
  let allowTerminal = false;
  let bridgePath: string | undefined;
  let dataDir: string | undefined;
  let serverUrl: string | undefined;
  let help = false;
  let version = false;

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--") {
      if (i + 1 < argv.length) {
        throw new Error(`Unexpected positional argument: ${argv[i + 1]}`);
      }
      break;
    }

    if (token === "--help" || token === "-h") {
      help = true;
      continue;
    }
    if (token === "--version" || token === "-v" || token === "-V") {
      version = true;
      continue;
    }
    if (token === "--read-only") {
      readOnly = true;
      continue;
    }
    if (token === "--allow-terminal") {
      allowTerminal = true;
      continue;
    }

    const eqIdx = token.indexOf("=");
    const flag = eqIdx === -1 ? token : token.slice(0, eqIdx);
    const inlineValue = eqIdx === -1 ? undefined : token.slice(eqIdx + 1);

    switch (flag) {
      case "--mode": {
        const { value, nextIndex } = consumeOptionValue(argv, i, flag, inlineValue);
        i = nextIndex;
        const normalized = value.trim().toLowerCase() as McpTransportMode;
        if (!VALID_MODES.has(normalized)) {
          throw new Error(
            `Invalid --mode "${value}". Expected one of: session, http, auto.`
          );
        }
        explicitMode = normalized;
        break;
      }
      case "--platform": {
        const { value, nextIndex } = consumeOptionValue(argv, i, flag, inlineValue);
        i = nextIndex;
        const normalized = value.trim().toLowerCase() as McpPlatformMode;
        if (!VALID_PLATFORMS.has(normalized)) {
          throw new Error(
            `Invalid --platform "${value}". Expected one of: auto, macos, sandbox.`
          );
        }
        platform = normalized;
        break;
      }
      case "--allow-apps": {
        const { value, nextIndex } = consumeOptionValue(argv, i, flag, inlineValue);
        i = nextIndex;
        const merged = splitCsvUnique(value, allowApps);
        allowApps = merged.length > 0 ? merged : allowApps;
        break;
      }
      case "--deny-apps": {
        const { value, nextIndex } = consumeOptionValue(argv, i, flag, inlineValue);
        i = nextIndex;
        const merged = splitCsvUnique(value, denyApps);
        denyApps = merged.length > 0 ? merged : denyApps;
        break;
      }
      case "--bridge": {
        const { value, nextIndex } = consumeOptionValue(argv, i, flag, inlineValue);
        i = nextIndex;
        bridgePath = value.trim();
        break;
      }
      case "--data-dir": {
        const { value, nextIndex } = consumeOptionValue(argv, i, flag, inlineValue);
        i = nextIndex;
        dataDir = value.trim();
        break;
      }
      case "--server-url": {
        const { value, nextIndex } = consumeOptionValue(argv, i, flag, inlineValue);
        i = nextIndex;
        serverUrl = validateServerUrl(value);
        break;
      }
      default:
        throw new Error(`Unknown option: ${token}. Run with --help for usage.`);
    }
  }

  // Standalone CLI defaults to "session"; passing --server-url switches default to "http".
  const mode: McpTransportMode = explicitMode ?? (serverUrl ? "http" : "session");

  return {
    mode,
    platform,
    readOnly,
    ...(allowApps ? { allowApps } : {}),
    ...(denyApps ? { denyApps } : {}),
    allowTerminal,
    ...(bridgePath ? { bridgePath } : {}),
    ...(dataDir ? { dataDir } : {}),
    ...(serverUrl ? { serverUrl } : {}),
    help,
    version
  };
}

export function toMcpServerOptions(parsed: ParsedMcpCliArgs): FrozenMcpServerOptions {
  const options: FrozenMcpServerOptions = {
    mode: parsed.mode,
    platform: parsed.platform,
    readOnly: parsed.readOnly,
    allowTerminal: parsed.allowTerminal
  };
  if (parsed.allowApps && parsed.allowApps.length > 0) {
    options.allowApps = parsed.allowApps;
  }
  if (parsed.denyApps && parsed.denyApps.length > 0) {
    options.denyApps = parsed.denyApps;
  }
  if (parsed.bridgePath) {
    options.bridgePath = parsed.bridgePath;
  }
  if (parsed.dataDir) {
    options.dataDir = parsed.dataDir;
  }
  if (parsed.serverUrl) {
    options.serverUrl = parsed.serverUrl;
  }
  return options;
}

export function readPackageVersion(): string {
  const candidates = [
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../package.json"),
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../package.json")
  ];
  for (const pkgPath of candidates) {
    try {
      const parsed = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { version?: unknown };
      if (typeof parsed.version === "string" && parsed.version.trim()) {
        return parsed.version.trim();
      }
    } catch {
      // Try next candidate
    }
  }
  return "1.0.2";
}

export function formatMcpHelp(commandName = "opendive-mcp"): string {
  return [
    `OpenDive MCP Server v${readPackageVersion()}`,
    `Native macOS computer-use MCP server (ScreenCaptureKit + AXUIElement + CGEvent)`,
    "",
    `Usage:`,
    `  ${commandName} [options]`,
    "",
    `Options:`,
    `  --mode <session|http|auto>      Transport mode (default: "session", or "http" when --server-url is set)`,
    `  --platform <auto|macos|sandbox> Desktop adapter platform (default: "auto")`,
    `  --read-only                     Hide and reject mutating tools (allows inspect, Q&A, and stop)`,
    `  --allow-apps <csv>              Comma-separated app allowlist merged with guardrails.json`,
    `  --deny-apps <csv>               Comma-separated app denylist merged with guardrails.json`,
    `  --allow-terminal                Allow interacting with terminal and scripting apps (blocked by default)`,
    `  --bridge <path>                 Path to a prebuilt opendive-mac-bridge binary`,
    `  --data-dir <path>               Directory for state, guardrails.json, and SQLite history`,
    `  --server-url <url>              OpenDive HTTP server URL (e.g. http://127.0.0.1:8765)`,
    `  -v, --version                   Print version and exit`,
    `  -h, --help                      Show this help message and exit`,
    "",
    `Examples:`,
    `  npx -y opendive-mcp`,
    `  ${commandName} --read-only`,
    `  ${commandName} --mode http --server-url http://127.0.0.1:8765`,
    `  ${commandName} --platform sandbox --read-only`
  ].join("\n");
}

export function runMcpCli(argv: string[] = process.argv.slice(2), commandName = "opendive-mcp"): number {
  let parsed: ParsedMcpCliArgs;
  try {
    parsed = parseMcpCliArgs(argv);
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }

  if (parsed.help) {
    process.stdout.write(`${formatMcpHelp(commandName)}\n`);
    return 0;
  }
  if (parsed.version) {
    process.stdout.write(`${readPackageVersion()}\n`);
    return 0;
  }

  const options = toMcpServerOptions(parsed);
  // Forward-compatible cast until WS-B extends OpenDiveMcpServerOptions in integration.
  startMcpStdioServer(options as OpenDiveMcpServerOptions);
  return 0;
}

function isDirectEntrypoint(): boolean {
  if (!process.argv[1]) return false;
  try {
    const selfPath = fs.realpathSync(fileURLToPath(import.meta.url));
    const argPath = fs.realpathSync(path.resolve(process.argv[1]));
    return selfPath === argPath;
  } catch {
    return import.meta.url === `file://${process.argv[1]}`;
  }
}

if (isDirectEntrypoint()) {
  const code = runMcpCli(process.argv.slice(2));
  if (code !== 0) {
    process.exit(code);
  }
}
