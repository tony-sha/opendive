import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildLeaderboardFromSuite,
  formatLeaderboardMarkdown,
  parseLiveMatrixArgs,
  runLiveEvalMatrix
} from "../eval/live-matrix.js";
import type { EvalBenchmarkSuite } from "../eval/runner.js";
import {
  AdaptiveModelRouter,
  classifyTaskComplexity,
  DEFAULT_ADAPTIVE_ROUTER_CONFIG,
  loadAdaptiveRouterConfig,
  normalizeAdaptiveRouterConfig,
  saveAdaptiveRouterConfig,
  type EvalLeaderboardReport
} from "../src/core/adaptive-router.js";
import { HistoryDatabase } from "../src/core/history-db.js";
import { makeSafeTempDirSync } from "../src/core/tmpdir.js";
import { handleRouterRoutesRequest } from "../src/server/router-routes.js";

const tempDirs: string[] = [];
const openDbs: HistoryDatabase[] = [];
const openServers: http.Server[] = [];

function createTempDir(prefix = "opendive-router-test-"): string {
  const dir = makeSafeTempDirSync(prefix);
  tempDirs.push(dir);
  return dir;
}

function seedHistoryTasks(
  db: HistoryDatabase,
  provider: string,
  count: number,
  successCount: number,
  durationMs: number,
  inputTokens: number,
  outputTokens: number,
  estimatedCostUsd: number
): void {
  for (let i = 0; i < count; i++) {
    const ok = i < successCount;
    const taskId = db.startTask({
      instruction: `Test task ${i} for ${provider}`,
      mode: "drive",
      provider
    });
    db.finishTask({
      id: taskId,
      status: ok ? "completed" : "failed",
      durationMs,
      turns: ok ? 1 : 3,
      summary: ok ? "Done" : "Failed",
      inputTokens,
      outputTokens,
      estimatedCostUsd
    });
  }
}

async function startTestRouterServer(options: {
  dataDir: string;
  historyDb: HistoryDatabase;
  availableProviders?: string[];
  currentProvider?: string;
}): Promise<{ baseUrl: string; server: http.Server }> {
  const persistPath = path.join(options.dataDir, ".opendive-state.json");
  const server = http.createServer(async (req, res) => {
    const handled = await handleRouterRoutesRequest(req, res, {
      persistPath,
      historyDb: options.historyDb,
      availableProviders: options.availableProviders,
      session: {
        getSettings: () => ({
          launcherShortcut: "Control+Space",
          stopShortcut: "Escape+Escape",
          modelSpeed: "Fastest",
          cursorSpeed: "Fast",
          mode: "drive",
          language: "zh-CN",
          provider: options.currentProvider ?? "demo:fast",
          fallbackProvider: "demo:accurate",
          autoEscalate: true,
          maxFps: 30,
          overlayColor: "#38bdf8",
          drawCursorInVideo: true,
          privacyShield: true,
          autoReview: true,
          speakReplies: false,
          continuousVoice: false,
          showCommands: false,
          startWithHost: true,
          clickQuietPeriodMs: 35,
          textEventDelayMs: 14,
          maxTurns: 8
        }),
        getLastSnapshot: () => null,
        getStore: () => ({ getPersistPath: () => persistPath }),
        getHistoryDb: () => options.historyDb
      }
    });
    if (!handled) {
      res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "Not Found" }));
    }
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  openServers.push(server);
  const addr = server.address() as { port: number };
  return { baseUrl: `http://127.0.0.1:${addr.port}`, server };
}

