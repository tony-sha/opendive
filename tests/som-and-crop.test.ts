import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MacOSDesktopAdapter } from "../src/adapters/macos.js";
import type { CaptureSnapshotOptions, DesktopAdapter } from "../src/adapters/types.js";
import { parseOpenDiveLine } from "../src/core/dsl.js";
import { DesktopSession } from "../src/core/session.js";
import { makeSafeTempDirSync } from "../src/core/tmpdir.js";
import {
  assignSomIds,
  cropPointToScreen,
  findSmallestAxElementAtPoint,
  formatSomElementsPrompt,
  isPointInCropRegion,
  resolveSomCommand,
  screenPointToCrop
} from "../src/core/som.js";
import { HybridExecutor } from "../src/core/hybrid-executor.js";
import {
  DEFAULT_OPENDIVE_SETTINGS,
  type AxElement,
  type CropRegion,
  type DesktopSnapshot
} from "../src/core/types.js";
import { buildOpenDiveSystemPrompt, type PlannerProvider } from "../src/providers/types.js";

function makeSnapshot(overrides: Partial<DesktopSnapshot> = {}): DesktopSnapshot {
  return {
    timestamp: Date.now(),
    dimensions: { width: 1440, height: 900, scaleFactor: 2 },
    cursor: { x: 720, y: 450 },
    frontmostWindow: {
      id: "win_1",
      app: "Feishu",
      bundleId: "com.electron.lark",
      title: "Engineering Chat",
      x: 200,
      y: 100,
      width: 800,
      height: 600,
      focused: true
    },
    windows: [],
    elements: [
      { id: "ax_1", somId: 1, role: "button", label: "Emoji", x: 300, y: 500, width: 28, height: 24 },
      { id: "ax_2", somId: 2, role: "textfield", label: "Message", x: 350, y: 550, width: 320, height: 36 },
      { id: "ax_3", somId: 3, role: "button", label: "Reply", x: 700, y: 550, width: 60, height: 30 }
    ],
    frameSeq: 1,
    cursorComposited: true,
    ...overrides
  };
}

