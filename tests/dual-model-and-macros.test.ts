import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SandboxDesktopAdapter } from "../src/adapters/sandbox.js";
import {
  matchMacroByPrompt,
  normalizeMacroTrigger,
  sanitizeMacroCommands,
  sanitizeMacroCommandsFromResults
} from "../src/core/macros.js";
import { DesktopSession } from "../src/core/session.js";
import { OpenDiveMemoryStore } from "../src/core/store.js";
import { makeSafeTempDirSync } from "../src/core/tmpdir.js";
import type { OpenDiveEnvelope } from "../src/core/types.js";
import type { PlanRequest, PlannerProvider } from "../src/providers/types.js";
import { startOpenDiveServer, type RunningOpenDiveServer } from "../src/server/index.js";

const tempDirs: string[] = [];
let srv: RunningOpenDiveServer | null = null;

function createTempPersistPath(): string {
  const dir = makeSafeTempDirSync("opendive-macros-test-");
  tempDirs.push(dir);
  return path.join(dir, ".opendive-state.json");
}

afterEach(async () => {
  if (srv) {
    await srv.close();
    srv = null;
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("P1 #5 Fast + Smart Dual-Model Auto Escalation", () => {
  it("escalates after 2 consecutive command-failure turns, switches back to primary, and resets for next task", async () => {
    const adapter = new SandboxDesktopAdapter();
    const callLog: Array<{ spec: string; prompt: string }> = [];

    let totalFastCalls = 0;
    const fastModel: PlannerProvider = {
      id: "fast:flash",
      name: "Fast Flash",
      async *streamPlan(req: PlanRequest) {
        callLog.push({ spec: "fast:flash", prompt: req.prompt });
        totalFastCalls += 1;
        if (totalFastCalls <= 2) {
          // Invalid command + continue -> command failure on turn 1 & turn 2
          yield "totally_invalid_cmd foo\ncontinue\n";
        } else {
          // Turn 4 (after smart rescue) & next task succeed
          yield "label Back on primary fast model\ndone\n";
        }
      }
    };

    const smartModel: PlannerProvider = {
      id: "smart:sol",
      name: "Smart Sol",
      async *streamPlan(req: PlanRequest) {
        callLog.push({ spec: "smart:sol", prompt: req.prompt });
        yield "move 538,120\nclick left 538,120\ncontinue\n";
      }
    };

    const session = new DesktopSession({
      adapter,
      providerResolver: (spec) => (spec === "smart:sol" ? smartModel : fastModel),
      settings: {
        provider: "fast:flash",
        fallbackProvider: "smart:sol",
        autoEscalate: true,
        maxTurns: 6
      }
    });

    const events: OpenDiveEnvelope[] = [];
    session.on("protocol", (ev: OpenDiveEnvelope) => events.push(ev));

    const res = await session.submitPrompt("Remove duplicate charges");
    expect(res.escalationsUsed).toBe(1);
    expect(res.modelsUsed).toEqual(["fast:flash", "smart:sol"]);

    // Turn 1 fast -> Turn 2 fast -> Turn 3 smart -> Turn 4 fast
    expect(callLog.map((c) => c.spec)).toEqual([
      "fast:flash",
      "fast:flash",
      "smart:sol",
      "fast:flash"
    ]);

    const escalatedEv = events.find((e) => e.type === "model.escalated");
    expect(escalatedEv).toBeDefined();
    expect(escalatedEv?.data.fromModel).toBe("fast:flash");
    expect(escalatedEv?.data.toModel).toBe("smart:sol");
    expect(String(escalatedEv?.data.label)).toMatch(/Stall detected, escalating to smart:sol/i);

    const history = session.getStore().getHistoryPage(0, 20).entries;
    const assistantEntries = history.filter((h) => h.role === "assistant");
    expect(assistantEntries.some((h) => h.model === "smart:sol" && h.escalated === true)).toBe(true);
    expect(assistantEntries.some((h) => h.model === "fast:flash" && h.escalated === false)).toBe(true);

    const telemetryEv = events.find((e) => e.type === "telemetry.report");
    expect(telemetryEv?.data.escalationsUsed).toBe(1);
    expect(telemetryEv?.data.modelsUsed).toEqual(["fast:flash", "smart:sol"]);

    // Next task starts cleanly on primary model
    callLog.length = 0;
    await session.submitPrompt("Another quick check");
    expect(callLog.map((c) => c.spec)).toEqual(["fast:flash"]);
    expect(session.getSettings().provider).toBe("fast:flash");
  });

  it("escalates on 2 consecutive turns with identical actions / unchanged screen (Chinese label)", async () => {
    const adapter = new SandboxDesktopAdapter();
    const calls: string[] = [];

    const stuckFast: PlannerProvider = {
      id: "fast:flash",
      name: "Fast Flash",
      async *streamPlan() {
        calls.push("fast:flash");
        // Click blank area repeatedly -> screen & frontmost window unchanged, identical action
        yield "click left 10,10\ncontinue\n";
      }
    };

    const smartSol: PlannerProvider = {
      id: "smart:sol",
      name: "Smart Sol",
      async *streamPlan() {
        calls.push("smart:sol");
        yield "click left 538,120\ndone\n";
      }
    };

    const session = new DesktopSession({
      adapter,
      providerResolver: (spec) => (spec === "smart:sol" ? smartSol : stuckFast),
      settings: {
        provider: "fast:flash",
        fallbackProvider: "smart:sol",
        autoEscalate: true,
        maxTurns: 5
      }
    });

    const events: OpenDiveEnvelope[] = [];
    session.on("protocol", (ev: OpenDiveEnvelope) => events.push(ev));

    const res = await session.submitPrompt("帮我点掉重复消费");
    expect(calls).toEqual(["fast:flash", "fast:flash", "smart:sol"]);
    expect(res.escalationsUsed).toBe(1);

    const escalatedEv = events.find((e) => e.type === "model.escalated");
    expect(String(escalatedEv?.data.label)).toContain("检测到卡顿，临时升级强模型破局");
  });

  it("immediately escalates on HTTP/stream error or empty/unparseable primary output and caps escalations at 2", async () => {
    const adapter = new SandboxDesktopAdapter();
    const calls: string[] = [];
    let smartCount = 0;

    const flakyFast: PlannerProvider = {
      id: "fast:flash",
      name: "Fast Flash",
      async *streamPlan() {
        calls.push("fast:flash");
        if (calls.filter((c) => c === "fast:flash").length === 1) {
          throw new Error("HTTP 504 Gateway Timeout");
        }
        // Empty / prose-only output on subsequent primary calls
        yield "Sorry, I cannot output DSL right now.";
      }
    };

    const smartModel: PlannerProvider = {
      id: "smart:sol",
      name: "Smart Sol",
      async *streamPlan() {
        calls.push("smart:sol");
        smartCount += 1;
        if (smartCount === 1) {
          yield "move 538,120\ncontinue\n";
        } else {
          yield "click left 538,120\ncontinue\n";
        }
      }
    };

    const session = new DesktopSession({
      adapter,
      providerResolver: (spec) => (spec === "smart:sol" ? smartModel : flakyFast),
      settings: {
        provider: "fast:flash",
        fallbackProvider: "smart:sol",
        autoEscalate: true,
        maxTurns: 4
      }
    });

    const res = await session.submitPrompt("Fix expenses");
    // Turn 1: fast throws -> smart runs (esc 1)
    // Turn 2: fast returns prose -> smart runs (esc 2)
    // Turn 3: fast returns prose -> cap reached (max 2), no 3rd escalation!
    expect(res.escalationsUsed).toBe(2);
    expect(calls).toEqual([
      "fast:flash",
      "smart:sol",
      "fast:flash",
      "smart:sol",
      "fast:flash"
    ]);
  });

  it("never escalates when autoEscalate is false or fallbackProvider equals primary provider", async () => {
    const adapter = new SandboxDesktopAdapter();
    let calls = 0;

    const provider: PlannerProvider = {
      id: "fast:flash",
      name: "Fast Flash",
      async *streamPlan() {
        calls += 1;
        yield "";
      }
    };

    // Case 1: same fallbackProvider as primary
    const sessionSame = new DesktopSession({
      adapter,
      providerResolver: () => provider,
      settings: {
        provider: "fast:flash",
        fallbackProvider: "fast:flash",
        autoEscalate: true
      }
    });
    const res1 = await sessionSame.submitPrompt("Test no self-escalation");
    expect(calls).toBe(1);
    expect(res1.escalationsUsed).toBe(0);

    // Case 2: autoEscalate disabled
    calls = 0;
    const sessionDisabled = new DesktopSession({
      adapter,
      providerResolver: () => provider,
      settings: {
        provider: "fast:flash",
        fallbackProvider: "smart:sol",
        autoEscalate: false
      }
    });
    const res2 = await sessionDisabled.submitPrompt("Test disabled escalation");
    expect(calls).toBe(1);
    expect(res2.escalationsUsed).toBe(0);
  });

  it("persists autoEscalate, fallbackProvider, somEnabled, and focusWindowCrop to .opendive-state.json without saving API keys", () => {
    const persistPath = createTempPersistPath();
    const store1 = new OpenDiveMemoryStore(persistPath);
    const session1 = new DesktopSession({
      adapter: new SandboxDesktopAdapter(),
      providerResolver: () => ({ id: "demo", name: "Demo", async *streamPlan() {} }),
      store: store1
    });

    session1.updateSettings({
      autoEscalate: false,
      fallbackProvider: "anthropic:claude-sonnet-4-20250514",
      somEnabled: false,
      focusWindowCrop: false,
      customApiKey: "sk-secret-do-not-persist"
    });

    const rawDisk = JSON.parse(fs.readFileSync(persistPath, "utf8")) as {
      settings?: Record<string, unknown>;
    };
    expect(rawDisk.settings?.customApiKey).toBeUndefined();
    expect(rawDisk.settings?.autoEscalate).toBe(false);
    expect(rawDisk.settings?.fallbackProvider).toBe("anthropic:claude-sonnet-4-20250514");

    const store2 = new OpenDiveMemoryStore(persistPath);
    const session2 = new DesktopSession({
      adapter: new SandboxDesktopAdapter(),
      providerResolver: () => ({ id: "demo", name: "Demo", async *streamPlan() {} }),
      store: store2
    });

    expect(session2.getSettings().autoEscalate).toBe(false);
    expect(session2.getSettings().fallbackProvider).toBe("anthropic:claude-sonnet-4-20250514");
    expect(session2.getSettings().somEnabled).toBe(false);
    expect(session2.getSettings().focusWindowCrop).toBe(false);
  });
});

describe("P1 #6 Local Macros / Replayable Workflows & REST API", () => {
  it("sanitizes DSL sequences (strips continue/done/failed/long sleeps) and matches bilingual triggers", () => {
    const cleaned = sanitizeMacroCommands([
      "# comment",
      "sleep 200",
      "move 538,120",
      "sleep 2500",
      "sleep 180",
      "sleep 320",
      "click left 538,120",
      "not_valid_dsl",
      "sleep 150",
      "continue wait next frame",
      "done all set"
    ]);
    expect(cleaned).toEqual(["move 538,120", "sleep 180", "click left 538,120"]);

    const fromResults = sanitizeMacroCommandsFromResults([
      { index: 0, raw: "move 538,120", ok: true, durationMs: 2 },
      { index: 1, raw: "click left 999,999", ok: false, reason: "Blocked", durationMs: 1 },
      { index: 2, raw: "click left 538,120", ok: true, durationMs: 3 },
      { index: 3, raw: "done", ok: true, durationMs: 1 }
    ]);
    expect(fromResults).toEqual(["move 538,120", "click left 538,120"]);

    expect(normalizeMacroTrigger("  清理，重复账单！ ")).toBe("清理重复账单");
    expect(normalizeMacroTrigger("Clean-Up Duplicates?")).toBe("cleanupduplicates");

    const macros = [
      {
        id: "mac_1",
        name: "去重报销单",
        triggers: ["清理重复账单", "Clean up duplicates"],
        commands: ["click left 538,120"],
        createdAt: 1,
        updatedAt: 1,
        runCount: 0
      }
    ];
    expect(matchMacroByPrompt("清理重复账单！", macros)?.id).toBe("mac_1");
    expect(matchMacroByPrompt("  clean up, duplicates? ", macros)?.id).toBe("mac_1");
    expect(matchMacroByPrompt("去重 报销单", macros)?.id).toBe("mac_1");
    expect(matchMacroByPrompt("unrelated prompt", macros)).toBeNull();
  });

  it("saves completed tasks as macros, replays with zero LLM calls, persists to disk, and enforces Safety Gate", async () => {
    const persistPath = createTempPersistPath();
    const adapter = new SandboxDesktopAdapter();
    let llmCalls = 0;

    const planner: PlannerProvider = {
      id: "fast:flash",
      name: "Fast Flash",
      async *streamPlan() {
        llmCalls += 1;
        if (llmCalls === 1) {
          yield "label Removing duplicates\nmove 538,120\nsleep 2500\nclick left 538,120\ncontinue\n";
        } else {
          yield "bad_cmd\ndone completed\n";
        }
      }
    };

    const store = new OpenDiveMemoryStore(persistPath);
    const session = new DesktopSession({
      adapter,
      providerResolver: () => planner,
      store,
      settings: { provider: "fast:flash", autoEscalate: false }
    });

    // Run normal task -> cleans & records lastCommands
    const taskRes = await session.submitPrompt("清理重复消费");
    expect(llmCalls).toBe(2);

    const savedTask = store.getTask(taskRes.taskId);
    expect(savedTask?.state).toBe("completed");
    expect(savedTask?.lastCommands).toEqual([
      "label Removing duplicates",
      "move 538,120",
      "click left 538,120"
    ]);

    // Convert completed task to macro
    const macro = session.saveTaskAsMacro(taskRes.taskId, {
      name: "一键去重",
      triggers: ["清理重复消费", "dedupe expenses"]
    });
    expect(macro.commands).toEqual([
      "label Removing duplicates",
      "move 538,120",
      "click left 538,120"
    ]);

    // Reset sandbox and trigger macro via prompt -> zero LLM calls!
    adapter.reset();
    const macroPromptRes = await session.submitPrompt("Dedupe Expenses!");
    expect(macroPromptRes.usedMacro).toBe(true);
    expect(macroPromptRes.usedInstant).toBe(false);
    expect(macroPromptRes.macroId).toBe(macro.id);
    expect(llmCalls).toBe(2); // Still 2: LLM was NOT called for macro replay!

    const remainingDuplicates = adapter
      .getCustomState()
      .spreadsheetRows as Array<{ duplicate?: boolean; deleted?: boolean }>;
    expect(remainingDuplicates.filter((r) => r.duplicate && !r.deleted)).toHaveLength(0);

    const updatedMacro = store.getMacro(macro.id);
    expect(updatedMacro?.runCount).toBe(1);
    expect(updatedMacro?.lastRunAt).toBeTypeOf("number");

    // Verify Safety Gate: Privacy Shield blocks macro commands when Bitwarden is focused
    await adapter.focusWindow("win_vault");
    const blockedRes = await session.runMacro(macro.id);
    expect(
      blockedRes.results.some(
        (r) => !r.ok && /Secure Input|Privacy Shield/i.test(r.reason ?? "")
      )
    ).toBe(true);

    // Verify Auto-Review confirm gate still triggers during macro replay
    await adapter.focusWindow("win_browser");
    const riskyMacro = store.saveMacro({
      name: "Quick Buy",
      triggers: ["quick buy"],
      commands: ["click left 1118,374"]
    });
    const runPromise = session.runMacro(riskyMacro.id);
    // Wait a tick for confirm ring to appear, then cancel it
    await new Promise((r) => setTimeout(r, 40));
    expect(session.getOverlayState().pendingConfirm).not.toBeNull();
    session.resolveConfirm(false, "test_cancel");
    const riskyRes = await runPromise;
    expect(riskyRes.results[0].ok).toBe(false);
    expect(adapter.getCustomState().browserOrderPlaced).toBe(false);

    // Verify persistence across reload & backward compatibility with legacy JSON missing macros
    const reloadedStore = new OpenDiveMemoryStore(persistPath);
    expect(reloadedStore.listMacros().length).toBe(2);

    const legacyPath = createTempPersistPath();
    fs.writeFileSync(
      legacyPath,
      JSON.stringify({
        nextTaskId: 2,
        nextCursor: 2,
        activeTaskId: null,
        tasks: [],
        history: [],
        vfsNotes: [],
        activityByHour: {}
      }),
      "utf8"
    );
    const legacyStore = new OpenDiveMemoryStore(legacyPath);
    expect(legacyStore.listMacros()).toEqual([]);
  }, 15_000);

  it("exposes REST API endpoints (/api/macros, /api/tasks/:id/save-macro, /api/macros/:id/run, DELETE, /api/state)", async () => {
    const persistPath = createTempPersistPath();
    srv = await startOpenDiveServer({
      port: 0,
      platform: "sandbox",
      persistPath,
      enableSettingsSocket: false
    });

    // Execute a task via /api/prompt first
    const promptRes = await fetch(`${srv.url}/api/prompt`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "Remove the duplicate charges" })
    });
    expect(promptRes.status).toBe(200);
    const promptBody = (await promptRes.json()) as { taskId: number };

    // Save task as macro
    const saveTaskRes = await fetch(`${srv.url}/api/tasks/${promptBody.taskId}/save-macro`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Clean Q4 Duplicates",
        triggers: ["clean q4", "清理Q4重复"]
      })
    });
    expect(saveTaskRes.status).toBe(200);
    const savedBody = (await saveTaskRes.json()) as {
      macro: { id: string; name: string; commands: string[]; runCount: number };
    };
    expect(savedBody.macro.name).toBe("Clean Q4 Duplicates");
    expect(savedBody.macro.commands.length).toBeGreaterThan(0);

    // Create a custom macro via POST /api/macros
    const createRes = await fetch(`${srv.url}/api/macros`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Scroll Check",
        triggers: ["scroll check"],
        commands: ["scroll 120", "sleep 200", "scroll -120"],
        description: "Quick scroll test"
      })
    });
    expect(createRes.status).toBe(200);
    const createBody = (await createRes.json()) as { macro: { id: string } };

    // List macros via GET /api/macros & GET /api/state
    const listRes = await fetch(`${srv.url}/api/macros`);
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { macros: Array<{ id: string }> };
    expect(listBody.macros).toHaveLength(2);

    const stateRes = await fetch(`${srv.url}/api/state`);
    expect(stateRes.status).toBe(200);
    const stateBody = (await stateRes.json()) as { macros: Array<{ id: string }> };
    expect(stateBody.macros).toHaveLength(2);

    // Run macro via POST /api/macros/:id/run
    const runRes = await fetch(`${srv.url}/api/macros/${createBody.macro.id}/run`, {
      method: "POST"
    });
    expect(runRes.status).toBe(200);
    const runBody = (await runRes.json()) as {
      macro: { runCount: number };
      okCount: number;
    };
    expect(runBody.macro.runCount).toBe(1);
    expect(runBody.okCount).toBe(3);

    // Delete macro via DELETE /api/macros/:id
    const delRes = await fetch(`${srv.url}/api/macros/${createBody.macro.id}`, {
      method: "DELETE"
    });
    expect(delRes.status).toBe(200);

    const afterDelRes = await fetch(`${srv.url}/api/macros`);
    const afterDelBody = (await afterDelRes.json()) as { macros: Array<{ id: string }> };
    expect(afterDelBody.macros).toHaveLength(1);

    // 404 checks
    const missingRun = await fetch(`${srv.url}/api/macros/nonexistent/run`, { method: "POST" });
    expect(missingRun.status).toBe(404);
    const missingTaskSave = await fetch(`${srv.url}/api/tasks/99999/save-macro`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}"
    });
    expect(missingTaskSave.status).toBe(404);
  }, 15_000);
});
