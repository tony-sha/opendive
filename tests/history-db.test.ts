import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SandboxDesktopAdapter } from "../src/adapters/sandbox.js";
import {
  HistoryDatabase,
  MAX_STEP_THUMBNAIL_BYTES,
  resolveHistoryDbPath
} from "../src/core/history-db.js";
import { DesktopSession } from "../src/core/session.js";
import { makeSafeTempDirSync } from "../src/core/tmpdir.js";
import { buildOpenDiveSystemPrompt, type PlanRequest, type PlannerProvider } from "../src/providers/types.js";
import { startOpenDiveServer } from "../src/server/index.js";

const tmpDirs: string[] = [];

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Zero-Dependency SQLite History DB, Cross-Session Memory & REST Routes", () => {
  it("resolves history.sqlite3 path cleanly from persistPath, OPENDIVE_DATA_DIR, and OPENDIVE_HISTORY_DB", () => {
    expect(
      resolveHistoryDbPath({
        persistPath: "/tmp/od/.opendive-state.json",
        env: {}
      })
    ).toBe(path.resolve("/tmp/od/history.sqlite3"));

    expect(
      resolveHistoryDbPath({
        persistPath: "/tmp/od/.opendive-state.json",
        env: { OPENDIVE_DATA_DIR: "/tmp/custom-data" }
      })
    ).toBe(path.resolve("/tmp/custom-data/history.sqlite3"));

    expect(
      resolveHistoryDbPath({
        persistPath: "/tmp/od/.opendive-state.json",
        env: {
          OPENDIVE_DATA_DIR: "/tmp/custom-data",
          OPENDIVE_HISTORY_DB: "/tmp/explicit/my-history.sqlite3"
        }
      })
    ).toBe(path.resolve("/tmp/explicit/my-history.sqlite3"));
  });

  it("writes real SQLite history.sqlite3 with 0600 permissions, redacts secrets, paginates, searches, and enforces retention cap", () => {
    const dir = makeSafeTempDirSync("opendive-sqlite-");
    tmpDirs.push(dir);
    const dbPath = path.join(dir, "history.sqlite3");

    const db = new HistoryDatabase({ dbPath, maxTasks: 3 });
    expect(db.backend).toBe("sqlite");

    try {
      // Verify real SQLite header and 0600 permissions
      expect(fs.existsSync(dbPath)).toBe(true);
      const header = fs.readFileSync(dbPath).subarray(0, 15).toString("utf8");
      expect(header).toBe("SQLite format 3");
      const mode = fs.statSync(dbPath).mode & 0o777;
      expect(mode).toBe(0o600);

      // Insert 4 tasks -> retention cap 3 should drop the oldest
      const t1 = db.startTask({
        instruction: "Oldest task with sk-secret1234567890",
        mode: "drive",
        provider: "openai:gpt-4o",
        startedAt: 1000
      });
      db.recordStep({
        taskId: t1,
        stepIndex: 0,
        command: "text Bearer tok_abcdef123456",
        channel: "vision",
        latencyMs: 12.4,
        ok: true
      });
      db.finishTask({
        id: t1,
        status: "completed",
        finishedAt: 1100,
        accelHits: { instant: 0, axDirect: 0, visionFallback: 1 },
        summary: "Done api_key=mysecret999",
        dslCommands: ["text Bearer tok_abcdef123456"]
      });

      const t2 = db.startTask({
        instruction: "Open GitHub",
        mode: "drive",
        provider: "instant:fast-path",
        startedAt: 2000
      });
      db.recordStep({
        taskId: t2,
        stepIndex: 0,
        command: "open_url https://github.com",
        channel: "instant",
        latencyMs: 1.5,
        ok: true,
        detail: "open_url"
      });
      db.finishTask({
        id: t2,
        status: "completed",
        finishedAt: 2010,
        accelHits: { instant: 1, axDirect: 0, visionFallback: 0 },
        summary: "Opened GitHub",
        dslCommands: ["open_url https://github.com"]
      });

      const t3 = db.startTask({
        instruction: "Click Save button",
        mode: "drive",
        provider: "openai:gpt-4o",
        startedAt: 3000
      });
      db.recordStep({
        taskId: t3,
        stepIndex: 0,
        command: "click #1",
        channel: "ax_direct",
        latencyMs: 4.2,
        ok: true,
        detail: "ax-press"
      });
      db.finishTask({
        id: t3,
        status: "completed",
        finishedAt: 3050,
        accelHits: { instant: 0, axDirect: 1, visionFallback: 0 },
        summary: "Saved note for alice@example.com",
        dslCommands: ["click #1"]
      });

      const t4 = db.startTask({
        instruction: "Failed task",
        mode: "drive",
        provider: "openai:gpt-4o",
        startedAt: 4000
      });
      db.finishTask({
        id: t4,
        status: "failed",
        finishedAt: 4100,
        error: "api_key=leak_value_123 failed"
      });

      // Oldest task t1 was evicted by retention cap=3
      expect(db.getTask(t1)).toBeNull();
      expect(db.listTasks({ limit: 10 }).total).toBe(3);

      // Search + status filtering
      const searchRes = db.listTasks({ q: "Save" });
      expect(searchRes.total).toBe(1);
      expect(searchRes.tasks[0].id).toBe(t3);
      expect(searchRes.tasks[0].accelAx).toBe(1);
      expect(searchRes.tasks[0].summary).not.toContain("alice@example.com");
      expect(searchRes.tasks[0].summary).toContain("<redacted>");

      // Error secret redaction
      const failed = db.getTask(t4);
      expect(failed?.task.error).not.toContain("leak_value_123");
      expect(failed?.task.error).toContain("<redacted>");

      // Recent success summaries (only completed tasks, excludes failed t4)
      const memories = db.getRecentSuccessSummaries(3);
      expect(memories.map((m) => m.id)).toEqual([t3, t2]);

      // Delete single task
      expect(db.deleteTask(t2)).toBe(true);
      expect(db.getTask(t2)).toBeNull();
      expect(db.clearAll()).toBe(2);
      expect(db.listTasks().total).toBe(0);
    } finally {
      db.close();
    }
  });

  it("supports JSONL fallback backend with identical schema and persistence across restarts", () => {
    const dir = makeSafeTempDirSync("opendive-jsonl-");
    tmpDirs.push(dir);
    const dbPath = path.join(dir, "history.sqlite3");

    const db1 = new HistoryDatabase({ dbPath, forceJsonl: true });
    expect(db1.backend).toBe("jsonl");
    const id = db1.startTask({
      instruction: "Fallback test with sk-1234567890abcdef",
      mode: "drive",
      provider: "demo:opendive"
    });
    db1.recordStep({
      taskId: id,
      stepIndex: 0,
      command: "open 飞书",
      channel: "instant",
      latencyMs: 2.1,
      ok: true
    });
    db1.finishTask({
      id,
      status: "completed",
      accelHits: { instant: 1, axDirect: 0, visionFallback: 0 },
      summary: "Opened Feishu",
      dslCommands: ["open 飞书"]
    });
    db1.close();

    const jsonlFile = `${dbPath}.jsonl`;
    expect(fs.existsSync(jsonlFile)).toBe(true);
    expect(fs.statSync(jsonlFile).mode & 0o777).toBe(0o600);

    const db2 = new HistoryDatabase({ dbPath, forceJsonl: true });
    const loaded = db2.getTask(id);
    expect(loaded?.task.instruction).toContain("<redacted>");
    expect(loaded?.task.instruction).not.toContain("sk-1234567890abcdef");
    expect(loaded?.steps).toHaveLength(1);
    expect(loaded?.steps[0].channel).toBe("instant");
    db2.close();
  });

  it("injects recent completed task summaries into planner prompt when crossSessionMemory is enabled", async () => {
    const dir = makeSafeTempDirSync("opendive-mem-");
    tmpDirs.push(dir);
    const persistPath = path.join(dir, ".opendive-state.json");

    let seenMemoriesCount = 0;
    let seenSystemPrompt = "";
    const provider: PlannerProvider = {
      id: "test:mem",
      name: "Test Memory",
      async *streamPlan(req: PlanRequest) {
        seenMemoriesCount = req.recentTaskMemories?.length ?? 0;
        seenSystemPrompt = buildOpenDiveSystemPrompt(req);
        yield "done Checked recent context\n";
      }
    };

    const session = new DesktopSession({
      adapter: new SandboxDesktopAdapter(),
      providerResolver: () => provider,
      historyDb: new HistoryDatabase({ persistPath }),
      settings: { provider: "test:mem", crossSessionMemory: true }
    });

    await session.submitPrompt("打开 https://github.com", "text");
    await session.submitPrompt("Continue checking the opened repository", "text");

    expect(seenMemoriesCount).toBe(1);
    expect(seenSystemPrompt).toContain("Recent Completed Tasks (Cross-Session Memory)");
    expect(seenSystemPrompt).toContain("打开 https://github.com");
    session.getHistoryDb().close();
  });

  it("exposes /api/history REST endpoints including pagination, search, replay, save-macro, and delete", async () => {
    const dir = makeSafeTempDirSync("opendive-history-rest-");
    tmpDirs.push(dir);
    const persistPath = path.join(dir, ".opendive-state.json");

    const srv = await startOpenDiveServer({
      port: 0,
      platform: "sandbox",
      provider: "demo:opendive",
      persistPath,
      enableSettingsSocket: false
    });

    try {
      // 1. Run two tasks (one demo planner task, one zero-screenshot URL fast-path)
      const p1 = await fetch(`${srv.url}/api/prompt`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "Remove the duplicate charges" })
      });
      expect(p1.status).toBe(200);
      const p1Body = (await p1.json()) as { historyTaskId?: string };
      expect(p1Body.historyTaskId).toBeTruthy();

      const p2 = await fetch(`${srv.url}/api/prompt`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "打开 https://github.com" })
      });
      expect(p2.status).toBe(200);
      const p2Body = (await p2.json()) as { historyTaskId?: string };
      expect(p2Body.historyTaskId).toBeTruthy();

      // 2. Paginated list & search
      const listRes = await fetch(`${srv.url}/api/history?limit=1&offset=0`);
      expect(listRes.status).toBe(200);
      const listJson = (await listRes.json()) as {
        tasks: Array<{ id: string }>;
        total: number;
        stats: { totalTasks: number; accelInstant: number };
      };
      expect(listJson.total).toBe(2);
      expect(listJson.tasks).toHaveLength(1);
      expect(listJson.stats.totalTasks).toBe(2);
      expect(listJson.stats.accelInstant).toBeGreaterThanOrEqual(1);

      const searchRes = await fetch(`${srv.url}/api/history?q=duplicate`);
      const searchJson = (await searchRes.json()) as { tasks: Array<{ id: string }>; total: number };
      expect(searchJson.total).toBe(1);
      const dupId = searchJson.tasks[0].id;

      // 3. Detail with steps
      const detailRes = await fetch(`${srv.url}/api/history/${encodeURIComponent(dupId)}`);
      expect(detailRes.status).toBe(200);
      const detailJson = (await detailRes.json()) as {
        task: { id: string; dslCommands: string[] };
        steps: Array<{ command: string; channel: string }>;
      };
      expect(detailJson.task.id).toBe(dupId);
      expect(detailJson.steps.length).toBeGreaterThan(0);

      // 4. One-click save-macro from history
      const macroRes = await fetch(
        `${srv.url}/api/history/${encodeURIComponent(dupId)}/save-macro`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name: "History Duplicate Macro" })
        }
      );
      expect(macroRes.status).toBe(200);
      const macroJson = (await macroRes.json()) as {
        macro: { id: string; name: string; commands: string[] };
      };
      expect(macroJson.macro.name).toBe("History Duplicate Macro");
      expect(macroJson.macro.commands.length).toBeGreaterThan(0);

      // 5. One-click replay from history
      const replayRes = await fetch(
        `${srv.url}/api/history/${encodeURIComponent(dupId)}/replay`,
        { method: "POST" }
      );
      expect(replayRes.status).toBe(200);
      const replayJson = (await replayRes.json()) as { ok: boolean; okCount: number };
      expect(replayJson.ok).toBe(true);
      expect(replayJson.okCount).toBeGreaterThan(0);

      // 6. Delete single & clear all
      const delRes = await fetch(`${srv.url}/api/history/${encodeURIComponent(dupId)}`, {
        method: "DELETE"
      });
      expect(delRes.status).toBe(200);
      const missingRes = await fetch(`${srv.url}/api/history/${encodeURIComponent(dupId)}`);
      expect(missingRes.status).toBe(404);

      const clearRes = await fetch(`${srv.url}/api/history`, { method: "DELETE" });
      expect(clearRes.status).toBe(200);
      const afterClear = (await (await fetch(`${srv.url}/api/history`)).json()) as { total: number };
      expect(afterClear.total).toBe(0);
    } finally {
      await srv.close();
    }
  });

  it("runs idempotent ALTER TABLE migration on legacy history.sqlite3 without data loss", () => {
    const dir = makeSafeTempDirSync("opendive-legacy-sqlite-");
    tmpDirs.push(dir);
    const dbPath = path.join(dir, "history.sqlite3");

    const req = createRequire(import.meta.url);
    const { DatabaseSync } = req("node:sqlite") as typeof import("node:sqlite");
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE tasks (
        id TEXT PRIMARY KEY,
        instruction TEXT NOT NULL,
        mode TEXT NOT NULL,
        provider TEXT NOT NULL,
        status TEXT NOT NULL,
        started_at INTEGER NOT NULL,
        finished_at INTEGER,
        duration_ms REAL,
        turns INTEGER NOT NULL DEFAULT 0,
        accel_instant INTEGER NOT NULL DEFAULT 0,
        accel_ax INTEGER NOT NULL DEFAULT 0,
        accel_vision INTEGER NOT NULL DEFAULT 0,
        summary TEXT,
        error TEXT,
        dsl_commands_json TEXT NOT NULL DEFAULT '[]'
      );
      CREATE TABLE task_steps (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id TEXT NOT NULL,
        step_index INTEGER NOT NULL,
        command TEXT NOT NULL,
        channel TEXT NOT NULL,
        latency_ms REAL NOT NULL,
        ok INTEGER NOT NULL,
        detail TEXT,
        created_at INTEGER NOT NULL
      );
      INSERT INTO tasks (
        id, instruction, mode, provider, status, started_at, finished_at, duration_ms, turns,
        accel_instant, accel_ax, accel_vision, summary, error, dsl_commands_json
      ) VALUES (
        'hist_legacy_1', 'Legacy task', 'drive', 'openai:gpt-4o', 'completed', 1000, 1200, 200, 1,
        0, 1, 0, 'Legacy summary', NULL, '["click #1"]'
      );
      INSERT INTO task_steps (
        task_id, step_index, command, channel, latency_ms, ok, detail, created_at
      ) VALUES ('hist_legacy_1', 0, 'click #1', 'ax_direct', 4.5, 1, 'ax', 1050);
    `);
    legacy.close();

    // First open migrates schema safely; second open is idempotent
    const db1 = new HistoryDatabase({ dbPath });
    const migrated = db1.getTask("hist_legacy_1");
    expect(migrated?.task.instruction).toBe("Legacy task");
    expect(migrated?.task.inputTokens).toBe(0);
    expect(migrated?.task.outputTokens).toBe(0);
    expect(migrated?.task.estimatedCostUsd).toBe(0);
    expect(migrated?.task.incognito).toBe(false);
    expect(migrated?.steps[0].thumbnailDataUrl).toBeNull();
    db1.close();

    const db2 = new HistoryDatabase({ dbPath });
    expect(db2.getTask("hist_legacy_1")?.task.summary).toBe("Legacy summary");
    db2.close();
  });

  it("enforces <=35KB step thumbnails, incognito mode skip, keyword deletion, and model benchmark stats across SQLite & JSONL", () => {
    for (const forceJsonl of [false, true]) {
      const dir = makeSafeTempDirSync(`opendive-v03-hist-${forceJsonl ? "jsonl" : "sqlite"}-`);
      tmpDirs.push(dir);
      const dbPath = path.join(dir, "history.sqlite3");
      const db = new HistoryDatabase({ dbPath, forceJsonl });

      try {
        const smallThumb = `data:image/jpeg;base64,${"A".repeat(1024)}`;
        const oversizedThumb = `data:image/jpeg;base64,${"B".repeat(MAX_STEP_THUMBNAIL_BYTES + 1024)}`;

        // Task 1: OpenAI completed with small + oversized thumbnails
        const t1 = db.startTask({
          instruction: "Send weekly report",
          mode: "drive",
          provider: "openai:gpt-4o",
          startedAt: 1000
        });
        db.recordStep({
          taskId: t1,
          stepIndex: 0,
          command: "click #1",
          channel: "ax_direct",
          latencyMs: 5,
          ok: true,
          thumbnailDataUrl: smallThumb
        });
        db.recordStep({
          taskId: t1,
          stepIndex: 1,
          command: "click 300 400",
          channel: "vision",
          latencyMs: 120,
          ok: true,
          thumbnailDataUrl: oversizedThumb
        });
        db.finishTask({
          id: t1,
          status: "completed",
          finishedAt: 1200,
          durationMs: 200,
          accelHits: { instant: 0, axDirect: 1, visionFallback: 1 },
          inputTokens: 1200,
          outputTokens: 300,
          estimatedCostUsd: 0.0125,
          summary: "Sent report"
        });

        const rec1 = db.getTask(t1);
        expect(rec1?.steps).toHaveLength(2);
        expect(rec1?.steps[0].thumbnailDataUrl).toBe(smallThumb);
        expect(rec1?.steps[1].thumbnailDataUrl).toBeNull(); // oversized auto-skipped

        // Task 2: OpenAI failed
        const t2 = db.startTask({
          instruction: "Deploy staging build",
          mode: "drive",
          provider: "openai:gpt-4o",
          startedAt: 2000
        });
        db.finishTask({
          id: t2,
          status: "failed",
          finishedAt: 2400,
          durationMs: 400,
          accelHits: { instant: 0, axDirect: 0, visionFallback: 2 },
          inputTokens: 800,
          outputTokens: 200,
          estimatedCostUsd: 0.0075,
          error: "Timeout waiting for staging"
        });

        // Task 3: Instant fast-path completed
        const t3 = db.startTask({
          instruction: "Open GitHub 100% ready",
          mode: "drive",
          provider: "instant:fast-path",
          startedAt: 3000
        });
        db.finishTask({
          id: t3,
          status: "completed",
          finishedAt: 3020,
          durationMs: 20,
          accelHits: { instant: 2, axDirect: 0, visionFallback: 0 },
          inputTokens: 0,
          outputTokens: 0,
          estimatedCostUsd: 0
        });

        // Incognito mode skips all task, step, and thumbnail writes
        db.setIncognito(true);
        const incogId = db.startTask({
          instruction: "Secret incognito prompt",
          mode: "drive",
          provider: "openai:gpt-4o"
        });
        db.recordStep({
          taskId: incogId,
          stepIndex: 0,
          command: "text secret",
          channel: "vision",
          latencyMs: 10,
          ok: true,
          thumbnailDataUrl: smallThumb
        });
        db.finishTask({
          id: incogId,
          status: "completed",
          inputTokens: 500,
          outputTokens: 100,
          estimatedCostUsd: 0.01
        });
        expect(db.getTask(incogId)).toBeNull();
        expect(db.listTasks().total).toBe(3);
        db.setIncognito(false);

        // Benchmark stats
        const bench = db.getModelBenchmarkStats();
        expect(bench.totalTasks).toBe(3);
        expect(bench.completedTasks).toBe(2);
        expect(bench.totalInputTokens).toBe(2000);
        expect(bench.totalOutputTokens).toBe(500);
        expect(bench.totalTokens).toBe(2500);
        expect(bench.totalEstimatedCostUsd).toBe(0.02);

        const openaiStat = bench.providers.find((p) => p.provider === "openai:gpt-4o")!;
        expect(openaiStat.taskCount).toBe(2);
        expect(openaiStat.completedCount).toBe(1);
        expect(openaiStat.successRate).toBe(0.5);
        expect(openaiStat.avgDurationMs).toBe(300);
        expect(openaiStat.totalTokens).toBe(2500);
        expect(openaiStat.totalEstimatedCostUsd).toBe(0.02);
        expect(openaiStat.accelRatios).toEqual({
          instant: 0,
          axDirect: 0.25,
          visionFallback: 0.75
        });

        // Keyword deletion handles literal % safely and leaves unrelated tasks intact
        expect(db.deleteTasksByKeyword("   ")).toBe(0);
        expect(db.deleteTasksByKeyword("100%")).toBe(1);
        expect(db.getTask(t3)).toBeNull();
        expect(db.listTasks().total).toBe(2);

        expect(db.deleteTasksByKeyword("STAGING")).toBe(1);
        expect(db.getTask(t2)).toBeNull();
        expect(db.listTasks().total).toBe(1);
      } finally {
        db.close();
      }
    }
  });

  it("exposes GET /api/history/stats, DELETE /api/history?q=..., and POST /api/history/incognito", async () => {
    const dir = makeSafeTempDirSync("opendive-history-v03-rest-");
    tmpDirs.push(dir);
    const persistPath = path.join(dir, ".opendive-state.json");

    const srv = await startOpenDiveServer({
      port: 0,
      platform: "sandbox",
      provider: "demo:opendive",
      persistPath,
      enableSettingsSocket: false
    });

    try {
      await fetch(`${srv.url}/api/prompt`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "Remove the duplicate charges" })
      });
      await fetch(`${srv.url}/api/prompt`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "打开 https://github.com" })
      });

      // Enable incognito and submit a task -> should NOT be recorded in history
      const incogRes = await fetch(`${srv.url}/api/history/incognito`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ incognito: true })
      });
      expect(incogRes.status).toBe(200);
      expect(await incogRes.json()).toEqual({ ok: true, incognito: true });

      await fetch(`${srv.url}/api/prompt`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "Incognito hidden prompt" })
      });

      const listAfterIncog = (await (await fetch(`${srv.url}/api/history`)).json()) as {
        total: number;
        incognito: boolean;
      };
      expect(listAfterIncog.incognito).toBe(true);
      expect(listAfterIncog.total).toBe(2);

      // GET /api/history/stats must not collide with /api/history/:id
      const statsRes = await fetch(`${srv.url}/api/history/stats`);
      expect(statsRes.status).toBe(200);
      const statsJson = (await statsRes.json()) as {
        totalTasks: number;
        providers: Array<{ provider: string; taskCount: number }>;
      };
      expect(statsJson.totalTasks).toBe(2);
      expect(statsJson.providers.length).toBeGreaterThanOrEqual(1);

      // DELETE /api/history?q=duplicate deletes only matching tasks
      const delKeywordRes = await fetch(`${srv.url}/api/history?q=duplicate`, {
        method: "DELETE"
      });
      expect(delKeywordRes.status).toBe(200);
      expect(await delKeywordRes.json()).toEqual({
        ok: true,
        deletedCount: 1,
        query: "duplicate"
      });

      const remaining = (await (await fetch(`${srv.url}/api/history`)).json()) as { total: number };
      expect(remaining.total).toBe(1);
    } finally {
      await srv.close();
    }
  });
});
