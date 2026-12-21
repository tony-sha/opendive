import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  BackgroundControlError,
  MacOSDesktopAdapter,
  parseCanonicalCGWindowId
} from "../src/adapters/macos.js";
import {
  ensureMacBridgeBinary,
  getBridgeStatus,
  resetBridgeResolverState
} from "../src/adapters/macos-bridge-resolver.js";
import { SandboxDesktopAdapter } from "../src/adapters/sandbox.js";
import { makeSafeTempDirSync } from "../src/core/tmpdir.js";

const tmpDirs: string[] = [];

afterEach(() => {
  resetBridgeResolverState();
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function writeMockBridge(scriptBody: string): { dir: string; bridgePath: string; logPath: string } {
  const dir = makeSafeTempDirSync("opendive-v12-bridge-");
  tmpDirs.push(dir);
  const logPath = path.join(dir, "rpc.log");
  const bridgePath = path.join(dir, "mock-bridge.mjs");
  const content = `#!/usr/bin/env node
import fs from "node:fs";
import readline from "node:readline";
const LOG_PATH = ${JSON.stringify(logPath)};
process.stdout.write(JSON.stringify({ ready: true, capture: "mock", fps: 20, bridgeVersion: "1.2.0", sourceHash: "test" }) + "\\n");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const req = JSON.parse(line);
  fs.appendFileSync(LOG_PATH, JSON.stringify(req) + "\\n");
  const reply = (obj) => process.stdout.write(JSON.stringify({ id: req.id, ...obj }) + "\\n");
  ${scriptBody}
});
`;
  fs.writeFileSync(bridgePath, content, { mode: 0o755 });
  return { dir, bridgePath, logPath };
}

function readRpcLog(logPath: string): Array<Record<string, unknown>> {
  if (!fs.existsSync(logPath)) return [];
  const raw = fs.readFileSync(logPath, "utf8").trim();
  if (!raw) return [];
  return raw.split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe("v1.2 Window-Scoped Background Bridge & Adapter", () => {
  it("validates canonical positive decimal UInt32 CGWindowIDs strictly", () => {
    expect(parseCanonicalCGWindowId("1")).toBe(1);
    expect(parseCanonicalCGWindowId("12345")).toBe(12345);
    expect(parseCanonicalCGWindowId("4294967295")).toBe(4294967295);
    expect(parseCanonicalCGWindowId(98765)).toBe(98765);

    expect(parseCanonicalCGWindowId("0")).toBeNull();
    expect(parseCanonicalCGWindowId("-1")).toBeNull();
    expect(parseCanonicalCGWindowId("0123")).toBeNull();
    expect(parseCanonicalCGWindowId("4294967296")).toBeNull();
    expect(parseCanonicalCGWindowId("123abc")).toBeNull();
    expect(parseCanonicalCGWindowId("win_notes")).toBeNull();
    expect(parseCanonicalCGWindowId("")).toBeNull();
    expect(parseCanonicalCGWindowId(0)).toBeNull();
    expect(parseCanonicalCGWindowId(12.5)).toBeNull();
    expect(parseCanonicalCGWindowId(null)).toBeNull();
  });

  it("enforces v1.2 Swift invariants, layered Secure Input policy, and release exemption ordering", () => {
    const swiftPath = path.resolve(process.cwd(), "native/macos/OpenDiveBridge.swift");
    const swift = fs.readFileSync(swiftPath, "utf8");

    expect(swift).toContain("import Darwin");
    expect(swift).toContain("_AXUIElementGetWindow");
    expect(swift).toContain("@convention(c) (AXUIElement, UnsafeMutablePointer<CGWindowID>) -> AXError");
    expect(swift).toContain("UnsafeMutableRawPointer(bitPattern: -2)");
    expect(swift).toContain('static let version = "1.2.0"');

    for (const bid of [
      "com.apple.securityagent",
      "com.apple.localauthentication.uiagent",
      "com.apple.coreservicesuiagent",
      "com.apple.usernotificationcenter",
      "com.apple.loginwindow",
      "com.apple.screensaver.engine"
    ]) {
      expect(swift).toContain(`"${bid}"`);
    }

    for (const pattern of ["隐私浏览", "私密浏览", "访客模式", "guest", "private"]) {
      expect(swift).toContain(pattern);
    }

    // isSecureElement must forward guardrails
    expect(swift).toMatch(/func isSecureElement\([\s\S]*?guardrails: DaemonGuardrails = \.empty/);
    expect(swift).toContain("isPrivacyBlockedPid(pid, guardrails: guardrails, checkGlobalSecureInput: checkGlobalSecureInput)");

    // All new daemon switch cases must sit AFTER `case "open":` so release slice stays pure
    const releaseStart = swift.indexOf('case "release":');
    const openStart = swift.indexOf('case "open":', releaseStart);
    expect(releaseStart).toBeGreaterThan(-1);
    expect(openStart).toBeGreaterThan(releaseStart);
    const releaseSlice = swift.slice(releaseStart, openStart);
    expect(releaseSlice).toContain("releaseAllInputs()");
    expect(releaseSlice).not.toContain("checkInputPrivacyShield");
    for (const newOp of ['case "list-windows":', 'case "window-snapshot":', 'case "post-key-to-pid":', 'case "post-text-to-pid":']) {
      expect(swift.indexOf(newOp)).toBeGreaterThan(openStart);
    }

    // window-snapshot invariants: preflight shortcut, cancel on timeout, ignoreShadowsSingleWindow, 0.25s timeout, 0.45s budget
    const winSnapStart = swift.indexOf("func buildWindowSnapshot(");
    const winSnapEnd = swift.indexOf("struct PostToPidOutcome", winSnapStart);
    const winSnapBody = swift.slice(winSnapStart, winSnapEnd);
    expect(winSnapBody).toContain("CGPreflightScreenCaptureAccess()");
    expect(winSnapBody).toContain("task.cancel()");
    expect(winSnapBody).toContain("cfg.ignoreShadowsSingleWindow = true");
    expect(winSnapBody).toContain("excludingDesktopWindows(false, onScreenWindowsOnly: false)");
    expect(winSnapBody).toContain("SCContentFilter(desktopIndependentWindow: scWindow)");
    expect(winSnapBody).toContain("timeBudgetSec: 0.45");
    expect(winSnapBody).not.toContain("fallbackScreencaptureCGImage");

    // post-key-to-pid / post-text-to-pid invariants
    const postKeyStart = swift.indexOf("func postKeyToPid(");
    const postTextEnd = swift.indexOf("func findAxElementInWindowTree(", postKeyStart);
    const postBody = swift.slice(postKeyStart, postTextEnd);
    expect(postBody).toContain("AXIsProcessTrusted()");
    expect(postBody).toContain("PERMISSION_DENIED");
    expect(postBody).toContain("IsSecureEventInputEnabled()");
    expect(postBody).toContain("postToPid(");
    expect(postBody).toContain("if chunk.count + scalarUnits.count > 20");
    expect(postBody).toContain("sendSpecialKey(36)");
    expect(postBody).toContain("sendSpecialKey(48)");
    expect(postBody).not.toContain("NSPasteboard");
    expect(postBody).not.toContain(".cghidEventTap");

    // ax-press / ax-set-value in runDaemon must NOT hardcode PRIVACY_BLOCKED for all !fallbackNeeded
    const daemonAxStart = swift.indexOf('case "ax-press":');
    const daemonOpenUrlStart = swift.indexOf('case "open-url":', daemonAxStart);
    const daemonAxBody = swift.slice(daemonAxStart, daemonOpenUrlStart);
    expect(daemonAxBody).not.toContain('if !outcome.fallbackNeeded {\n                    responseObj["code"] = "PRIVACY_BLOCKED"');
    expect(daemonAxBody).toContain('responseObj["code"] = code');
    expect(daemonAxBody).toContain('responseObj["requiresForeground"] = true');
  });

  it("redacts sensitive/auth windows in listWindows with secondary Node-side guardrails", async () => {
    const { bridgePath } = writeMockBridge(`
      if (req.op === "list-windows") {
        reply({
          ok: true,
          data: {
            windows: [
              {
                windowId: "1001",
                cgWindowId: 1001,
                pid: 501,
                app: "Notes",
                bundleId: "com.apple.Notes",
                title: "Project Plan",
                bounds: { x: 10, y: 20, width: 640, height: 480 },
                displayId: 1,
                isOnScreen: true,
                minimized: false,
                isFrontmost: false,
                privacyBlocked: false,
                hasSecureInput: false,
                isPrivateOrIncognito: false
              },
              {
                windowId: "1002",
                cgWindowId: 1002,
                pid: 502,
                app: "SecurityAgent",
                bundleId: "com.apple.SecurityAgent",
                title: "Touch ID Password Prompt",
                bounds: { x: 100, y: 100, width: 400, height: 220 },
                isOnScreen: true,
                minimized: false,
                isFrontmost: false,
                privacyBlocked: false
              },
              {
                windowId: "1003",
                cgWindowId: 1003,
                pid: 503,
                app: "Safari",
                bundleId: "com.apple.Safari",
                title: "隐秘页面 - 隐私浏览",
                bounds: { x: 30, y: 40, width: 900, height: 700 },
                isOnScreen: true,
                minimized: false,
                isFrontmost: false,
                privacyBlocked: true,
                isPrivateOrIncognito: true
              },
              {
                windowId: "1004",
                cgWindowId: 1004,
                pid: 504,
                app: "Slack",
                bundleId: "com.tinyspeck.slackmacgap",
                title: "Confidential Payroll",
                bounds: { x: 50, y: 50, width: 800, height: 600 },
                isOnScreen: true,
                minimized: true,
                isFrontmost: false,
                privacyBlocked: false
              }
            ]
          }
        });
        return;
      }
      reply({ ok: true });
    `);

    const adapter = new MacOSDesktopAdapter(bridgePath);
    try {
      await adapter.setBlockedApps({ blockedTitlePatterns: ["Payroll"] });
      const all = await adapter.listWindows();
      expect(all).toHaveLength(4);

      const notes = all.find((w) => w.id === "1001")!;
      expect(notes).toMatchObject({ id: "1001", cgWindowId: 1001, title: "Project Plan", width: 640, height: 480, privacyBlocked: false });

      // Secondary Node-side check blocks SecurityAgent even if Swift said false
      const auth = all.find((w) => w.id === "1002")!;
      expect(auth).toMatchObject({ id: "1002", title: "", x: 0, y: 0, width: 0, height: 0, privacyBlocked: true });

      const priv = all.find((w) => w.id === "1003")!;
      expect(priv).toMatchObject({ id: "1003", title: "", x: 0, y: 0, width: 0, height: 0, privacyBlocked: true });

      // Secondary Node-side guardrail blocks Payroll title
      const slack = all.find((w) => w.id === "1004")!;
      expect(slack).toMatchObject({ id: "1004", title: "", width: 0, height: 0, privacyBlocked: true, minimized: true });

      const filtered = await adapter.listWindows({ includePrivacyBlocked: false, includeMinimized: false });
      expect(filtered.map((w) => w.id)).toEqual(["1001"]);
    } finally {
      adapter.dispose();
    }
  });

  it("isolates background window-snapshot and AX/input calls from foreground state and forbids global fallbacks", async () => {
    const { bridgePath, logPath } = writeMockBridge(`
      if (req.op === "snapshot") {
        reply({
          ok: true,
          data: {
            width: 1440,
            height: 900,
            scaleFactor: 2,
            displayOriginX: 100,
            displayOriginY: 50,
            cursorX: 321,
            cursorY: 654,
            frontmost: { id: "5001", app: "Orca", bundleId: "com.stablyai.orca", title: "Editor", pid: 700, privacyBlocked: false, hasSecureInput: false, x: 100, y: 50, width: 1440, height: 900 },
            elements: [{ id: "fg_1", role: "button", label: "FG", x: 10, y: 10, width: 40, height: 20 }],
            cursorComposited: true
          }
        });
        return;
      }
      if (req.op === "window-snapshot") {
        if (req.targetWindowId === 9002) {
          reply({ ok: false, code: "WINDOW_MINIMIZED", error: "Window 9002 is minimized" });
          return;
        }
        if (req.targetWindowId === 9003) {
          reply({ ok: false, code: "WINDOW_CAPTURE_FAILED", error: "SCK -3807" });
          return;
        }
        reply({
          ok: true,
          data: {
            windowId: "9001",
            captureScope: "window",
            width: 600,
            height: 400,
            scaleFactor: 2,
            displayId: 2,
            displayOriginX: 500,
            displayOriginY: 300,
            cursorX: 0,
            cursorY: 0,
            privacyBlocked: false,
            targetWindow: { id: "9001", cgWindowId: 9001, app: "Notes", bundleId: "com.apple.Notes", title: "Draft", pid: 800, privacyBlocked: false, hasSecureInput: false, x: 500, y: 300, width: 600, height: 400 },
            elements: [{ id: "ax_1", somId: 1, role: "button", label: "Save", x: 20, y: 30, width: 80, height: 28, secure: false }],
            frameDataUrl: "data:image/jpeg;base64,AAAA",
            cursorComposited: false
          }
        });
        return;
      }
      if (req.op === "ax-press") {
        if (req.targetWindowId === 9004) {
          reply({ ok: false, fallbackNeeded: false, code: "REQUIRES_FOREGROUND", requiresForeground: true, error: "Electron window requires foreground" });
          return;
        }
        reply({ ok: true, data: { method: "ax-press", role: "button", title: "Save" } });
        return;
      }
      if (req.op === "ax-set-value") {
        reply({ ok: true, data: { method: "ax-set-value+confirm", role: "textfield", title: "Title" } });
        return;
      }
      if (req.op === "post-key-to-pid") {
        if (req.targetPid === 999) {
          reply({ ok: false, code: "PERMISSION_DENIED", error: "Accessibility missing" });
          return;
        }
        reply({ ok: true, method: "post_to_pid", background: true });
        return;
      }
      if (req.op === "post-text-to-pid") {
        reply({ ok: true, method: "post_to_pid", background: true });
        return;
      }
      reply({ ok: true });
    `);

    const adapter = new MacOSDesktopAdapter(bridgePath);
    try {
      // Seed foreground state
      const fg = await adapter.captureSnapshot(true);
      expect(fg.cursor).toEqual({ x: 321, y: 654 });
      expect(fg.frontmostWindow?.id).toBe("5001");

      // Background window-snapshot must NOT overwrite cursor/displayOrigin/lastFrontmost
      const bg = await adapter.captureSnapshot(true, { windowId: "9001", background: true });
      expect(bg.captureScope).toBe("window");
      expect(bg.frontmostWindow).toBeNull();
      expect(bg.targetWindow?.id).toBe("9001");
      expect(bg.cursorComposited).toBe(false);
      expect(bg.elements[0]?.windowId).toBe("9001");

      // Verify foreground cursor/origin untouched by sending a foreground click
      await adapter.click(10, 20, "left", 1, { skipAx: true });

      // Background axPress translates using window origin (500, 300), not foreground (100, 50)
      const pressOk = await adapter.axPress({ x: 25, y: 35, windowId: "9001", pid: 800, background: true, includeMenuBar: true });
      expect(pressOk).toMatchObject({ ok: true, fallbackNeeded: false, method: "ax-press" });

      // Background axPress preserves REQUIRES_FOREGROUND without fallbackNeeded
      const pressFg = await adapter.axPress({ title: "Send", windowId: "9004", pid: 801, background: true });
      expect(pressFg).toMatchObject({
        ok: false,
        fallbackNeeded: false,
        code: "REQUIRES_FOREGROUND",
        requiresForeground: true
      });

      // Background axSetValue enforces focus: false
      const setRes = await adapter.axSetValue("Hello", {
        windowId: "9001",
        pid: 800,
        background: true,
        focus: true,
        submit: true
      });
      expect(setRes).toMatchObject({ ok: true, method: "ax-set-value+confirm" });

      // Structured snapshot errors propagate without fullscreen fallback
      await expect(adapter.captureSnapshot(false, { windowId: "9002", background: true })).rejects.toMatchObject({
        code: "WINDOW_MINIMIZED"
      });
      await expect(adapter.captureSnapshot(false, { windowId: "9003", background: true })).rejects.toMatchObject({
        code: "WINDOW_CAPTURE_FAILED"
      });
      await expect(adapter.captureSnapshot(false, { windowId: "bad-id", background: true })).rejects.toMatchObject({
        code: "WINDOW_NOT_FOUND"
      });

      // Background click/scroll/pressKey/typeText strict guards
      await expect(adapter.click(10, 10, "right", 1, { windowId: "9001", background: true })).rejects.toBeInstanceOf(
        BackgroundControlError
      );
      await expect(adapter.scroll(-120, 0, { windowId: "9001", background: true })).rejects.toMatchObject({
        code: "REQUIRES_FOREGROUND",
        requiresForeground: true
      });
      await expect(adapter.pressKey("enter", { windowId: "9001", background: true })).rejects.toMatchObject({
        code: "REQUIRES_FOREGROUND",
        requiresForeground: true
      });
      await expect(adapter.typeText("hi", 0, { windowId: "9001", background: true, skipAx: true })).rejects.toMatchObject({
        code: "REQUIRES_FOREGROUND",
        requiresForeground: true
      });

      // postKeyToPid / postTextToPid validation and error propagation
      expect(await adapter.postKeyToPid({ pid: 1, key: "enter" })).toMatchObject({ code: "INVALID_TARGET_PID" });
      expect(await adapter.postKeyToPid({ pid: 999, windowId: "9001", key: "enter" })).toMatchObject({
        ok: false,
        code: "PERMISSION_DENIED"
      });
      expect(await adapter.postTextToPid({ pid: 800, windowId: "bad", text: "hi" })).toMatchObject({
        ok: false,
        code: "WINDOW_NOT_FOUND"
      });
      expect(await adapter.postTextToPid({ pid: 800, windowId: "9001", text: "你好🚀" })).toMatchObject({
        ok: true,
        method: "post_to_pid"
      });

      const logged = readRpcLog(logPath);
      const fgClick = logged.find((r) => r.op === "click");
      expect(fgClick).toMatchObject({ x: 110, y: 70 }); // fg displayOrigin (100, 50) preserved!

      const bgPress = logged.find((r) => r.op === "ax-press" && r.targetWindowId === 9001);
      expect(bgPress).toMatchObject({ x: 525, y: 335, background: true, includeMenuBar: true });

      const bgSet = logged.find((r) => r.op === "ax-set-value");
      expect(bgSet).toMatchObject({ focus: false, submit: true, background: true, targetWindowId: 9001 });

      // Ensure no global type / press / scroll / live-frame ops were emitted during background calls
      expect(logged.some((r) => r.op === "type" || r.op === "press" || r.op === "scroll" || r.op === "live-frame")).toBe(false);
    } finally {
      adapter.dispose();
    }
  });

  it("fails closed in ensureDaemon when set-guardrails fails on daemon start", async () => {
    const { bridgePath } = writeMockBridge(`
      if (req.op === "set-guardrails") {
        reply({ ok: false, error: "guardrail sync failed" });
        return;
      }
      reply({ ok: true });
    `);

    const adapter = new MacOSDesktopAdapter(bridgePath);
    try {
      await adapter.setBlockedApps({ blockedBundleIds: ["com.apple.Terminal"] });
      await expect(adapter.listWindows()).rejects.toThrow(/unavailable/i);
    } finally {
      adapter.dispose();
    }
  });

  it("supports multi-window background simulation in SandboxDesktopAdapter without side effects", async () => {
    const sandbox = new SandboxDesktopAdapter();
    const initial = await sandbox.captureSnapshot(false);
    expect(initial.frontmostWindow?.id).toBe("win_sheet");
    const initialCursor = { ...initial.cursor };

    const windows = await sandbox.listWindows();
    const vault = windows.find((w) => w.id === "win_vault")!;
    expect(vault).toMatchObject({ privacyBlocked: true, title: "", width: 0, height: 0 });
    expect((await sandbox.listWindows({ includePrivacyBlocked: false })).some((w) => w.id === "win_vault")).toBe(false);

    // Background snapshot of win_notes does not change activeWindowId or cursor
    const bgSnap = await sandbox.captureSnapshot(false, { windowId: "win_notes", background: true });
    expect(bgSnap.captureScope).toBe("window");
    expect(bgSnap.targetWindow?.id).toBe("win_notes");
    expect(bgSnap.elements.every((el) => el.windowId === "win_notes")).toBe(true);
    expect((await sandbox.getFrontmostWindow())?.id).toBe("win_sheet");

    // Background axSetValue & axPress on win_notes succeed without changing active window or cursor
    expect(await sandbox.axSetValue("Background note", { windowId: "win_notes", background: true, submit: false })).toMatchObject({
      ok: true,
      method: "ax-set-value"
    });
    expect(await sandbox.axPress({ title: "Send Summary Email", windowId: "win_notes", background: true })).toMatchObject({
      ok: true,
      method: "ax-press"
    });
    const stateAfter = sandbox.getCustomState();
    expect(stateAfter.activeWindowId).toBe("win_sheet");
    expect(stateAfter.cursor).toEqual(initialCursor);
    expect(stateAfter.notesFocused).toBe(false);
    expect(stateAfter.notesBody).toBe("Background note");
    expect(stateAfter.notesSent).toBe(true);

    // Browser control without CDP returns REQUIRES_FOREGROUND
    expect(await sandbox.axPress({ title: "Buy Now", windowId: "win_browser", background: true })).toMatchObject({
      ok: false,
      code: "REQUIRES_FOREGROUND",
      requiresForeground: true
    });

    // Vault is strictly blocked
    expect(await sandbox.axPress({ title: "Master Password", windowId: "win_vault", background: true })).toMatchObject({
      ok: false,
      code: "PRIVACY_BLOCKED",
      privacyBlocked: true
    });
    expect(await sandbox.postTextToPid({ pid: 1005, windowId: "win_vault", text: "secret" })).toMatchObject({
      ok: false,
      code: "PRIVACY_BLOCKED"
    });

    // postTextToPid / postKeyToPid work on win_term without shifting focus
    expect(await sandbox.postTextToPid({ pid: 1004, windowId: "win_term", text: "ls" })).toMatchObject({
      ok: true,
      method: "post_to_pid"
    });
    expect(await sandbox.postKeyToPid({ pid: 1004, windowId: "win_term", key: "enter" })).toMatchObject({
      ok: true,
      method: "post_to_pid"
    });
    expect((await sandbox.getFrontmostWindow())?.id).toBe("win_sheet");
    expect((sandbox.getCustomState().terminalLines as string[]).some((l) => l.includes("$ ls"))).toBe(true);

    // Background scroll & pressKey fail with REQUIRES_FOREGROUND
    await expect(sandbox.scroll(-100, 0, { windowId: "win_notes", background: true })).rejects.toMatchObject({
      code: "REQUIRES_FOREGROUND"
    });
    await expect(sandbox.pressKey("enter", { windowId: "win_notes", background: true })).rejects.toMatchObject({
      code: "REQUIRES_FOREGROUND"
    });
  });

  it("reports v1.2.0 fallback version and capabilities from bridge resolver", async () => {
    const dir = makeSafeTempDirSync("opendive-resolver-v12-");
    tmpDirs.push(dir);
    const swiftPath = path.join(dir, "OpenDiveBridge.swift");
    fs.writeFileSync(swiftPath, "// fake swift source v1.2\n");
    const cacheDir = path.join(dir, "data");

    const status = await ensureMacBridgeBinary({
      swiftSourcePath: swiftPath,
      dataDir: cacheDir,
      platform: "darwin",
      forceReprobe: true,
      pathEntries: [],
      probeVersion: async () => null,
      compileFn: async ({ tempOutputPath }) => {
        fs.writeFileSync(tempOutputPath, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      }
    });

    expect(status.state).toBe("ready");
    expect(status.bridgeVersion).toBe("1.2.0");
    expect(status.capabilities).toEqual(
      expect.arrayContaining([
        "list-windows",
        "window-snapshot",
        "post-key-to-pid",
        "post-text-to-pid",
        "background-ax"
      ])
    );
  });

  it("syncs bridge.state to ready when MacOSDesktopAdapter resolves a working bridge or runs permissions RPC", async () => {
    const { bridgePath } = writeMockBridge(`
      if (req.op === "permissions") {
        reply({
          ok: true,
          screenRecording: true,
          accessibility: true,
          secureEventInput: false,
          pid: 4242
        });
        return;
      }
      reply({ ok: true });
    `);

    resetBridgeResolverState();
    const adapter = new MacOSDesktopAdapter(bridgePath);
    try {
      expect(adapter.getBridgeStatus().state).toBe("ready");
      expect(adapter.getBridgeStatus().bridgePath).toBe(bridgePath);
      expect(getBridgeStatus().state).toBe("ready");

      // Simulate resolver reset after startup — permissions RPC must re-sync state to "ready"
      resetBridgeResolverState();
      const perms = await adapter.getPermissions();
      expect(perms.source).toBe("bridge");
      expect(perms.screenRecording).toBe(true);
      expect(adapter.getBridgeStatus().state).toBe("ready");
      expect(getBridgeStatus().state).toBe("ready");
    } finally {
      adapter.dispose();
    }
  });
});
