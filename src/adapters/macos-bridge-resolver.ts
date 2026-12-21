// Async Single-Flight macOS Native Bridge Resolver & On-Demand Local Compiler
// Computes the SHA-256 source hash of `OpenDiveBridge.swift`, validates candidate binaries
// via `--version` so stale v1.0.2 bundles are never reused, and compiles locally via `swiftc`
// into a versioned cache directory when needed (zero Gatekeeper quarantine, stdout-pure stderr logs).

import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { BridgeStatusInfo } from "./types.js";

const execFileAsync = promisify(execFile);

const DEFAULT_LOCK_STALE_MS = 120_000;
const DEFAULT_LOCK_WAIT_MS = 120_000;
const DEFAULT_LOCK_POLL_MS = 150;
const DEFAULT_VERSION_TIMEOUT_MS = 2_500;
const DEFAULT_COMPILE_TIMEOUT_MS = 120_000;

export const BRIDGE_INSTALL_HINT =
  "Install Xcode Command Line Tools (`xcode-select --install`) or install OpenDive.app (`brew install --cask opendive`).";

export interface BridgeVersionProbeResult {
  ok: boolean;
  bridgeVersion?: string;
  sourceHash?: string;
  capabilities?: string[];
}

export interface BridgeCompileParams {
  swiftSourcePath: string;
  outputPath: string;
  tempOutputPath: string;
  buildInfoPath: string;
  expectedHash: string;
}

export interface EnsureMacBridgeOptions {
  explicitBridgePath?: string;
  swiftSourcePath?: string;
  dataDir?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  allowCompile?: boolean;
  forceReprobe?: boolean;
  lockStaleMs?: number;
  lockWaitMs?: number;
  lockPollMs?: number;
  probeVersion?: (binaryPath: string) => Promise<BridgeVersionProbeResult | null>;
  compileFn?: (params: BridgeCompileParams) => Promise<void>;
  isPidAlive?: (pid: number) => boolean;
  existsFn?: (p: string) => boolean;
  isExecutableFn?: (p: string) => boolean;
  pathEntries?: string[];
}

let inFlightResolve: { key: string; promise: Promise<BridgeStatusInfo> } | null = null;
let cachedStatus: BridgeStatusInfo | null = null;
const cachedByKey = new Map<string, BridgeStatusInfo>();

function cloneStatus(status: BridgeStatusInfo): BridgeStatusInfo {
  return {
    ...status,
    capabilities: [...status.capabilities]
  };
}

function defaultIsExecutable(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === "EPERM";
  }
}

function isScriptMockPath(filePath: string): boolean {
  return /\.(?:m?js|cjs|sh)$/i.test(filePath);
}

/**
 * Resolves the bundled `native/macos/OpenDiveBridge.swift` source path across
 * source execution (`src/adapters`) and compiled output (`dist-server/adapters`).
 */
export function resolveDefaultSwiftSourcePath(cwd: string = process.cwd()): string {
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(thisDir, "../../native/macos/OpenDiveBridge.swift"),
    path.resolve(cwd, "native/macos/OpenDiveBridge.swift")
  ];
  return candidates.find((p) => fs.existsSync(p)) ?? candidates[0];
}

/**
 * Computes the first 16 lowercase hex chars of the SHA-256 hash of `OpenDiveBridge.swift`.
 */
export function computeBridgeSourceHash(swiftSourcePath: string): string {
  const content = fs.readFileSync(swiftSourcePath);
  return crypto.createHash("sha256").update(content).digest("hex").slice(0, 16);
}

/**
 * Resolves the local cache directory for compiled `opendive-mac-bridge-<hash>` binaries.
 */
export function resolveBridgeCacheDir(options?: {
  dataDir?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}): string {
  const env = options?.env ?? process.env;
  const platform = options?.platform ?? process.platform;
  const override = options?.dataDir?.trim() || env.OPENDIVE_DATA_DIR?.trim();
  if (override) {
    return path.join(path.resolve(override), "bin");
  }
  if (platform === "darwin") {
    return path.join(os.homedir(), "Library/Application Support/OpenDive/bin");
  }
  return path.join(os.homedir(), ".opendive", "bin");
}

