import { describe, expect, it, vi } from "vitest";
import type { DesktopAdapter } from "../src/adapters/types.js";
import { BACKGROUND_CONTROL_ERROR_CODES } from "../src/core/background-errors.js";
import { PRIVATE_WINDOW_TITLE_SUBSTRINGS } from "../src/core/app-guardrails.js";
import { DisplayFrameFence } from "../src/core/frame-fence.js";
import { HybridExecutor } from "../src/core/hybrid-executor.js";
import {
  checkPrivacyShield,
  evaluateCommandSafety,
  PRIVATE_WINDOW_TITLE_PATTERNS,
  PROTECTED_BUNDLE_IDS
} from "../src/core/safety.js";
import { DesktopSession } from "../src/core/session.js";
import { DEFAULT_OPENDIVE_SETTINGS, type DesktopSnapshot, type WindowInfo } from "../src/core/types.js";
import { DemoOpenDiveProvider } from "../src/providers/demo.js";
import { handleBrowserBridgeRequest } from "../src/server/macros-routes.js";
import type http from "node:http";

function makeWindow(overrides: Partial<WindowInfo> = {}): WindowInfo {
  return {
    id: "1001",
    cgWindowId: 1001,
    pid: 500,
    app: "Notes",
    bundleId: "com.apple.Notes",
    title: "Work Notes",
    x: 40,
    y: 40,
    width: 800,
    height: 600,
    focused: false,
    isOnScreen: true,
    minimized: false,
    ...overrides
  };
}

function makeSnapshot(win: WindowInfo, overrides: Partial<DesktopSnapshot> = {}): DesktopSnapshot {
  return {
    timestamp: Date.now(),
    dimensions: { width: 1440, height: 900, scaleFactor: 2 },
    cursor: { x: 100, y: 100 },
    frontmostWindow: win,
    targetWindow: win,
    captureScope: "window",
    windows: [win],
    elements: [
      {
        id: "ax_1",
        somId: 1,
        role: "button",
        label: "Save",
        x: 100,
        y: 100,
        width: 80,
        height: 30,
        windowId: win.id
      },
      {
        id: "ax_2",
        somId: 2,
        role: "textfield",
        label: "Note Body",
        x: 100,
        y: 160,
        width: 300,
        height: 40,
        windowId: win.id
      }
    ],
    frameHash: `hash_${win.id}`,
    frameSeq: 1,
    cursorComposited: false,
    ...overrides
  };
}