describe("Set-of-Mark (SoM) & Focus Window Crop", () => {
  const tempFiles: string[] = [];

  afterEach(() => {
    for (const p of tempFiles.splice(0)) {
      try {
        fs.rmSync(p, { recursive: true, force: true });
      } catch {
        // Ignore cleanup errors
      }
    }
  });

  it("resolves click #N, move #N, and drag #A #B to exact logical screen centers", () => {
    const snap = makeSnapshot();

    const clickCmd = parseOpenDiveLine("click #1").command!;
    const clickRes = resolveSomCommand(clickCmd, snap);
    expect(clickRes.error).toBeUndefined();
    expect(clickRes.command).toMatchObject({ kind: "click", x: 314, y: 512, somId: 1 });

    const doubleClickCmd = parseOpenDiveLine("click double #3").command!;
    const doubleRes = resolveSomCommand(doubleClickCmd, snap);
    expect(doubleRes.command).toMatchObject({ kind: "click", count: 2, x: 730, y: 565 });

    const moveCmd = parseOpenDiveLine("move #2 2200").command!;
    const moveRes = resolveSomCommand(moveCmd, snap);
    expect(moveRes.command).toMatchObject({
      kind: "move",
      x: 510,
      y: 568,
      relativeX: false,
      relativeY: false,
      speed: 2200
    });

    const dragCmd = parseOpenDiveLine("drag #1 #3").command!;
    const dragRes = resolveSomCommand(dragCmd, snap);
    expect(dragRes.command).toMatchObject({
      kind: "drag",
      from: { x: 314, y: 512 },
      to: { x: 730, y: 565 }
    });
  });

  it("returns explicit errors when #N is missing or targets a secure field", () => {
    const snap = makeSnapshot({
      elements: [
        { id: "ax_1", somId: 1, role: "button", label: "Continue", x: 100, y: 100, width: 80, height: 30 },
        { id: "ax_2", somId: 2, role: "securetextfield", label: "Password", x: 100, y: 150, width: 180, height: 30, secure: true }
      ]
    });

    const missing = resolveSomCommand(parseOpenDiveLine("click #99").command!, snap);
    expect(missing.command).toBeUndefined();
    expect(missing.error).toContain("#99");
    expect(missing.error).toContain("not found");

    const missingDrag = resolveSomCommand(parseOpenDiveLine("drag #1 #42").command!, snap);
    expect(missingDrag.command).toBeUndefined();
    expect(missingDrag.error).toContain("#42");

    const secureRes = resolveSomCommand(parseOpenDiveLine("move #2").command!, snap);
    expect(secureRes.command).toBeUndefined();
    expect(secureRes.error).toContain("secure");
  });

  it("assigns sequential somIds up to 40 while deduplicating and filtering tiny/secure elements", () => {
    const raw: AxElement[] = [
      { id: "a", role: "button", label: "OK", x: 10, y: 10, width: 40, height: 24 },
      { id: "a_dup", role: "button", label: "OK", x: 11, y: 11, width: 40, height: 24 },
      { id: "tiny", role: "button", label: "Dot", x: 50, y: 10, width: 4, height: 4 },
      { id: "sec", role: "securetextfield", label: "PW", x: 60, y: 10, width: 120, height: 24, secure: true },
      ...Array.from({ length: 45 }, (_, i) => ({
        id: `b_${i}`,
        role: "button",
        label: `Btn ${i}`,
        x: 20 + (i % 10) * 80,
        y: 60 + Math.floor(i / 10) * 40,
        width: 60,
        height: 24
      }))
    ];

    const assigned = assignSomIds(raw, 40);
    expect(assigned).toHaveLength(40);
    expect(assigned[0]).toMatchObject({ id: "a", somId: 1 });
    expect(assigned[1]).toMatchObject({ id: "b_0", somId: 2 });
    expect(assigned[39].somId).toBe(40);
    expect(assigned.some((e) => e.id === "a_dup" || e.id === "tiny" || e.id === "sec")).toBe(false);
  });

  it("maps coordinates accurately between cropped zoomed image and full logical screen", () => {
    const crop: CropRegion = {
      x: 200,
      y: 120,
      width: 640,
      height: 480,
      imageWidth: 1280,
      imageHeight: 960
    };

    expect(cropPointToScreen({ x: 0, y: 0 }, crop)).toEqual({ x: 200, y: 120 });
    expect(cropPointToScreen({ x: 640, y: 480 }, crop)).toEqual({ x: 520, y: 360 });
    expect(cropPointToScreen({ x: 1280, y: 960 }, crop)).toEqual({ x: 840, y: 600 });

    expect(screenPointToCrop({ x: 520, y: 360 }, crop)).toEqual({ x: 640, y: 480 });
    expect(isPointInCropRegion({ x: 520, y: 360 }, crop)).toBe(true);
    expect(isPointInCropRegion({ x: 100, y: 360 }, crop)).toBe(false);

    // Without imageWidth/imageHeight, 1:1 crop-local logical coordinates map directly
    const unscaled: CropRegion = { x: 184, y: 84, width: 832, height: 632 };
    expect(cropPointToScreen({ x: 100, y: 50 }, unscaled)).toEqual({ x: 284, y: 134 });
  });

  it("keeps #N click resolution exact in full logical screen coordinates even when cropRegion is active", () => {
    const cropRegion: CropRegion = {
      x: 184,
      y: 84,
      width: 832,
      height: 632,
      imageWidth: 1280,
      imageHeight: 972
    };
    const snap = makeSnapshot({ cropRegion });

    const res = resolveSomCommand(parseOpenDiveLine("click #1").command!, snap);
    // Element #1 is at rect=(300,500,28x24) -> center (314, 512) in full logical screen coords
    expect(res.command).toMatchObject({ kind: "click", x: 314, y: 512 });
  });

  it("formats buildOpenDiveSystemPrompt with [#N] tags, SoM preference instruction, and cropRegion origin", () => {
    const snap = makeSnapshot({
      cropRegion: {
        x: 184,
        y: 84,
        width: 832,
        height: 632,
        imageWidth: 1280,
        imageHeight: 972
      }
    });

    const prompt = buildOpenDiveSystemPrompt({
      prompt: "Click emoji",
      snapshot: snap,
      settings: DEFAULT_OPENDIVE_SETTINGS,
      history: [],
      signal: new AbortController().signal
    });

    expect(prompt).toContain("[#1] [button] \"Emoji\" center=(314,512)");
    expect(prompt).toContain("click #N");
    expect(prompt).toContain("move #N");
    expect(prompt).toContain("origin=(184,84)");
    expect(prompt).toContain("logicalSize=832x632");
    expect(prompt).toContain("imageSize=1280x972");
    expect(formatSomElementsPrompt(snap.elements)).toContain("[#3]");
  });

  it("executes #N commands in DesktopSession and fails cleanly on invalid #N without clicking 0,0", async () => {
    const snap = makeSnapshot({
      cropRegion: {
        x: 184,
        y: 84,
        width: 832,
        height: 632,
        imageWidth: 1280,
        imageHeight: 972
      }
    });

    const captureCalls: CaptureSnapshotOptions[] = [];
    const clickSpy = vi.fn(async () => {});
    const moveSpy = vi.fn(async () => {});
    const dragSpy = vi.fn(async () => {});

    const mockAdapter: DesktopAdapter = {
      platform: "macos",
      async captureSnapshot(_drawCursor, options) {
        if (options) captureCalls.push(options);
        return snap;
      },
      move: moveSpy,
      click: clickSpy,
      mouseDown: async () => {},
      mouseUp: async () => {},
      drag: dragSpy,
      scroll: async () => {},
      typeText: async () => {},
      pressKey: async () => {},
      keyDown: async () => {},
      keyUp: async () => {},
      releaseAll: async () => {},
      openApp: async () => {}
    };

    const dummyProvider = (): PlannerProvider => ({
      id: "dummy",
      name: "Dummy",
      async *streamPlan() {
        yield "done\n";
      }
    });

    const session = new DesktopSession({
      adapter: mockAdapter,
      providerResolver: dummyProvider,
      settings: {
        somEnabled: true,
        focusWindowCrop: true,
        clickQuietPeriodMs: 1
      }
    });

    const okResults = await session.executeDslBatch(["move #1", "click #2", "drag #1 #3"]);
    expect(okResults.every((r) => r.ok)).toBe(true);
    expect(moveSpy).toHaveBeenCalledWith(314, 512);
    expect(clickSpy).toHaveBeenCalledWith(510, 568, "left", 1);
    expect(dragSpy).toHaveBeenCalledWith({ x: 314, y: 512 }, { x: 730, y: 565 });
    expect(captureCalls[0]).toMatchObject({ somEnabled: true, focusWindowCrop: true });

    clickSpy.mockClear();
    const errResults = await session.executeDslBatch(["click #99"]);
    expect(errResults[0].ok).toBe(false);
    expect(errResults[0].reason).toContain("#99");
    expect(clickSpy).not.toHaveBeenCalled();
  });

  it("passes somEnabled and focusWindowCrop to native bridge RPC and parses cropRegion + somId", async () => {
    const tmpDir = makeSafeTempDirSync("opendive-bridge-mock-");
    tempFiles.push(tmpDir);
    const fakeBridge = path.join(tmpDir, "fake-bridge.sh");
    const script = `#!/usr/bin/env node
const readline = require("node:readline");
process.stdout.write(JSON.stringify({ ready: true, capture: "mock", fps: 20 }) + "\\n");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const req = JSON.parse(line);
  if (req.op === "snapshot") {
    process.stdout.write(JSON.stringify({
      id: req.id,
      ok: true,
      data: {
        width: 1440,
        height: 900,
        scaleFactor: 2,
        cursorX: 500,
        cursorY: 400,
        frontmost: {
          id: "42",
          app: "Feishu",
          bundleId: "com.electron.lark",
          title: "Chat",
          pid: 42,
          privacyBlocked: false,
          hasSecureInput: false,
          x: 200,
          y: 100,
          width: 800,
          height: 600
        },
        elements: req.somEnabled ? [
          { id: "ax_1", somId: 1, role: "button", label: "Send", x: 920, y: 650, width: 50, height: 28, secure: false }
        ] : [
          { id: "ax_1", role: "button", label: "Send", x: 920, y: 650, width: 50, height: 28, secure: false }
        ],
        cropRegion: req.focusWindowCrop ? {
          x: 184,
          y: 84,
          width: 832,
          height: 632,
          imageWidth: 1280,
          imageHeight: 972
        } : undefined,
        cursorComposited: Boolean(req.cursor),
        captureSource: "mock"
      }
    }) + "\\n");
  }
});
`;
    fs.writeFileSync(fakeBridge, script, { mode: 0o755 });

    const adapter = new MacOSDesktopAdapter(fakeBridge);
    try {
      const snapOn = await adapter.captureSnapshot(true, { somEnabled: true, focusWindowCrop: true });
      expect(snapOn.elements[0].somId).toBe(1);
      expect(snapOn.cropRegion).toEqual({
        x: 184,
        y: 84,
        width: 832,
        height: 632,
        imageWidth: 1280,
        imageHeight: 972
      });
      expect(snapOn.frontmostWindow).toMatchObject({ x: 200, y: 100, width: 800, height: 600 });

      const snapOff = await adapter.captureSnapshot(false, { somEnabled: false, focusWindowCrop: false });
      expect(snapOff.elements[0].somId).toBeUndefined();
      expect(snapOff.cropRegion).toBeUndefined();
    } finally {
      adapter.dispose();
    }
  });

  it("prefers the smallest-area AxElement at overlapping coordinates so containers never shadow nested buttons or tabs", async () => {
    const outerSidebarContainer: AxElement = {
      id: "ax_sidebar",
      somId: 1,
      role: "button",
      label: "MessagingApp Sidebar",
      x: 140,
      y: 80,
      width: 180,
      height: 600,
      secure: false
    };
    const searchBtn: AxElement = {
      id: "ax_search",
      somId: 3,
      role: "button",
      label: "Search",
      x: 146,
      y: 138,
      width: 164,
      height: 32,
      secure: false
    };
    const calendarTab: AxElement = {
      id: "ax_calendar",
      somId: 10,
      role: "radiobutton",
      label: "Calendar",
      x: 146,
      y: 254,
      width: 164,
      height: 32,
      secure: false
    };

    const hit = findSmallestAxElementAtPoint([outerSidebarContainer, calendarTab, searchBtn], 228, 154);
    expect(hit?.id).toBe("ax_search");
    expect(hit?.label).toBe("Search");

    const axPressCalls: Array<Record<string, unknown>> = [];
    const snap = makeSnapshot({
      frontmostWindow: {
        id: "w1",
        app: "MessagingApp",
        bundleId: "com.example.messaging",
        title: "MessagingApp - Alice",
        x: 138,
        y: 48,
        width: 1209,
        height: 827,
        focused: true
      },
      elements: [outerSidebarContainer, searchBtn, calendarTab]
    });

    const adapter: DesktopAdapter = {
      platform: "macos",
      async captureSnapshot() {
        return snap;
      },
      async move() {},
      async click() {},
      async axPress(target) {
        axPressCalls.push(target as Record<string, unknown>);
        return { ok: true, fallbackNeeded: false, method: "ax-press", role: target.role, title: target.title };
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

    const executor = new HybridExecutor();
    const res = await executor.dispatchClick(
      adapter,
      { kind: "click", raw: "click 228,154", button: "left", count: 1, x: 228, y: 154 },
      snap
    );
    expect(res.usedAxDirect).toBe(true);
    expect(axPressCalls).toHaveLength(1);
    expect(axPressCalls[0]).toMatchObject({
      x: 228,
      y: 154,
      role: "button",
      title: "Search",
      index: 3
    });
  });
});