function resolveCandidatePaths(options: {
  explicitBridgePath?: string;
  expectedHash: string;
  cacheDir: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  pathEntries?: string[];
}): Array<{ path: string; source: BridgeStatusInfo["source"]; explicit: boolean }> {
  const { explicitBridgePath, expectedHash, cacheDir, cwd, env, pathEntries } = options;
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  const packageRoot = path.resolve(thisDir, "../..");
  const appBundle = env.OPENDIVE_APP_BUNDLE?.trim() || env.SKYDIVE_APP_BUNDLE?.trim();
  const candidates: Array<{ path: string; source: BridgeStatusInfo["source"]; explicit: boolean }> = [];
  const seen = new Set<string>();

  const push = (
    p: string | undefined,
    source: BridgeStatusInfo["source"],
    explicit = false
  ): void => {
    if (!p) return;
    const trimmed = p.trim();
    if (!trimmed) return;
    const resolved = path.resolve(trimmed);
    if (seen.has(resolved)) return;
    seen.add(resolved);
    candidates.push({ path: resolved, source, explicit });
  };

  push(explicitBridgePath, "explicit", true);
  push(env.OPENDIVE_MAC_BRIDGE, "explicit", true);
  push(env.SKYDIVE_MAC_BRIDGE, "explicit", true);

  if (appBundle) {
    push(path.join(appBundle, "Contents/Helpers/opendive-mac-bridge"), "bundle");
  }
  push(
    path.resolve(cwd, "native/macos/build/OpenDive.app/Contents/Helpers/opendive-mac-bridge"),
    "bundle"
  );
  push("/Applications/OpenDive.app/Contents/Helpers/opendive-mac-bridge", "bundle");
  push(path.join(os.homedir(), "Applications/OpenDive.app/Contents/Helpers/opendive-mac-bridge"), "bundle");

  push(path.join(packageRoot, "native/macos/build/opendive-mac-bridge"), "build");
  push(path.resolve(cwd, "native/macos/build/opendive-mac-bridge"), "build");

  if (expectedHash) {
    push(path.join(cacheDir, `opendive-mac-bridge-${expectedHash}`), "cache");
  }

  const dirs =
    pathEntries ??
    (env.PATH ? env.PATH.split(path.delimiter).filter(Boolean) : []);
  for (const dir of dirs) {
    push(path.join(dir, "opendive-mac-bridge"), "path");
  }

  return candidates;
}

async function defaultProbeVersion(binaryPath: string): Promise<BridgeVersionProbeResult | null> {
  try {
    const { stdout } = await execFileAsync(binaryPath, ["--version"], {
      timeout: DEFAULT_VERSION_TIMEOUT_MS,
      maxBuffer: 64 * 1024
    });
    const text = String(stdout ?? "").trim();
    if (!text) return null;
    const parsed = JSON.parse(text) as Record<string, unknown>;
    if (parsed.ok !== true) return null;
    return {
      ok: true,
      bridgeVersion: typeof parsed.bridgeVersion === "string" ? parsed.bridgeVersion : undefined,
      sourceHash: typeof parsed.sourceHash === "string" ? parsed.sourceHash : undefined,
      capabilities: Array.isArray(parsed.capabilities)
        ? parsed.capabilities.filter((c): c is string => typeof c === "string")
        : []
    };
  } catch {
    return null;
  }
}

