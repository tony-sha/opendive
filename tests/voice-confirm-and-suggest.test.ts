import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DesktopAdapter } from "../src/adapters/types.js";
import { suggestPrompts } from "../src/core/prompt-suggest.js";
import { DesktopSession } from "../src/core/session.js";
import { makeSafeTempDirSync } from "../src/core/tmpdir.js";
import { DEFAULT_OPENDIVE_SETTINGS, type DesktopSnapshot, type HistoryTaskRecord, type OpenDiveMacro } from "../src/core/types.js";
import { parseVoiceConfirmDecision } from "../src/core/voice-utterance.js";
import { startOpenDiveServer, type RunningOpenDiveServer } from "../src/server/index.js";

const tmpDirs: string[] = [];
let srv: RunningOpenDiveServer | null = null;

afterEach(async () => {
  if (srv) {
    await srv.close();
    srv = null;
  }
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Voice Confirm Parser & Session Routing", () => {
  it("parses strict Chinese and English approve/cancel phrases while rejecting negations and noise", () => {
    for (const phrase of ["确认", "允许。", "同意", "好的！", "行", "可以", "发吧", "执行", "继续", "确定"]) {
      expect(parseVoiceConfirmDecision(phrase)).toBe("approve");
    }
    for (const phrase of ["confirm", "Allow!", "yes", "approve", "go ahead", "proceed", "do it"]) {
      expect(parseVoiceConfirmDecision(phrase)).toBe("approve");
    }

    for (const phrase of ["取消", "不要", "别发", "别删", "算了", "停止", "拒绝", "不行", "不", "停", "cancel", "no", "stop", "deny", "abort", "never mind", "don't"]) {
      expect(parseVoiceConfirmDecision(phrase)).toBe("cancel");
    }

    // Negation anti-false-positive guards: must NEVER approve
    for (const negated of ["不要确认", "不许发", "别执行", "don't allow", "do not confirm", "not yes"]) {
      expect(parseVoiceConfirmDecision(negated)).not.toBe("approve");
      expect(parseVoiceConfirmDecision(negated)).toBe("cancel");
    }

    // Ambient noise / unrelated utterances must return null
    for (const noise of ["", "嗯", "啊...", "uh", "今天天气不错", "帮我打开飞书", "等一下我想想"]) {
      expect(parseVoiceConfirmDecision(noise)).toBeNull();
    }
  });

  it("routes voice utterances during pending confirm to approve/cancel without starting a new task", async () => {
    const clickMock = vi.fn(async () => {});
    const snap: DesktopSnapshot = {
      timestamp: Date.now(),
      dimensions: { width: 1440, height: 900, scaleFactor: 2 },
      cursor: { x: 800, y: 760 },
      frontmostWindow: {
        id: "w1",
        app: "Lark",
        bundleId: "com.bytedance.feishu",
        title: "飞书",
        x: 0,
        y: 0,
        width: 1440,
        height: 900,
        focused: true
      },
      windows: [],
      elements: [{ id: "send", somId: 4, role: "button", label: "发送", x: 900, y: 800, width: 60, height: 30 }],
      frameSeq: 1,
      cursorComposited: false
    };

    const adapter: DesktopAdapter = {
      platform: "macos",
      captureSnapshot: vi.fn(async () => snap),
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

    const streamPlanSpy = vi.fn(async function* () {
      yield "done";
    });
    const session = new DesktopSession({
      adapter,
      providerResolver: () => ({ id: "test:spy", name: "Spy", streamPlan: streamPlanSpy })
    });

    const pendingPromise = session.executeDslBatch(["click #4"]);
    await new Promise((r) => setTimeout(r, 30));
    expect(session.hasPendingConfirm()).toBe(true);

    // Unrelated ambient voice must NOT approve, cancel, or launch a new planner task
    const noiseRes = await session.submitPrompt("今天天气真不错", "voice");
    expect(noiseRes.taskId).toBe(0);
    expect(session.hasPendingConfirm()).toBe(true);
    expect(streamPlanSpy).not.toHaveBeenCalled();

    // Saying "允许" resolves confirm without treating "允许" as a new prompt
    const approveRes = await session.submitPrompt("允许", "voice");
    expect(approveRes.taskId).toBe(0);
    const batchResults = await pendingPromise;
    expect(batchResults[0].ok).toBe(true);
    expect(clickMock).toHaveBeenCalledTimes(1);
    expect(streamPlanSpy).not.toHaveBeenCalled();
  });
});

describe("Smart Prompt Suggest & GET /api/suggest", () => {
  const now = Date.now();
  const sampleHistory: HistoryTaskRecord[] = [
    {
      id: "h1",
      instruction: "打开飞书查看未读消息",
      mode: "drive",
      provider: "demo:opendive",
      status: "completed",
      startedAt: now - 60_000,
      finishedAt: now - 59_000,
      durationMs: 1000,
      turns: 1,
      accelInstant: 1,
      accelAx: 0,
      accelVision: 0,
      summary: null,
      error: null,
      dslCommands: ["open 飞书"]
    },
    {
      id: "h2",
      instruction: "打开飞书查看未读消息",
      mode: "drive",
      provider: "demo:opendive",
      status: "completed",
      startedAt: now - 120_000,
      finishedAt: now - 119_000,
      durationMs: 1000,
      turns: 1,
      accelInstant: 1,
      accelAx: 0,
      accelVision: 0,
      summary: null,
      error: null,
      dslCommands: ["open 飞书"]
    },
    {
      id: "h3",
      instruction: "打开系统设置",
      mode: "drive",
      provider: "demo:opendive",
      status: "completed",
      startedAt: now - 300_000,
      finishedAt: now - 299_000,
      durationMs: 500,
      turns: 1,
      accelInstant: 1,
      accelAx: 0,
      accelVision: 0,
      summary: null,
      error: null,
      dslCommands: ["open 系统设置"]
    }
  ];

  const sampleMacros: OpenDiveMacro[] = [
    {
      id: "m1",
      name: "整理桌面文件",
      triggers: ["整理桌面文件"],
      commands: ["open Finder"],
      createdAt: now,
      updatedAt: now,
      runCount: 2
    }
  ];

  it("ranks history prefix matches by frequency/recency, prioritizes macros, and guesses empty prompts by app context", () => {
    const prefixRes = suggestPrompts({
      q: "打开",
      lang: "zh-CN",
      historyTasks: sampleHistory,
      macros: sampleMacros,
      now
    });
    expect(prefixRes.source).toBe("history");
    expect(prefixRes.fullText).toBe("打开飞书查看未读消息");
    expect(prefixRes.suggestion).toBe("飞书查看未读消息");
    expect(prefixRes.candidates.length).toBeLessThanOrEqual(3);

    const macroRes = suggestPrompts({
      q: "整理",
      lang: "zh-CN",
      historyTasks: sampleHistory,
      macros: sampleMacros,
      now
    });
    expect(macroRes.source).toBe("macro");
    expect(macroRes.fullText).toBe("整理桌面文件");
    expect(macroRes.suggestion).toBe("桌面文件");

    const larkZh = suggestPrompts({ q: "", lang: "zh-CN", app: "飞书", title: "工作群", now });
    expect(larkZh.fullText).toBe("帮我总结当前聊天重点");

    const chromeEn = suggestPrompts({ q: "", lang: "en-US", app: "Google Chrome", title: "GitHub", now });
    expect(chromeEn.fullText).toBe("Summarize this webpage");

    const terminalZh = suggestPrompts({ q: "", lang: "zh-CN", app: "Terminal", title: "zsh", now });
    expect(terminalZh.fullText).toBe("解释当前屏幕里的报错信息");
  });

  it("serves GET /api/suggest in <20ms with zero screenshot overhead", async () => {
    const dir = makeSafeTempDirSync("opendive-suggest-");
    tmpDirs.push(dir);
    srv = await startOpenDiveServer({
      port: 0,
      platform: "sandbox",
      persistPath: path.join(dir, ".opendive-state.json"),
      enableSettingsSocket: false
    });

    await srv.session.observe();
    await fetch(`${srv.url}/api/health`);
    const observeSpy = vi.spyOn(srv.session, "observe");

    const t0 = performance.now();
    const res = await fetch(
      `${srv.url}/api/suggest?q=&lang=zh-CN&app=${encodeURIComponent("Lark")}&title=${encodeURIComponent("群聊")}`
    );
    const elapsedMs = performance.now() - t0;

    expect(res.status).toBe(200);
    expect(observeSpy).not.toHaveBeenCalled();
    expect(elapsedMs).toBeLessThan(20);
    const body = (await res.json()) as {
      suggestion: string;
      fullText: string;
      source: string;
      candidates: Array<{ fullText: string }>;
    };
    expect(body.fullText).toBe("帮我总结当前聊天重点");
    expect(body.suggestion).toBe("帮我总结当前聊天重点");
    expect(body.candidates.length).toBeGreaterThanOrEqual(1);
    expect(body.candidates.length).toBeLessThanOrEqual(3);

    const enRes = await fetch(`${srv.url}/api/suggest?q=Open&lang=en-US`);
    expect(enRes.status).toBe(200);
    const enBody = (await enRes.json()) as { fullText: string; suggestion: string };
    expect(enBody.fullText.toLowerCase().startsWith("open")).toBe(true);
    expect(enBody.fullText.slice(4)).toBe(enBody.suggestion);
  });

  it("keeps microphone disabled by default and never auto-starts mic in native ConfirmRing/startup flows", () => {
    expect(DEFAULT_OPENDIVE_SETTINGS.continuousVoice).toBe(false);

    const swiftPath = path.resolve(process.cwd(), "native/macos/OpenDiveMacApp.swift");
    const swiftSrc = fs.readFileSync(swiftPath, "utf8");
    // ConfirmRing must only reuse an already-active voice session and never spawn audio capture on its own
    expect(swiftSrc).not.toContain("startConfirmVoiceIfAuthorized");
    expect(swiftSrc).toContain("func attachConfirmToActiveVoice()");
    expect(swiftSrc).toContain("private var continuousVoice: Bool = false");
    expect(swiftSrc).toContain("private var userActivatedVoiceInSession: Bool = false");
    expect(swiftSrc).toContain("captureEngine.reset()");

    const bridgePath = path.resolve(process.cwd(), "native/macos/OpenDiveBridge.swift");
    const bridgeSrc = fs.readFileSync(bridgePath, "utf8");
    expect(bridgeSrc).toContain("func isWatermarkOverlayElement");
    expect(bridgeSrc).toContain("func preferredInteractiveWindow");
    expect(bridgeSrc).toContain("axTitlesCompatible");
  });
});
