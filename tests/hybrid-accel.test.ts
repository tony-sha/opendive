import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MacOSDesktopAdapter } from "../src/adapters/macos.js";
import type { DesktopAdapter } from "../src/adapters/types.js";
import { parseOpenDiveLine } from "../src/core/dsl.js";
import {
  doesFrontmostMatchApp,
  extractLeadingAppLaunchTarget,
  HybridExecutor,
  shouldUseNativeAxPress
} from "../src/core/hybrid-executor.js";
import { InstantCommandMatcher } from "../src/core/instant-commands.js";
import { DesktopSession } from "../src/core/session.js";
import { makeSafeTempDirSync } from "../src/core/tmpdir.js";
import type { DesktopSnapshot, OpenDiveEnvelope } from "../src/core/types.js";
import type { PlannerProvider } from "../src/providers/types.js";

const tmpDirs: string[] = [];

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeSnapshot(overrides: Partial<DesktopSnapshot> = {}): DesktopSnapshot {
  return {
    timestamp: Date.now(),
    dimensions: { width: 1440, height: 900, scaleFactor: 2 },
    cursor: { x: 400, y: 300 },
    frontmostWindow: {
      id: "win_1",
      app: "Notes",
      bundleId: "com.apple.Notes",
      title: "Notes",
      x: 0,
      y: 0,
      width: 1440,
      height: 900,
      focused: true
    },
    windows: [],
    elements: [
      {
        id: "ax_1",
        somId: 1,
        role: "button",
        label: "Save",
        x: 100,
        y: 100,
        width: 80,
        height: 32
      },
      {
        id: "ax_2",
        somId: 2,
        role: "textfield",
        label: "Search",
        x: 240,
        y: 100,
        width: 220,
        height: 34
      }
    ],
    frameSeq: 1,
    cursorComposited: false,
    ...overrides
  };
}