afterEach(async () => {
  while (openServers.length > 0) {
    const s = openServers.pop()!;
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
  while (openDbs.length > 0) {
    openDbs.pop()!.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("AdaptiveModelRouter & Cross-Model Live Eval", () => {
  it("persists router-config.json with 0600 permissions and conservative defaults", () => {
    const dir = createTempDir();
    const persistPath = path.join(dir, ".opendive-state.json");

    const initial = loadAdaptiveRouterConfig({ persistPath });
    expect(initial).toEqual(DEFAULT_ADAPTIVE_ROUTER_CONFIG);
    expect(initial.enabled).toBe(false);

    const saved = saveAdaptiveRouterConfig(
      {
        enabled: true,
        strategy: "highest_accuracy",
        minSamplesForLearning: 5,
        autoEscalateOnStall: false
      },
      { persistPath }
    );

    expect(saved.path).toBe(path.join(dir, "router-config.json"));
    expect(fs.existsSync(saved.path!)).toBe(true);
    const mode = fs.statSync(saved.path!).mode & 0o777;
    expect(mode).toBe(0o600);

    const reloaded = loadAdaptiveRouterConfig({ persistPath });
    expect(reloaded).toEqual({
      enabled: true,
      strategy: "highest_accuracy",
      minSamplesForLearning: 5,
      autoEscalateOnStall: false
    });

    const sanitized = normalizeAdaptiveRouterConfig({
      enabled: "yes" as unknown as boolean,
      strategy: "invalid" as unknown as "balanced",
      minSamplesForLearning: -10
    });
    expect(sanitized).toEqual(DEFAULT_ADAPTIVE_ROUTER_CONFIG);
  });

  it("classifies instructions across all 4 complexity tiers in EN and ZH", () => {
    expect(classifyTaskComplexity("What is on the screen right now?")).toBe("trivial_ask");
    expect(classifyTaskComplexity("帮我总结一下当前页面内容")).toBe("trivial_ask");
    expect(
      classifyTaskComplexity("点击保存按钮", { isAsk: true, mode: "ask" })
    ).toBe("trivial_ask");

    expect(classifyTaskComplexity("切换到 GitHub 标签页")).toBe("browser_light");
    expect(classifyTaskComplexity("Reload the active tab")).toBe("browser_light");
    expect(
      classifyTaskComplexity("Scroll down a bit", { foregroundApp: "Google Chrome" })
    ).toBe("browser_light");

    expect(classifyTaskComplexity('在飞书搜索 Alice 并发送消息 "你好"')).toBe("standard_gui");
    expect(classifyTaskComplexity("Reply to Bob in Slack with LGTM")).toBe("standard_gui");
    expect(
      classifyTaskComplexity("填写表单收货地址并点击提交", { foregroundApp: "Google Chrome" })
    ).toBe("standard_gui");

    expect(
      classifyTaskComplexity("从 Chrome 表格导出账单，整理到 Notes，最后通过飞书发给团队")
    ).toBe("complex_cross_app");
    expect(
      classifyTaskComplexity(
        "Copy the invoice from Safari to Excel and then send a summary in Mail"
      )
    ).toBe("complex_cross_app");
  });

  it("scores candidates across all 4 strategies using HistoryDatabase stats and respects enabled flag", () => {
    const dir = createTempDir();
    const db = new HistoryDatabase({
      persistPath: path.join(dir, ".opendive-state.json"),
      forceJsonl: true
    });
    openDbs.push(db);

    // Seed 25 tasks for fast model (96% success, 2.1s, low cost)
    seedHistoryTasks(db, "openai:gpt-4o-mini", 25, 24, 2100, 600, 120, 0.0005);
    // Seed 10 tasks for balanced model (90% success, 3.2s, medium cost)
    seedHistoryTasks(db, "openai:gpt-4o", 10, 9, 3200, 1500, 300, 0.004);
    // Seed 10 tasks for accurate model (100% success, 5.5s, higher cost)
    seedHistoryTasks(db, "anthropic:claude-sonnet-4-20250514", 10, 10, 5500, 2600, 500, 0.015);

    const candidates = [
      "openai:gpt-4o-mini",
      "openai:gpt-4o",
      "anthropic:claude-sonnet-4-20250514"
    ];

    // Disabled by default: keeps currentProvider, changed = false
    const disabledRouter = new AdaptiveModelRouter({
      historyDb: db,
      config: { enabled: false, strategy: "highest_accuracy", minSamplesForLearning: 3 }
    });
    const disabledRec = disabledRouter.recommendModel({
      instruction: "从 Chrome 导出表格并发送到飞书",
      availableProviders: candidates,
      currentProvider: "openai:gpt-4o"
    });
    expect(disabledRec.enabled).toBe(false);
    expect(disabledRec.changed).toBe(false);
    expect(disabledRec.selectedProvider).toBe("openai:gpt-4o");
    expect(disabledRec.recommendedProvider).toBe("anthropic:claude-sonnet-4-20250514");

    // Enabled: test each of the 4 strategies
    const router = new AdaptiveModelRouter({
      historyDb: db,
      config: { enabled: true, strategy: "fastest", minSamplesForLearning: 3 }
    });

    const fastestRec = router.recommendModel({
      instruction: "帮我看看屏幕上有什么报错？",
      availableProviders: candidates,
      currentProvider: "openai:gpt-4o"
    });
    expect(fastestRec.complexity).toBe("trivial_ask");
    expect(fastestRec.selectedProvider).toBe("openai:gpt-4o-mini");
    expect(fastestRec.changed).toBe(true);
    expect(fastestRec.reason).toContain("96%");
    expect(fastestRec.reason).toContain("2.1s");
    expect(fastestRec.scores).toHaveLength(3);

    router.updateConfig({ strategy: "lowest_cost" });
    const costRec = router.recommendModel({
      instruction: "Reply to Bob in Slack",
      availableProviders: candidates,
      currentProvider: "anthropic:claude-sonnet-4-20250514"
    });
    expect(costRec.selectedProvider).toBe("openai:gpt-4o-mini");
    expect(costRec.changed).toBe(true);

    router.updateConfig({ strategy: "highest_accuracy" });
    const accRec = router.recommendModel({
      instruction: "Click Submit button",
      availableProviders: candidates,
      currentProvider: "openai:gpt-4o-mini"
    });
    expect(accRec.selectedProvider).toBe("anthropic:claude-sonnet-4-20250514");
    expect(accRec.changed).toBe(true);

    router.updateConfig({ strategy: "balanced" });
    const balancedAsk = router.recommendModel({
      instruction: "Explain what is on screen",
      availableProviders: candidates,
      currentProvider: "openai:gpt-4o"
    });
    expect(balancedAsk.complexity).toBe("trivial_ask");
    expect(balancedAsk.selectedProvider).toBe("openai:gpt-4o-mini");

    const balancedComplex = router.recommendModel({
      instruction: "从 Chrome 导出表格数据，整理到 Notes，最后发飞书消息",
      availableProviders: candidates,
      currentProvider: "openai:gpt-4o-mini"
    });
    expect(balancedComplex.complexity).toBe("complex_cross_app");

    // When fast model has a realistic reliability gap (76% vs 100%), balanced picks fast for trivial_ask
    // and escalates to accurate for complex_cross_app
    const db2Dir = createTempDir();
    const db2 = new HistoryDatabase({
      persistPath: path.join(db2Dir, ".opendive-state.json"),
      forceJsonl: true
    });
    openDbs.push(db2);
    seedHistoryTasks(db2, "openai:gpt-4o-mini", 25, 19, 1200, 600, 120, 0.0005); // 76%
    seedHistoryTasks(db2, "anthropic:claude-sonnet-4-20250514", 10, 10, 4200, 2200, 400, 0.012); // 100%

    const gapRouter = new AdaptiveModelRouter({
      historyDb: db2,
      config: { enabled: true, strategy: "balanced", minSamplesForLearning: 3 }
    });
    const gapAsk = gapRouter.recommendModel({
      instruction: "Explain what is on screen",
      availableProviders: ["openai:gpt-4o-mini", "anthropic:claude-sonnet-4-20250514"],
      currentProvider: "anthropic:claude-sonnet-4-20250514"
    });
    expect(gapAsk.complexity).toBe("trivial_ask");
    expect(gapAsk.selectedProvider).toBe("openai:gpt-4o-mini");

    const gapComplex = gapRouter.recommendModel({
      instruction: "从 Chrome 导出表格数据，整理到 Notes，最后发飞书消息",
      availableProviders: ["openai:gpt-4o-mini", "anthropic:claude-sonnet-4-20250514"],
      currentProvider: "openai:gpt-4o-mini"
    });
    expect(gapComplex.complexity).toBe("complex_cross_app");
    expect(gapComplex.selectedProvider).toBe("anthropic:claude-sonnet-4-20250514");
  });

  it("selects a higher-accuracy model on repeated stalls via selectEscalationModel", () => {
    const dir = createTempDir();
    const db = new HistoryDatabase({
      persistPath: path.join(dir, ".opendive-state.json"),
      forceJsonl: true
    });
    openDbs.push(db);

    seedHistoryTasks(db, "demo:fast", 5, 3, 900, 500, 100, 0.0003); // 60%
    seedHistoryTasks(db, "demo:balanced", 5, 4, 1800, 1000, 200, 0.0015); // 80%
    seedHistoryTasks(db, "demo:accurate", 5, 5, 4000, 2200, 400, 0.007); // 100%

    const router = new AdaptiveModelRouter({
      historyDb: db,
      config: { enabled: true, autoEscalateOnStall: true, minSamplesForLearning: 3 }
    });

    const noStall = router.selectEscalationModel({
      currentProvider: "demo:fast",
      availableProviders: ["demo:fast", "demo:balanced", "demo:accurate"],
      stallCount: 0
    });
    expect(noStall.changed).toBe(false);

    const escalate = router.selectEscalationModel({
      currentProvider: "demo:fast",
      availableProviders: ["demo:fast", "demo:balanced", "demo:accurate"],
      fallbackProvider: "demo:balanced",
      stallCount: 2
    });
    expect(escalate.changed).toBe(true);
    expect(escalate.selectedProvider).toBe("demo:accurate");
    expect(escalate.reason).toContain("demo:accurate");

    const alreadyBest = router.selectEscalationModel({
      currentProvider: "demo:accurate",
      availableProviders: ["demo:fast", "demo:balanced", "demo:accurate"],
      stallCount: 2
    });
    expect(alreadyBest.changed).toBe(false);
    expect(alreadyBest.selectedProvider).toBe("demo:accurate");

    router.updateConfig({ autoEscalateOnStall: false });
    const disabledEscalate = router.selectEscalationModel({
      currentProvider: "demo:fast",
      availableProviders: ["demo:fast", "demo:accurate"],
      stallCount: 3
    });
    expect(disabledEscalate.changed).toBe(false);
  });

  it("runs cross-model live eval matrix, builds EvalLeaderboardReport, and renders README Markdown", async () => {
    const parsed = parseLiveMatrixArgs([
      "--providers",
      "demo:fast,demo:balanced,demo:accurate",
      "--category",
      "ask",
      "--json",
      "--no-save"
    ]);
    expect(parsed.providers).toEqual(["demo:fast", "demo:balanced", "demo:accurate"]);
    expect(parsed.category).toBe("ask");
    expect(parsed.json).toBe(true);
    expect(parsed.noSave).toBe(true);

    const dir = createTempDir("opendive-matrix-");
    const leaderboardPath = path.join(dir, "eval-leaderboard.json");
    const latestEvalPath = path.join(dir, "eval-latest.json");

    const output = await runLiveEvalMatrix({
      providers: ["demo:fast", "demo:balanced", "demo:accurate"],
      category: "browser",
      persist: true,
      leaderboardPath,
      latestEvalPath
    });

    expect(fs.existsSync(leaderboardPath)).toBe(true);
    expect(fs.existsSync(latestEvalPath)).toBe(true);
    expect(output.leaderboard.models).toHaveLength(3);
    expect(output.leaderboard.scenarioCount).toBe(2);

    for (const model of output.leaderboard.models) {
      expect(model.passRate).toBe(1);
      expect(model.firstPassSuccessRate).toBe(1);
      expect(typeof model.avgTurns).toBe("number");
      expect(typeof model.p50LatencyMs).toBe("number");
      expect(typeof model.p95LatencyMs).toBe("number");
      expect(typeof model.totalTokens).toBe("number");
      expect(typeof model.estimatedCostUsd).toBe("number");
      expect(model.categoryScores.browser?.passed).toBe(2);
    }

    const md = output.leaderboard.markdown ?? formatLeaderboardMarkdown(output.leaderboard);
    expect(md).toContain("# OpenDive Cross-Model Live Eval Leaderboard");
    expect(md).toContain("| Rank | Provider | Mode | Pass Rate | First-Pass |");
    expect(md).toContain("## Category Pass-Rate Matrix");
    expect(md).toContain("`demo:fast`");
    expect(md).toContain("`demo:balanced`");
    expect(md).toContain("`demo:accurate`");

    // Verify ranking logic on heterogeneous mock suite
    const syntheticSuite: EvalBenchmarkSuite = {
      version: "0.3.0-eval",
      generatedAt: "2026-12-17T00:00:00.000Z",
      totalWallTimeMs: 300,
      providers: ["weak:model", "strong:model"],
      reports: [
        {
          provider: "weak:model",
          mode: "live",
          timestamp: "2026-12-17T00:00:00.000Z",
          totalScenarios: 10,
          passedScenarios: 6,
          failedScenarios: 4,
          firstPassScenarios: 5,
          passRate: 0.6,
          firstPassSuccessRate: 0.5,
          avgTurns: 2.5,
          avgLatencyMs: 900,
          p50LatencyMs: 850,
          p95LatencyMs: 1400,
          totalDurationMs: 9000,
          totalInputTokens: 4000,
          totalOutputTokens: 1000,
          totalTokens: 5000,
          totalEstimatedCostUsd: 0.01,
          accelHits: { instant: 2, axDirect: 2, visionFallback: 6 },
          accelStepRate: 0.4,
          zeroTurnRate: 0.2,
          byCategory: {} as EvalBenchmarkSuite["reports"][number]["byCategory"],
          results: []
        },
        {
          provider: "strong:model",
          mode: "live",
          timestamp: "2026-12-17T00:00:00.000Z",
          totalScenarios: 10,
          passedScenarios: 10,
          failedScenarios: 0,
          firstPassScenarios: 9,
          passRate: 1,
          firstPassSuccessRate: 0.9,
          avgTurns: 1.1,
          avgLatencyMs: 2100,
          p50LatencyMs: 2000,
          p95LatencyMs: 3200,
          totalDurationMs: 21000,
          totalInputTokens: 9000,
          totalOutputTokens: 2000,
          totalTokens: 11000,
          totalEstimatedCostUsd: 0.05,
          accelHits: { instant: 4, axDirect: 4, visionFallback: 2 },
          accelStepRate: 0.8,
          zeroTurnRate: 0.3,
          byCategory: {} as EvalBenchmarkSuite["reports"][number]["byCategory"],
          results: []
        }
      ]
    };

    const ranked = buildLeaderboardFromSuite(syntheticSuite);
    expect(ranked.models[0].provider).toBe("strong:model");
    expect(ranked.models[0].rank).toBe(1);
    expect(ranked.models[1].provider).toBe("weak:model");
    expect(ranked.models[1].rank).toBe(2);
  });

  it("exposes all 6 REST endpoints for router config, recommendation, profile, leaderboard, and eval run", async () => {
    const dir = createTempDir("opendive-router-http-");
    const db = new HistoryDatabase({
      persistPath: path.join(dir, ".opendive-state.json"),
      forceJsonl: true
    });
    openDbs.push(db);

    seedHistoryTasks(db, "demo:fast", 4, 4, 800, 400, 100, 0.0002);
    seedHistoryTasks(db, "demo:accurate", 4, 4, 3800, 1600, 300, 0.005);

    const { baseUrl } = await startTestRouterServer({
      dataDir: dir,
      historyDb: db,
      availableProviders: ["demo:fast", "demo:balanced", "demo:accurate"],
      currentProvider: "demo:balanced"
    });

    // 1. GET /api/router/config (defaults)
    const cfgGetRes = await fetch(`${baseUrl}/api/router/config`);
    expect(cfgGetRes.status).toBe(200);
    const cfgGetJson = (await cfgGetRes.json()) as {
      ok: boolean;
      config: typeof DEFAULT_ADAPTIVE_ROUTER_CONFIG;
    };
    expect(cfgGetJson.ok).toBe(true);
    expect(cfgGetJson.config.enabled).toBe(false);

    // 2. POST /api/router/config (invalid validation + valid save with 0600)
    const badPostRes = await fetch(`${baseUrl}/api/router/config`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ strategy: "nonexistent" })
    });
    expect(badPostRes.status).toBe(400);

    const cfgPostRes = await fetch(`${baseUrl}/api/router/config`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        enabled: true,
        strategy: "fastest",
        minSamplesForLearning: 3,
        autoEscalateOnStall: true
      })
    });
    expect(cfgPostRes.status).toBe(200);
    const cfgPostJson = (await cfgPostRes.json()) as {
      ok: boolean;
      config: typeof DEFAULT_ADAPTIVE_ROUTER_CONFIG;
      path: string;
    };
    expect(cfgPostJson.config.enabled).toBe(true);
    expect(cfgPostJson.config.strategy).toBe("fastest");
    expect(fs.statSync(cfgPostJson.path).mode & 0o777).toBe(0o600);

    // 3. GET /api/router/recommendation
    const recRes = await fetch(
      `${baseUrl}/api/router/recommendation?q=${encodeURIComponent("屏幕上有什么")}&app=${encodeURIComponent("Finder")}`
    );
    expect(recRes.status).toBe(200);
    const recJson = (await recRes.json()) as {
      ok: boolean;
      complexity: string;
      selectedProvider: string;
      scores: unknown[];
      reason: string;
    };
    expect(recJson.ok).toBe(true);
    expect(recJson.complexity).toBe("trivial_ask");
    expect(recJson.selectedProvider).toBe("demo:fast");
    expect(recJson.scores).toHaveLength(3);
    expect(recJson.reason.length).toBeGreaterThan(0);

    // 4. GET /api/eval/leaderboard before eval run -> graceful empty state
    const emptyLbRes = await fetch(`${baseUrl}/api/eval/leaderboard`);
    expect(emptyLbRes.status).toBe(200);
    const emptyLbJson = (await emptyLbRes.json()) as {
      ok: boolean;
      empty: boolean;
      leaderboard: null;
      models: unknown[];
    };
    expect(emptyLbJson.ok).toBe(true);
    expect(emptyLbJson.empty).toBe(true);
    expect(emptyLbJson.leaderboard).toBeNull();
    expect(emptyLbJson.models).toEqual([]);

    // 5. POST /api/eval/run -> writes eval-leaderboard.json & eval-latest.json
    const runEvalRes = await fetch(`${baseUrl}/api/eval/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        providers: ["demo:fast", "demo:balanced", "demo:accurate"],
        category: "ask"
      })
    });
    expect(runEvalRes.status).toBe(200);
    const runEvalJson = (await runEvalRes.json()) as {
      ok: boolean;
      leaderboard: EvalLeaderboardReport;
      models: EvalLeaderboardReport["models"];
      markdown: string;
      leaderboardPath: string;
      latestEvalPath: string;
    };
    expect(runEvalJson.ok).toBe(true);
    expect(runEvalJson.models).toHaveLength(3);
    expect(runEvalJson.markdown).toContain("# OpenDive Cross-Model Live Eval Leaderboard");
    expect(fs.existsSync(runEvalJson.leaderboardPath)).toBe(true);
    expect(fs.existsSync(runEvalJson.latestEvalPath)).toBe(true);

    // 6. GET /api/eval/leaderboard after eval run -> populated
    const lbRes = await fetch(`${baseUrl}/api/eval/leaderboard`);
    expect(lbRes.status).toBe(200);
    const lbJson = (await lbRes.json()) as {
      ok: boolean;
      empty: boolean;
      models: EvalLeaderboardReport["models"];
    };
    expect(lbJson.empty).toBe(false);
    expect(lbJson.models).toHaveLength(3);

    // 7. GET /api/router/profile -> returns learned history + eval profiles
    const profRes = await fetch(`${baseUrl}/api/router/profile`);
    expect(profRes.status).toBe(200);
    const profJson = (await profRes.json()) as {
      ok: boolean;
      totalHistoryTasks: number;
      leaderboardGeneratedAt: string | null;
      profiles: Array<{
        provider: string;
        historySamples: number;
        evalPassRate: number | null;
      }>;
    };
    expect(profJson.ok).toBe(true);
    expect(profJson.totalHistoryTasks).toBe(8);
    expect(profJson.leaderboardGeneratedAt).toBeTruthy();
    const fastProfile = profJson.profiles.find((p) => p.provider === "demo:fast");
    expect(fastProfile?.historySamples).toBe(4);
    expect(fastProfile?.evalPassRate).toBe(1);

    // 8. Unmatched route returns 404
    const notFoundRes = await fetch(`${baseUrl}/api/router/unknown`);
    expect(notFoundRes.status).toBe(404);
  });
});
