import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  computeBridgeSourceHash,
  ensureMacBridgeBinary,
  getBridgeStatus,
  resetBridgeResolverState,
  resolveBridgeCacheDir
} from "../src/adapters/macos-bridge-resolver.js";
import { makeSafeTempDirSync } from "../src/core/tmpdir.js";

const tmpDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = makeSafeTempDirSync(prefix);
  tmpDirs.push(dir);
  return dir;
}

beforeEach(() => {
  resetBridgeResolverState();
});

afterEach(() => {
  resetBridgeResolverState();
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function isExecutableInDir(rootDir: string): (p: string) => boolean {
  const realRoot = path.resolve(rootDir);
  return (p: string): boolean => {
    const resolved = path.resolve(p);
    if (resolved !== realRoot && !resolved.startsWith(realRoot + path.sep)) {
      return false;
    }
    try {
      const stat = fs.statSync(resolved);
      if (!stat.isFile()) return false;
      fs.accessSync(resolved, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };
}

describe("macOS Bridge Resolver & On-Demand Compiler", () => {
  it("computes deterministic 16-char SHA-256 source hash for OpenDiveBridge.swift", () => {
    const dir = createTempDir("opendive-hash-");
    const swiftFile = path.join(dir, "OpenDiveBridge.swift");
    const content = "// sample swift bridge source\nlet x = 1\n";
    fs.writeFileSync(swiftFile, content, "utf8");

    const expected = crypto.createHash("sha256").update(content).digest("hex").slice(0, 16);
    expect(computeBridgeSourceHash(swiftFile)).toBe(expected);
    expect(expected).toMatch(/^[0-9a-f]{16}$/);
  });

  it("uses OPENDIVE_DATA_DIR / dataDir override for bridge cache directory", () => {
    expect(resolveBridgeCacheDir({ dataDir: "/tmp/custom-opendive" })).toBe(
      path.resolve("/tmp/custom-opendive", "bin")
    );
    expect(
      resolveBridgeCacheDir({ env: { OPENDIVE_DATA_DIR: "/tmp/env-opendive" }, platform: "darwin" })
    ).toBe(path.resolve("/tmp/env-opendive", "bin"));
  });

  it("rejects stale candidate binaries whose sourceHash does not match and compiles fresh binary", async () => {
    const dir = createTempDir("opendive-stale-");
    const dataDir = path.join(dir, "data");
    const swiftFile = path.join(dir, "OpenDiveBridge.swift");
    const staleBin = path.join(dir, "native/macos/build/opendive-mac-bridge");
    fs.mkdirSync(path.dirname(staleBin), { recursive: true });
    fs.writeFileSync(swiftFile, "// v1.1.0 swift source\n", "utf8");
    fs.writeFileSync(staleBin, "#!/bin/sh\necho stale\n", { mode: 0o755 });

    const expectedHash = computeBridgeSourceHash(swiftFile);
    let compileCalls = 0;
    let buildInfoSeen = "";
    const probedPaths: string[] = [];

    const status = await ensureMacBridgeBinary({
      swiftSourcePath: swiftFile,
      dataDir,
      cwd: dir,
      env: {},
      platform: "darwin",
      pathEntries: [],
      isExecutableFn: isExecutableInDir(dir),
      probeVersion: async (bin) => {
        probedPaths.push(bin);
        if (bin === staleBin) {
          return { ok: true, bridgeVersion: "1.0.2", sourceHash: "000000000000dead", capabilities: [] };
        }
        return {
          ok: true,
          bridgeVersion: "1.1.0",
          sourceHash: expectedHash,
          capabilities: ["permissions", "set-guardrails", "privacy-shield-input", "keydown-keyup"]
        };
      },
      compileFn: async (params) => {
        compileCalls += 1;
        buildInfoSeen = fs.readFileSync(params.buildInfoPath, "utf8");
        fs.writeFileSync(params.tempOutputPath, "#!/bin/sh\necho ok\n", { mode: 0o700 });
      }
    });

    expect(probedPaths).toContain(staleBin);
    expect(compileCalls).toBe(1);
    expect(buildInfoSeen).toContain(`let opendiveBridgeSourceHash = "${expectedHash}"`);
    expect(status.state).toBe("ready");
    expect(status.source).toBe("compiled");
    expect(status.hashMatched).toBe(true);
    expect(status.actualHash).toBe(expectedHash);
    expect(status.bridgePath).toBe(path.join(dataDir, "bin", `opendive-mac-bridge-${expectedHash}`));
    const mode = fs.statSync(status.bridgePath!).mode & 0o777;
    expect(mode).toBe(0o755);
  });

  it("deduplicates concurrent compile calls (single-flight) and exposes compiling state", async () => {
    const dir = createTempDir("opendive-singleflight-");
    const dataDir = path.join(dir, "data");
    const swiftFile = path.join(dir, "OpenDiveBridge.swift");
    fs.writeFileSync(swiftFile, "// single flight test\n", "utf8");
    const expectedHash = computeBridgeSourceHash(swiftFile);

    let compileCalls = 0;
    let releaseCompile!: () => void;
    const compileGate = new Promise<void>((resolve) => {
      releaseCompile = resolve;
    });

    const opts = {
      swiftSourcePath: swiftFile,
      dataDir,
      cwd: dir,
      env: {},
      platform: "darwin" as const,
      pathEntries: [],
      isExecutableFn: isExecutableInDir(dir),
      probeVersion: async () => ({
        ok: true,
        bridgeVersion: "1.1.0",
        sourceHash: expectedHash,
        capabilities: ["permissions", "set-guardrails", "privacy-shield-input", "keydown-keyup"]
      }),
      compileFn: async (params: { tempOutputPath: string }) => {
        compileCalls += 1;
        await compileGate;
        fs.writeFileSync(params.tempOutputPath, "#!/bin/sh\necho ok\n", { mode: 0o700 });
      }
    };

    const p1 = ensureMacBridgeBinary(opts);
    const p2 = ensureMacBridgeBinary(opts);
    const p3 = ensureMacBridgeBinary(opts);

    // Wait briefly so lock & compileFn start
    await new Promise((r) => setTimeout(r, 20));
    expect(getBridgeStatus().state).toBe("compiling");
    expect(getBridgeStatus().compiling).toBe(true);

    releaseCompile();
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);

    expect(compileCalls).toBe(1);
    expect(r1.state).toBe("ready");
    expect(r2.bridgePath).toBe(r1.bridgePath);
    expect(r3.bridgePath).toBe(r1.bridgePath);
    expect(getBridgeStatus().state).toBe("ready");
    expect(getBridgeStatus().compiling).toBe(false);
  });

  it("recovers stale compile lock from a dead PID and completes compilation", async () => {
    const dir = createTempDir("opendive-stalelock-dead-");
    const dataDir = path.join(dir, "data");
    const binDir = path.join(dataDir, "bin");
    fs.mkdirSync(binDir, { recursive: true });
    const swiftFile = path.join(dir, "OpenDiveBridge.swift");
    fs.writeFileSync(swiftFile, "// stale lock dead pid\n", "utf8");
    const expectedHash = computeBridgeSourceHash(swiftFile);

    const lockPath = path.join(binDir, `opendive-mac-bridge-${expectedHash}.lock`);
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 999999, startedAt: Date.now() }), "utf8");

    let compileCalls = 0;
    const status = await ensureMacBridgeBinary({
      swiftSourcePath: swiftFile,
      dataDir,
      cwd: dir,
      env: {},
      platform: "darwin",
      pathEntries: [],
      isExecutableFn: isExecutableInDir(dir),
      isPidAlive: () => false,
      probeVersion: async () => ({
        ok: true,
        bridgeVersion: "1.1.0",
        sourceHash: expectedHash,
        capabilities: ["permissions"]
      }),
      compileFn: async (params) => {
        compileCalls += 1;
        fs.writeFileSync(params.tempOutputPath, "#!/bin/sh\necho ok\n", { mode: 0o700 });
      }
    });

    expect(compileCalls).toBe(1);
    expect(status.state).toBe("ready");
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it("recovers stale compile lock when mtime exceeds threshold even if PID reports alive", async () => {
    const dir = createTempDir("opendive-stalelock-mtime-");
    const dataDir = path.join(dir, "data");
    const binDir = path.join(dataDir, "bin");
    fs.mkdirSync(binDir, { recursive: true });
    const swiftFile = path.join(dir, "OpenDiveBridge.swift");
    fs.writeFileSync(swiftFile, "// stale lock mtime\n", "utf8");
    const expectedHash = computeBridgeSourceHash(swiftFile);

    const lockPath = path.join(binDir, `opendive-mac-bridge-${expectedHash}.lock`);
    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, startedAt: Date.now() - 200_000 }), "utf8");
    const oldDate = new Date(Date.now() - 200_000);
    fs.utimesSync(lockPath, oldDate, oldDate);

    let compileCalls = 0;
    const status = await ensureMacBridgeBinary({
      swiftSourcePath: swiftFile,
      dataDir,
      cwd: dir,
      env: {},
      platform: "darwin",
      pathEntries: [],
      isExecutableFn: isExecutableInDir(dir),
      lockStaleMs: 120_000,
      isPidAlive: () => true,
      probeVersion: async () => ({
        ok: true,
        bridgeVersion: "1.1.0",
        sourceHash: expectedHash,
        capabilities: ["permissions"]
      }),
      compileFn: async (params) => {
        compileCalls += 1;
        fs.writeFileSync(params.tempOutputPath, "#!/bin/sh\necho ok\n", { mode: 0o700 });
      }
    });

    expect(compileCalls).toBe(1);
    expect(status.state).toBe("ready");
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it("accepts explicit bridge path while annotating hash mismatch accurately", async () => {
    const dir = createTempDir("opendive-explicit-");
    const swiftFile = path.join(dir, "OpenDiveBridge.swift");
    const explicitBin = path.join(dir, "custom-bridge");
    fs.writeFileSync(swiftFile, "// explicit test\n", "utf8");
    fs.writeFileSync(explicitBin, "#!/bin/sh\necho custom\n", { mode: 0o755 });

    const expectedHash = computeBridgeSourceHash(swiftFile);
    const status = await ensureMacBridgeBinary({
      explicitBridgePath: explicitBin,
      swiftSourcePath: swiftFile,
      dataDir: path.join(dir, "data"),
      cwd: dir,
      env: {},
      platform: "darwin",
      probeVersion: async () => ({
        ok: true,
        bridgeVersion: "1.0.2",
        sourceHash: "differenthash0000",
        capabilities: []
      })
    });

    expect(status.state).toBe("ready");
    expect(status.source).toBe("explicit");
    expect(status.bridgePath).toBe(explicitBin);
    expect(status.expectedHash).toBe(expectedHash);
    expect(status.actualHash).toBe("differenthash0000");
    expect(status.hashMatched).toBe(false);
  });
});