describe("Hybrid Acceleration: Zero-Screenshot Fast-Path, AX Direct & WS Events", () => {
  it("returns an aborted dispatch result when cancellation arrives during fallback typing", async () => {
    let releaseTyping!: () => void;
    const typingFinished = new Promise<void>((resolve) => {
      releaseTyping = resolve;
    });
    const controller = new AbortController();
    const typeText = vi.fn(async () => {
      await typingFinished;
    });
    const snapshot = makeSnapshot({
      elements: [
        {
          id: "ax_input",
          somId: 2,
          role: "textfield",
          label: "Search",
          x: 240,
          y: 100,
          width: 220,
          height: 34
        }
      ]
    });
    const adapter: DesktopAdapter = {
      platform: "macos",
      captureSnapshot: vi.fn(async () => snapshot),
      move: vi.fn(async () => {}),
      click: vi.fn(async () => {}),
      mouseDown: vi.fn(async () => {}),
      mouseUp: vi.fn(async () => {}),
      drag: vi.fn(async () => {}),
      scroll: vi.fn(async () => {}),
      typeText,
      pressKey: vi.fn(async () => {}),
      keyDown: vi.fn(async () => {}),
      keyUp: vi.fn(async () => {}),
      releaseAll: vi.fn(async () => {}),
      openApp: vi.fn(async () => {})
    };

    const dispatch = new HybridExecutor().dispatchText(
      adapter,
      { kind: "text", raw: "text #2 hello", content: "hello", somId: 2 },
      snapshot,
      0,
      undefined,
      { signal: controller.signal }
    );
    await vi.waitFor(() => expect(typeText).toHaveBeenCalledTimes(1));
    controller.abort();
    releaseTyping();

    await expect(dispatch).resolves.toMatchObject({
      method: "aborted",
      usedAxDirect: false,
      usedVisionFallback: false
    });
  });

  it("matches bilingual URL, common app, and high-frequency shortcut fast-paths while excluding lock screen and multi-step prompts", () => {
    const exec = new HybridExecutor();

    expect(exec.matchFastPath("打开 https://github.com/tony-sha/opendive")).toMatchObject({
      commands: ["open_url https://github.com/tony-sha/opendive"],
      zeroScreenshot: true,
      category: "url"
    });
    expect(exec.matchFastPath("去 github.com")).toMatchObject({
      commands: ["open_url https://github.com/"],
      zeroScreenshot: true,
      category: "url"
    });
    expect(exec.matchFastPath("open google.com")).toMatchObject({
      commands: ["open_url https://google.com/"],
      zeroScreenshot: true,
      category: "url"
    });

    expect(exec.matchFastPath("打开飞书")).toMatchObject({
      commands: ["open 飞书"],
      zeroScreenshot: true,
      category: "app"
    });
    expect(exec.matchFastPath("打开终端")).toMatchObject({
      commands: ["open 终端"],
      zeroScreenshot: true,
      category: "app"
    });
    expect(exec.matchFastPath("打开浏览器")).toMatchObject({
      commands: ["open 浏览器"],
      zeroScreenshot: true,
      category: "app"
    });

    expect(exec.matchFastPath("新建标签页")?.commands).toEqual(["press cmd+t"]);
    expect(exec.matchFastPath("切换标签")?.commands).toEqual(["press ctrl+tab"]);
    expect(exec.matchFastPath("刷新页面")?.commands).toEqual(["press cmd+r"]);
    expect(exec.matchFastPath("复制")?.commands).toEqual(["selection copy"]);
    expect(exec.matchFastPath("paste")?.commands).toEqual(["selection paste"]);

    // Lock screen and multi-step prompts must NOT fast-path
    expect(exec.matchFastPath("锁屏")).toBeNull();
    expect(exec.matchFastPath("lock screen")).toBeNull();
    expect(exec.matchFastPath("press ctrl+cmd+q")).toBeNull();
    expect(exec.matchFastPath("去 github.com 帮我查看最新的 issue")).toBeNull();
    expect(exec.matchFastPath("open google.com and search weather")).toBeNull();
  });

  it("parses type #N and open_url DSL lines cleanly", () => {
    expect(parseOpenDiveLine('type #2 "Hello OpenDive"').command).toMatchObject({
      kind: "text",
      somId: 2,
      content: "Hello OpenDive"
    });
    expect(parseOpenDiveLine("open_url https://github.com").command).toMatchObject({
      kind: "open_url",
      url: "https://github.com"
    });
    expect(parseOpenDiveLine("open https://example.com").command).toMatchObject({
      kind: "open_url",
      url: "https://example.com"
    });
  });

  it("executes zero-screenshot fast-paths with 0 captureSnapshot calls and tallies accelHits.instant", async () => {
    const captureSnapshot = vi.fn(async () => makeSnapshot());
    const openUrl = vi.fn(async () => {});
    const openApp = vi.fn(async () => {});
    const pressKey = vi.fn(async () => {});

    const adapter: DesktopAdapter = {
      platform: "macos",
      captureSnapshot,
      move: vi.fn(async () => {}),
      click: vi.fn(async () => {}),
      mouseDown: vi.fn(async () => {}),
      mouseUp: vi.fn(async () => {}),
      drag: vi.fn(async () => {}),
      scroll: vi.fn(async () => {}),
      typeText: vi.fn(async () => {}),
      pressKey,
      keyDown: vi.fn(async () => {}),
      keyUp: vi.fn(async () => {}),
      releaseAll: vi.fn(async () => {}),
      openApp,
      openUrl
    };

    const session = new DesktopSession({
      adapter,
      providerResolver: () => ({
        id: "test:unused",
        name: "Unused",
        async *streamPlan() {
          throw new Error("Planner should not be invoked for fast-path");
        }
      })
    });

    const urlRes = await session.submitPrompt("打开 https://github.com", "text");
    expect(urlRes.usedInstant).toBe(true);
    expect(urlRes.accelHits).toEqual({ instant: 1, axDirect: 0, visionFallback: 0 });
    expect(openUrl).toHaveBeenCalledWith("https://github.com/");

    const appRes = await session.submitPrompt("打开飞书", "text");
    expect(appRes.usedInstant).toBe(true);
    expect(appRes.accelHits.instant).toBe(1);
    expect(openApp).toHaveBeenCalledWith("飞书");

    const tabRes = await session.submitPrompt("新建标签页", "text");
    expect(tabRes.usedInstant).toBe(true);
    expect(pressKey).toHaveBeenCalledWith("cmd+t");

    // True 0-screenshot fast path across all three commands
    expect(captureSnapshot).toHaveBeenCalledTimes(0);
  });

  it("prioritizes axPress and axSetValue on SoM/native targets and falls back seamlessly on failure", async () => {
    const clickMock = vi.fn(async () => {});
    const typeMock = vi.fn(async () => {});
    let axPressShouldSucceed = true;
    let axSetValueShouldSucceed = true;

    const axPressMock = vi.fn(async () =>
      axPressShouldSucceed
        ? { ok: true, method: "ax-press", role: "button", title: "Save" }
        : { ok: false, fallbackNeeded: true, reason: "AXPress unsupported" }
    );
    const axSetValueMock = vi.fn(async () =>
      axSetValueShouldSucceed
        ? { ok: true, method: "ax-set-value", role: "textfield", title: "Search" }
        : { ok: false, fallbackNeeded: true, reason: "Electron control requires paste" }
    );

    const adapter: DesktopAdapter = {
      platform: "macos",
      captureSnapshot: vi.fn(async () => makeSnapshot()),
      move: vi.fn(async () => {}),
      click: clickMock,
      mouseDown: vi.fn(async () => {}),
      mouseUp: vi.fn(async () => {}),
      drag: vi.fn(async () => {}),
      scroll: vi.fn(async () => {}),
      typeText: typeMock,
      pressKey: vi.fn(async () => {}),
      keyDown: vi.fn(async () => {}),
      keyUp: vi.fn(async () => {}),
      releaseAll: vi.fn(async () => {}),
      openApp: vi.fn(async () => {}),
      axPress: axPressMock,
      axSetValue: axSetValueMock
    };

    const provider: PlannerProvider = {
      id: "test:hybrid",
      name: "Test Hybrid",
      async *streamPlan() {
        yield 'click #1\ntype #2 "OpenDive"\ndone\n';
      }
    };

    const session = new DesktopSession({
      adapter,
      providerResolver: () => provider,
      settings: { provider: "test:hybrid", clickQuietPeriodMs: 0, textEventDelayMs: 0 }
    });

    // Run 1: Both AX direct operations succeed -> 0 CGEvent clicks, 0 paste typing
    const run1 = await session.submitPrompt("Save and search in Notes", "text");
    expect(run1.accelHits).toEqual({ instant: 0, axDirect: 2, visionFallback: 0 });
    expect(axPressMock).toHaveBeenCalledTimes(1);
    expect(axSetValueMock).toHaveBeenCalledTimes(1);
    expect(clickMock).not.toHaveBeenCalled();
    expect(typeMock).not.toHaveBeenCalled();

    // Run 2: AX direct reports fallbackNeeded: true -> seamlessly falls back to CGEvent & paste
    axPressShouldSucceed = false;
    axSetValueShouldSucceed = false;
    const run2 = await session.submitPrompt("Save and search in Electron app", "text");
    expect(run2.accelHits).toEqual({ instant: 0, axDirect: 0, visionFallback: 2 });
    expect(clickMock).toHaveBeenCalledTimes(1);
    expect(typeMock).toHaveBeenCalledTimes(1);
  });

  it("integrates ax-press, ax-set-value, and open-url in MacOSDesktopAdapter with mock bridge fallback", async () => {
    const dir = makeSafeTempDirSync("opendive-hybrid-bridge-");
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
        width: 1440,
        height: 900,
        scaleFactor: 2,
        cursorX: 100,
        cursorY: 100,
        elements: [
          { id: "ax_1", somId: 1, role: "button", label: "OK", x: 100, y: 100, width: 80, height: 30, secure: false },
          { id: "ax_2", somId: 2, role: "textfield", label: "Input", x: 200, y: 200, width: 160, height: 30, secure: false }
        ],
        cursorComposited: false
      }
    }) + "\\n");
    return;
  }
  if (req.op === "ax-press") {
    process.stdout.write(JSON.stringify({ id: req.id, ok: true, data: { method: "ax-press", role: "button" } }) + "\\n");
    return;
  }
  if (req.op === "ax-set-value") {
    process.stdout.write(JSON.stringify({ id: req.id, ok: false, fallbackNeeded: true, error: "Electron fallback" }) + "\\n");
    return;
  }
  process.stdout.write(JSON.stringify({ id: req.id, ok: true }) + "\\n");
});
`,
      { mode: 0o755 }
    );

    const adapter = new MacOSDesktopAdapter(bridgePath);
    try {
      await adapter.captureSnapshot(false);
      // Clicking inside ax_1 button should hit ax-press and NOT send CGEvent click
      await adapter.click(120, 115, "left", 1);
      // Typing into ax_2 textfield should try ax-set-value, see fallbackNeeded: true, and fall back to type
      await adapter.typeText("hello", 0, { somId: 2, x: 280, y: 215 });
      await adapter.openUrl("https://github.com");

      const ops = fs
        .readFileSync(logPath, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { op: string; url?: string });

      expect(ops.map((o) => o.op)).toEqual([
        "snapshot",
        "ax-press",
        "ax-set-value",
        "type",
        "open-url"
      ]);
      expect(ops.find((o) => o.op === "open-url")?.url).toBe("https://github.com/");
    } finally {
      adapter.dispose();
    }
  });

  it("broadcasts cursor in computer.label.updated, confirm with x/y/timeoutMs/reason, and annotations.remove", async () => {
    const events: OpenDiveEnvelope[] = [];
    const adapter: DesktopAdapter = {
      platform: "macos",
      captureSnapshot: vi.fn(async () => makeSnapshot()),
      move: vi.fn(async () => {}),
      click: vi.fn(async () => {}),
      mouseDown: vi.fn(async () => {}),
      mouseUp: vi.fn(async () => {}),
      drag: vi.fn(async () => {}),
      scroll: vi.fn(async () => {}),
      typeText: vi.fn(async () => {}),
      pressKey: vi.fn(async () => {}),
      keyDown: vi.fn(async () => {}),
      keyUp: vi.fn(async () => {}),
      releaseAll: vi.fn(async () => {}),
      openApp: vi.fn(async () => {})
    };

    const session = new DesktopSession({
      adapter,
      providerResolver: () => ({
        id: "test:unused",
        name: "Unused",
        async *streamPlan() {}
      }),
      settings: { clickQuietPeriodMs: 0 }
    });
    session.on("protocol", (env: OpenDiveEnvelope) => events.push(env));

    await session.executeDslBatch([
      "move 320,240",
      "text1 #38bdf8 14 200,150:Target Button"
    ]);
    const addedId = session.getOverlayState().annotations[0]?.id;
    expect(addedId).toBeTruthy();

    await session.executeDslBatch([`erase ${addedId}`]);

    const labelEvt = events.find(
      (e) =>
        e.type === "computer.label.updated" &&
        (e.data.cursor as { x?: number } | undefined)?.x === 320
    );
    expect(labelEvt?.data.cursor).toEqual({ x: 320, y: 240 });

    const removeEvt = events.find((e) => e.type === "annotations.remove");
    expect(removeEvt?.data).toEqual({ id: addedId });

    // Confirm event carries x, y, timeoutMs, reason
    const confirmRun = session.executeDslBatch(["confirm 2500 500,350 Confirm purchase"]);
    await new Promise((r) => setTimeout(r, 30));
    session.resolveConfirm(true);
    await confirmRun;

    const confirmEvt = events.find((e) => e.type === "confirm");
    expect(confirmEvt?.data).toMatchObject({
      x: 500,
      y: 350,
      timeoutMs: 2500,
      reason: "Confirm purchase"
    });
  });

  it("forces CGEvent click (never ax-press) for Electron/browser windows and text-input roles, while allowing native AppKit buttons", async () => {
    const exec = new HybridExecutor();
    const clickSpy = vi.fn(async () => {});
    const axPressSpy = vi.fn(async () => ({
      ok: true,
      fallbackNeeded: false,
      method: "ax-press"
    }));
    const adapter: DesktopAdapter = {
      platform: "macos",
      async captureSnapshot() {
        return makeSnapshot();
      },
      async move() {},
      click: clickSpy,
      axPress: axPressSpy,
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

    // 1. Native AppKit button -> uses ax-press
    const nativeSnap = makeSnapshot();
    const nativeRes = await exec.dispatchClick(
      adapter,
      { kind: "click", raw: "click #1", button: "left", count: 1, somId: 1, x: 140, y: 116 },
      nativeSnap
    );
    expect(nativeRes.usedAxDirect).toBe(true);
    expect(axPressSpy).toHaveBeenCalledTimes(1);
    expect(clickSpy).not.toHaveBeenCalled();

    // 2. Text input role (#2 textfield) -> bypasses ax-press, clicks via CGEvent for reliable focus
    axPressSpy.mockClear();
    clickSpy.mockClear();
    const inputRes = await exec.dispatchClick(
      adapter,
      { kind: "click", raw: "click #2", button: "left", count: 1, somId: 2, x: 350, y: 117 },
      nativeSnap
    );
    expect(inputRes.usedAxDirect).toBe(false);
    expect(inputRes.method).toBe("cgevent-click");
    expect(axPressSpy).not.toHaveBeenCalled();
    expect(clickSpy).toHaveBeenCalledWith(350, 117, "left", 1, expect.objectContaining({ skipAx: true }));

    // 3. Electron / Chromium / Browser window -> skips ax-press even for buttons/textarea
    axPressSpy.mockClear();
    clickSpy.mockClear();
    const electronSnap = makeSnapshot({
      frontmostWindow: {
        id: "win_e",
        app: "Lark",
        bundleId: "com.electron.lark",
        title: "Messaging",
        x: 100,
        y: 50,
        width: 1200,
        height: 820,
        focused: true
      },
      elements: [
        { id: "ax_3", somId: 3, role: "button", label: "Search", x: 146, y: 138, width: 164, height: 32 },
        { id: "ax_23", somId: 23, role: "textarea", label: "Message input", x: 805, y: 812, width: 271, height: 22 }
      ]
    });

    expect(shouldUseNativeAxPress(electronSnap.elements[0], electronSnap.frontmostWindow)).toBe(false);
    expect(shouldUseNativeAxPress(electronSnap.elements[1], electronSnap.frontmostWindow)).toBe(false);

    const electronBtnRes = await exec.dispatchClick(
      adapter,
      { kind: "click", raw: "click #3", button: "left", count: 1, somId: 3, x: 228, y: 154 },
      electronSnap
    );
    expect(electronBtnRes.usedAxDirect).toBe(false);
    expect(electronBtnRes.method).toBe("cgevent-click");
    expect(axPressSpy).not.toHaveBeenCalled();
    expect(clickSpy).toHaveBeenCalledTimes(1);
  });

  it("never misclassifies compound 'open App + action' prompts as single-app instant fast-path", () => {
    const exec = new HybridExecutor();
    const instant = new InstantCommandMatcher();

    for (const compound of [
      "打开飞书新建一个飞书文档",
      "打开微信给Alice发消息",
      "打开浏览器搜索今天天气",
      "打开终端运行测试",
      "open Notes and create a checklist",
      "open Slack to reply to Alice",
      "打开 Chrome，查看 GitHub"
    ]) {
      expect(exec.matchFastPath(compound)).toBeNull();
      expect(instant.match(compound)).toBeNull();
    }

    expect(exec.matchFastPath("打开飞书")?.commands).toEqual(["open 飞书"]);
    expect(exec.matchFastPath("open Notes")?.commands).toEqual(["open Notes"]);
    expect(exec.matchFastPath("open Visual Studio Code")?.commands).toEqual(["open Visual Studio Code"]);
  });

  it("restores pre-confirm foreground app focus before dispatching keyboard input if focus drifted to OpenDive", async () => {
    let frontApp = "MessagingClient";
    const openAppCalls: string[] = [];
    const pressedKeys: string[] = [];

    const adapter: DesktopAdapter = {
      platform: "macos",
      async captureSnapshot() {
        return makeSnapshot({
          frontmostWindow: {
            id: "w1",
            app: frontApp,
            bundleId: frontApp === "OpenDive" ? "oss.opendive.app" : "com.example.messaging",
            title: frontApp,
            x: 100,
            y: 50,
            width: 1000,
            height: 800,
            focused: true
          }
        });
      },
      async move() {},
      async click() {},
      async mouseDown() {},
      async mouseUp() {},
      async drag() {},
      async scroll() {},
      async typeText() {},
      async pressKey(chord) {
        pressedKeys.push(chord);
      },
      async keyDown() {},
      async keyUp() {},
      async releaseAll() {},
      async openApp(name) {
        openAppCalls.push(name);
        frontApp = name;
      }
    };

    const session = new DesktopSession({
      adapter,
      providerResolver: () => ({ id: "test:unused", name: "Unused", async *streamPlan() {} }),
      settings: { clickQuietPeriodMs: 0, approvalPolicy: "smart_risk" }
    });

    const batchPromise = session.executeDslBatch([
      "confirm 2500 900,760 Confirm send to Alice",
      "press enter"
    ]);
    await new Promise((r) => setTimeout(r, 40));
    // Simulate focus temporarily drifting to OpenDive while user approved confirm
    frontApp = "OpenDive";
    session.resolveConfirm(true);
    await batchPromise;

    expect(openAppCalls).toContain("MessagingClient");
    expect(pressedKeys).toEqual(["enter"]);
  });

  it("extracts leading app targets from compound prompts and pre-activates the app before Turn 1", async () => {
    expect(extractLeadingAppLaunchTarget("打开飞书，给Alice发送123")).toBe("飞书");
    expect(extractLeadingAppLaunchTarget("打开飞书新建一个飞书文档")).toBe("飞书");
    expect(extractLeadingAppLaunchTarget("open Safari and search docs")).toBe("Safari");
    expect(extractLeadingAppLaunchTarget("打开 https://github.com/")).toBeNull();
    expect(doesFrontmostMatchApp("飞书", "com.electron.lark", "飞书")).toBe(true);
    expect(doesFrontmostMatchApp("Finder", "com.apple.finder", "飞书")).toBe(false);

    let frontApp = "Finder";
    let frontBundle = "com.apple.finder";
    const openAppCalls: string[] = [];
    const seenFrontmostAtTurn1: string[] = [];

    const adapter: DesktopAdapter = {
      platform: "macos",
      async captureSnapshot() {
        return makeSnapshot({
          frontmostWindow: {
            id: "w1",
            app: frontApp,
            bundleId: frontBundle,
            title: frontApp,
            x: 100,
            y: 50,
            width: 1200,
            height: 820,
            focused: true
          }
        });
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
      async openApp(name) {
        openAppCalls.push(name);
        if (name === "飞书") {
          frontApp = "飞书";
          frontBundle = "com.electron.lark";
        }
      }
    };

    const provider: PlannerProvider = {
      id: "test:plan",
      name: "Planner",
      async *streamPlan(req) {
        seenFrontmostAtTurn1.push(req.snapshot.frontmostWindow?.app ?? "");
        yield "done ok";
      }
    };

    const session = new DesktopSession({
      adapter,
      providerResolver: () => provider,
      settings: { provider: "test:plan", clickQuietPeriodMs: 0 }
    });

    await session.submitPrompt("打开飞书，在搜索框输入 test", "text");
    expect(openAppCalls).toEqual(["飞书"]);
    expect(seenFrontmostAtTurn1).toEqual(["飞书"]);
  });

  it("buckets nearby dead-loop header clicks and escalates instead of spinning endlessly", async () => {
    const adapter: DesktopAdapter = {
      platform: "macos",
      async captureSnapshot() {
        return makeSnapshot({
          frontmostWindow: {
            id: "w1",
            app: "MessagingClient",
            bundleId: "com.example.messaging",
            title: "MessagingClient",
            x: 100,
            y: 50,
            width: 1200,
            height: 820,
            focused: true
          }
        });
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
      async openApp() {}
    };

    let fastTurn = 0;
    const fast: PlannerProvider = {
      id: "fast:model",
      name: "Fast",
      async *streamPlan() {
        fastTurn += 1;
        const x = fastTurn === 1 ? 545 : 530;
        yield `click ${x},139`;
        yield "text test";
        yield "continue";
      }
    };
    const smart: PlannerProvider = {
      id: "smart:model",
      name: "Smart",
      async *streamPlan() {
        yield "click #1";
        yield "done recovered";
      }
    };

    const session = new DesktopSession({
      adapter,
      providerResolver: (spec) => (spec === "smart:model" ? smart : fast),
      settings: {
        provider: "fast:model",
        fallbackProvider: "smart:model",
        autoEscalate: true,
        clickQuietPeriodMs: 0,
        maxTurns: 6
      }
    });

    const out = await session.submitPrompt("Search Alice and type test", "text");
    expect(out.escalationsUsed).toBe(1);
    expect(out.modelsUsed).toContain("smart:model");
  });

  it("bypasses axSetValue completely on Electron/Feishu/browser inputs so emojis like '😊' never double-paste", async () => {
    const axSetValueMock = vi.fn(async () => ({
      ok: false,
      fallbackNeeded: true,
      reason: "should not be called"
    }));
    const typeMock = vi.fn(async () => {});
    const feishuSnapshot = {
      ...makeSnapshot(),
      frontmostWindow: { id: "win_feishu", app: "飞书", bundleId: "com.electron.lark", title: "Chat", pid: 99, focused: true, x: 0, y: 0, width: 1440, height: 900 },
      elements: [
        { id: "ax_web", somId: 1, role: "webarea", label: "DOM", x: 0, y: 0, width: 1440, height: 900, focused: true },
        { id: "ax_23", somId: 23, role: "textarea", label: "Message", x: 500, y: 760, width: 400, height: 40, focused: true }
      ]
    };

    const adapter: DesktopAdapter = {
      platform: "macos",
      captureSnapshot: vi.fn(async () => feishuSnapshot),
      move: vi.fn(async () => {}),
      click: vi.fn(async () => {}),
      mouseDown: vi.fn(async () => {}),
      mouseUp: vi.fn(async () => {}),
      drag: vi.fn(async () => {}),
      scroll: vi.fn(async () => {}),
      typeText: typeMock,
      pressKey: vi.fn(async () => {}),
      keyDown: vi.fn(async () => {}),
      keyUp: vi.fn(async () => {}),
      releaseAll: vi.fn(async () => {}),
      openApp: vi.fn(async () => {}),
      axPress: vi.fn(async () => ({ ok: true })),
      axSetValue: axSetValueMock
    };

    const executor = new HybridExecutor();
    const res = await executor.dispatchText(
      adapter,
      { kind: "text", raw: "text 😊", content: "😊", somId: 23 },
      feishuSnapshot,
      0
    );
    expect(res.method).toBe("paste-type");
    expect(axSetValueMock).not.toHaveBeenCalled();
    expect(typeMock).toHaveBeenCalledTimes(1);
    expect(typeMock).toHaveBeenCalledWith("😊", 0, expect.objectContaining({ somId: 23, skipAx: true }));

    // MacOSDesktopAdapter.typeText also bypasses ax-set-value RPC when frontmost is Electron/Feishu
    const dir = makeSafeTempDirSync("opendive-electron-type-");
    tmpDirs.push(dir);
    const logPath = path.join(dir, "rpc.log");
    const bridgePath = path.join(dir, "mock-electron-bridge.mjs");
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
        width: 1440,
        height: 900,
        scaleFactor: 2,
        frontmost: { app: "Lark", bundleId: "com.electron.lark", title: "Chat", pid: 99 },
        elements: [
          { id: "ax_23", somId: 23, role: "textarea", label: "Input", x: 500, y: 760, width: 400, height: 40, secure: false }
        ]
      }
    }) + "\\n");
    return;
  }
  process.stdout.write(JSON.stringify({ id: req.id, ok: true }) + "\\n");
});
`,
      { mode: 0o755 }
    );

    const macAdapter = new MacOSDesktopAdapter(bridgePath);
    try {
      await macAdapter.captureSnapshot(false);
      await macAdapter.typeText("😊", 0, { somId: 23, x: 520, y: 775 });
      const ops = fs
        .readFileSync(logPath, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { op: string; text?: string });
      expect(ops.map((o) => o.op)).toEqual(["snapshot", "type"]);
      expect(ops[1].text).toBe("😊");
    } finally {
      macAdapter.dispose();
    }
  });

  it("blocks fallback side effects when cancelled during axSetValue or dispatchClick", async () => {
    const nativeSnapshot = makeSnapshot({
      frontmostWindow: {
        id: "w-native",
        app: "Notes",
        bundleId: "com.apple.Notes",
        title: "Notes",
        x: 0,
        y: 0,
        width: 1000,
        height: 800,
        focused: true
      },
      elements: [
        {
          id: "ax_input",
          somId: 1,
          role: "textarea",
          label: "Editor",
          x: 100,
          y: 120,
          width: 400,
          height: 200,
          secure: false
        },
        {
          id: "ax_btn",
          somId: 2,
          role: "button",
          label: "Save",
          x: 600,
          y: 120,
          width: 90,
          height: 32,
          secure: false
        }
      ]
    });

    // 1. Cancelled during axSetValue -> no fallback click/typeText
    const textAbort = new AbortController();
    const textClickMock = vi.fn(async () => {});
    const textTypeMock = vi.fn(async () => {});
    const textAdapter: DesktopAdapter = {
      platform: "macos",
      async captureSnapshot() {
        return nativeSnapshot;
      },
      async move() {},
      click: textClickMock,
      async mouseDown() {},
      async mouseUp() {},
      async drag() {},
      async scroll() {},
      typeText: textTypeMock,
      async pressKey() {},
      async keyDown() {},
      async keyUp() {},
      async releaseAll() {},
      async openApp() {},
      async axSetValue() {
        textAbort.abort();
        return { ok: false, fallbackNeeded: true, reason: "cancelled_mid_ax" };
      }
    };
    const executor = new HybridExecutor();
    const textRes = await executor.dispatchText(
      textAdapter,
      { kind: "text", raw: "text hello", content: "hello", somId: 1, x: 200, y: 200, submit: true },
      nativeSnapshot,
      0,
      nativeSnapshot.elements[0],
      { focusByClick: true, signal: textAbort.signal, isCurrent: () => !textAbort.signal.aborted }
    );
    expect(textRes.method).toBe("aborted");
    expect(textRes.usedAxDirect).toBe(false);
    expect(textRes.usedVisionFallback).toBe(false);
    expect(textClickMock).not.toHaveBeenCalled();
    expect(textTypeMock).not.toHaveBeenCalled();

    // 2. Cancelled during axPress -> no fallback click
    const clickAbort = new AbortController();
    const fallbackClickMock = vi.fn(async () => {});
    const axPressMock = vi.fn(async () => {
      clickAbort.abort();
      return { ok: false, fallbackNeeded: true, reason: "cancelled_mid_press" };
    });
    const clickAdapter: DesktopAdapter = {
      platform: "macos",
      async captureSnapshot() {
        return nativeSnapshot;
      },
      async move() {},
      click: fallbackClickMock,
      async mouseDown() {},
      async mouseUp() {},
      async drag() {},
      async scroll() {},
      async typeText() {},
      async pressKey() {},
      async keyDown() {},
      async keyUp() {},
      async releaseAll() {},
      async openApp() {},
      axPress: axPressMock
    };
    const clickRes1 = await executor.dispatchClick(
      clickAdapter,
      { kind: "click", raw: "click #2", button: "left", count: 1, somId: 2, x: 645, y: 136 },
      nativeSnapshot,
      nativeSnapshot.elements[1],
      { signal: clickAbort.signal, isCurrent: () => true }
    );
    expect(clickRes1.method).toBe("aborted");
    expect(fallbackClickMock).not.toHaveBeenCalled();

    // 3. Stale isCurrent() before dispatchClick -> neither axPress nor click executes
    axPressMock.mockClear();
    const clickRes2 = await executor.dispatchClick(
      clickAdapter,
      { kind: "click", raw: "click #2", button: "left", count: 1, somId: 2, x: 645, y: 136 },
      nativeSnapshot,
      nativeSnapshot.elements[1],
      { isCurrent: () => false }
    );
    expect(clickRes2.method).toBe("aborted");
    expect(axPressMock).not.toHaveBeenCalled();
    expect(fallbackClickMock).not.toHaveBeenCalled();
  });

  it("short-circuits DesktopSession execution on method === 'aborted' without mutating state or running observe/verify", async () => {
    const inputSnapshot = makeSnapshot({
      frontmostWindow: {
        id: "w-notes",
        app: "Notes",
        bundleId: "com.apple.Notes",
        title: "Notes",
        x: 0,
        y: 0,
        width: 1000,
        height: 800,
        focused: true
      },
      elements: [
        {
          id: "ax_field",
          somId: 1,
          role: "textfield",
          label: "Body",
          x: 100,
          y: 120,
          width: 400,
          height: 40,
          secure: false
        }
      ]
    });

    const captureMock = vi.fn(async () => inputSnapshot);
    const getFocusedStateMock = vi.fn(async () => ({
      frameHash: "h-after",
      elements: inputSnapshot.elements
    }));
    const fallbackClickMock = vi.fn(async () => {});
    const fallbackTypeMock = vi.fn(async () => {});
    let capturesBeforeAx = 0;
    let focusedBeforeAx = 0;

    let sessionRef: DesktopSession | null = null;
    const adapter: DesktopAdapter = {
      platform: "macos",
      captureSnapshot: captureMock,
      getFocusedState: getFocusedStateMock,
      async move() {},
      click: fallbackClickMock,
      async mouseDown() {},
      async mouseUp() {},
      async drag() {},
      async scroll() {},
      typeText: fallbackTypeMock,
      async pressKey() {},
      async keyDown() {},
      async keyUp() {},
      async releaseAll() {},
      async openApp() {},
      async axSetValue() {
        capturesBeforeAx = captureMock.mock.calls.length;
        focusedBeforeAx = getFocusedStateMock.mock.calls.length;
        // Cancel mid-flight while axSetValue is running
        void sessionRef?.emergencyStop("test", "aborted_mid_ax");
        return { ok: false, fallbackNeeded: true, reason: "aborted_mid_ax" };
      }
    };

    const session = new DesktopSession({
      adapter,
      providerResolver: () => ({ id: "test:unused", name: "Unused", async *streamPlan() {} }),
      settings: { clickQuietPeriodMs: 0 }
    });
    sessionRef = session;

    const internal = session as unknown as {
      hasTypedInCurrentTask: boolean;
      lastTypedText: string | null;
      lastInputFocusPoint: { x: number; y: number } | null;
      currentAccelHits: { instant: number; axDirect: number; visionFallback: number };
      activeAbort: AbortController | null;
      store: {
        createTask(prompt: string, source?: "text" | "voice"): { id: number };
        getTask(id: number): { commandCount: number } | null;
      };
      executeRawLine(
        rawLine: string,
        index: number,
        observationMs: number,
        transportMs: number,
        inferenceMs: number,
        source: "instant" | "model" | "mcp",
        signal: AbortSignal
      ): Promise<{ ok: boolean; skipped?: boolean; reason?: string }>;
    };
    const activeTask = internal.store.createTask("abort-regression", "text");
    const abort = new AbortController();
    internal.activeAbort = abort;

    const cmdResult = await internal.executeRawLine(
      "text secret-draft",
      0,
      0,
      0,
      0,
      "model",
      abort.signal
    );
    expect(cmdResult).toMatchObject({
      ok: false,
      skipped: true,
      reason: "aborted"
    });
    // Zero post-action observe or verify calls after method === "aborted"
    expect(capturesBeforeAx).toBe(1);
    expect(captureMock).toHaveBeenCalledTimes(1);
    expect(getFocusedStateMock).toHaveBeenCalledTimes(focusedBeforeAx);
    expect(fallbackClickMock).not.toHaveBeenCalled();
    expect(fallbackTypeMock).not.toHaveBeenCalled();
    expect(internal.hasTypedInCurrentTask).toBe(false);
    expect(internal.lastTypedText).toBeNull();
    expect(internal.lastInputFocusPoint).toBeNull();
    expect(internal.currentAccelHits).toEqual({
      instant: 0,
      axDirect: 0,
      visionFallback: 0
    });
    expect(internal.store.getTask(activeTask.id)?.commandCount ?? 0).toBe(0);
  });
});
