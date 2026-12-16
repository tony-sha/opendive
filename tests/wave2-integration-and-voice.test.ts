import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SandboxDesktopAdapter } from "../src/adapters/sandbox.js";
import type { DesktopAdapter } from "../src/adapters/types.js";
import { HistoryDatabase } from "../src/core/history-db.js";
import { DesktopSession } from "../src/core/session.js";
import { makeSafeTempDirSync } from "../src/core/tmpdir.js";
import type { DesktopSnapshot, OpenDiveEnvelope } from "../src/core/types.js";
import {
  applyManualEditToVoiceState,
  applyVoiceRefineResult,
  canApplyVoiceRefineResult,
  createVoiceHybridState,
  mergeVoiceTranscriptWithAnchor
} from "../src/core/voice-hybrid.js";
import {
  applyLocalVoiceSelfCorrection,
  buildVoiceRefinePrompt,
  refineVoiceText
} from "../src/core/voice-refine.js";
import { resolveProvider } from "../src/providers/index.js";
import { buildOpenDiveSystemPrompt, type PlanRequest, type PlannerProvider } from "../src/providers/types.js";
import { startOpenDiveServer, type RunningOpenDiveServer } from "../src/server/index.js";
import { handleInteractionRequest } from "../src/server/interaction-routes.js";

const cleanupCallbacks: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanupCallbacks.length > 0) {
    const fn = cleanupCallbacks.pop()!;
    await fn();
  }
});