function createMockAdapter(
  fgWin: WindowInfo,
  bgWins: Map<string, DesktopSnapshot>,
  overrides: Partial<DesktopAdapter> = {}
): DesktopAdapter & {
  calls: {
    getFrontmostWindow: number;
    move: number;
    click: number;
    typeText: number;
    pressKey: number;
    scroll: Array<{ dy: number; dx: number; options?: unknown }>;
    axPress: Array<unknown>;
    axSetValue: Array<{ text: string; options?: unknown }>;
    postKeyToPid: Array<unknown>;
    postTextToPid: Array<unknown>;
    setBlockedApps: Array<unknown>;
    captureSnapshot: Array<{ drawCursor: boolean; options?: unknown }>;
  };
} {
  const calls = {
    getFrontmostWindow: 0,
    move: 0,
    click: 0,
    typeText: 0,
    pressKey: 0,
    scroll: [] as Array<{ dy: number; dx: number; options?: unknown }>,
    axPress: [] as Array<unknown>,
    axSetValue: [] as Array<{ text: string; options?: unknown }>,
    postKeyToPid: [] as Array<unknown>,
    postTextToPid: [] as Array<unknown>,
    setBlockedApps: [] as Array<unknown>,
    captureSnapshot: [] as Array<{ drawCursor: boolean; options?: unknown }>
  };

  const fgSnap = makeSnapshot(fgWin, {
    captureScope: "screen",
    cursor: { x: 777, y: 555 },
    frameHash: "fg_hash"
  });

  const adapter: DesktopAdapter = {
    platform: "macos",
    async getFrontmostWindow() {
      calls.getFrontmostWindow += 1;
      return fgWin;
    },
    async listWindows() {
      return [fgWin, ...Array.from(bgWins.values()).map((s) => s.targetWindow!).filter(Boolean)];
    },
    async captureSnapshot(drawCursor, options) {
      calls.captureSnapshot.push({ drawCursor, options });
      if (options?.windowId && bgWins.has(options.windowId)) {
        return structuredClone(bgWins.get(options.windowId)!);
      }
      return structuredClone(fgSnap);
    },
    async move() {
      calls.move += 1;
    },
    async click() {
      calls.click += 1;
    },
    async mouseDown() {},
    async mouseUp() {},
    async drag() {},
    async scroll(dy, dx, options) {
      calls.scroll.push({ dy, dx, options });
    },
    async typeText() {
      calls.typeText += 1;
    },
    async pressKey() {
      calls.pressKey += 1;
    },
    async postKeyToPid(opts) {
      calls.postKeyToPid.push(opts);
      return { ok: true, method: "post_to_pid" };
    },
    async postTextToPid(opts) {
      calls.postTextToPid.push(opts);
      return { ok: true, method: "post_to_pid" };
    },
    async keyDown() {},
    async keyUp() {},
    async releaseAll() {},
    async openApp() {},
    async openUrl() {},
    async axPress(target) {
      calls.axPress.push(target);
      return { ok: true, method: "ax-press" };
    },
    async axSetValue(text, options) {
      calls.axSetValue.push({ text, options });
      return { ok: true, method: "ax-set-value" };
    },
    setBlockedApps(guardrails) {
      calls.setBlockedApps.push(guardrails);
    },
    ...overrides
  };

  return Object.assign(adapter, { calls });
}

