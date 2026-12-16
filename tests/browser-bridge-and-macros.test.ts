import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  closeMatchingTab,
  DEFAULT_BROWSER_BRIDGE_TIMEOUT_MS,
  getActiveBrowserTab,
  listBrowserTabs,
  normalizeBrowserName,
  openBrowserUrl,
  reloadActiveTab,
  switchBrowserTab,
  validateHttpUrl,
  type BrowserBridgeExecFileFn,
  type BrowserTabInfo
} from "../src/adapters/browser-bridge.js";
import { MacroScheduler, sendMacOSNotification } from "../src/core/macro-scheduler.js";
import {
  matchSlashMacros,
  validateAndNormalizeMacroSchedule,
  type MacroWorkflow
} from "../src/core/macros.js";
import { makeSafeTempDirSync } from "../src/core/tmpdir.js";
import { startOpenDiveServer, type RunningOpenDiveServer } from "../src/server/index.js";
import {
  handleBrowserBridgeRequest,
  stopSessionMacroScheduler,
  type ReadJsonBodyFn,
  type SendJsonFn
} from "../src/server/macros-routes.js";

const tempDirs: string[] = [];
const schedulersToStop: MacroScheduler[] = [];
let srv: RunningOpenDiveServer | null = null;

function createTempPersistPath(): string {
  const dir = makeSafeTempDirSync("opendive-t2-test-");
  tempDirs.push(dir);
  return path.join(dir, ".opendive-state.json");
}

