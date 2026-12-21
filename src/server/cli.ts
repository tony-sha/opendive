#!/usr/bin/env node
// OpenDive CLI: serve | run | demo | doctor | mcp

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SandboxDesktopAdapter } from "../adapters/sandbox.js";
import { DesktopSession } from "../core/session.js";
import type { ExecutionMode, PlatformName } from "../core/types.js";
import {
  formatMcpHelp,
  parseMcpCliArgs,
  readPackageVersion,
  toMcpServerOptions
} from "../mcp/cli.js";
import { startMcpStdioServer, type OpenDiveMcpServerOptions } from "../mcp/server.js";
import {
  discoverProviderCatalog,
  resolveMagpieCandidateBaseUrl,
  resolveProvider,
  type ProviderCatalog
} from "../providers/index.js";
import { startOpenDiveServer } from "./index.js";

function getArg(args: string[], flag: string, fallback?: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx !== -1 && idx + 1 < args.length) return args[idx + 1];
  return fallback;
}

function checkCmd(bin: string): boolean {
  try {
    execFileSync("which", [bin], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

export type DoctorCheckStatus = "PASS" | "WARN" | "INFO" | "FIXED" | "FAIL";

export interface DoctorCheckRow {
  check: string;
  status: DoctorCheckStatus;
  detail: string;
}

export interface DoctorFixAction {
  kind: "chmod_0600" | "remove_stale_socket";
  target: string;
  applied: boolean;
  detail: string;
}

export interface DoctorOptions {
  fix?: boolean;
  port?: number;
  host?: string;
  dataDirs?: string[];
  socketScanDirs?: string[];
  cwd?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  catalog?: ProviderCatalog;
}

export interface DoctorReport {
  fixMode: boolean;
  os: string;
  nodeVersion: string;
  nodeSqliteAvailable: boolean;
  port: number;
  portOccupied: boolean;
  healthOk: boolean;
  magpieBaseUrl: string;
  magpieReachable: boolean;
  checks: DoctorCheckRow[];
  actions: DoctorFixAction[];
  catalog: ProviderCatalog;
}

function checkNodeSqlite(): { available: boolean; detail: string } {
  try {
    const req = createRequire(import.meta.url);
    const mod = req("node:sqlite") as typeof import("node:sqlite");
    if (!mod || typeof mod.DatabaseSync !== "function") {
      return { available: false, detail: "node:sqlite DatabaseSync missing (JSONL fallback)" };
    }
    const db = new mod.DatabaseSync(":memory:");
    db.close();
    return { available: true, detail: `available (${process.version} built-in)` };
  } catch (err) {
    return {
      available: false,
      detail: `unavailable (${err instanceof Error ? err.message : String(err)}; JSONL fallback active)`
    };
  }
}

async function probeTcpPort(host: string, port: number, timeoutMs = 800): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    let settled = false;
    const finish = (connected: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(connected);
    };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

async function probeUnixSocketAlive(sockPath: string, timeoutMs = 450): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection(sockPath);
    let settled = false;
    const finish = (alive: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(alive);
    };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

function collectSensitiveStateFiles(options: {
  dataDirs?: string[];
  cwd: string;
  homeDir: string;
  env: NodeJS.ProcessEnv;
}): string[] {
  const candidates = new Set<string>();
  const addDir = (dir: string | undefined) => {
    if (!dir) return;
    const resolved = path.resolve(dir);
    candidates.add(path.join(resolved, "state.json"));
    candidates.add(path.join(resolved, ".opendive-state.json"));
    candidates.add(path.join(resolved, "history.sqlite3"));
  };

  if (options.dataDirs && options.dataDirs.length > 0) {
    for (const dir of options.dataDirs) addDir(dir);
  } else {
    const envDataDir = options.env.OPENDIVE_DATA_DIR?.trim();
    if (envDataDir) addDir(envDataDir);
    const envHistoryDb = options.env.OPENDIVE_HISTORY_DB?.trim();
    if (envHistoryDb) candidates.add(path.resolve(envHistoryDb));

    addDir(path.join(options.homeDir, "Library/Application Support/OpenDive"));
    addDir(path.join(options.homeDir, ".opendive"));
    candidates.add(path.join(options.cwd, ".opendive-state.json"));
    candidates.add(path.join(options.cwd, "state.json"));
    candidates.add(path.join(options.cwd, "history.sqlite3"));
  }

  return Array.from(candidates).filter((p) => {
    try {
      return fs.existsSync(p) && fs.statSync(p).isFile();
    } catch {
      return false;
    }
  });
}

function collectSettingsSocketPaths(scanDirs: string[]): string[] {
  const results = new Set<string>();
  for (const baseDir of scanDirs) {
    try {
      if (!fs.existsSync(baseDir)) continue;
      for (const entry of fs.readdirSync(baseDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || !entry.name.startsWith("opendive-")) continue;
        const sockPath = path.join(baseDir, entry.name, "settings.sock");
        try {
          const st = fs.lstatSync(sockPath);
          if (st.isSocket() || st.isFile()) {
            results.add(sockPath);
          }
        } catch {
          // No settings.sock in this directory
        }
      }
    } catch {
      // Ignore unreadable temp root
    }
  }
  return Array.from(results);
}

export async function runDoctor(options: DoctorOptions = {}): Promise<DoctorReport> {
  const fixMode = Boolean(options.fix);
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const homeDir = options.homeDir ?? os.homedir();
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 8765;
  const fetchImpl = options.fetchImpl ?? fetch;

  const checks: DoctorCheckRow[] = [];
  const actions: DoctorFixAction[] = [];

  // 1. OS & Node.js runtime
  const osDesc = `${process.platform} (${process.arch})`;
  checks.push({ check: "OS Platform", status: "INFO", detail: osDesc });
  checks.push({ check: "Node.js", status: "PASS", detail: process.version });

  // 2. node:sqlite availability
  const sqlite = checkNodeSqlite();
  checks.push({
    check: "node:sqlite",
    status: sqlite.available ? "PASS" : "WARN",
    detail: sqlite.detail
  });

  // 3. Platform adapter binaries
  if (process.platform === "darwin") {
    const bridgeCandidates = [
      "/Applications/OpenDive.app/Contents/Helpers/opendive-mac-bridge",
      path.resolve(cwd, "native/macos/build/OpenDive.app/Contents/Helpers/opendive-mac-bridge"),
      path.resolve(cwd, "native/macos/build/opendive-mac-bridge")
    ];
    const foundBridge = bridgeCandidates.find((p) => fs.existsSync(p));
    checks.push({
      check: "macOS Bridge",
      status: foundBridge ? "PASS" : "INFO",
      detail: foundBridge ? foundBridge : "not built locally (sandbox works everywhere)"
    });
  } else {
    checks.push({
      check: "X11 xdotool",
      status: checkCmd("xdotool") ? "PASS" : "INFO",
      detail: checkCmd("xdotool") ? "available" : "not installed (sandbox works everywhere)"
    });
    checks.push({
      check: "scrot",
      status: checkCmd("scrot") ? "PASS" : "INFO",
      detail: checkCmd("scrot") ? "available" : "not installed"
    });
  }

  // 4. Data file permissions (state.json / .opendive-state.json / history.sqlite3 -> 0600)
  const stateFiles = collectSensitiveStateFiles({
    dataDirs: options.dataDirs,
    cwd,
    homeDir,
    env
  });

  if (stateFiles.length === 0) {
    checks.push({
      check: "Data File Modes",
      status: "INFO",
      detail: "no persisted state.json or history.sqlite3 files found yet"
    });
  } else {
    for (const filePath of stateFiles) {
      const mode = fs.statSync(filePath).mode & 0o777;
      const modeStr = `0${mode.toString(8).padStart(3, "0")}`;
      if (mode === 0o600) {
        checks.push({
          check: `Perm ${path.basename(filePath)}`,
          status: "PASS",
          detail: `0600 (${filePath})`
        });
      } else if (fixMode) {
        try {
          fs.chmodSync(filePath, 0o600);
          checks.push({
            check: `Perm ${path.basename(filePath)}`,
            status: "FIXED",
            detail: `chmod 0600 (was ${modeStr}) · ${filePath}`
          });
          actions.push({
            kind: "chmod_0600",
            target: filePath,
            applied: true,
            detail: `Updated permissions from ${modeStr} to 0600`
          });
        } catch (err) {
          checks.push({
            check: `Perm ${path.basename(filePath)}`,
            status: "FAIL",
            detail: `failed chmod 0600 (${err instanceof Error ? err.message : String(err)})`
          });
          actions.push({
            kind: "chmod_0600",
            target: filePath,
            applied: false,
            detail: err instanceof Error ? err.message : String(err)
          });
        }
      } else {
        checks.push({
          check: `Perm ${path.basename(filePath)}`,
          status: "WARN",
          detail: `${modeStr}, expected 0600 (${filePath}) — run --fix`
        });
      }
    }
  }

  // 5. Stale /tmp/opendive-*/settings.sock detection & safe cleanup
  const scanDirs = options.socketScanDirs ?? Array.from(new Set(["/tmp", os.tmpdir()]));
  const sockPaths = collectSettingsSocketPaths(scanDirs);
  let activeSockets = 0;
  let staleSockets = 0;
  let cleanedSockets = 0;

  for (const sockPath of sockPaths) {
    const alive = await probeUnixSocketAlive(sockPath);
    if (alive) {
      activeSockets += 1;
      continue;
    }
    staleSockets += 1;
    if (fixMode) {
      try {
        fs.unlinkSync(sockPath);
        const parentDir = path.dirname(sockPath);
        try {
          if (fs.readdirSync(parentDir).length === 0) {
            fs.rmdirSync(parentDir);
          }
        } catch {
          // Keep parent directory if non-empty
        }
        cleanedSockets += 1;
        actions.push({
          kind: "remove_stale_socket",
          target: sockPath,
          applied: true,
          detail: "Removed dead settings.sock"
        });
      } catch (err) {
        actions.push({
          kind: "remove_stale_socket",
          target: sockPath,
          applied: false,
          detail: err instanceof Error ? err.message : String(err)
        });
      }
    }
  }

  if (sockPaths.length === 0) {
    checks.push({
      check: "Settings Sockets",
      status: "PASS",
      detail: "no stale /tmp/opendive-*/settings.sock files"
    });
  } else if (staleSockets === 0) {
    checks.push({
      check: "Settings Sockets",
      status: "PASS",
      detail: `${activeSockets} active settings.sock, 0 stale`
    });
  } else if (fixMode) {
    checks.push({
      check: "Settings Sockets",
      status: cleanedSockets === staleSockets ? "FIXED" : "WARN",
      detail: `cleaned ${cleanedSockets}/${staleSockets} stale socket(s); kept ${activeSockets} active`
    });
  } else {
    checks.push({
      check: "Settings Sockets",
      status: "WARN",
      detail: `${staleSockets} stale socket(s) found (${activeSockets} active) — run --fix to clean`
    });
  }

  // 6. Port 8765 occupancy & local /api/health
  const portOccupied = await probeTcpPort(host, port);
  let healthOk = false;
  let healthDetail = `port ${port} is free (OpenDive server not running)`;

  if (portOccupied) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1200);
    try {
      const res = await fetchImpl(`http://${host}:${port}/api/health`, {
        signal: controller.signal
      });
      if (res.ok) {
        const body = (await res.json()) as {
          ok?: boolean;
          sessionId?: string;
          platform?: string;
        };
        if (body?.ok) {
          healthOk = true;
          healthDetail = `OpenDive healthy at http://${host}:${port}/api/health (platform=${body.platform ?? "unknown"}, session=${body.sessionId ?? "n/a"})`;
        } else {
          healthDetail = `port ${port} responded HTTP ${res.status} without ok:true`;
        }
      } else {
        healthDetail = `port ${port} occupied; /api/health returned HTTP ${res.status}`;
      }
    } catch (err) {
      healthDetail = `port ${port} occupied by non-OpenDive process or timed out (${err instanceof Error ? err.message : String(err)})`;
    } finally {
      clearTimeout(timer);
    }
  }

  checks.push({
    check: `Port ${port} & Health`,
    status: healthOk ? "PASS" : portOccupied ? "WARN" : "INFO",
    detail: healthDetail
  });

  // 7. Magpie reachability & Model Source Discovery
  const magpieCandidate = resolveMagpieCandidateBaseUrl(env, undefined, homeDir);
  const catalog =
    options.catalog ??
    (await discoverProviderCatalog({
      env,
      homeDir,
      fetchImpl,
      timeoutMs: 1200,
      forceRefresh: true
    }));

  checks.push({
    check: "Magpie Gateway",
    status: catalog.magpieReachable ? "PASS" : "INFO",
    detail: catalog.magpieReachable
      ? `reachable at ${catalog.magpieBaseUrl ?? magpieCandidate} (${catalog.totalModels} models)`
      : `unreachable at ${magpieCandidate} (demo & direct API keys still work)`
  });

  return {
    fixMode,
    os: osDesc,
    nodeVersion: process.version,
    nodeSqliteAvailable: sqlite.available,
    port,
    portOccupied,
    healthOk,
    magpieBaseUrl: catalog.magpieBaseUrl ?? magpieCandidate,
    magpieReachable: catalog.magpieReachable,
    checks,
    actions,
    catalog
  };
}

export function formatDoctorReport(report: DoctorReport): string {
  const lines: string[] = [];
  lines.push(`OpenDive Doctor${report.fixMode ? " (--fix)" : ""}`);
  lines.push("────────────────────────────────────────────────────────────────────────");
  lines.push(`${"Check".padEnd(22)} ${"Status".padEnd(8)} Detail`);
  lines.push(`${"─".repeat(22)} ${"─".repeat(8)} ${"─".repeat(42)}`);
  for (const row of report.checks) {
    lines.push(`${row.check.padEnd(22)} ${row.status.padEnd(8)} ${row.detail}`);
  }

  if (report.actions.length > 0) {
    lines.push("");
    lines.push("Fix Actions:");
    for (const act of report.actions) {
      const icon = act.applied ? "✓" : "✗";
      lines.push(`  ${icon} [${act.kind}] ${act.target} — ${act.detail}`);
    }
  } else if (!report.fixMode && report.checks.some((c) => c.status === "WARN")) {
    lines.push("");
    lines.push("Tip: Run `opendive doctor --fix` to apply safe permission & stale socket repairs.");
  }

  lines.push("");
  lines.push("Discovered Model Sources:");
  for (const src of report.catalog.sources) {
    lines.push(`  [${src.status.toUpperCase()}] ${src.label} — ${src.statusDetail}`);
    for (const p of src.models.slice(0, 6)) {
      lines.push(`    [${p.configured ? "✓" : " "}] ${p.spec.padEnd(42)} ${p.label}`);
    }
    if (src.models.length > 6) {
      lines.push(`    ... and ${src.models.length - 6} more`);
    }
  }
  return lines.join("\n");
}

async function main() {
  const [, , cmd = "serve", ...args] = process.argv;

  if (cmd === "doctor") {
    const fix = args.includes("--fix");
    const portArg = getArg(args, "--port");
    const port = portArg ? Number(portArg) : 8765;
    const dataDirArg = getArg(args, "--data-dir");
    const report = await runDoctor({
      fix,
      port: Number.isFinite(port) && port > 0 ? port : 8765,
      dataDirs: dataDirArg ? [dataDirArg] : undefined
    });
    console.log(formatDoctorReport(report));
    return;
  }

  if (cmd === "mcp") {
    let parsed;
    try {
      parsed = parseMcpCliArgs(args);
    } catch (err) {
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    }
    if (parsed.help) {
      process.stdout.write(`${formatMcpHelp("opendive mcp")}\n`);
      process.exit(0);
    }
    if (parsed.version) {
      process.stdout.write(`${readPackageVersion()}\n`);
      process.exit(0);
    }
    // Forward-compatible cast until WS-B extends OpenDiveMcpServerOptions in integration.
    startMcpStdioServer(toMcpServerOptions(parsed) as OpenDiveMcpServerOptions);
    return;
  }

  if (cmd === "demo" || cmd === "run") {
    const prompt = getArg(args, "--text") ?? "Remove the duplicate charges";
    const provider = getArg(args, "--provider", "demo:opendive")!;
    const mode = (getArg(args, "--mode", cmd === "demo" ? "drive" : "dry-run") as ExecutionMode) ?? "drive";
    const session = new DesktopSession({
      adapter: new SandboxDesktopAdapter(),
      providerResolver: (spec) => resolveProvider(spec),
      settings: { provider, mode }
    });
    await session.bootstrap();
    console.log(`OpenDive [${mode}] (${provider}) -> "${prompt}"\n`);
    const res = await session.submitPrompt(prompt, "text");
    for (const r of res.results) {
      const icon = r.ok ? (r.skipped ? "○" : "✓") : "✗";
      console.log(`  ${icon} [${r.durationMs.toFixed(1)}ms] ${r.raw}${r.reason ? ` (${r.reason})` : ""}`);
    }
    const summary = session.getProfiler().getSummary();
    console.log(
      `\nSix-Clock Summary: ${summary.sampleCount} cmds · avg=${summary.avgTotalMs}ms · p95=${summary.p95TotalMs}ms · rate=${summary.actionsPerMinute} cmds/min`
    );
    return;
  }

  if (cmd === "serve") {
    const port = Number(getArg(args, "--port", "8765"));
    const host = getArg(args, "--host", "127.0.0.1")!;
    const platform = (getArg(args, "--platform", "sandbox") as PlatformName) ?? "sandbox";
    const provider =
      getArg(args, "--provider") ??
      process.env.OPENDIVE_PROVIDER ??
      process.env.SKYDIVE_PROVIDER ??
      (platform === "macos" && process.env.OPENAI_API_KEY
        ? "openai:gpt-4o"
        : undefined);
    const staticDir = getArg(args, "--static");
    const persistPath = getArg(args, "--db") ?? path.join(process.cwd(), ".opendive-state.json");

    const srv = await startOpenDiveServer({
      port,
      host,
      platform,
      provider,
      staticDir,
      persistPath
    });
    console.log(`OpenDive Realtime Server listening on ${srv.url}`);
    console.log(`  WebSocket /realtime/od : ${srv.wsUrl}`);
    if (srv.settingsSocketPath) {
      console.log(`  Settings Unix Socket   : ${srv.settingsSocketPath}`);
    }
    console.log(`  Platform Adapter       : ${platform}`);
    console.log(`  Active Provider        : ${srv.session.getSettings().provider}`);

    process.on("uncaughtException", (err) => {
      console.error("[opendive] uncaughtException (kept alive):", err);
    });
    process.on("unhandledRejection", (reason) => {
      console.error("[opendive] unhandledRejection (kept alive):", reason);
    });

    const shutdown = async () => {
      await srv.close();
      process.exit(0);
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
    return;
  }

  console.error(`Unknown command: ${cmd}. Use serve | run | demo | doctor | mcp`);
  process.exit(1);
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
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