describe("v1.2 Background Control: Guardrails, Safety & FrameFence", () => {
  it("blocks all 6 system auth / lockscreen bundle IDs and expanded multilingual private titles", () => {
    const newProtected = [
      "com.apple.securityagent",
      "com.apple.localauthentication.uiagent",
      "com.apple.coreservicesuiagent",
      "com.apple.usernotificationcenter",
      "com.apple.loginwindow",
      "com.apple.screensaver.engine"
    ];
    for (const bid of newProtected) {
      expect(PROTECTED_BUNDLE_IDS.has(bid)).toBe(true);
      const res = checkPrivacyShield(makeWindow({ bundleId: bid, app: "System" }), true);
      expect(res.blocked).toBe(true);
    }

    const privateTitles = [
      "百度一下 - 隐私浏览",
      "Safari 私密浏览",
      "Google Chrome - 访客模式",
      "Guest - Google Chrome",
      "Docs - Private",
      "Notes (Private"
    ];
    for (const title of privateTitles) {
      expect(PRIVATE_WINDOW_TITLE_PATTERNS.some((re) => re.test(title))).toBe(true);
      expect(checkPrivacyShield(makeWindow({ title }), true).blocked).toBe(true);
    }
  });

  it("evaluates safety against effectiveTargetWindow (not foreground) and filters elements by windowId", () => {
    const fgWin = makeWindow({ id: "100", app: "Safari", bundleId: "com.apple.Safari", title: "Docs" });
    const bgLark = makeWindow({
      id: "200",
      pid: 600,
      app: "Lark",
      bundleId: "com.bytedance.feishu",
      title: "飞书 - Alice"
    });
    const bgSnap = makeSnapshot(bgLark, {
      frontmostWindow: fgWin,
      targetWindow: bgLark,
      elements: [
        { id: "fg_pw", somId: 1, role: "secure_textfield", label: "Password", x: 10, y: 10, width: 100, height: 30, secure: true, windowId: "100" },
        { id: "bg_ok", somId: 2, role: "button", label: "Hello", x: 10, y: 10, width: 100, height: 30, windowId: "200" }
      ]
    });

    // Clicking (20,20) in background Lark should NOT falsely match foreground password field at (10,10)
    const clickVerdict = evaluateCommandSafety(
      { kind: "click", raw: "click left 20,20", button: "left", count: 1, x: 20, y: 20 },
      "drive",
      DEFAULT_OPENDIVE_SETTINGS,
      bgSnap,
      { targetWindow: bgLark, background: true }
    );
    expect(clickVerdict.decision).toBe("allow");

    // Pressing Enter in background Lark MUST require confirmation because effectiveTargetWindow is messaging app
    const enterVerdict = evaluateCommandSafety(
      { kind: "press", raw: "press enter", chord: "enter" },
      "drive",
      DEFAULT_OPENDIVE_SETTINGS,
      bgSnap,
      { targetWindow: bgLark, background: true }
    );
    expect(enterVerdict.decision).toBe("confirm");

    // Multiline text containing \n in background Lark MUST trigger confirm
    const nlVerdict = evaluateCommandSafety(
      { kind: "text", raw: "text hi\n", content: "hi\n" },
      "drive",
      DEFAULT_OPENDIVE_SETTINGS,
      bgSnap,
      { targetWindow: bgLark, background: true }
    );
    expect(nlVerdict.decision).toBe("confirm");

    // Guardrail block on background targetWindow blocks even if foreground is harmless Safari
    const blockedVerdict = evaluateCommandSafety(
      { kind: "click", raw: "click left 20,20", button: "left", count: 1, x: 20, y: 20 },
      "drive",
      DEFAULT_OPENDIVE_SETTINGS,
      bgSnap,
      {
        targetWindow: bgLark,
        background: true,
        guardrails: { alwaysConfirmApps: [], blockedApps: ["Lark"] }
      }
    );
    expect(blockedVerdict.decision).toBe("block");
    expect(blockedVerdict.code).toBe("PRIVACY_BLOCKED");
  });

  it("enforces windowId match in DisplayFrameFence for same-app dual windows", () => {
    const fence = new DisplayFrameFence();
    const token = fence.recordFrame({
      appName: "Notes",
      bundleId: "com.apple.Notes",
      windowTitle: "Draft",
      windowId: "1001",
      frameHash: "h1"
    });

    const sameWin = fence.validateBeforeAction(token.epoch, {
      appName: "Notes",
      bundleId: "com.apple.Notes",
      windowTitle: "Draft",
      windowId: "1001",
      frameHash: "h1"
    });
    expect(sameWin.ok).toBe(true);

    const otherWin = fence.validateBeforeAction(token.epoch, {
      appName: "Notes",
      bundleId: "com.apple.Notes",
      windowTitle: "Draft",
      windowId: "1002",
      frameHash: "h1"
    });
    expect(otherWin.ok).toBe(false);
    expect(otherWin.code).toBe("stale_context");
    expect(otherWin.changeKind).toBe("window_changed");
  });
});