afterEach(async () => {
  while (schedulersToStop.length > 0) {
    schedulersToStop.pop()!.stop();
  }
  if (srv) {
    stopSessionMacroScheduler(srv.session);
    await srv.close();
    srv = null;
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("T2.1 macOS Focus-Free Browser Bridge", () => {
  it("normalizes supported browser aliases and strictly validates http/https URLs", () => {
    expect(normalizeBrowserName("chrome")).toBe("Google Chrome");
    expect(normalizeBrowserName("谷歌浏览器")).toBe("Google Chrome");
    expect(normalizeBrowserName("arc")).toBe("Arc");
    expect(normalizeBrowserName("Safari")).toBe("Safari");
    expect(normalizeBrowserName("edge")).toBe("Microsoft Edge");
    expect(normalizeBrowserName("netscape")).toBeNull();

    expect(validateHttpUrl("https://example.com/path?a=1")).toEqual({
      ok: true,
      url: "https://example.com/path?a=1"
    });
    expect(validateHttpUrl("http://localhost:8765/health")).toEqual({
      ok: true,
      url: "http://localhost:8765/health"
    });
    expect(validateHttpUrl("javascript:alert(1)").ok).toBe(false);
    expect(validateHttpUrl("file:///etc/passwd").ok).toBe(false);
    expect(validateHttpUrl("data:text/html,<script>alert(1)</script>").ok).toBe(false);
    expect(validateHttpUrl("applescript://tell%20app").ok).toBe(false);
    expect(validateHttpUrl("https://example.com/\nfoo").ok).toBe(false);
  });

  it("prevents AppleScript/JXA injection by passing all arguments via argv after -- with 2500ms default timeout", async () => {
    const calls: Array<{ file: string; args: readonly string[]; timeout?: number }> = [];
    const mockExec: BrowserBridgeExecFileFn = async (file, args, opts) => {
      calls.push({ file, args, timeout: opts?.timeout });
      const action = args[5];
      if (action === "open") {
        return {
          stdout: JSON.stringify({
            ok: true,
            browser: "Google Chrome",
            url: args[7],
            tab: {
              browser: "Google Chrome",
              windowIndex: 1,
              tabIndex: 2,
              title: "Search",
              url: args[7],
              active: true
            }
          })
        };
      }
      return {
        stdout: JSON.stringify({
          ok: true,
          browser: "Google Chrome",
          tab: {
            browser: "Google Chrome",
            windowIndex: 1,
            tabIndex: 1,
            title: "Docs",
            url: "https://example.com",
            active: true
          }
        })
      };
    };

    const evilPayload = `"; do shell script "rm -rf /"; // \n`;
    const evilUrl = `https://example.com/?q=" & (do shell script "id") & "`;

    const openRes = await openBrowserUrl(evilUrl, "chrome", { execFile: mockExec });
    expect(openRes.ok).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0].file).toBe("osascript");
    expect(calls[0].timeout).toBe(DEFAULT_BROWSER_BRIDGE_TIMEOUT_MS);
    expect(calls[0].args.slice(0, 3)).toEqual(["-l", "JavaScript", "-e"]);
    expect(calls[0].args[4]).toBe("--");
    // Static JXA script must never contain user-supplied URL or payload
    expect(calls[0].args[3]).not.toContain("do shell script");
    expect(calls[0].args[3]).not.toContain("example.com");
    expect(calls[0].args[5]).toBe("open");
    expect(calls[0].args[6]).toBe("Google Chrome");

    // Switching with malicious query passes through argv safely
    const switchRes = await switchBrowserTab(evilPayload, "Safari", { execFile: mockExec });
    expect(switchRes.ok).toBe(true);
    expect(calls[1].args[3]).not.toContain("rm -rf");
    expect(calls[1].args[3]).not.toContain("do shell script");
    expect(calls[1].args[7]).toBe(evilPayload.trim());

    // Disallowed protocol never invokes osascript at all
    const badRes = await openBrowserUrl("javascript:alert(document.cookie)", "Arc", {
      execFile: mockExec
    });
    expect(badRes.ok).toBe(false);
    expect(badRes.fallbackRecommended).toBe(true);
    expect(calls).toHaveLength(2);
  });

  it("lists, queries active, switches, reloads, and closes tabs across Chrome/Arc/Safari/Edge", async () => {
    const sampleTabs: BrowserTabInfo[] = [
      {
        browser: "Google Chrome",
        windowIndex: 1,
        tabIndex: 1,
        title: "GitHub Dashboard",
        url: "https://github.com/dashboard",
        active: false
      },
      {
        browser: "Arc",
        windowIndex: 1,
        tabIndex: 1,
        title: "OpenDive Docs",
        url: "https://opendive.dev/docs",
        active: true
      }
    ];

    const mockExec: BrowserBridgeExecFileFn = async (_file, args) => {
      const action = args[5];
      if (action === "list") {
        return { stdout: JSON.stringify({ ok: true, tabs: sampleTabs }) };
      }
      if (action === "active") {
        return { stdout: JSON.stringify({ ok: true, browser: "Arc", tab: sampleTabs[1] }) };
      }
      if (action === "switch") {
        return {
          stdout: JSON.stringify({
            ok: true,
            browser: "Google Chrome",
            tab: { ...sampleTabs[0], active: true }
          })
        };
      }
      if (action === "reload") {
        return { stdout: JSON.stringify({ ok: true, browser: "Arc", tab: sampleTabs[1] }) };
      }
      if (action === "close") {
        return { stdout: JSON.stringify({ ok: true, browser: "Google Chrome", closed: sampleTabs[0] }) };
      }
      return { stdout: JSON.stringify({ ok: false, error: "unknown" }) };
    };

    const listRes = await listBrowserTabs(undefined, { execFile: mockExec });
    expect(listRes.ok).toBe(true);
    expect(listRes.tabs).toHaveLength(2);

    const activeRes = await getActiveBrowserTab(undefined, { execFile: mockExec });
    expect(activeRes.ok).toBe(true);
    expect(activeRes.tab?.browser).toBe("Arc");

    const switchRes = await switchBrowserTab("github", "Google Chrome", { execFile: mockExec });
    expect(switchRes.ok).toBe(true);
    expect(switchRes.tab?.active).toBe(true);

    const reloadRes = await reloadActiveTab("Arc", { execFile: mockExec });
    expect(reloadRes.ok).toBe(true);

    const closeRes = await closeMatchingTab("github", "Google Chrome", { execFile: mockExec });
    expect(closeRes.ok).toBe(true);
    expect(closeRes.closed?.title).toBe("GitHub Dashboard");
  });

  it("gracefully degrades with fallbackRecommended=true on unrunning browser, permission denial, timeout, and non-darwin", async () => {
    const notRunningExec: BrowserBridgeExecFileFn = async () => ({
      stdout: JSON.stringify({
        ok: false,
        error: "Safari is not running",
        tabs: [],
        fallbackRecommended: true
      })
    });
    const r1 = await listBrowserTabs("Safari", { execFile: notRunningExec });
    expect(r1).toMatchObject({ ok: false, fallbackRecommended: true, tabs: [] });
    expect(r1.error).toContain("not running");

    const permDeniedExec: BrowserBridgeExecFileFn = async () => {
      throw new Error("execution error: Not authorized to send Apple events to Google Chrome. (-1743)");
    };
    const r2 = await getActiveBrowserTab("Google Chrome", { execFile: permDeniedExec });
    expect(r2.ok).toBe(false);
    expect(r2.fallbackRecommended).toBe(true);
    expect(r2.error).toMatch(/permission denied/i);

    const timeoutExec: BrowserBridgeExecFileFn = async () => {
      const err = new Error("Command failed") as Error & { killed?: boolean; code?: string };
      err.killed = true;
      err.code = "ETIMEDOUT";
      throw err;
    };
    const r3 = await reloadActiveTab("Microsoft Edge", { execFile: timeoutExec, timeoutMs: 1200 });
    expect(r3.ok).toBe(false);
    expect(r3.fallbackRecommended).toBe(true);
    expect(r3.error).toContain("1200ms");

    const r4 = await listBrowserTabs(undefined, { platform: "linux" });
    expect(r4.ok).toBe(false);
    expect(r4.fallbackRecommended).toBe(true);
  });
});

describe("T2.2 Slash Macro Autocomplete & Schedule Validation", () => {
  const macros: MacroWorkflow[] = [
    {
      id: "m1",
      name: "去重报销单",
      slashAlias: "dedupe",
      triggers: ["清理重复账单", "clean duplicates"],
      commands: ["click left 100,100"],
      hotkey: "Control+Shift+1",
      createdAt: 10,
      updatedAt: 100,
      runCount: 5
    },
    {
      id: "m2",
      name: "Daily Standup Report",
      slashAlias: "daily",
      triggers: ["早会汇总", "standup"],
      commands: ["label standup"],
      createdAt: 20,
      updatedAt: 200,
      runCount: 2
    },
    {
      id: "m3",
      name: "Quick Buy",
      triggers: ["快速下单", "purchase"],
      commands: ["click left 200,200"],
      createdAt: 30,
      updatedAt: 300,
      runCount: 8
    }
  ];

  it("ranks slash matches across alias, name, and bilingual triggers with fuzzy prefix support", () => {
    const all = matchSlashMacros("/", macros);
    expect(all.map((m) => m.id)).toEqual(["m1", "m2", "m3"]);

    expect(matchSlashMacros("/dedupe", macros)[0]?.id).toBe("m1");
    expect(matchSlashMacros("/de", macros)[0]?.id).toBe("m1");
    expect(matchSlashMacros("/ddp", macros)[0]?.id).toBe("m1");
    expect(matchSlashMacros("/早会", macros)[0]?.id).toBe("m2");
    expect(matchSlashMacros("/qb", macros)[0]?.id).toBe("m3");
    expect(matchSlashMacros("/nonexistent_xyz", macros)).toEqual([]);
  });

  it("validates and normalizes interval & daily schedule configs", () => {
    expect(
      validateAndNormalizeMacroSchedule({
        enabled: true,
        mode: "interval",
        intervalMinutes: 15,
        notifyOnComplete: true
      })
    ).toEqual({
      ok: true,
      schedule: {
        enabled: true,
        mode: "interval",
        intervalMinutes: 15,
        notifyOnComplete: true
      }
    });

    expect(
      validateAndNormalizeMacroSchedule({
        enabled: true,
        mode: "daily",
        dailyTime: "9:05"
      })
    ).toEqual({
      ok: true,
      schedule: {
        enabled: true,
        mode: "daily",
        dailyTime: "09:05"
      }
    });

    expect(validateAndNormalizeMacroSchedule({ enabled: true, mode: "interval", intervalMinutes: 0 }).ok).toBe(false);
    expect(validateAndNormalizeMacroSchedule({ enabled: true, mode: "daily", dailyTime: "25:00" }).ok).toBe(false);
  });
});

describe("T2.3 MacroScheduler (interval, daily, anti-reentrancy, safe notifications)", () => {
  it("triggers interval schedules accurately without duplicate runs inside the interval", async () => {
    const baseTime = new Date(2026, 5, 1, 10, 0, 0).getTime();
    let nowMs = baseTime;
    const executed: string[] = [];

    const macro: MacroWorkflow = {
      id: "mac_int",
      name: "Refresh Dash",
      triggers: ["refresh"],
      commands: ["label refresh"],
      createdAt: baseTime,
      updatedAt: baseTime,
      runCount: 0,
      schedule: {
        enabled: true,
        mode: "interval",
        intervalMinutes: 5
      }
    };

    const scheduler = new MacroScheduler({
      listMacros: () => [macro],
      onExecute: async (m) => {
        executed.push(`${m.id}@${nowMs}`);
      },
      onUpdateLastRun: (_id, ts) => {
        if (macro.schedule) macro.schedule.lastRunAt = ts;
      },
      now: () => nowMs
    });
    schedulersToStop.push(scheduler);

    // At t+4m: not due yet
    nowMs = baseTime + 4 * 60_000;
    expect((await scheduler.tick()).triggered).toEqual([]);

    // At t+5m: triggers once
    nowMs = baseTime + 5 * 60_000;
    expect((await scheduler.tick()).triggered).toEqual(["mac_int"]);

    // 30s later: must NOT double-trigger
    nowMs += 30_000;
    expect((await scheduler.tick()).triggered).toEqual([]);

    // At t+10m: triggers second time
    nowMs = baseTime + 10 * 60_000;
    expect((await scheduler.tick()).triggered).toEqual(["mac_int"]);
    expect(executed).toHaveLength(2);
  });

  it("triggers daily schedules once per day even across multiple 30s ticks", async () => {
    let nowMs = new Date(2026, 5, 1, 9, 29, 30).getTime();
    let runs = 0;

    const macro: MacroWorkflow = {
      id: "mac_daily",
      name: "Morning Sync",
      triggers: ["morning"],
      commands: ["label sync"],
      createdAt: nowMs,
      updatedAt: nowMs,
      runCount: 0,
      schedule: {
        enabled: true,
        mode: "daily",
        dailyTime: "09:30"
      }
    };

    const scheduler = new MacroScheduler({
      listMacros: () => [macro],
      onExecute: async () => {
        runs += 1;
      },
      onUpdateLastRun: (_id, ts) => {
        if (macro.schedule) macro.schedule.lastRunAt = ts;
      },
      now: () => nowMs
    });
    schedulersToStop.push(scheduler);

    // 09:29:30 -> not yet
    await scheduler.tick();
    expect(runs).toBe(0);

    // 09:30:10 -> triggers once
    nowMs = new Date(2026, 5, 1, 9, 30, 10).getTime();
    await scheduler.tick();
    expect(runs).toBe(1);

    // 09:30:40 and 09:31:10 -> idempotent dedupe prevents repeat firing
    nowMs = new Date(2026, 5, 1, 9, 30, 40).getTime();
    await scheduler.tick();
    nowMs = new Date(2026, 5, 1, 9, 31, 10).getTime();
    await scheduler.tick();
    expect(runs).toBe(1);

    // Next day 09:30:15 -> fires again
    nowMs = new Date(2026, 5, 2, 9, 30, 15).getTime();
    await scheduler.tick();
    expect(runs).toBe(2);
  });

  it("prevents concurrent re-entry and sends injection-safe macOS notifications", async () => {
    const baseTime = new Date(2026, 5, 1, 12, 0, 0).getTime();
    const notifyCalls: Array<{ file: string; args: readonly string[] }> = [];
    let releaseExecution!: () => void;
    let execCount = 0;

    const macro: MacroWorkflow = {
      id: "mac_guard",
      name: `Evil"; do shell script "whoami"; //`,
      triggers: ["guard"],
      commands: ["label guard"],
      createdAt: baseTime - 600_000,
      updatedAt: baseTime - 600_000,
      runCount: 0,
      schedule: {
        enabled: true,
        mode: "interval",
        intervalMinutes: 1,
        notifyOnComplete: true
      }
    };

    const scheduler = new MacroScheduler({
      listMacros: () => [macro],
      onExecute: async () => {
        execCount += 1;
        await new Promise<void>((resolve) => {
          releaseExecution = resolve;
        });
      },
      execFile: async (file, args) => {
        notifyCalls.push({ file, args });
        return { stdout: "" };
      },
      now: () => baseTime,
      platform: "darwin"
    });
    schedulersToStop.push(scheduler);

    const firstRunPromise = scheduler.tick();
    // Wait a microtask so onExecute is actively awaiting
    await Promise.resolve();
    expect(scheduler.getStatus().activeRuns).toEqual(["mac_guard"]);

    // Overlapping tick & triggerNow must skip while in-flight
    const overlapTick = await scheduler.tick();
    const overlapManual = await scheduler.triggerNow("mac_guard");
    expect(overlapTick.triggered).toEqual([]);
    expect(overlapManual.skipped).toBe(true);
    expect(execCount).toBe(1);

    releaseExecution();
    await firstRunPromise;

    expect(notifyCalls).toHaveLength(1);
    expect(notifyCalls[0].file).toBe("osascript");
    expect(notifyCalls[0].args[4]).toBe("--");
    expect(notifyCalls[0].args[3]).not.toContain("whoami");
    expect(notifyCalls[0].args[5]).toContain(`Evil"; do shell script "whoami"; //`);

    // Direct helper check
    const directNotify = await sendMacOSNotification("Title", "Body", {
      execFile: async () => ({ stdout: "" }),
      platform: "darwin"
    });
    expect(directNotify.ok).toBe(true);
  });
});

describe("T2.4 Macros REST Routes & Exported Browser Bridge Handler", () => {
  it("supports /api/macros/slash, /api/macros/:id/schedule, and /api/macros/schedules with persistence", async () => {
    const persistPath = createTempPersistPath();
    srv = await startOpenDiveServer({
      port: 0,
      platform: "sandbox",
      persistPath,
      enableSettingsSocket: false
    });

    const createRes = await fetch(`${srv.url}/api/macros`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Daily Cleanup",
        slashAlias: "/cleanup",
        hotkey: "Control+Shift+9",
        triggers: ["daily cleanup", "每日清理"],
        commands: ["scroll 100", "scroll -100"]
      })
    });
    expect(createRes.status).toBe(200);
    const created = (await createRes.json()) as {
      macro: MacroWorkflow;
    };
    expect(created.macro.slashAlias).toBe("cleanup");
    expect(created.macro.hotkey).toBe("Control+Shift+9");

    // Slash completion query
    const slashRes = await fetch(`${srv.url}/api/macros/slash?q=${encodeURIComponent("/cl")}`);
    expect(slashRes.status).toBe(200);
    const slashBody = (await slashRes.json()) as { macros: MacroWorkflow[] };
    expect(slashBody.macros[0]?.id).toBe(created.macro.id);

    // Invalid schedule returns 400
    const badSched = await fetch(`${srv.url}/api/macros/${created.macro.id}/schedule`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        schedule: { enabled: true, mode: "daily", dailyTime: "99:99" }
      })
    });
    expect(badSched.status).toBe(400);

    // Valid schedule update starts scheduler
    const goodSched = await fetch(`${srv.url}/api/macros/${created.macro.id}/schedule`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        hotkey: "Control+Shift+8",
        schedule: { enabled: true, mode: "interval", intervalMinutes: 10, notifyOnComplete: true }
      })
    });
    expect(goodSched.status).toBe(200);
    const schedBody = (await goodSched.json()) as {
      macro: MacroWorkflow;
      scheduler: { running: boolean; schedules: Array<{ id: string; enabled: boolean }> };
    };
    expect(schedBody.macro.hotkey).toBe("Control+Shift+8");
    expect(schedBody.macro.schedule?.intervalMinutes).toBe(10);
    expect(schedBody.scheduler.running).toBe(true);

    // GET /api/macros/schedules reflects active schedule
    const statusRes = await fetch(`${srv.url}/api/macros/schedules`);
    expect(statusRes.status).toBe(200);
    const statusBody = (await statusRes.json()) as {
      running: boolean;
      schedules: Array<{ id: string; enabled: boolean; hotkey?: string }>;
    };
    expect(statusBody.running).toBe(true);
    expect(statusBody.schedules).toHaveLength(1);
    expect(statusBody.schedules[0].hotkey).toBe("Control+Shift+8");

    // Disable schedule stops scheduler
    const disableRes = await fetch(`${srv.url}/api/macros/${created.macro.id}/schedule`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        schedule: { enabled: false, mode: "interval", intervalMinutes: 10 }
      })
    });
    expect(disableRes.status).toBe(200);
    const disabledBody = (await disableRes.json()) as {
      scheduler: { running: boolean };
    };
    expect(disabledBody.scheduler.running).toBe(false);
  }, 15_000);

  it("handles GET /api/browser/tabs and POST /api/browser/action via handleBrowserBridgeRequest", async () => {
    const mockExec: BrowserBridgeExecFileFn = async (_file, args) => {
      const action = args[5];
      if (action === "list") {
        return {
          stdout: JSON.stringify({
            ok: true,
            browser: "Safari",
            tabs: [
              {
                browser: "Safari",
                windowIndex: 1,
                tabIndex: 1,
                title: "Apple",
                url: "https://www.apple.com",
                active: true
              }
            ]
          })
        };
      }
      if (action === "open") {
        return {
          stdout: JSON.stringify({
            ok: true,
            browser: "Safari",
            url: args[7],
            tab: {
              browser: "Safari",
              windowIndex: 1,
              tabIndex: 2,
              title: "Example",
              url: args[7],
              active: true
            }
          })
        };
      }
      return { stdout: JSON.stringify({ ok: true, browser: "Safari" }) };
    };

    const responses: Array<{ status: number; data: unknown }> = [];
    const sendJson: SendJsonFn = (_res, status, data) => {
      responses.push({ status, data });
    };
    const makeReadBody = (payload: Record<string, unknown>): ReadJsonBodyFn => async () => payload;

    const fakeRes = {} as http.ServerResponse;

    const handledTabs = await handleBrowserBridgeRequest(
      { method: "GET", url: "/api/browser/tabs?browser=safari" } as http.IncomingMessage,
      fakeRes,
      "/api/browser/tabs",
      makeReadBody({}),
      sendJson,
      { execFile: mockExec }
    );
    expect(handledTabs).toBe(true);
    expect(responses[0].status).toBe(200);
    expect((responses[0].data as { tabs: BrowserTabInfo[] }).tabs).toHaveLength(1);

    const handledBadOpen = await handleBrowserBridgeRequest(
      { method: "POST", url: "/api/browser/action" } as http.IncomingMessage,
      fakeRes,
      "/api/browser/action",
      makeReadBody({ action: "open", url: "javascript:alert(1)", browser: "safari" }),
      sendJson,
      { execFile: mockExec }
    );
    expect(handledBadOpen).toBe(true);
    expect(responses[1].status).toBe(400);

    const handledGoodOpen = await handleBrowserBridgeRequest(
      { method: "POST", url: "/api/browser/action" } as http.IncomingMessage,
      fakeRes,
      "/api/browser/action",
      makeReadBody({ action: "open", url: "https://example.com", browser: "safari" }),
      sendJson,
      { execFile: mockExec }
    );
    expect(handledGoodOpen).toBe(true);
    expect(responses[2].status).toBe(200);
    expect((responses[2].data as { ok: boolean; url: string }).url).toBe("https://example.com/");

    const unhandled = await handleBrowserBridgeRequest(
      { method: "GET", url: "/api/other" } as http.IncomingMessage,
      fakeRes,
      "/api/other",
      makeReadBody({}),
      sendJson,
      { execFile: mockExec }
    );
    expect(unhandled).toBe(false);
    expect(vi.isMockFunction(mockExec)).toBe(false);
  });
});
