#!/usr/bin/env node
// Automated End-to-End Smoke Test for OpenDive Server (Isolated Sandbox & Temp OPENDIVE_DATA_DIR)
// Usage: npx tsx scripts/e2e-smoke.ts

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import WebSocket from "ws";
import { makeSafeTempDirSync } from "../src/core/tmpdir.js";
import type { ApprovalPolicy, OpenDiveEnvelope } from "../src/core/types.js";
import { startOpenDiveServer, type RunningOpenDiveServer } from "../src/server/index.js";

interface StepResult {
  name: string;
  durationMs: number;
}

async function fetchJson<T = Record<string, unknown>>(
  url: string,
  init?: RequestInit
): Promise<{ status: number; data: T }> {
  const res = await fetch(url, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...(init?.headers ?? {})
    }
  });
  const text = await res.text();
  const data = text ? (JSON.parse(text) as T) : ({} as T);
  return { status: res.status, data };
}

function waitForWsEvent(
  ws: WebSocket,
  predicate: (env: OpenDiveEnvelope) => boolean,
  label: string,
  timeoutMs = 3500
): Promise<OpenDiveEnvelope> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off("message", onMessage);
      reject(new Error(`Timed out waiting for WebSocket event: ${label}`));
    }, timeoutMs);

    const onMessage = (raw: WebSocket.RawData) => {
      try {
        const env = JSON.parse(raw.toString("utf8")) as OpenDiveEnvelope;
        if (predicate(env)) {
          clearTimeout(timer);
          ws.off("message", onMessage);
          resolve(env);
        }
      } catch {
        // Ignore non-JSON frames
      }
    };
    ws.on("message", onMessage);
  });
}

