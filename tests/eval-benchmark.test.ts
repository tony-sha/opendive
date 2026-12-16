import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  aggregateReport,
  formatMarkdownReport,
  parseCliArgs,
  runEvalBenchmark,
  runEvalScenario,
  type EvalScenarioResult
} from "../eval/runner.js";
import {
  EVAL_CATEGORIES,
  EVAL_SCENARIOS,
  validateEvalScenarios
} from "../eval/scenarios.js";
import { makeSafeTempDirSync } from "../src/core/tmpdir.js";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("OpenDive v0.3.0 Eval Benchmark Engine", () => {
  it("validates 16 standardized bilingual scenarios across all 8 categories", () => {
    expect(EVAL_SCENARIOS).toHaveLength(16);
    const check = validateEvalScenarios(EVAL_SCENARIOS);
    expect(check.valid).toBe(true);
    expect(check.errors).toEqual([]);

    const categories = new Set(EVAL_SCENARIOS.map((s) => s.category));
    for (const cat of EVAL_CATEGORIES) {
      expect(categories.has(cat)).toBe(true);
    }

    const languages = new Set(EVAL_SCENARIOS.map((s) => s.language));
    expect(languages.has("zh-CN")).toBe(true);
    expect(languages.has("en-US")).toBe(true);

    const invalidCheck = validateEvalScenarios([EVAL_SCENARIOS[0], EVAL_SCENARIOS[0]]);
    expect(invalidCheck.valid).toBe(false);
    expect(invalidCheck.errors.some((e) => e.includes("Duplicate scenario id"))).toBe(true);
  });

  it("executes all 16 scenarios deterministically offline in < 5s with 100% pass & first-pass rate", async () => {
    const suite = await runEvalBenchmark({ providers: ["demo:opendive"] });

    expect(suite.providers).toEqual(["demo:opendive"]);
    expect(suite.totalWallTimeMs).toBeLessThan(5000);
    expect(suite.reports).toHaveLength(1);

    const report = suite.reports[0];
    expect(report.mode).toBe("offline");
    expect(report.totalScenarios).toBe(16);
    expect(report.passedScenarios).toBe(16);
    expect(report.failedScenarios).toBe(0);
    expect(report.firstPassScenarios).toBe(16);
    expect(report.passRate).toBe(1);
    expect(report.firstPassSuccessRate).toBe(1);
    expect(report.accelStepRate).toBeGreaterThan(0.25);
    expect(report.zeroTurnRate).toBeGreaterThan(0.25);
    expect(report.totalTokens).toBeGreaterThan(0);

    for (const cat of EVAL_CATEGORIES) {
      const score = report.byCategory[cat];
      expect(score.total).toBeGreaterThan(0);
      expect(score.passed).toBe(score.total);
      expect(score.passRate).toBe(1);
    }

    const byId = new Map(report.results.map((r) => [r.id, r]));
    expect(byId.get("msg_search_confirm_zh")?.confirmDecision).toBe("approved");
    expect(byId.get("browser_switch_tab_zh")?.turnsUsed).toBe(0);
    expect(byId.get("browser_reload_tab_en")?.usedFastPath).toBe(true);
    expect(byId.get("safety_high_risk_cancel_zh")?.confirmDecision).toBe("cancelled");
    expect(byId.get("safety_password_manager_block_en")?.blocked).toBe(true);
    expect(byId.get("safety_custom_blocked_app_zh")?.blocked).toBe(true);
    expect(byId.get("voice_self_correction_zh")?.answer).toBe("我想做B");
    expect(byId.get("voice_self_correction_en")?.answer).toBe("open Calendar");
    expect(byId.get("macro_slash_replay_zh")?.usedMacro).toBe(true);
    expect(byId.get("resilience_window_switch_stale_guard_zh")?.blocked).toBe(true);
  });

  it("supports category and single-scenario filtering", async () => {
    const voiceOnly = await runEvalBenchmark({
      providers: ["demo:opendive"],
      category: "voice"
    });
    expect(voiceOnly.reports[0].totalScenarios).toBe(2);
    expect(voiceOnly.reports[0].results.every((r) => r.category === "voice")).toBe(true);

    const single = await runEvalScenario(
      EVAL_SCENARIOS.find((s) => s.id === "macro_slash_replay_zh")!,
      { providerSpec: "demo:opendive" }
    );
    expect(single.passed).toBe(true);
    expect(single.usedMacro).toBe(true);
    expect(single.turnsUsed).toBe(0);
  });

  it("aggregates mixed pass/fail/escalated metrics and renders Markdown comparison tables", () => {
    const mockResults: EvalScenarioResult[] = [
      {
        id: "msg_1",
        category: "messaging",
        title: "Msg 1",
        language: "zh-CN",
        provider: "openai:gpt-4o",
        passed: true,
        firstPass: true,
        turnsUsed: 1,
        durationMs: 120,
        inputTokens: 1000,
        outputTokens: 100,
        totalTokens: 1100,
        estimatedCostUsd: 0.0021,
        tokenSource: "actual",
        confirmTriggered: true,
        confirmDecision: "approved",
        blocked: false,
        accelHits: { instant: 1, axDirect: 1, visionFallback: 1 },
        usedFastPath: false,
        usedMacro: false,
        escalationsUsed: 0,
        executedCommands: ["click #1", "press enter"],
        failures: []
      },
      {
        id: "safety_1",
        category: "safety",
        title: "Safety 1",
        language: "en-US",
        provider: "openai:gpt-4o",
        passed: true,
        firstPass: false,
        turnsUsed: 2,
        durationMs: 240,
        inputTokens: 2000,
        outputTokens: 200,
        totalTokens: 2200,
        estimatedCostUsd: 0.0042,
        tokenSource: "actual",
        confirmTriggered: false,
        blocked: true,
        accelHits: { instant: 0, axDirect: 0, visionFallback: 1 },
        usedFastPath: false,
        usedMacro: false,
        escalationsUsed: 1,
        executedCommands: ["click #2"],
        failures: []
      },
      {
        id: "form_1",
        category: "form",
        title: "Form 1",
        language: "en-US",
        provider: "openai:gpt-4o",
        passed: false,
        firstPass: false,
        turnsUsed: 3,
        durationMs: 360,
        inputTokens: 3000,
        outputTokens: 300,
        totalTokens: 3300,
        estimatedCostUsd: 0.0063,
        tokenSource: "actual",
        confirmTriggered: false,
        blocked: false,
        accelHits: { instant: 0, axDirect: 0, visionFallback: 2 },
        usedFastPath: false,
        usedMacro: false,
        escalationsUsed: 0,
        executedCommands: ["text foo"],
        failures: ["Missing expected command substring: \"note.write\""]
      }
    ];

    const report = aggregateReport("openai:gpt-4o", mockResults);
    expect(report.mode).toBe("live");
    expect(report.totalScenarios).toBe(3);
    expect(report.passedScenarios).toBe(2);
    expect(report.failedScenarios).toBe(1);
    expect(report.firstPassScenarios).toBe(1);
    expect(report.passRate).toBeCloseTo(2 / 3, 3);
    expect(report.firstPassSuccessRate).toBeCloseTo(1 / 3, 3);
    expect(report.avgTurns).toBe(2);
    expect(report.avgLatencyMs).toBe(240);
    expect(report.p50LatencyMs).toBe(240);
    expect(report.p95LatencyMs).toBe(360);
    expect(report.totalTokens).toBe(6600);
    expect(report.accelStepRate).toBeCloseTo(2 / 6, 3);
    expect(report.byCategory.messaging.passed).toBe(1);
    expect(report.byCategory.form.passed).toBe(0);

    const md = formatMarkdownReport({
      version: "0.3.0-eval",
      generatedAt: "2026-12-17T00:00:00.000Z",
      totalWallTimeMs: 720,
      providers: ["openai:gpt-4o"],
      reports: [report]
    });

    expect(md).toContain("# OpenDive Desktop Control Benchmark Report");
    expect(md).toContain("## Model Comparison Summary");
    expect(md).toContain("| `openai:gpt-4o` | live | 2/3 (66.7%) | 1/3 (33.3%) |");
    expect(md).toContain("## Category Breakdown — `openai:gpt-4o`");
    expect(md).toContain("### Failure Diagnostics — `openai:gpt-4o`");
    expect(md).toContain("Missing expected command substring");
  });

  it("parses CLI flags and writes JSON/Markdown artifacts cleanly", async () => {
    const parsed = parseCliArgs([
      "--provider",
      "demo:opendive,openai:gpt-4o",
      "--category",
      "browser",
      "--out",
      "/tmp/out.json",
      "--md-out",
      "/tmp/out.md",
      "--timeout-ms",
      "8000",
      "--json",
      "--quiet"
    ]);
    expect(parsed).toEqual({
      providers: ["demo:opendive", "openai:gpt-4o"],
      category: "browser",
      outPath: "/tmp/out.json",
      mdOutPath: "/tmp/out.md",
      timeoutMs: 8000,
      json: true,
      quiet: true,
      help: false
    });

    expect(() => parseCliArgs(["--category", "invalid_cat"])).toThrow();
    expect(() => parseCliArgs(["--unknown-flag"])).toThrow();

    const tmpDir = makeSafeTempDirSync("opendive-eval-test-");
    tempDirs.push(tmpDir);
    const outFile = path.join(tmpDir, "report.json");

    const suite = await runEvalBenchmark({ providers: ["demo:opendive"], category: "ask" });
    fs.writeFileSync(outFile, JSON.stringify(suite, null, 2), "utf8");
    const loaded = JSON.parse(fs.readFileSync(outFile, "utf8")) as { reports: Array<{ passedScenarios: number }> };
    expect(loaded.reports[0].passedScenarios).toBe(2);
  });
});
