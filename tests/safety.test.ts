import { describe, expect, it, vi } from "vitest";
import type { DesktopAdapter } from "../src/adapters/types.js";
import { parseOpenDiveLine } from "../src/core/dsl.js";
import { checkPrivacyShield, evaluateCommandSafety, PhysicalInputGuard } from "../src/core/safety.js";
import { DesktopSession } from "../src/core/session.js";
import { resolveSomCommand } from "../src/core/som.js";
import { DEFAULT_OPENDIVE_SETTINGS, type DesktopSnapshot } from "../src/core/types.js";

const baseSnapshot: DesktopSnapshot = {
  timestamp: Date.now(),
  dimensions: { width: 1280, height: 760, scaleFactor: 2 },
  cursor: { x: 500, y: 300 },
  frontmostWindow: {
    id: "w1",
    app: "Safari",
    bundleId: "com.apple.Safari",
    title: "SkyShop",
    x: 0,
    y: 0,
    width: 1280,
    height: 760,
    focused: true
  },
  windows: [],
  elements: [
    { id: "buy", role: "button", label: "Buy Now $189", x: 1000, y: 350, width: 160, height: 40 },
    { id: "pw", role: "secure_textfield", label: "Password", x: 100, y: 100, width: 200, height: 30, secure: true }
  ],
  frameSeq: 1,
  cursorComposited: true
};