async function main(): Promise<void> {
  const totalStart = performance.now();
  const steps: StepResult[] = [];
  const tmpDir = makeSafeTempDirSync("opendive-e2e-smoke-");
  const prevEnv: Record<string, string | undefined> = {
    HOME: process.env.HOME,
    OPENDIVE_DATA_DIR: process.env.OPENDIVE_DATA_DIR,
    MAGPIE_BASE_URL: process.env.MAGPIE_BASE_URL,
    OPENAI_API_KEY: process.env.OPENAI_API_KEY,
    ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
    GEMINI_API_KEY: process.env.GEMINI_API_KEY,
    DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY
  };
  process.env.HOME = tmpDir;
  process.env.OPENDIVE_DATA_DIR = tmpDir;
  process.env.MAGPIE_BASE_URL = "http://127.0.0.1:1/v1";
  delete process.env.OPENAI_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.GEMINI_API_KEY;
  delete process.env.DEEPSEEK_API_KEY;

  const persistPath = path.join(tmpDir, "state.json");
  let srv: RunningOpenDiveServer | null = null;
  let ws: WebSocket | null = null;

  const runStep = async (name: string, fn: () => Promise<void>) => {
    const t0 = performance.now();
    await fn();
    steps.push({ name, durationMs: Math.round((performance.now() - t0) * 10) / 10 });
  };

  try {
    srv = await startOpenDiveServer({
      port: 0,
      host: "127.0.0.1",
      platform: "sandbox",
      provider: "demo:opendive",
      persistPath,
      enableSettingsSocket: true
    });

    // 1. /api/health
    await runStep("GET /api/health", async () => {
      const { status, data } = await fetchJson<{
        ok: boolean;
        platform: string;
        sessionId: string;
        settingsSocketPath?: string;
      }>(`${srv!.url}/api/health`);
      assert.equal(status, 200);
      assert.equal(data.ok, true);
      assert.equal(data.platform, "sandbox");
      assert.ok(typeof data.sessionId === "string" && data.sessionId.length > 0);
      assert.ok(data.settingsSocketPath && fs.existsSync(data.settingsSocketPath));
    });

    // 2. /api/providers (Zero Secret Leakage)
    const dummySecret = "sk-e2e-dummy-never-leak-token-987654321";
    await runStep("GET /api/providers (zero secret leakage)", async () => {
      const patchRes = await fetchJson(`${srv!.url}/api/settings`, {
        method: "POST",
        body: JSON.stringify({
          customBaseUrl: "http://127.0.0.1:1/v1",
          providerKeys: { custom: dummySecret }
        })
      });
      assert.equal(patchRes.status, 200);

      const provRes = await fetchJson<{
        models: unknown[];
        sources: unknown[];
        totalModels: number;
      }>(`${srv!.url}/api/providers`);
      assert.equal(provRes.status, 200);
      assert.ok(Array.isArray(provRes.data.models));
      assert.ok(Array.isArray(provRes.data.sources));
      assert.equal(JSON.stringify(provRes.data).includes(dummySecret), false);

      const stateRes = await fetchJson<{
        settings: {
          customApiKey?: string;
          configuredProviderKeys?: Record<string, boolean>;
          providerKeys?: Record<string, string>;
        };
      }>(`${srv!.url}/api/state`);
      assert.equal(stateRes.status, 200);
      assert.equal(JSON.stringify(stateRes.data).includes(dummySecret), false);
      assert.equal(stateRes.data.settings.providerKeys, undefined);
      assert.equal(stateRes.data.settings.configuredProviderKeys?.custom, true);
    });

    // 3. /api/settings 3-tier approvalPolicy persistence across server restart
    await runStep("POST /api/settings (3-tier approvalPolicy persistence)", async () => {
      const tiers: ApprovalPolicy[] = ["always_ask", "full_access", "smart_risk"];
      for (const tier of tiers) {
        const res = await fetchJson<{ settings: { approvalPolicy: ApprovalPolicy } }>(
          `${srv!.url}/api/settings`,
          {
            method: "POST",
            body: JSON.stringify({ approvalPolicy: tier })
          }
        );
        assert.equal(res.status, 200);
        assert.equal(res.data.settings.approvalPolicy, tier);
      }

      assert.ok(fs.existsSync(persistPath), "state.json should be persisted on disk");
      const mode = fs.statSync(persistPath).mode & 0o777;
      assert.equal(mode, 0o600, "state.json must have 0600 permissions when keys are saved");

      // Restart server on the same data directory to verify persistence
      await srv!.close();
      srv = await startOpenDiveServer({
        port: 0,
        host: "127.0.0.1",
        platform: "sandbox",
        persistPath,
        enableSettingsSocket: false
      });

      const afterRestart = await fetchJson<{
        settings: {
          approvalPolicy: ApprovalPolicy;
          configuredProviderKeys?: Record<string, boolean>;
        };
      }>(`${srv!.url}/api/state`);
      assert.equal(afterRestart.status, 200);
      assert.equal(afterRestart.data.settings.approvalPolicy, "smart_risk");
      assert.equal(afterRestart.data.settings.configuredProviderKeys?.custom, true);
    });

    // 4. /api/suggest
    await runStep("GET /api/suggest", async () => {
      const resEn = await fetchJson<{
        suggestion: string;
        fullText: string;
        source: string;
        candidates: Array<{ suggestion: string; fullText: string; source: string }>;
      }>(`${srv!.url}/api/suggest?q=Scroll&lang=en-US`);
      assert.equal(resEn.status, 200);
      assert.ok(Array.isArray(resEn.data.candidates) && resEn.data.candidates.length > 0);
      assert.ok(resEn.data.fullText.toLowerCase().startsWith("scroll"));

      const resZh = await fetchJson<{
        suggestion: string;
        fullText: string;
        candidates: Array<{ fullText: string }>;
      }>(`${srv!.url}/api/suggest?q=&lang=zh-CN`);
      assert.equal(resZh.status, 200);
      assert.ok(Array.isArray(resZh.data.candidates) && resZh.data.candidates.length > 0);
    });

    // 5. /api/history SQLite read/write
    await runStep("/api/history SQLite read/write", async () => {
      const promptRes = await fetchJson<{
        taskId: number;
        historyTaskId?: string;
        usedInstant: boolean;
      }>(`${srv!.url}/api/prompt`, {
        method: "POST",
        body: JSON.stringify({ prompt: "scroll down", source: "text" })
      });
      assert.equal(promptRes.status, 200);
      assert.ok(promptRes.data.historyTaskId, "Prompt should create a SQLite historyTaskId");

      const listRes = await fetchJson<{
        backend: string;
        total: number;
        tasks: Array<{ id: string; instruction: string; status: string }>;
      }>(`${srv!.url}/api/history?limit=10`);
      assert.equal(listRes.status, 200);
      assert.ok(listRes.data.total >= 1);
      assert.ok(
        listRes.data.tasks.some((t) => t.id === promptRes.data.historyTaskId),
        "Created task must appear in /api/history"
      );

      const detailRes = await fetchJson<{
        task: { id: string; status: string };
        steps: Array<{ command: string; ok: boolean }>;
      }>(`${srv!.url}/api/history/${encodeURIComponent(promptRes.data.historyTaskId!)}`);
      assert.equal(detailRes.status, 200);
      assert.equal(detailRes.data.task.id, promptRes.data.historyTaskId);
      assert.ok(detailRes.data.steps.length >= 1, "Task must record step-level rows in SQLite");

      const expectedDbPath = path.join(tmpDir, "history.sqlite3");
      if (listRes.data.backend === "node:sqlite") {
        assert.ok(fs.existsSync(expectedDbPath), "history.sqlite3 must exist in OPENDIVE_DATA_DIR");
        assert.equal(fs.statSync(expectedDbPath).mode & 0o777, 0o600);
      }
    });

    // 6. /api/macros creation & replay
    await runStep("/api/macros creation & replay", async () => {
      const createRes = await fetchJson<{
        macro: { id: string; name: string; commands: string[] };
      }>(`${srv!.url}/api/macros`, {
        method: "POST",
        body: JSON.stringify({
          name: "E2E Smoke Macro",
          triggers: ["run e2e smoke macro"],
          commands: ["move 320,240", "scroll -240"],
          description: "Automated smoke test macro"
        })
      });
      assert.equal(createRes.status, 200);
      const macroId = createRes.data.macro.id;
      assert.ok(macroId);

      const listRes = await fetchJson<{ macros: Array<{ id: string }> }>(`${srv!.url}/api/macros`);
      assert.equal(listRes.status, 200);
      assert.ok(listRes.data.macros.some((m) => m.id === macroId));

      const runRes = await fetchJson<{
        macro: { id: string; name: string };
        taskId: number;
        okCount: number;
        results: Array<{ ok: boolean }>;
      }>(`${srv!.url}/api/macros/${encodeURIComponent(macroId)}/run`, {
        method: "POST",
        body: "{}"
      });
      assert.equal(runRes.status, 200);
      assert.equal(runRes.data.macro.id, macroId);
      assert.equal(runRes.data.results.length, 2);
      assert.equal(runRes.data.okCount, 2);
      assert.ok(runRes.data.results.every((r) => r.ok));
    });

    // 7. /realtime/od WebSocket connection & safety confirm gate
    await runStep("WS /realtime/od & safety confirm gate", async () => {
      const connectedWs = new WebSocket(srv!.wsUrl);
      ws = connectedWs;

      const bootPromise = waitForWsEvent(
        connectedWs,
        (env) => env.type === "session.created",
        "session.created"
      );
      await new Promise<void>((resolve, reject) => {
        connectedWs.once("open", () => resolve());
        connectedWs.once("error", reject);
      });
      const boot = await bootPromise;
      assert.equal(boot.type, "session.created");

      // Focus SkyShop browser window so clicking Buy Now $189 (1118,374) triggers smart_risk confirm gate
      const focusRes = await fetchJson(`${srv!.url}/api/sandbox/focus`, {
        method: "POST",
        body: JSON.stringify({ windowId: "win_browser" })
      });
      assert.equal(focusRes.status, 200);

      // 7a. Cancel branch: risky click must be blocked when cancelled
      const cancelConfirmP = waitForWsEvent(
        connectedWs,
        (env) => env.type === "confirm",
        "confirm prompt (cancel test)"
      );
      const cancelResultP = waitForWsEvent(
        connectedWs,
        (env) =>
          env.type === "computer.command.results" &&
          Array.isArray(env.data.results) &&
          (env.data.results as Array<{ raw: string }>).some((r) => r.raw === "click left 1118,374"),
        "blocked click result"
      );
      connectedWs.send(
        JSON.stringify({
          type: "computer.commands",
          data: { lines: ["click left 1118,374"] }
        })
      );
      const confirmCancelEvt = await cancelConfirmP;
      const cancelId = String(confirmCancelEvt.data.id ?? "");
      assert.ok(cancelId.length > 0);
      connectedWs.send(JSON.stringify({ type: "confirm.cancel", data: { id: cancelId } }));
      const cancelResEnv = await cancelResultP;
      const cancelCmdRes = (cancelResEnv.data.results as Array<{ ok: boolean }>)[0];
      assert.equal(cancelCmdRes.ok, false);

      const stateAfterCancel = await fetchJson<{
        sandboxState: { browserOrderPlaced: boolean };
      }>(`${srv!.url}/api/state`);
      assert.equal(stateAfterCancel.data.sandboxState.browserOrderPlaced, false);

      // 7b. Approve branch: approving confirm allows risky click to succeed
      const approveConfirmP = waitForWsEvent(
        connectedWs,
        (env) => env.type === "confirm",
        "confirm prompt (approve test)"
      );
      const approveResultP = waitForWsEvent(
        connectedWs,
        (env) =>
          env.type === "computer.command.results" &&
          Array.isArray(env.data.results) &&
          (env.data.results as Array<{ raw: string }>).some((r) => r.raw === "click left 1118,374"),
        "approved click result"
      );
      connectedWs.send(
        JSON.stringify({
          type: "computer.commands",
          data: { lines: ["click left 1118,374"] }
        })
      );
      const confirmApproveEvt = await approveConfirmP;
      const approveId = String(confirmApproveEvt.data.id ?? "");
      assert.ok(approveId.length > 0);
      connectedWs.send(JSON.stringify({ type: "confirm.approve", data: { id: approveId } }));
      const approveResEnv = await approveResultP;
      const approveCmdRes = (approveResEnv.data.results as Array<{ ok: boolean }>)[0];
      assert.equal(approveCmdRes.ok, true);

      const stateAfterApprove = await fetchJson<{
        sandboxState: { browserOrderPlaced: boolean };
      }>(`${srv!.url}/api/state`);
      assert.equal(stateAfterApprove.data.sandboxState.browserOrderPlaced, true);
    });

    const totalMs = Math.round((performance.now() - totalStart) * 10) / 10;
    assert.ok(totalMs < 10_000, `E2E smoke suite exceeded 10s budget (${totalMs}ms)`);

    console.log(`OpenDive E2E Smoke Suite PASSED (${totalMs}ms)`);
    for (const s of steps) {
      console.log(`  ✓ ${s.name.padEnd(48)} ${s.durationMs}ms`);
    }
  } finally {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.close();
    }
    if (srv) {
      await srv.close();
    }
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) {
        delete process.env[k];
      } else {
        process.env[k] = v;
      }
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main()
  .then(() => {
    process.exit(0);
  })
  .catch((err) => {
    console.error("OpenDive E2E Smoke Suite FAILED:");
    console.error(err);
    process.exit(1);
  });
