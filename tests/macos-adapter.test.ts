import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MacOSDesktopAdapter, resolveMacBridgePath, resolveMacOSAppCandidates } from "../src/adapters/macos.js";
import { DesktopSession } from "../src/core/session.js";
import { makeSafeTempDirSync } from "../src/core/tmpdir.js";
import { buildOpenDiveSystemPrompt, type PlanRequest, type PlannerProvider } from "../src/providers/types.js";
import { DEFAULT_OPENDIVE_SETTINGS } from "../src/core/types.js";

const tmpDirs: string[] = [];

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("macOS Desktop Adapter, Error Propagation & Anti-Loop Protection", () => {
  it("resolves localized Chinese app names to macOS bundle candidates", () => {
    expect(resolveMacOSAppCandidates("飞书")).toEqual(["Lark", "Feishu", "飞书"]);
    expect(resolveMacOSAppCandidates("微信")).toEqual(["WeChat", "微信"]);
    expect(resolveMacOSAppCandidates("谷歌浏览器")).toEqual(["Google Chrome", "谷歌浏览器"]);
  });

  it("propagates bridge errors instead of swallowing them and translates multi-monitor coordinates", async () => {
    const dir = makeSafeTempDirSync("opendive-mock-bridge-");
    tmpDirs.push(dir);
    const logPath = path.join(dir, "rpc.log");
    const bridgePath = path.join(dir, "mock-bridge.mjs");

    fs.writeFileSync(
      bridgePath,
      `#!/usr/bin/env node
import fs from "node:fs";
import readline from "node:readline";
process.stdout.write(JSON.stringify({ ready: true, capture: "mock", fps: 20 }) + "\\n");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const req = JSON.parse(line);
  fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(req) + "\\n");
  if (req.op === "snapshot") {
    process.stdout.write(JSON.stringify({
      id: req.id,
      ok: true,
      data: {
        width: 1920,
        height: 1080,
        scaleFactor: 2,
        displayId: 3,
        displayOriginX: 780,
        displayOriginY: -1080,
        cursorX: 100,
        cursorY: 200,
        frontmost: { id: "1", app: "飞书", bundleId: "com.electron.lark", title: "飞书", pid: 100, privacyBlocked: false, hasSecureInput: false },
        elements: [],
        cursorComposited: false
      }
    }) + "\\n");
    return;
  }
  if (req.op === "open" && req.app === "MissingApp") {
    process.stdout.write(JSON.stringify({ id: req.id, ok: false, error: "Unable to find application named 'MissingApp'." }) + "\\n");
    return;
  }
  process.stdout.write(JSON.stringify({ id: req.id, ok: true }) + "\\n");
});
`,
      { mode: 0o755 }
    );

    const adapter = new MacOSDesktopAdapter(bridgePath);
    const snap = await adapter.captureSnapshot(false);
    expect(snap.dimensions).toEqual({ width: 1920, height: 1080, scaleFactor: 2 });
    expect(snap.frontmostWindow?.bundleId).toBe("com.electron.lark");

    // Multi-monitor displayOrigin (780, -1080) should be applied to click coordinates
    await adapter.click(120, 300, "left", 1);
    await expect(adapter.openApp("MissingApp")).rejects.toThrow("Unable to find application named 'MissingApp'");

    await adapter.captureSnapshot(true, { maxImageEdge: 1280, jpegQuality: 0.55 });
    const logged = fs
      .readFileSync(logPath, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    const snapCalls = logged.filter((e) => e.op === "snapshot");
    expect(snapCalls[snapCalls.length - 1]).toMatchObject({ maxEdge: 1280, quality: 0.55 });
    const clickCall = logged.find((e) => e.op === "click");
    expect(clickCall).toMatchObject({ x: 900, y: -780, button: "left", count: 1 });
  });

  it("feeds command errors back into the next turn and stops repeating unchanged failing loops", async () => {
    const promptsSeen: string[] = [];
    let calls = 0;

    const repeatingProvider: PlannerProvider = {
      id: "test:repeat",
      name: "Test Repeat",
      async *streamPlan(req: PlanRequest) {
        calls += 1;
        promptsSeen.push(req.prompt);
        yield "open MissingApp\nsleep 10\ncontinue Waiting for MissingApp\n";
      }
    };

    const failingAdapter = {
      platform: "macos" as const,
      async captureSnapshot() {
        return {
          timestamp: Date.now(),
          dimensions: { width: 1440, height: 900, scaleFactor: 2 },
          cursor: { x: 100, y: 100 },
          frontmostWindow: {
            id: "1",
            app: "Orca",
            bundleId: "com.stablyai.orca",
            title: "Orca",
            x: 0,
            y: 0,
            width: 1440,
            height: 900,
            focused: true
          },
          windows: [],
          elements: [],
          frameSeq: 1,
          cursorComposited: false
        };
      },
      async move() {},
      async click() {},
      async mouseDown() {},
      async mouseUp() {},
      async drag() {},
      async scroll() {},
      async typeText() {},
      async pressKey() {},
      async keyDown() {},
      async keyUp() {},
      async releaseAll() {},
      async openApp(name: string) {
        throw new Error(`Unable to find application named '${name}'.`);
      }
    };

    const session = new DesktopSession({
      adapter: failingAdapter,
      providerResolver: () => repeatingProvider,
      settings: { provider: "test:repeat", maxTurns: 10 }
    });

    const instantOut = await session.submitPrompt("open MissingApp", "text");
    expect(instantOut.usedInstant).toBe(true);
    expect(instantOut.results[0]).toMatchObject({
      ok: false,
      reason: "Unable to find application named 'MissingApp'."
    });

    const out = await session.submitPrompt("Please open MissingApp and check its window", "text");
    // Must stop after 3 turns instead of looping 10 times!
    expect(calls).toBe(3);
    expect(out.results.some((r) => !r.ok && r.reason?.includes("Unable to find application named 'MissingApp'"))).toBe(true);
    expect(promptsSeen[1]).toContain("✗ open MissingApp");
    expect(promptsSeen[2]).toContain("WARNING: Your previous turn repeated the exact same commands");
  });

  it("includes frontmost bundleId in system prompt", () => {
    const sys = buildOpenDiveSystemPrompt({
      prompt: "test",
      snapshot: {
        timestamp: Date.now(),
        dimensions: { width: 1728, height: 1117, scaleFactor: 2 },
        cursor: { x: 100, y: 100 },
        frontmostWindow: {
          id: "54563",
          app: "飞书",
          bundleId: "com.electron.lark",
          title: "飞书",
          x: 0,
          y: 0,
          width: 1728,
          height: 1117,
          focused: true
        },
        windows: [],
        elements: [],
        frameSeq: 1,
        cursorComposited: false
      },
      settings: DEFAULT_OPENDIVE_SETTINGS,
      history: [],
      signal: new AbortController().signal
    });
    expect(sys).toContain("飞书 (com.electron.lark)");
    expect(sys).toContain("1728x1117 logical points");
    expect(sys).toContain("Batch deterministic actions");
    expect(sys).toContain("NEVER output an idle turn");
  });

  it("truncates duplicate trailing commands after continue/done in the same turn and normalizes glued continue", async () => {
    let calls = 0;
    const clicked: Array<{ x: number; y: number }> = [];

    const dupProvider: PlannerProvider = {
      id: "test:dup",
      name: "Test Dup",
      async *streamPlan() {
        calls += 1;
        if (calls === 1) {
          yield "```dsl\nclick left 526,1072\nsleep 10\ncontinue 查看窗口\nclick left 526,1072\nsleep 10\ncontinue 查看窗口\n```\n";
        } else {
          yield "click left 600,700\ncontinuecontinue\nclick left 600,700\ndone\n";
        }
      }
    };

    const adapter = {
      platform: "macos" as const,
      async captureSnapshot(_draw: boolean, opts?: { maxImageEdge?: number; jpegQuality?: number }) {
        expect(opts).toMatchObject({ maxImageEdge: 1280, jpegQuality: 0.55 });
        return {
          timestamp: Date.now(),
          dimensions: { width: 1080, height: 1920, scaleFactor: 2 },
          cursor: { x: 100, y: 100 },
          frontmostWindow: {
            id: "1",
            app: "飞书",
            bundleId: "com.electron.lark",
            title: "飞书",
            x: 0,
            y: 0,
            width: 1080,
            height: 1920,
            focused: true
          },
          windows: [],
          elements: [],
          frameSeq: 1,
          cursorComposited: false
        };
      },
      async move() {},
      async click(x: number, y: number) {
        clicked.push({ x, y });
      },
      async mouseDown() {},
      async mouseUp() {},
      async drag() {},
      async scroll() {},
      async typeText() {},
      async pressKey() {},
      async keyDown() {},
      async keyUp() {},
      async releaseAll() {},
      async openApp() {}
    };

    const session = new DesktopSession({
      adapter,
      providerResolver: () => dupProvider,
      settings: { provider: "test:dup", modelSpeed: "Fastest", maxTurns: 2, clickQuietPeriodMs: 0 }
    });

    const out = await session.submitPrompt("在飞书中点击操作按钮", "text");
    expect(calls).toBe(2);
    // Turn 1 should execute click(526,1072) ONCE, Turn 2 should execute click(600,700) ONCE (not twice!)
    expect(clicked).toEqual([
      { x: 526, y: 1072 },
      { x: 600, y: 700 }
    ]);
    expect(out.results.map((r) => r.raw)).toEqual([
      "click left 526,1072",
      "sleep 10",
      "continue 查看窗口",
      "click left 600,700",
      "continue"
    ]);
  });

  it("prefers bundled .app/Contents/Helpers/opendive-mac-bridge before standalone build path", () => {
    const cwd = "/tmp/opendive-repo";
    const bundled = path.resolve(cwd, "native/macos/build/OpenDive.app/Contents/Helpers/opendive-mac-bridge");
    const standalone = path.resolve(cwd, "native/macos/build/opendive-mac-bridge");
    const existing = new Set([bundled, standalone]);

    expect(resolveMacBridgePath(undefined, {}, cwd, (p) => existing.has(p))).toBe(bundled);

    const customBundle = "/Applications/OpenDiveCustom.app";
    const customHelper = path.join(customBundle, "Contents/Helpers/opendive-mac-bridge");
    existing.add(customHelper);
    expect(
      resolveMacBridgePath(undefined, { OPENDIVE_APP_BUNDLE: customBundle }, cwd, (p) => existing.has(p))
    ).toBe(customHelper);
    expect(
      resolveMacBridgePath(undefined, { SKYDIVE_APP_BUNDLE: customBundle }, cwd, (p) => existing.has(p))
    ).toBe(customHelper);
  });

  it("isolates CGEvent modifier flags in OpenDiveBridge.swift so Cmd never leaks into text/click", () => {
    const swiftPath = path.resolve(process.cwd(), "native/macos/OpenDiveBridge.swift");
    const swift = fs.readFileSync(swiftPath, "utf8");

    expect(swift).toContain("CGEventSource(stateID: .privateState)");

    const postTextBlock = swift.slice(
      swift.indexOf("func postTextReliably("),
      swift.indexOf("func postChord(")
    );
    expect(postTextBlock).toContain("makeIsolatedInputSource()");
    expect(postTextBlock).toContain("down.flags = []");
    expect(postTextBlock).toContain("up.flags = []");
    expect(postTextBlock).not.toContain("keyboardEventSource: nil");

    const postChordBlock = swift.slice(
      swift.indexOf("func postChord("),
      swift.indexOf("func performMove(")
    );
    expect(postChordBlock).toContain("makeIsolatedInputSource()");
    expect(postChordBlock).toContain("modDown.type = .flagsChanged");
    expect(postChordBlock).toContain("modUp.type = .flagsChanged");
    expect(postChordBlock).toContain("modifierKeys.reversed()");

    const performClickBlock = swift.slice(
      swift.indexOf("func performClick("),
      swift.indexOf("func performDrag(")
    );
    expect(performClickBlock).toContain("makeIsolatedInputSource()");
    expect(performClickBlock).toContain("moved.flags = []");
    expect(performClickBlock).toContain("d.flags = []");
    expect(performClickBlock).toContain("u.flags = []");
    expect(performClickBlock).not.toContain("mouseEventSource: nil");
  });

  it("resends set-guardrails automatically after bridge daemon respawn and exposes permissions", async () => {
    const dir = makeSafeTempDirSync("opendive-respawn-");
    tmpDirs.push(dir);
    const logPath = path.join(dir, "rpc.log");
    const bridgePath = path.join(dir, "mock-respawn-bridge.mjs");

    fs.writeFileSync(
      bridgePath,
      `#!/usr/bin/env node
import fs from "node:fs";
import readline from "node:readline";
process.stdout.write(JSON.stringify({ ready: true, capture: "mock", fps: 20, bridgeVersion: "1.1.0", sourceHash: "test" }) + "\\n");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const req = JSON.parse(line);
  fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(req) + "\\n");
  if (req.op === "crash") {
    process.stdout.write(JSON.stringify({ id: req.id, ok: true }) + "\\n");
    process.exit(1);
  }
  if (req.op === "permissions") {
    process.stdout.write(JSON.stringify({
      id: req.id,
      ok: true,
      screenRecording: true,
      accessibility: true,
      secureEventInput: false,
      pid: process.pid
    }) + "\\n");
    return;
  }
  process.stdout.write(JSON.stringify({ id: req.id, ok: true }) + "\\n");
});
`,
      { mode: 0o755 }
    );

    const adapter = new MacOSDesktopAdapter(bridgePath);
    try {
      await adapter.setBlockedApps({
        blockedBundleIds: ["com.apple.Terminal"],
        blockedAppNames: ["Terminal", "终端"],
        blockedTitlePatterns: ["Secret Vault"]
      });

      const perms1 = await adapter.getPermissions();
      expect(perms1).toMatchObject({
        screenRecording: true,
        accessibility: true,
        secureEventInput: false,
        source: "bridge"
      });
      const firstPid = perms1.pid;

      // Trigger daemon exit, then issue another call to trigger respawn
      await (adapter as unknown as { rpc: (op: string) => Promise<unknown> }).rpc("crash");
      await new Promise((r) => setTimeout(r, 80));

      const perms2 = await adapter.getPermissions();
      expect(perms2.source).toBe("bridge");
      expect(perms2.pid).not.toBe(firstPid);

      const logged = fs
        .readFileSync(logPath, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      const guardrailCalls = logged.filter((e) => e.op === "set-guardrails");
      expect(guardrailCalls.length).toBeGreaterThanOrEqual(2);
      for (const call of guardrailCalls) {
        expect(call).toMatchObject({
          blockedBundleIds: ["com.apple.Terminal"],
          blockedAppNames: ["Terminal", "终端"],
          blockedTitlePatterns: ["Secret Vault"]
        });
      }
    } finally {
      adapter.dispose();
    }
  });

  it("enforces http/https validation and privacy guardrails on non-bridge fallback paths", async () => {
    const calls: Array<{ file: string; args: readonly string[] }> = [];
    let currentFrontmost = {
      id: "1",
      app: "Safari",
      bundleId: "com.apple.Safari",
      title: "Docs",
      x: 0,
      y: 0,
      width: 1440,
      height: 900,
      focused: true
    };

    const adapter = new MacOSDesktopAdapter(undefined, {
      disableBridge: true,
      frontmostProbe: async () => currentFrontmost,
      execFile: async (file, args) => {
        calls.push({ file, args });
        return { stdout: "" };
      }
    });

    await adapter.setBlockedApps({
      blockedBundleIds: ["com.apple.Terminal"],
      blockedAppNames: ["Terminal", "终端"],
      blockedTitlePatterns: ["TopSecret"]
    });

    // Reject unsafe URL schemes even in fallback mode
    await expect(adapter.openUrl("file:///etc/passwd")).rejects.toThrow(/unsafe URL|Disallowed URL protocol/i);
    await expect(adapter.openUrl("javascript:alert(1)")).rejects.toThrow(/unsafe URL|Disallowed URL protocol/i);
    expect(calls).toHaveLength(0);

    // Allow https URL when frontmost app is safe
    await adapter.openUrl("https://example.com");
    expect(calls[calls.length - 1]).toEqual({ file: "open", args: ["https://example.com/"] });

    // Reject blocked target app in openApp fallback
    await expect(adapter.openApp("终端")).rejects.toThrow(/Blocked|Privacy Shield/i);
    await expect(adapter.openApp("com.apple.Passwords")).rejects.toThrow(/Blocked|Privacy Shield/i);

    // Reject sensitive input when frontmost app hits exact guardrail or title pattern
    currentFrontmost = { ...currentFrontmost, app: "Terminal", bundleId: "com.apple.Terminal", title: "zsh" };
    await expect(adapter.typeText("echo hi", 0)).rejects.toThrow(/Blocked/i);
    await expect(adapter.click(100, 100, "left", 1)).rejects.toThrow(/Blocked/i);

    // Window title substring "Terminal" in Safari must NOT be blocked by blockedAppNames!
    currentFrontmost = { ...currentFrontmost, app: "Safari", bundleId: "com.apple.Safari", title: "Using Terminal on macOS" };
    await adapter.click(100, 100, "left", 1);
    expect(calls[calls.length - 1]?.file).toBe("cliclick");

    // Explicit blockedTitlePatterns MUST block matching title
    currentFrontmost = { ...currentFrontmost, app: "Safari", bundleId: "com.apple.Safari", title: "TopSecret Notes" };
    await expect(adapter.pressKey("enter")).rejects.toThrow(/Blocked/i);

    // releaseAll must remain permanently exempt
    await expect(adapter.releaseAll()).resolves.toBeUndefined();
  });

  it("includes v1.1.0 privacy shield, timeout, version, permissions, set-guardrails, keydown/keyup, and release exemption in OpenDiveBridge.swift", () => {
    const swiftPath = path.resolve(process.cwd(), "native/macos/OpenDiveBridge.swift");
    const swift = fs.readFileSync(swiftPath, "utf8");

    expect(swift).toContain("com.lastpass.lastpass");
    expect(swift).toContain("com.apple.keychainaccess");
    expect(swift).toContain("com.apple.passwords");
    expect(swift).toContain("com.apple.systempreferences");
    expect(swift).toContain("AXUIElementSetMessagingTimeout(systemWide, 0.25)");
    expect(swift).toContain("CGPreflightScreenCaptureAccess()");
    expect(swift).toContain("AXIsProcessTrusted()");
    expect(swift).toContain("IsSecureEventInputEnabled()");
    expect(swift).toContain('case "set-guardrails":');
    expect(swift).toContain('case "permissions":');
    expect(swift).toContain('case "version":');
    expect(swift).toContain('case "keydown":');
    expect(swift).toContain('case "keyup":');
    expect(swift).toContain('case "--version", "version":');

    // release MUST be exempt from checkInputPrivacyShield
    const releaseStart = swift.indexOf('case "release":');
    const releaseSlice = swift.slice(releaseStart, swift.indexOf('case "open":', releaseStart));
    expect(releaseSlice).toContain("releaseAllInputs()");
    expect(releaseSlice).not.toContain("checkInputPrivacyShield");
  });

  it("protects system auth/lockscreen bundle IDs in fallback mode", async () => {
    const adapter = new MacOSDesktopAdapter(undefined, {
      disableBridge: true,
      frontmostProbe: async () => ({
        id: "1",
        app: "SecurityAgent",
        bundleId: "com.apple.SecurityAgent",
        title: "Authentication Required",
        x: 0,
        y: 0,
        width: 400,
        height: 220,
        focused: true
      }),
      execFile: async () => ({ stdout: "" })
    });

    await expect(adapter.click(100, 100, "left", 1)).rejects.toThrow(/Privacy Shield/i);
    await expect(adapter.openApp("com.apple.loginwindow")).rejects.toThrow(/Privacy Shield/i);
  });
});