describe("v1.2 Background Control: HybridExecutor & DesktopSession Isolation", () => {
  it("never falls back to focusByClick or global CGEvent in strict background mode", async () => {
    const executor = new HybridExecutor();
    const bgWin = makeWindow({ id: "2001", pid: 700, app: "Notes", title: "Background Note" });
    const bgSnap = makeSnapshot(bgWin);
    const adapter = createMockAdapter(makeWindow({ id: "1000" }), new Map([["2001", bgSnap]]), {
      async axPress() {
        return { ok: false, fallbackNeeded: true, reason: "unsupported" };
      },
      async axSetValue() {
        return { ok: false, fallbackNeeded: true, reason: "unsupported" };
      }
    });

    const clickRes = await executor.dispatchClick(
      adapter,
      { kind: "click", raw: "click left 120,115", button: "left", count: 1, x: 120, y: 115 },
      bgSnap,
      bgSnap.elements[0],
      { windowId: "2001", pid: 700, background: true, targetWindow: bgWin }
    );
    expect(clickRes.ok).toBe(false);
    expect(clickRes.method).toBe("requires_foreground");
    expect(clickRes.requiresForeground).toBe(true);
    expect(clickRes.code).toBe(BACKGROUND_CONTROL_ERROR_CODES.REQUIRES_FOREGROUND);
    expect(adapter.calls.click).toBe(0);

    // Safe plain text routes to postTextToPid when axSetValue fails
    const safeTypeRes = await executor.dispatchText(
      adapter,
      { kind: "text", raw: "text hello", content: "hello", x: 120, y: 170 },
      bgSnap,
      10,
      bgSnap.elements[1],
      { windowId: "2001", pid: 700, background: true, focusByClick: true, targetWindow: bgWin }
    );
    expect(safeTypeRes.ok).toBe(true);
    expect(safeTypeRes.method).toBe("post_to_pid");
    expect(adapter.calls.click).toBe(0);
    expect(adapter.calls.typeText).toBe(0);
    expect(adapter.calls.postTextToPid).toHaveLength(1);

    // Text containing newline MUST NOT route to postTextToPid — fails closed with REQUIRES_FOREGROUND
    const multilineRes = await executor.dispatchText(
      adapter,
      { kind: "text", raw: "text hello\n", content: "hello\n", x: 120, y: 170 },
      bgSnap,
      10,
      bgSnap.elements[1],
      { windowId: "2001", pid: 700, background: true, focusByClick: true, targetWindow: bgWin }
    );
    expect(multilineRes.ok).toBe(false);
    expect(multilineRes.code).toBe(BACKGROUND_CONTROL_ERROR_CODES.REQUIRES_FOREGROUND);
    expect(multilineRes.requiresForeground).toBe(true);
    expect(adapter.calls.postTextToPid).toHaveLength(1);
    expect(adapter.calls.typeText).toBe(0);
    expect(adapter.calls.click).toBe(0);
  });

  it("isolates background observe snapshots/cursor/frameFence and blocks cross-window elementId misuse", async () => {
    const fgWin = makeWindow({ id: "1001", pid: 500, app: "Safari", bundleId: "com.apple.Safari", title: "Foreground" });
    const bgA = makeWindow({ id: "2001", pid: 601, app: "Notes", bundleId: "com.apple.Notes", title: "Note A" });
    const bgB = makeWindow({ id: "2002", pid: 602, app: "Notes", bundleId: "com.apple.Notes", title: "Note B" });
    const bgWins = new Map<string, DesktopSnapshot>([
      ["2001", makeSnapshot(bgA, { cursor: { x: 12, y: 34 } })],
      ["2002", makeSnapshot(bgB, { cursor: { x: 56, y: 78 } })]
    ]);

    const adapter = createMockAdapter(fgWin, bgWins);
    const session = new DesktopSession({
      adapter,
      providerResolver: () => new DemoOpenDiveProvider(),
      headlessConfirmation: "fail_closed"
    });

    await session.syncAdapterBlockedApps();
    expect(adapter.calls.setBlockedApps).toHaveLength(1);
    const synced = adapter.calls.setBlockedApps[0] as { blockedTitlePatterns?: string[] };
    expect(synced.blockedTitlePatterns).toEqual([...PRIVATE_WINDOW_TITLE_SUBSTRINGS]);

    // Foreground observe populates lastSnapshot + lastCursor + frameFence
    const fgSnap = await session.observe();
    expect(fgSnap.frontmostWindow?.id).toBe("1001");
    const epochBefore = session.getFrameFence().currentEpoch;
    const fgProbeCallsBefore = adapter.calls.getFrontmostWindow;

    // Background observe MUST skip preFrontmost probe and MUST NOT pollute lastSnapshot/lastCursor/frameFence
    const obsA = await session.observe({ windowId: "2001", pid: 601, background: true });
    expect(obsA.targetWindow?.id).toBe("2001");
    expect(adapter.calls.getFrontmostWindow).toBe(fgProbeCallsBefore);
    expect(session.getLastSnapshot()?.frontmostWindow?.id).toBe("1001");
    expect(session.getOverlayState().cursor).toEqual({ x: 777, y: 555 });
    expect(session.getFrameFence().currentEpoch).toBe(epochBefore);

    // Cross-window elementId misuse: ax_1 was observed in 2001, NOT 2002
    const crossRes = await session.executeAtomicAction({
      kind: "click",
      elementId: "ax_1",
      windowId: "2002",
      pid: 602,
      background: true
    });
    expect(crossRes.ok).toBe(false);
    expect(crossRes.code).toBe(BACKGROUND_CONTROL_ERROR_CODES.STALE_OR_MISMATCHED_ELEMENT);
    expect(adapter.calls.axPress).toHaveLength(0);

    // Matching windowId succeeds via axPress without moving foreground cursor
    const okClick = await session.executeAtomicAction({
      kind: "click",
      elementId: "ax_1",
      windowId: "2001",
      pid: 601,
      background: true
    });
    expect(okClick.ok).toBe(true);
    expect(okClick.method).toBe("ax-press");
    expect(session.getOverlayState().cursor).toEqual({ x: 777, y: 555 });
    expect(adapter.calls.move).toBe(0);

    // Background scroll MUST NOT call adapter.move() or overwrite lastCursor
    const scrollRes = await session.executeAtomicAction({
      kind: "scroll",
      deltaY: -120,
      x: 222,
      y: 333,
      windowId: "2001",
      pid: 601,
      background: true
    });
    expect(scrollRes.ok).toBe(true);
    expect(adapter.calls.move).toBe(0);
    expect(session.getOverlayState().cursor).toEqual({ x: 777, y: 555 });
    expect(adapter.calls.scroll[0]?.options).toMatchObject({
      windowId: "2001",
      pid: 601,
      background: true,
      allowGlobalFallback: false
    });

    // Background open_app / open_url immediately return REQUIRES_FOREGROUND
    const openAppRes = await session.executeAtomicAction({
      kind: "open_app",
      app: "Notes",
      windowId: "2001",
      background: true
    });
    expect(openAppRes.ok).toBe(false);
    expect(openAppRes.code).toBe(BACKGROUND_CONTROL_ERROR_CODES.REQUIRES_FOREGROUND);
    expect(openAppRes.requiresForeground).toBe(true);

    const openUrlRes = await session.executeAtomicAction({
      kind: "open_url",
      url: "https://example.com",
      windowId: "2001",
      background: true
    });
    expect(openUrlRes.ok).toBe(false);
    expect(openUrlRes.code).toBe(BACKGROUND_CONTROL_ERROR_CODES.REQUIRES_FOREGROUND);
    expect(openUrlRes.requiresForeground).toBe(true);
  });

  it("enforces full safety gate on background press_key / post-text-to-pid and filters listWindows", async () => {
    const fgWin = makeWindow({ id: "1001", pid: 500, app: "Safari", bundleId: "com.apple.Safari", title: "Docs" });
    const larkBg = makeWindow({
      id: "3001",
      pid: 800,
      app: "Lark",
      bundleId: "com.bytedance.feishu",
      title: "飞书 - Bob"
    });
    const secretWin = makeWindow({
      id: "3002",
      pid: 801,
      app: "SecurityAgent",
      bundleId: "com.apple.securityagent",
      title: "Enter Password",
      x: 500,
      y: 300,
      width: 400,
      height: 200
    });
    const termWin = makeWindow({
      id: "3003",
      pid: 802,
      app: "Terminal",
      bundleId: "com.apple.Terminal",
      title: "bash"
    });

    const bgWins = new Map<string, DesktopSnapshot>([
      ["3001", makeSnapshot(larkBg)],
      ["3002", makeSnapshot(secretWin)],
      ["3003", makeSnapshot(termWin)]
    ]);
    const adapter = createMockAdapter(fgWin, bgWins);
    const session = new DesktopSession({
      adapter,
      providerResolver: () => new DemoOpenDiveProvider(),
      headlessConfirmation: "fail_closed",
      mcpSecurityProfile: { enabled: true, allowTerminal: false }
    });

    // listWindows hides blocked windows by default and masks title/bounds when includePrivacyBlocked=true
    const filtered = await session.listWindows();
    expect(filtered.map((w) => w.id)).toEqual(["1001", "3001"]);

    const masked = await session.listWindows({ includePrivacyBlocked: true });
    const secEntry = masked.find((w) => w.id === "3002");
    expect(secEntry?.privacyBlocked).toBe(true);
    expect(secEntry?.title).toBe("");
    expect(secEntry?.width).toBe(0);
    expect(secEntry?.height).toBe(0);
    expect(masked.find((w) => w.id === "3003")?.privacyBlocked).toBe(true);

    // Background cmd+space blocked by MCP security profile
    const spotlightRes = await session.executeAtomicAction({
      kind: "press_key",
      key: "space",
      modifiers: ["cmd"],
      windowId: "3001",
      pid: 800,
      background: true
    });
    expect(spotlightRes.ok).toBe(false);
    expect(spotlightRes.code).toBe("PRIVACY_BLOCKED");
    expect(adapter.calls.postKeyToPid).toHaveLength(0);

    // Background enter inside Lark requires confirmation (fail_closed in headless MCP)
    const sendRes = await session.executeAtomicAction({
      kind: "press_key",
      key: "enter",
      windowId: "3001",
      pid: 800,
      background: true
    });
    expect(sendRes.ok).toBe(false);
    expect(sendRes.code).toBe("CONFIRMATION_REQUIRED");
    expect(adapter.calls.postKeyToPid).toHaveLength(0);

    // Background multiline text inside Lark triggers Enter safety check
    const nlRes = await session.executeAtomicAction({
      kind: "type",
      text: "Hello\n",
      windowId: "3001",
      pid: 800,
      background: true
    });
    expect(nlRes.ok).toBe(false);
    expect(nlRes.code).toBe("CONFIRMATION_REQUIRED");
    expect(adapter.calls.axSetValue).toHaveLength(0);
    expect(adapter.calls.postTextToPid).toHaveLength(0);

    // Benign background press_key succeeds via postKeyToPid
    const okKey = await session.executeAtomicAction({
      kind: "press_key",
      key: "a",
      modifiers: ["cmd"],
      windowId: "3001",
      pid: 800,
      background: true
    });
    expect(okKey.ok).toBe(true);
    expect(okKey.method).toBe("post_to_pid");
    expect(adapter.calls.postKeyToPid).toHaveLength(1);
    expect(adapter.calls.pressKey).toBe(0);
  });

  it("evicts oldest windowSnapshots when exceeding LRU cap of 16", async () => {
    const fgWin = makeWindow({ id: "9999", app: "Safari", bundleId: "com.apple.Safari" });
    const bgWins = new Map<string, DesktopSnapshot>();
    for (let i = 1; i <= 17; i++) {
      const w = makeWindow({ id: String(100 + i), pid: 1000 + i, title: `Win ${i}` });
      bgWins.set(w.id, makeSnapshot(w));
    }
    const adapter = createMockAdapter(fgWin, bgWins);
    const session = new DesktopSession({
      adapter,
      providerResolver: () => new DemoOpenDiveProvider(),
      headlessConfirmation: "fail_closed"
    });

    for (let i = 1; i <= 17; i++) {
      await session.observe({ windowId: String(100 + i), pid: 1000 + i, background: true });
    }

    // Oldest slot ("101") should have been evicted from windowSnapshots
    const staleEvicted = await session.executeAtomicAction({
      kind: "click",
      elementId: "ax_1",
      windowId: "101",
      pid: 1001,
      background: true
    });
    expect(staleEvicted.ok).toBe(false);
    expect(staleEvicted.code).toBe(BACKGROUND_CONTROL_ERROR_CODES.STALE_OR_MISMATCHED_ELEMENT);

    // Most recent slot ("117") is still cached
    const stillFresh = await session.executeAtomicAction({
      kind: "click",
      elementId: "ax_1",
      windowId: "117",
      pid: 1017,
      background: true
    });
    expect(stillFresh.ok).toBe(true);
  });

  it("enforces secondary privacy guardrail on HTTP /api/browser/tabs/switch before switching", async () => {
    const actionsCalled: string[] = [];
    const mockTabs = [
      { browser: "Google Chrome", windowIndex: 1, tabIndex: 1, title: "Docs", url: "https://example.com/docs", active: true },
      { browser: "Google Chrome", windowIndex: 1, tabIndex: 2, title: "Payroll (Incognito)", url: "https://bank.example/payroll", active: false }
    ];
    const bridgeOptions = {
      execFile: async (cmd: string, args: string[]) => {
        const action = args[5];
        if (action === "list") {
          actionsCalled.push("list");
          return { stdout: JSON.stringify({ ok: true, browser: "Google Chrome", tabs: mockTabs }), stderr: "" };
        }
        actionsCalled.push(`${action}:${cmd}`);
        return { stdout: JSON.stringify({ ok: true, browser: "Google Chrome", tab: mockTabs[0] }), stderr: "" };
      }
    };
    const fakeSession = {
      getSettings: () => ({ ...DEFAULT_OPENDIVE_SETTINGS, privacyShield: true }),
      getAppGuardrails: () => ({ blockedApps: [], alwaysConfirmApps: [] }),
      getEffectiveAppGuardrails: () => ({ blockedApps: ["bank.example"], alwaysConfirmApps: [] }),
      getLastSnapshot: () => null
    };

    const callSwitch = async (
      body: Record<string, unknown>
    ): Promise<{ handled: boolean; status: number; payload: Record<string, unknown> | null }> => {
      let status = 200;
      let payload: Record<string, unknown> | null = null;
      const req = { method: "POST", url: "/api/browser/tabs/switch", headers: {} } as http.IncomingMessage;
      const res = {} as http.ServerResponse;
      const handled = await handleBrowserBridgeRequest(
        req,
        res,
        "/api/browser/tabs/switch",
        async () => body,
        (_r, code, data) => {
          status = code;
          payload = data as Record<string, unknown>;
        },
        bridgeOptions as Parameters<typeof handleBrowserBridgeRequest>[5],
        fakeSession
      );
      return { handled, status, payload };
    };

    // 1. Numeric index resolving to incognito/blocked tab -> 403 PRIVACY_BLOCKED, switch JXA NOT called
    const blockedIdx = await callSwitch({ browser: "Google Chrome", index: 2 });
    expect(blockedIdx.handled).toBe(true);
    expect(blockedIdx.status).toBe(403);
    expect(blockedIdx.payload?.blocked).toBe(true);
    expect(blockedIdx.payload?.code).toBe("PRIVACY_BLOCKED");
    expect(actionsCalled.some((a) => a.startsWith("switch:"))).toBe(false);

    // 2. Fuzzy title resolving to blocked tab -> 403 PRIVACY_BLOCKED
    const blockedTitle = await callSwitch({ browser: "Google Chrome", title: "Payroll" });
    expect(blockedTitle.status).toBe(403);
    expect(blockedTitle.payload?.code).toBe("PRIVACY_BLOCKED");
    expect(actionsCalled.some((a) => a.startsWith("switch:"))).toBe(false);

    // 3. Safe tab -> allowed and calls switch
    const safeRes = await callSwitch({ browser: "Google Chrome", index: 1 });
    expect(safeRes.status).toBe(200);
    expect(safeRes.payload?.ok).toBe(true);
    expect(actionsCalled.filter((a) => a.startsWith("switch:")).length).toBe(1);
  });
});