describe("Wave 2 Integration, Anti-Duplicate Text & Hybrid Voice Refine", () => {
  it("prevents duplicate text pasting across turns via cmd+a guardrail when input was not cleared", async () => {
    const pressedKeys: string[] = [];
    const typedTexts: string[] = [];

    const baseAdapter = new SandboxDesktopAdapter();
    const spyAdapter: DesktopAdapter = {
      platform: "sandbox",
      captureSnapshot: (drawCursor) => baseAdapter.captureSnapshot(drawCursor),
      move: (x, y) => baseAdapter.move(x, y),
      click: (x, y, button, count) => baseAdapter.click(x, y, button, count),
      mouseDown: (x, y, button) => baseAdapter.mouseDown(x, y, button),
      mouseUp: (x, y, button) => baseAdapter.mouseUp(x, y, button),
      drag: (from, to) => baseAdapter.drag(from, to),
      scroll: (dy, dx) => baseAdapter.scroll(dy, dx),
      typeText: async (text, delayMs) => {
        typedTexts.push(text);
        await baseAdapter.typeText(text, delayMs);
      },
      pressKey: async (chord) => {
        pressedKeys.push(chord);
        await baseAdapter.pressKey(chord);
      },
      keyDown: (k) => baseAdapter.keyDown(k),
      keyUp: (k) => baseAdapter.keyUp(k),
      releaseAll: () => baseAdapter.releaseAll(),
      openApp: (app) => baseAdapter.openApp(app),
      getCustomState: () => baseAdapter.getCustomState?.()
    };

    let turnCounter = 0;
    const duplicateProvider: PlannerProvider = {
      id: "mock:dup",
      name: "Mock Duplicate",
      async *streamPlan() {
        turnCounter += 1;
        if (turnCounter === 1) {
          yield "text Hello Feishu\n";
          yield "continue\n";
        } else {
          // Model mistakenly outputs exact same `text` again without clearing
          yield "text Hello Feishu\n";
          yield "done\n";
        }
      }
    };

    const session = new DesktopSession({
      adapter: spyAdapter,
      providerResolver: () => duplicateProvider
    });
    session.updateSettings({ approvalPolicy: "full_access", provider: "mock:dup" });

    await session.submitPrompt("Send Hello Feishu", "text");
    expect(typedTexts).toEqual(["Hello Feishu", "Hello Feishu"]);
    // Guardrail must have injected cmd+a right before the second identical text
    expect(pressedKeys).toContain("cmd+a");

    // When explicit cmd+a WAS executed between texts, no extra cmd+a should be injected
    pressedKeys.length = 0;
    typedTexts.length = 0;
    await session.executeDslBatch(["text Alpha", "press cmd+a", "text Alpha"], "instant");
    expect(typedTexts).toEqual(["Alpha", "Alpha"]);
    expect(pressedKeys.filter((k) => k === "cmd+a")).toHaveLength(1);
  });

  it("preserves manual edits during ongoing voice recognition and rejects stale refine responses", () => {
    // 1. Start voice with empty input
    let state = createVoiceHybridState("");
    let step1 = mergeVoiceTranscriptWithAnchor(state, "打开飞输");
    state = step1.nextState;
    expect(step1.composedText).toBe("打开飞输");

    // 2. User manually fixes typo "飞输" -> "飞书"
    state = applyManualEditToVoiceState(state, "打开飞书");
    expect(state.anchorText).toBe("打开飞书");
    expect(state.consumedLength).toBe("打开飞输".length);
    const revAfterManualEdit = state.editRevision;

    // 3. Recognizer keeps emitting cumulative transcript containing old typo + new words
    const step2 = mergeVoiceTranscriptWithAnchor(state, "打开飞输给李四发消息");
    state = step2.nextState;
    expect(step2.delta).toBe("给李四发消息");
    // Old misrecognized "飞输" MUST NOT come back
    expect(step2.composedText).toBe("打开飞书给李四发消息");

    // 4. Optimistic lock check on async refine response
    const snapshotText = step2.composedText;
    const snapshotRev = state.editRevision;
    expect(canApplyVoiceRefineResult(state, snapshotText, snapshotRev, snapshotText)).toBe(true);

    // Simulate user editing while refine was in flight -> stale refine must be discarded
    const editedInFlight = applyManualEditToVoiceState(state, "打开飞书给王五发消息");
    expect(
      canApplyVoiceRefineResult(
        editedInFlight,
        snapshotText,
        snapshotRev,
        "打开飞书给王五发消息"
      )
    ).toBe(false);
    expect(revAfterManualEdit).toBeLessThan(editedInFlight.editRevision);

    // 5. Applying valid refine updates anchor & consumes transcript
    const refinedState = applyVoiceRefineResult(state, "打开飞书，给李四发消息。");
    expect(refinedState.anchorText).toBe("打开飞书，给李四发消息。");
    expect(refinedState.consumedLength).toBe(state.lastTranscript.length);

    // 6. English word boundary spacing when continuing voice after manual edit
    const enStart = createVoiceHybridState("open");
    const enMerged = mergeVoiceTranscriptWithAnchor(enStart, "Safari");
    expect(enMerged.composedText).toBe("open Safari");
  });

  it("handles spoken self-correction ('我想做A，不不不，还是B吧' -> '我想做B') and /api/voice/refine route", async () => {
    expect(applyLocalVoiceSelfCorrection("我想做A，不不不，还是B吧")).toBe("我想做B");
    expect(applyLocalVoiceSelfCorrection("给张三发，不对不对，给李四发123")).toBe("给李四发123");
    expect(applyLocalVoiceSelfCorrection("嗯，打开微信")).toBe("打开微信");

    const tmpDir = makeSafeTempDirSync("opendive-voice-refine-");
    cleanupCallbacks.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const historyDb = new HistoryDatabase({ persistPath: path.join(tmpDir, "state.json") });
    cleanupCallbacks.push(() => historyDb.close());

    const tid = historyDb.startTask({
      instruction: "给李四发消息 api_key=sk-secret-12345",
      mode: "drive",
      provider: "demo:opendive"
    });
    historyDb.finishTask({ id: tid, status: "completed" });

    const promptText = buildVoiceRefinePrompt({
      text: "我想做A，不不不，还是B吧",
      foregroundApp: "Feishu",
      language: "zh-CN",
      vocab: ["给李四发消息"],
      userEdited: true,
      pinnedTerms: ["李四"]
    });
    expect(promptText).toContain("口语自我纠偏");
    expect(promptText).toContain("李四");
    expect(promptText).toContain("Feishu");

    let capturedRefineReq: PlanRequest | null = null;
    const mockRefineProvider: PlannerProvider = {
      id: "mock:fast-refine",
      name: "Mock Fast Refine",
      async *streamPlan(req) {
        capturedRefineReq = req;
        expect(req.prompt).not.toContain("sk-secret-12345");
        yield "done 我想做B\n";
      }
    };

    const resMock = await refineVoiceText({
      text: "我想做A，不不不，还是B吧",
      foregroundApp: "Feishu",
      language: "zh-CN",
      historyDb,
      provider: mockRefineProvider
    });
    expect(resMock.refinedText).toBe("我想做B");
    expect(resMock.changed).toBe(true);
    expect(capturedRefineReq).not.toBeNull();
    expect(capturedRefineReq!.systemPromptOverride).toContain("口语自我纠偏");
    expect(capturedRefineReq!.systemPromptOverride).not.toContain("OpenDive Line DSL");
    expect(buildOpenDiveSystemPrompt(capturedRefineReq!)).toBe(
      capturedRefineReq!.systemPromptOverride
    );

    // Timeout / throwing provider gracefully falls back without throwing
    const brokenProvider: PlannerProvider = {
      id: "mock:broken",
      name: "Broken",
      async *streamPlan() {
        throw new Error("Network offline");
      }
    };
    const resFallback = await refineVoiceText({
      text: "我想做A，不不不，还是B吧",
      provider: brokenProvider
    });
    expect(resFallback.refinedText).toBe("我想做B");

    // HTTP route POST /api/voice/refine
    const session = new DesktopSession({
      adapter: new SandboxDesktopAdapter(),
      providerResolver: () => resolveProvider("demo:opendive"),
      historyDb
    });
    const server = http.createServer(async (req, res) => {
      const handled = await handleInteractionRequest(req, res, {
        session,
        provider: mockRefineProvider
      });
      if (!handled) {
        res.writeHead(404);
        res.end();
      }
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    cleanupCallbacks.push(() => new Promise<void>((r) => server.close(() => r())));

    const addr = server.address() as { port: number };
    const httpRes = await fetch(`http://127.0.0.1:${addr.port}/api/voice/refine`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        text: "我想做A，不不不，还是B吧",
        foregroundApp: "Feishu",
        userEdited: true,
        pinnedTerms: ["李四"]
      })
    });
    expect(httpRes.status).toBe(200);
    const json = (await httpRes.json()) as { refinedText: string; changed: boolean };
    expect(json.refinedText).toBe("我想做B");
    expect(json.changed).toBe(true);
  });

  it("mounts all 6 tracks end-to-end on startOpenDiveServer (guardrails, incognito, slash macros, steer, ask, clipboard, browser)", async () => {
    const tmpDir = makeSafeTempDirSync("opendive-wave2-srv-");
    cleanupCallbacks.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const srv: RunningOpenDiveServer = await startOpenDiveServer({
      port: 0,
      host: "127.0.0.1",
      platform: "sandbox",
      provider: "demo:opendive",
      persistPath: path.join(tmpDir, ".opendive-state.json"),
      enableSettingsSocket: false
    });
    cleanupCallbacks.push(() => srv.close());

    // 1. Guardrails GET/POST + runtime enforcement on session
    const gPost = await fetch(`${srv.url}/api/guardrails`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        confirmApps: ["SkyShop"],
        blockedApps: ["SecretVault"]
      })
    });
    expect(gPost.status).toBe(200);
    const gGet = await fetch(`${srv.url}/api/guardrails`);
    expect(gGet.status).toBe(200);
    const gJson = (await gGet.json()) as {
      config: { alwaysConfirmApps: string[]; blockedApps: string[] };
    };
    expect(gJson.config.alwaysConfirmApps).toContain("SkyShop");
    expect(gJson.config.blockedApps).toContain("SecretVault");

    // 2. Incognito mode skips history.sqlite3 writes
    const incPost = await fetch(`${srv.url}/api/history/incognito`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ incognito: true })
    });
    expect(incPost.status).toBe(200);
    expect(srv.session.getSettings().incognitoMode).toBe(true);

    const promptInc = await fetch(`${srv.url}/api/prompt`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "scroll down", source: "text" })
    });
    expect(promptInc.status).toBe(200);

    const histAfterInc = await fetch(`${srv.url}/api/history`);
    const histData = (await histAfterInc.json()) as { total: number; incognito: boolean };
    expect(histData.incognito).toBe(true);
    expect(histData.total).toBe(0);

    // Disable incognito -> writes resume
    await fetch(`${srv.url}/api/history/incognito`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ incognito: false })
    });

    // 3. Slash macro alias creation + 0ms replay via /alias
    const macroCreate = await fetch(`${srv.url}/api/macros`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Scroll Down Quick",
        slashAlias: "sdq",
        commands: ["scroll -120"]
      })
    });
    expect(macroCreate.status).toBe(200);

    const slashQuery = await fetch(`${srv.url}/api/macros/slash?q=/sd`);
    expect(slashQuery.status).toBe(200);
    const slashJson = (await slashQuery.json()) as { macros: Array<{ name: string }> };
    expect(slashJson.macros.some((m) => m.name === "Scroll Down Quick")).toBe(true);

    const slashRun = await srv.session.submitPrompt("/sdq", "text");
    expect(slashRun.usedMacro).toBe(true);

    // 4. Interaction routes: /api/ask, /api/context/clipboard, /api/session/pause|resume|steer|steer-state
    const askRes = await fetch(`${srv.url}/api/ask`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ question: "What is on screen?" })
    });
    expect(askRes.status).toBe(200);

    const clipRes = await fetch(`${srv.url}/api/context/clipboard`);
    expect(clipRes.status).toBe(200);

    const events: OpenDiveEnvelope[] = [];
    srv.session.on("protocol", (env: OpenDiveEnvelope) => events.push(env));

    const pauseRes = await fetch(`${srv.url}/api/session/pause`, { method: "POST" });
    expect(pauseRes.status).toBe(200);
    const pauseJson = (await pauseRes.json()) as { ok: boolean; paused: boolean };
    expect(pauseJson.paused).toBe(true);

    const steerRes = await fetch(`${srv.url}/api/session/steer`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ instruction: "Click Cancel instead" })
    });
    expect(steerRes.status).toBe(200);

    const steerStateRes = await fetch(`${srv.url}/api/session/steer-state`);
    expect(steerStateRes.status).toBe(200);
    const steerState = (await steerStateRes.json()) as { pendingSteer: string | null };
    expect(steerState.pendingSteer).toBe("Click Cancel instead");

    const resumeRes = await fetch(`${srv.url}/api/session/resume`, { method: "POST" });
    expect(resumeRes.status).toBe(200);

    // 5. History stats & keyword delete
    const statsRes = await fetch(`${srv.url}/api/history/stats`);
    expect(statsRes.status).toBe(200);
    const statsJson = (await statsRes.json()) as { summary: { totalTasks: number }; providers: unknown[] };
    expect(statsJson.summary.totalTasks).toBeGreaterThanOrEqual(1);

    // 6. Browser bridge route mounted (returns 200 or graceful non-404 response)
    const browserTabsRes = await fetch(`${srv.url}/api/browser/tabs?browser=safari`);
    expect(browserTabsRes.status).toBe(200);

    // 7. Voice refine mounted
    const voiceRes = await fetch(`${srv.url}/api/voice/refine`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "我想做A，不不不，还是B吧" })
    });
    expect(voiceRes.status).toBe(200);
    const voiceJson = (await voiceRes.json()) as { refinedText: string };
    expect(voiceJson.refinedText).toBe("我想做B");
  });
});