describe("Safety Gate, Privacy Shield & Physical Input Guard", () => {
  it("blocks protected password managers and incognito windows", () => {
    expect(
      checkPrivacyShield(
        {
          id: "v",
          app: "Bitwarden",
          bundleId: "com.bitwarden.desktop",
          title: "Vault",
          x: 0,
          y: 0,
          width: 400,
          height: 400,
          focused: true
        },
        true
      ).blocked
    ).toBe(true);

    expect(
      checkPrivacyShield(
        {
          id: "inc",
          app: "Chrome",
          title: "Bank Login (Inkognito)",
          x: 0,
          y: 0,
          width: 800,
          height: 600,
          focused: true
        },
        true
      ).blocked
    ).toBe(true);
  });

  it("strictly refuses input-posting commands in Guide mode while allowing Inkwash annotations", () => {
    const clickCmd = parseOpenDiveLine("click left 200,200").command!;
    const verdictClick = evaluateCommandSafety(clickCmd, "guide", DEFAULT_OPENDIVE_SETTINGS, baseSnapshot);
    expect(verdictClick.decision).toBe("block");

    const penCmd = parseOpenDiveLine("pen1 @10 #38bdf8 4 100,100 200,200").command!;
    const verdictPen = evaluateCommandSafety(penCmd, "guide", DEFAULT_OPENDIVE_SETTINGS, baseSnapshot);
    expect(verdictPen.decision).toBe("allow");
  });

  it("triggers Auto-Review confirmation on sensitive Buy button clicks and blocks secure fields", () => {
    const buyClick = parseOpenDiveLine("click left 1050,365").command!;
    const buyVerdict = evaluateCommandSafety(buyClick, "drive", DEFAULT_OPENDIVE_SETTINGS, baseSnapshot);
    expect(buyVerdict.decision).toBe("confirm");

    const pwClick = parseOpenDiveLine("click left 150,115").command!;
    const pwVerdict = evaluateCommandSafety(pwClick, "drive", DEFAULT_OPENDIVE_SETTINGS, baseSnapshot);
    expect(pwVerdict.decision).toBe("block");
  });

  it("detects single-Esc clear, double-Esc emergency stop, and physical mouse override", () => {
    const guard = new PhysicalInputGuard(1000, 18);
    expect(guard.handleEscape(1000)).toBe("clear_annotations");
    expect(guard.handleEscape(1400)).toBe("emergency_stop");
    expect(guard.handleEscape(3000)).toBe("clear_annotations");

    guard.recordSyntheticMove(500, 300, 5000);
    expect(guard.checkPhysicalMouseOverride(504, 302, true, 5020)).toBe(false);
    expect(guard.checkPhysicalMouseOverride(620, 380, true, 5020)).toBe(true);
    expect(guard.checkPhysicalMouseOverride(620, 380, false, 5020)).toBe(false);
  });

  it("requires confirmation for Chinese/English send, delete, and recall actions in messaging apps (Lark/WeChat)", () => {
    const larkSnapshot: DesktopSnapshot = {
      timestamp: Date.now(),
      dimensions: { width: 1440, height: 900, scaleFactor: 2 },
      cursor: { x: 880, y: 780 },
      frontmostWindow: {
        id: "w_lark",
        app: "Lark",
        bundleId: "com.bytedance.feishu",
        title: "飞书 - Alice",
        x: 0,
        y: 0,
        width: 1440,
        height: 900,
        focused: true
      },
      windows: [],
      elements: [
        { id: "msg_box", somId: 5, role: "textfield", label: "输入消息", x: 420, y: 760, width: 620, height: 80 },
        { id: "send_btn", somId: 7, role: "button", label: "发送", x: 1060, y: 780, width: 70, height: 34 },
        { id: "del_btn", somId: 9, role: "menuitem", label: "删除消息", x: 860, y: 520, width: 110, height: 28 },
        { id: "recall_btn", somId: 10, role: "menuitem", label: "撤回", x: 860, y: 488, width: 110, height: 28 },
        { id: "ok_btn", somId: 11, role: "button", label: "确定", x: 740, y: 470, width: 80, height: 32 }
      ],
      frameSeq: 1,
      cursorComposited: false
    };

    // 1. Clicking Chinese "发送" / "删除消息" / "撤回" via #N or coords triggers confirm at (x, y)
    const sendSom = resolveSomCommand(parseOpenDiveLine("click #7").command!, larkSnapshot);
    const sendClickVerdict = evaluateCommandSafety(
      sendSom.command!,
      "drive",
      DEFAULT_OPENDIVE_SETTINGS,
      larkSnapshot,
      { resolvedElement: sendSom.resolvedElements?.[0] }
    );
    expect(sendClickVerdict.decision).toBe("confirm");
    expect(sendClickVerdict.target).toEqual({ x: 1095, y: 797 });

    const delVerdict = evaluateCommandSafety(
      parseOpenDiveLine("click 880,530").command!,
      "drive",
      DEFAULT_OPENDIVE_SETTINGS,
      larkSnapshot
    );
    expect(delVerdict.decision).toBe("confirm");
    expect(delVerdict.target).toEqual({ x: 880, y: 530 });

    const recallVerdict = evaluateCommandSafety(
      parseOpenDiveLine("click 880,498").command!,
      "drive",
      DEFAULT_OPENDIVE_SETTINGS,
      larkSnapshot
    );
    expect(recallVerdict.decision).toBe("confirm");

    // 2. Pressing enter / cmd+enter / return in messaging app triggers confirm with valid coordinates
    for (const chord of ["press enter", "press return", "press cmd+enter"]) {
      const enterVerdict = evaluateCommandSafety(
        parseOpenDiveLine(chord).command!,
        "drive",
        DEFAULT_OPENDIVE_SETTINGS,
        larkSnapshot
      );
      expect(enterVerdict.decision).toBe("confirm");
      expect(enterVerdict.target?.x).toBeGreaterThan(0);
      expect(enterVerdict.target?.y).toBeGreaterThan(0);
    }

    // 3. Pressing cmd+backspace / cmd+shift+delete triggers confirm even in non-messaging apps
    const cmdDelVerdict = evaluateCommandSafety(
      parseOpenDiveLine("press cmd+backspace").command!,
      "drive",
      DEFAULT_OPENDIVE_SETTINGS,
      baseSnapshot
    );
    expect(cmdDelVerdict.decision).toBe("confirm");
    expect(cmdDelVerdict.target).toEqual({ x: 500, y: 300 });

    // 4. type #5 "..." with submit: true triggers confirm in messaging app
    const baseTypeCmd = parseOpenDiveLine('type #5 "hello"').command!;
    const submitTypeVerdict = evaluateCommandSafety(
      baseTypeCmd.kind === "text" ? { ...baseTypeCmd, submit: true } : baseTypeCmd,
      "drive",
      DEFAULT_OPENDIVE_SETTINGS,
      larkSnapshot
    );
    expect(submitTypeVerdict.decision).toBe("confirm");

    // 5. Modal "确定" and context-menu clicks under delete/send task intent trigger confirm
    const modalOkVerdict = evaluateCommandSafety(
      parseOpenDiveLine("click 760,485").command!,
      "drive",
      DEFAULT_OPENDIVE_SETTINGS,
      larkSnapshot,
      { taskInstruction: "删除刚才的消息" }
    );
    expect(modalOkVerdict.decision).toBe("confirm");
  });

  it("blocks axPress and press fast-paths until user explicitly approves confirm (never auto-approves on timeout)", async () => {
    const larkSnapshot: DesktopSnapshot = {
      timestamp: Date.now(),
      dimensions: { width: 1440, height: 900, scaleFactor: 2 },
      cursor: { x: 880, y: 780 },
      frontmostWindow: {
        id: "w_wechat",
        app: "WeChat",
        bundleId: "com.tencent.xinWeChat",
        title: "微信",
        x: 0,
        y: 0,
        width: 1440,
        height: 900,
        focused: true
      },
      windows: [],
      elements: [
        { id: "send_btn", somId: 3, role: "button", label: "发送", x: 960, y: 800, width: 68, height: 32 }
      ],
      frameSeq: 1,
      cursorComposited: false
    };

    const axPress = vi.fn(async () => ({ ok: true, method: "ax-press" }));
    const click = vi.fn(async () => {});
    const pressKey = vi.fn(async () => {});

    const adapter: DesktopAdapter = {
      platform: "macos",
      captureSnapshot: vi.fn(async () => larkSnapshot),
      move: vi.fn(async () => {}),
      click,
      mouseDown: vi.fn(async () => {}),
      mouseUp: vi.fn(async () => {}),
      drag: vi.fn(async () => {}),
      scroll: vi.fn(async () => {}),
      typeText: vi.fn(async () => {}),
      pressKey,
      keyDown: vi.fn(async () => {}),
      keyUp: vi.fn(async () => {}),
      releaseAll: vi.fn(async () => {}),
      openApp: vi.fn(async () => {}),
      axPress
    };

    const session = new DesktopSession({
      adapter,
      providerResolver: () => ({
        id: "test:unused",
        name: "Unused",
        async *streamPlan() {
          yield "done";
        }
      })
    });

    // A. Without approval (cancel), axPress MUST NOT execute
    const confirmSeen = new Promise<{ x: number; y: number }>((resolve) => {
      session.on("protocol", (env) => {
        if (env.type === "confirm") {
          resolve({ x: Number(env.data.x), y: Number(env.data.y) });
          session.resolveConfirm(false, "user_cancelled");
        }
      });
    });

    const deniedRes = await session.executeDslBatch(["click #3"]);
    const coords = await confirmSeen;
    expect(coords).toEqual({ x: 994, y: 816 });
    expect(deniedRes[0].ok).toBe(false);
    expect(deniedRes[0].skipped).toBe(true);
    expect(axPress).not.toHaveBeenCalled();
    expect(click).not.toHaveBeenCalled();

    // B. Hybrid fast-path `press enter` in WeChat MUST observe & require confirmation before pressKey runs
    let sawEnterConfirm = false;
    session.on("protocol", (env) => {
      if (env.type === "confirm" && String(env.data.commandRaw ?? "").includes("enter")) {
        sawEnterConfirm = true;
        session.resolveConfirm(false, "user_cancelled");
      }
    });
    const enterRes = await session.submitPrompt("press enter", "text");
    expect(sawEnterConfirm).toBe(true);
    expect(enterRes.results[0].ok).toBe(false);
    expect(pressKey).not.toHaveBeenCalled();

    // C. When user explicitly approves, the approved click executes cleanly (via CGEvent for WeChat)
    session.removeAllListeners("protocol");
    session.on("protocol", (env) => {
      if (env.type === "confirm") {
        session.resolveConfirm(true);
      }
    });
    const approvedRes = await session.executeDslBatch(["click #3"]);
    expect(approvedRes[0].ok).toBe(true);
    expect(click).toHaveBeenCalledTimes(1);
  });

  it("enforces three-tier approvalPolicy: always_ask, smart_risk, and full_access while preserving Privacy Shield", async () => {
    const normalClick = parseOpenDiveLine("click 200,200").command!;
    const openUrl = parseOpenDiveLine("open_url https://github.com").command!;
    const penDraw = parseOpenDiveLine("pen1 @10 #38bdf8 4 100,100 200,200").command!;
    const sendClick = parseOpenDiveLine("click 1080,795").command!;
    const msgSnap: DesktopSnapshot = {
      ...baseSnapshot,
      frontmostWindow: {
        id: "w_msg",
        app: "Lark",
        bundleId: "com.bytedance.feishu",
        title: "飞书",
        x: 0,
        y: 0,
        width: 1440,
        height: 900,
        focused: true
      },
      elements: [
        ...baseSnapshot.elements,
        { id: "send_btn", somId: 7, role: "button", label: "发送", x: 1050, y: 780, width: 70, height: 34 }
      ]
    };

    // 1. always_ask: confirms ordinary clicks & URLs, allows read-only annotations
    const alwaysSettings = { ...DEFAULT_OPENDIVE_SETTINGS, approvalPolicy: "always_ask" as const };
    expect(evaluateCommandSafety(normalClick, "drive", alwaysSettings, msgSnap).decision).toBe("confirm");
    expect(evaluateCommandSafety(openUrl, "drive", alwaysSettings, msgSnap).decision).toBe("confirm");
    expect(evaluateCommandSafety(penDraw, "drive", alwaysSettings, msgSnap).decision).toBe("allow");

    // 2. smart_risk: allows ordinary clicks & URLs, confirms risky send/delete/buy
    const smartSettings = { ...DEFAULT_OPENDIVE_SETTINGS, approvalPolicy: "smart_risk" as const };
    expect(evaluateCommandSafety(normalClick, "drive", smartSettings, msgSnap).decision).toBe("allow");
    expect(evaluateCommandSafety(openUrl, "drive", smartSettings, msgSnap).decision).toBe("allow");
    expect(evaluateCommandSafety(sendClick, "drive", smartSettings, msgSnap).decision).toBe("confirm");

    // 3. full_access: skips confirm ring, yet Privacy Shield & secure fields STILL block
    const fullSettings = { ...DEFAULT_OPENDIVE_SETTINGS, approvalPolicy: "full_access" as const };
    expect(evaluateCommandSafety(sendClick, "drive", fullSettings, msgSnap).decision).toBe("allow");
    const pwClick = parseOpenDiveLine("click 150,115").command!;
    expect(evaluateCommandSafety(pwClick, "drive", fullSettings, msgSnap).decision).toBe("block");

    const bitwardenSnap: DesktopSnapshot = {
      ...msgSnap,
      frontmostWindow: {
        id: "bw",
        app: "Bitwarden",
        bundleId: "com.bitwarden.desktop",
        title: "Vault",
        x: 0,
        y: 0,
        width: 500,
        height: 500,
        focused: true
      }
    };
    expect(evaluateCommandSafety(normalClick, "drive", fullSettings, bitwardenSnap).decision).toBe("block");

    // 4. Switching pending confirm to full_access immediately auto-approves the waiting action
    const clickMock = vi.fn(async () => {});
    const adapter: DesktopAdapter = {
      platform: "macos",
      captureSnapshot: vi.fn(async () => msgSnap),
      move: vi.fn(async () => {}),
      click: clickMock,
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
        async *streamPlan() {
          yield "done";
        }
      })
    });
    const pending = session.executeDslBatch(["click #7"]);
    await new Promise((r) => setTimeout(r, 30));
    expect(session.hasPendingConfirm()).toBe(true);
    session.updateSettings({ approvalPolicy: "full_access" });
    const res = await pending;
    expect(res[0].ok).toBe(true);
    expect(clickMock).toHaveBeenCalledTimes(1);
    expect(session.getSettings().approvalPolicy).toBe("full_access");
    expect(session.getSettings().autoReview).toBe(false);
  });

  it("aborts all subsequent commands in the same streaming turn/batch when confirm is cancelled or times out", async () => {
    const electronSnap: DesktopSnapshot = {
      ...baseSnapshot,
      frontmostWindow: {
        id: "w_msg",
        app: "MessagingApp",
        bundleId: "com.electron.messaging",
        title: "MessagingApp",
        x: 0,
        y: 0,
        width: 1440,
        height: 900,
        focused: true
      },
      elements: [
        { id: "send_btn", somId: 7, role: "button", label: "Send", x: 1260, y: 805, width: 72, height: 36 }
      ]
    };
    const click = vi.fn(async () => {});
    const pressKey = vi.fn(async () => {});
    const releaseAll = vi.fn(async () => {});
    const adapter: DesktopAdapter = {
      platform: "macos",
      captureSnapshot: vi.fn(async () => electronSnap),
      move: vi.fn(async () => {}),
      click,
      mouseDown: vi.fn(async () => {}),
      mouseUp: vi.fn(async () => {}),
      drag: vi.fn(async () => {}),
      scroll: vi.fn(async () => {}),
      typeText: vi.fn(async () => {}),
      pressKey,
      keyDown: vi.fn(async () => {}),
      keyUp: vi.fn(async () => {}),
      releaseAll,
      openApp: vi.fn(async () => {})
    };

    // 1. Streaming planner turn: confirm -> click -> press enter; user cancels confirm
    let turnCount = 0;
    const session = new DesktopSession({
      adapter,
      providerResolver: () => ({
        id: "test:cancel",
        name: "TestCancel",
        async *streamPlan() {
          turnCount += 1;
          yield "confirm 4000 1296,823 Send message to Alice\n";
          yield "click 1296,823\n";
          yield "press enter\n";
          yield "continue Wait for update\n";
        }
      }),
      settings: { clickQuietPeriodMs: 0, approvalPolicy: "smart_risk" }
    });

    session.on("protocol", (env) => {
      if (env.type === "confirm") {
        setTimeout(() => session.resolveConfirm(false, "user_cancelled"), 10);
      }
    });

    const outcome = await session.submitPrompt("Send hello to Alice", "text");
    expect(turnCount).toBe(1);
    expect(outcome.results).toHaveLength(1);
    expect(outcome.results[0].ok).toBe(false);
    expect(outcome.results[0].confirmCancelled).toBe(true);
    expect(click).not.toHaveBeenCalled();
    expect(pressKey).not.toHaveBeenCalled();
    expect(releaseAll).toHaveBeenCalled();

    // 2. Direct executeDslBatch: confirm times out (fail-closed) -> subsequent click/press NEVER run
    session.removeAllListeners("protocol");
    click.mockClear();
    pressKey.mockClear();
    const timeoutBatch = await session.executeDslBatch([
      "confirm 35 1296,823 Timed confirmation",
      "click 1296,823",
      "press enter"
    ]);
    expect(timeoutBatch).toHaveLength(1);
    expect(timeoutBatch[0].ok).toBe(false);
    expect(timeoutBatch[0].confirmCancelled).toBe(true);
    expect(click).not.toHaveBeenCalled();
    expect(pressKey).not.toHaveBeenCalled();
  });

  it("skips duplicate confirm and restores Electron composer focus when sending immediately after explicit confirm approval", async () => {
    const electronSnap: DesktopSnapshot = {
      ...baseSnapshot,
      frontmostWindow: {
        id: "w_electron",
        app: "MessagingApp",
        bundleId: "com.electron.messaging",
        title: "Chat - Alice",
        x: 0,
        y: 0,
        width: 1440,
        height: 900,
        focused: true
      },
      elements: [
        { id: "msg_input", somId: 23, role: "textarea", label: "Message input", x: 700, y: 800, width: 300, height: 24 },
        { id: "send_btn", somId: 24, role: "button", label: "Send", x: 1260, y: 806, width: 72, height: 34 }
      ]
    };

    const clicks: Array<{ x: number; y: number }> = [];
    const typedTexts: string[] = [];
    const pressedKeys: string[] = [];
    const confirmEvents: string[] = [];

    const adapter: DesktopAdapter = {
      platform: "macos",
      captureSnapshot: vi.fn(async () => electronSnap),
      move: vi.fn(async () => {}),
      click: vi.fn(async (x, y) => {
        clicks.push({ x, y });
      }),
      mouseDown: vi.fn(async () => {}),
      mouseUp: vi.fn(async () => {}),
      drag: vi.fn(async () => {}),
      scroll: vi.fn(async () => {}),
      typeText: vi.fn(async (txt) => {
        typedTexts.push(txt);
      }),
      pressKey: vi.fn(async (chord) => {
        pressedKeys.push(chord);
      }),
      keyDown: vi.fn(async () => {}),
      keyUp: vi.fn(async () => {}),
      releaseAll: vi.fn(async () => {}),
      openApp: vi.fn(async () => {})
    };

    const session = new DesktopSession({
      adapter,
      providerResolver: () => ({
        id: "test:confirm-followup",
        name: "TestConfirmFollowup",
        async *streamPlan() {
          yield "click #23\n";
          yield "text 123\n";
          yield "confirm 4000 1296,823 Send 123 to Alice\n";
          yield "press enter\n";
          yield "done Sent\n";
        }
      }),
      settings: { clickQuietPeriodMs: 0, textEventDelayMs: 0, approvalPolicy: "smart_risk" }
    });

    session.on("protocol", (env) => {
      if (env.type === "confirm") {
        confirmEvents.push(String(env.data.commandRaw ?? ""));
        setTimeout(() => session.resolveConfirm(true), 10);
      }
    });

    const res = await session.submitPrompt("Send 123 to Alice in MessagingApp", "text");
    expect(confirmEvents).toEqual(["confirm 4000 1296,823 Send 123 to Alice"]);
    expect(typedTexts).toEqual(["123"]);
    // Click 1: initial click #23 at textarea center (850, 812); Click 2: composer focus restore before `press enter`
    expect(clicks).toEqual([
      { x: 850, y: 812 },
      { x: 850, y: 812 }
    ]);
    expect(pressedKeys).toEqual(["enter"]);
    expect(res.results.every((r) => r.ok)).toBe(true);
  });
});