async function defaultCompileBridge(params: BridgeCompileParams): Promise<void> {
  const args = [
    "-O",
    "-parse-as-library",
    "-DOPENDIVE_HAS_BUILD_INFO",
    params.swiftSourcePath,
    params.buildInfoPath,
    "-framework", "AppKit",
    "-framework", "CoreGraphics",
    "-framework", "CoreImage",
    "-framework", "CoreText",
    "-framework", "CoreMedia",
    "-framework", "CoreVideo",
    "-framework", "ApplicationServices",
    "-framework", "Carbon",
    "-framework", "ScreenCaptureKit",
    "-o", params.tempOutputPath
  ];

  await new Promise<void>((resolve, reject) => {
    execFile(
      "swiftc",
      args,
      { timeout: DEFAULT_COMPILE_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (stdout && stdout.trim()) {
          process.stderr.write(`[opendive-bridge] ${stdout.trim()}\n`);
        }
        if (stderr && stderr.trim()) {
          process.stderr.write(`[opendive-bridge] ${stderr.trim()}\n`);
        }
        if (err) {
          const detail = stderr?.trim() || stdout?.trim() || err.message;
          reject(new Error(`swiftc failed: ${detail}`));
          return;
        }
        resolve();
      }
    );
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function tryRemoveFile(filePath: string): void {
  try {
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
  } catch {
    // Ignore cleanup errors
  }
}

function isLockStale(
  lockPath: string,
  staleMs: number,
  isPidAlive: (pid: number) => boolean
): boolean {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(lockPath);
  } catch {
    return true;
  }
  const ageMs = Date.now() - stat.mtimeMs;
  if (ageMs > staleMs) {
    return true;
  }
  try {
    const raw = fs.readFileSync(lockPath, "utf8");
    const parsed = JSON.parse(raw) as { pid?: unknown; startedAt?: unknown };
    const pid = typeof parsed.pid === "number" ? parsed.pid : Number(parsed.pid);
    if (Number.isInteger(pid) && pid > 0) {
      if (!isPidAlive(pid)) {
        return true;
      }
      if (typeof parsed.startedAt === "number" && Date.now() - parsed.startedAt > staleMs) {
        return true;
      }
      return false;
    }
    return ageMs > 5_000;
  } catch {
    return ageMs > 5_000;
  }
}

function tryAcquireLock(lockPath: string): boolean {
  try {
    const fd = fs.openSync(
      lockPath,
      fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY,
      0o600
    );
    try {
      const payload = JSON.stringify({ pid: process.pid, startedAt: Date.now() }) + "\n";
      fs.writeFileSync(fd, payload, "utf8");
    } finally {
      fs.closeSync(fd);
    }
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "EEXIST") {
      return false;
    }
    throw err;
  }
}

function makeResolveKey(options: EnsureMacBridgeOptions, swiftSourcePath: string, cacheDir: string): string {
  const env = options.env ?? process.env;
  return JSON.stringify({
    explicit: options.explicitBridgePath ?? env.OPENDIVE_MAC_BRIDGE ?? env.SKYDIVE_MAC_BRIDGE ?? "",
    swiftSourcePath,
    cacheDir,
    allowCompile: options.allowCompile !== false,
    platform: options.platform ?? process.platform
  });
}

function updateCachedStatus(key: string, status: BridgeStatusInfo): BridgeStatusInfo {
  const copy = cloneStatus(status);
  cachedStatus = copy;
  if (status.state !== "compiling") {
    cachedByKey.set(key, copy);
  }
  return cloneStatus(copy);
}

/**
 * Records that a resolved native macOS bridge binary is actively running/ready
 * without overwriting an in-flight compilation or an already-probed ready status.
 */
export function recordBridgeReady(
  bridgePath: string,
  options?: {
    source?: BridgeStatusInfo["source"];
    bridgeVersion?: string | null;
    capabilities?: string[];
  }
): BridgeStatusInfo {
  if (cachedStatus?.compiling) {
    return cloneStatus(cachedStatus);
  }
  if (cachedStatus?.state === "ready" && cachedStatus.bridgePath === bridgePath) {
    return cloneStatus(cachedStatus);
  }
  const expectedHash = cachedStatus?.expectedHash ?? "";
  const actualHash = cachedStatus?.bridgePath === bridgePath ? cachedStatus.actualHash : null;
  const hashMatched = cachedStatus?.bridgePath === bridgePath ? cachedStatus.hashMatched : false;
  const next: BridgeStatusInfo = {
    state: "ready",
    bridgePath,
    expectedHash,
    actualHash,
    hashMatched,
    bridgeVersion:
      options?.bridgeVersion !== undefined
        ? options.bridgeVersion
        : (cachedStatus?.bridgeVersion ?? null),
    capabilities:
      options?.capabilities !== undefined
        ? [...options.capabilities]
        : (cachedStatus?.capabilities ?? []),
    source: options?.source ?? (cachedStatus?.source && cachedStatus.source !== "none" ? cachedStatus.source : "bundle"),
    compiling: false
  };
  cachedStatus = cloneStatus(next);
  return cloneStatus(next);
}

/**
 * Returns the latest known bridge resolution/compilation status without blocking.
 */
export function getBridgeStatus(): BridgeStatusInfo {
  if (cachedStatus) {
    return cloneStatus(cachedStatus);
  }
  return {
    state: process.platform === "darwin" ? "missing" : "unavailable",
    bridgePath: null,
    expectedHash: "",
    actualHash: null,
    hashMatched: false,
    bridgeVersion: null,
    capabilities: [],
    source: "none",
    compiling: false
  };
}

/**
 * Clears in-memory resolver cache (primarily for unit tests).
 */
export function resetBridgeResolverState(): void {
  cachedStatus = null;
  cachedByKey.clear();
  inFlightResolve = null;
}

async function resolveAndMaybeCompile(
  key: string,
  swiftSourcePath: string,
  cacheDir: string,
  options: EnsureMacBridgeOptions
): Promise<BridgeStatusInfo> {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const platform = options.platform ?? process.platform;
  const allowCompile = options.allowCompile !== false;
  const lockStaleMs = options.lockStaleMs ?? DEFAULT_LOCK_STALE_MS;
  const lockWaitMs = options.lockWaitMs ?? DEFAULT_LOCK_WAIT_MS;
  const lockPollMs = options.lockPollMs ?? DEFAULT_LOCK_POLL_MS;
  const probeVersion = options.probeVersion ?? defaultProbeVersion;
  const compileFn = options.compileFn ?? defaultCompileBridge;
  const isPidAlive = options.isPidAlive ?? defaultIsPidAlive;
  const isExecutable =
    options.isExecutableFn ??
    (options.existsFn ? (p: string) => options.existsFn!(p) : defaultIsExecutable);

  let expectedHash = "";
  try {
    expectedHash = computeBridgeSourceHash(swiftSourcePath);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (platform !== "darwin" && !options.compileFn) {
      return updateCachedStatus(key, {
        state: "unavailable",
        bridgePath: null,
        expectedHash: "",
        actualHash: null,
        hashMatched: false,
        bridgeVersion: null,
        capabilities: [],
        source: "none",
        compiling: false,
        error: `Swift bridge source unavailable: ${msg}`,
        hint: BRIDGE_INSTALL_HINT
      });
    }
    return updateCachedStatus(key, {
      state: "fallback",
      bridgePath: null,
      expectedHash: "",
      actualHash: null,
      hashMatched: false,
      bridgeVersion: null,
      capabilities: [],
      source: "none",
      compiling: false,
      error: `Failed to hash OpenDiveBridge.swift at ${swiftSourcePath}: ${msg}`,
      hint: BRIDGE_INSTALL_HINT
    });
  }

  const candidates = resolveCandidatePaths({
    explicitBridgePath: options.explicitBridgePath,
    expectedHash,
    cacheDir,
    cwd,
    env,
    pathEntries: options.pathEntries
  });

  let staleRejectedReason: string | undefined;

  for (const candidate of candidates) {
    if (!isExecutable(candidate.path)) continue;

    if (candidate.explicit) {
      const probe = isScriptMockPath(candidate.path)
        ? null
        : await probeVersion(candidate.path);
      const actualHash = probe?.sourceHash ?? null;
      const hashMatched = Boolean(actualHash && actualHash === expectedHash);
      return updateCachedStatus(key, {
        state: "ready",
        bridgePath: candidate.path,
        expectedHash,
        actualHash,
        hashMatched,
        bridgeVersion: probe?.bridgeVersion ?? null,
        capabilities: probe?.capabilities ?? [],
        source: "explicit",
        compiling: false,
        ...(probe && !hashMatched
          ? {
              hint: `Explicit bridge hash "${actualHash ?? "unknown"}" differs from expected "${expectedHash}".`
            }
          : {})
      });
    }

    const probe = await probeVersion(candidate.path);
    if (!probe || probe.sourceHash !== expectedHash) {
      const foundHash = probe?.sourceHash ?? "unversioned";
      staleRejectedReason = `Skipped outdated bridge at ${candidate.path} (sourceHash=${foundHash}, expected=${expectedHash})`;
      process.stderr.write(`[opendive-bridge] ${staleRejectedReason}\n`);
      continue;
    }

    return updateCachedStatus(key, {
      state: "ready",
      bridgePath: candidate.path,
      expectedHash,
      actualHash: probe.sourceHash ?? null,
      hashMatched: true,
      bridgeVersion: probe.bridgeVersion ?? null,
      capabilities: probe.capabilities ?? [],
      source: candidate.source,
      compiling: false
    });
  }

  if (!allowCompile || (platform !== "darwin" && !options.compileFn)) {
    return updateCachedStatus(key, {
      state: platform === "darwin" ? "fallback" : "unavailable",
      bridgePath: null,
      expectedHash,
      actualHash: null,
      hashMatched: false,
      bridgeVersion: null,
      capabilities: [],
      source: "none",
      compiling: false,
      ...(staleRejectedReason ? { error: staleRejectedReason } : {}),
      hint: BRIDGE_INSTALL_HINT
    });
  }

  // On-demand local compilation with O_CREAT|O_EXCL lock + stale lock recovery
  fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
  const targetPath = path.join(cacheDir, `opendive-mac-bridge-${expectedHash}`);
  const lockPath = `${targetPath}.lock`;
  const nonce = `${process.pid}.${Date.now().toString(36)}.${crypto.randomBytes(3).toString("hex")}`;
  const tempOutputPath = `${targetPath}.tmp.${nonce}`;
  const buildInfoPath = path.join(cacheDir, `BridgeBuildInfo.${nonce}.swift`);

  updateCachedStatus(key, {
    state: "compiling",
    bridgePath: null,
    expectedHash,
    actualHash: null,
    hashMatched: false,
    bridgeVersion: null,
    capabilities: [],
    source: "none",
    compiling: true
  });

  const waitDeadline = Date.now() + lockWaitMs;
  let ownsLock = false;

  while (Date.now() < waitDeadline) {
    if (isExecutable(targetPath)) {
      const probe = await probeVersion(targetPath);
      if (probe && probe.sourceHash === expectedHash) {
        return updateCachedStatus(key, {
          state: "ready",
          bridgePath: targetPath,
          expectedHash,
          actualHash: probe.sourceHash,
          hashMatched: true,
          bridgeVersion: probe.bridgeVersion ?? null,
          capabilities: probe.capabilities ?? [],
          source: "cache",
          compiling: false
        });
      }
    }

    if (tryAcquireLock(lockPath)) {
      ownsLock = true;
      break;
    }

    if (isLockStale(lockPath, lockStaleMs, isPidAlive)) {
      tryRemoveFile(lockPath);
      continue;
    }

    await sleep(lockPollMs);
  }

  if (!ownsLock) {
    if (isExecutable(targetPath)) {
      const probe = await probeVersion(targetPath);
      if (probe && probe.sourceHash === expectedHash) {
        return updateCachedStatus(key, {
          state: "ready",
          bridgePath: targetPath,
          expectedHash,
          actualHash: probe.sourceHash,
          hashMatched: true,
          bridgeVersion: probe.bridgeVersion ?? null,
          capabilities: probe.capabilities ?? [],
          source: "cache",
          compiling: false
        });
      }
    }
    return updateCachedStatus(key, {
      state: "fallback",
      bridgePath: null,
      expectedHash,
      actualHash: null,
      hashMatched: false,
      bridgeVersion: null,
      capabilities: [],
      source: "none",
      compiling: false,
      error: `Timed out waiting for bridge compile lock: ${lockPath}`,
      hint: BRIDGE_INSTALL_HINT
    });
  }

  const cleanupFiles = (): void => {
    tryRemoveFile(tempOutputPath);
    tryRemoveFile(buildInfoPath);
    tryRemoveFile(lockPath);
  };

  const onSignal = (sig: NodeJS.Signals): void => {
    cleanupFiles();
    if (process.listenerCount(sig) === 0) {
      process.kill(process.pid, sig);
    }
  };

  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  try {
    // Re-check target after acquiring lock (another process may have just finished renaming it)
    if (isExecutable(targetPath)) {
      const existingProbe = await probeVersion(targetPath);
      if (existingProbe && existingProbe.sourceHash === expectedHash) {
        return updateCachedStatus(key, {
          state: "ready",
          bridgePath: targetPath,
          expectedHash,
          actualHash: existingProbe.sourceHash,
          hashMatched: true,
          bridgeVersion: existingProbe.bridgeVersion ?? null,
          capabilities: existingProbe.capabilities ?? [],
          source: "cache",
          compiling: false
        });
      }
    }

    const buildInfoSource =
      `// Generated by OpenDive macOS bridge resolver\n` +
      `let opendiveBridgeSourceHash = ${JSON.stringify(expectedHash)}\n`;
    fs.writeFileSync(buildInfoPath, buildInfoSource, { encoding: "utf8", mode: 0o600 });

    process.stderr.write(
      `[opendive-bridge] Compiling native bridge (${expectedHash}) into ${targetPath}...\n`
    );

    await compileFn({
      swiftSourcePath,
      outputPath: targetPath,
      tempOutputPath,
      buildInfoPath,
      expectedHash
    });

    if (!fs.existsSync(tempOutputPath)) {
      throw new Error(`Compiler did not produce expected binary at ${tempOutputPath}`);
    }

    fs.chmodSync(tempOutputPath, 0o755);
    fs.renameSync(tempOutputPath, targetPath);

    const probe = await probeVersion(targetPath);
    const verifiedHash = probe?.sourceHash ?? expectedHash;
    if (probe && probe.sourceHash !== expectedHash) {
      throw new Error(
        `Compiled bridge reported mismatched sourceHash=${probe.sourceHash ?? "missing"} (expected ${expectedHash})`
      );
    }

    process.stderr.write(`[opendive-bridge] Native bridge ready at ${targetPath}\n`);

    return updateCachedStatus(key, {
      state: "ready",
      bridgePath: targetPath,
      expectedHash,
      actualHash: verifiedHash,
      hashMatched: true,
      bridgeVersion: probe?.bridgeVersion ?? "1.2.0",
      capabilities: probe?.capabilities ?? [
        "permissions",
        "set-guardrails",
        "privacy-shield-input",
        "keydown-keyup",
        "list-windows",
        "window-snapshot",
        "post-key-to-pid",
        "post-text-to-pid",
        "background-ax"
      ],
      source: "compiled",
      compiling: false
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`[opendive-bridge] Native bridge compile failed: ${msg}\n`);
    return updateCachedStatus(key, {
      state: "fallback",
      bridgePath: null,
      expectedHash,
      actualHash: null,
      hashMatched: false,
      bridgeVersion: null,
      capabilities: [],
      source: "none",
      compiling: false,
      error: msg,
      hint: BRIDGE_INSTALL_HINT
    });
  } finally {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
    cleanupFiles();
  }
}

/**
 * Resolves a verified `opendive-mac-bridge` binary matching `OpenDiveBridge.swift`'s SHA-256 hash,
 * or compiles one locally on demand using an async single-flight lock.
 */
export function ensureMacBridgeBinary(options: EnsureMacBridgeOptions = {}): Promise<BridgeStatusInfo> {
  const cwd = options.cwd ?? process.cwd();
  const swiftSourcePath = options.swiftSourcePath ?? resolveDefaultSwiftSourcePath(cwd);
  const cacheDir = resolveBridgeCacheDir({
    dataDir: options.dataDir,
    env: options.env,
    platform: options.platform
  });
  const key = makeResolveKey(options, swiftSourcePath, cacheDir);

  if (!options.forceReprobe && cachedByKey.has(key)) {
    const hit = cachedByKey.get(key)!;
    if (hit.state === "ready" && hit.bridgePath) {
      const checkFn =
        options.isExecutableFn ??
        (options.existsFn ? (p: string) => options.existsFn!(p) : defaultIsExecutable);
      if (checkFn(hit.bridgePath)) {
        cachedStatus = cloneStatus(hit);
        return Promise.resolve(cloneStatus(hit));
      }
      cachedByKey.delete(key);
    } else if (hit.state !== "compiling") {
      cachedStatus = cloneStatus(hit);
      return Promise.resolve(cloneStatus(hit));
    }
  }

  if (inFlightResolve && inFlightResolve.key === key) {
    return inFlightResolve.promise;
  }

  const promise = resolveAndMaybeCompile(key, swiftSourcePath, cacheDir, options).finally(() => {
    if (inFlightResolve && inFlightResolve.promise === promise) {
      inFlightResolve = null;
    }
  });
  inFlightResolve = { key, promise };
  return promise;
}
