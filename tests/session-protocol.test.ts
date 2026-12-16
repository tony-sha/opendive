import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import type { OpenDiveEnvelope } from "../src/core/types.js";
import { startOpenDiveServer, type RunningOpenDiveServer } from "../src/server/index.js";

let srv: RunningOpenDiveServer | null = null;

afterEach(async () => {
  if (srv) {
    await srv.close();
    srv = null;
  }
});

describe("/realtime/od (& /realtime/sd compat) WebSocket Protocol & End-to-End Session", () => {
  it("bootstraps session.created, executes duplicate-charge removal, and records VFS notes + 6-clock telemetry", async () => {
    srv = await startOpenDiveServer({ port: 0, platform: "sandbox", enableSettingsSocket: false });

    const ws = new WebSocket(srv.wsUrl);
    const received: OpenDiveEnvelope[] = [];

    await new Promise<void>((resolve) => {
      ws.on("message", (raw) => {
        const env = JSON.parse(raw.toString("utf8")) as OpenDiveEnvelope;
        received.push(env);
        if (env.type === "session.created") resolve();
      });
    });

    expect(received[0].type).toBe("session.created");

    // Send user prompt over /realtime/od
    ws.send(
      JSON.stringify({
        type: "input.text.append",
        data: { text: "Remove the duplicate charges", source: "text" }
      })
    );

    // Wait for task.finish
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("Timed out waiting for task.finish")), 5000);
      ws.on("message", (raw) => {
        const env = JSON.parse(raw.toString("utf8")) as OpenDiveEnvelope;
        if (env.type === "task.finish") {
          clearTimeout(timeout);
          resolve();
        }
      });
    });

    const types = new Set(received.map((e) => e.type));
    expect(types.has("task.activate")).toBe(true);
    expect(types.has("computer.commands")).toBe(true);
    expect(types.has("computer.command.results")).toBe(true);
    expect(types.has("telemetry.report")).toBe(true);

    // Verify sandbox state mutated (duplicates removed!)
    const stateRes = await fetch(`${srv.url}/api/state`);
    const state = (await stateRes.json()) as {
      sandboxState: { spreadsheetRows: Array<{ deleted?: boolean; duplicate?: boolean }> };
      notes: Array<{ path: string; contents: string }>;
      telemetry: { sampleCount: number };
    };
    const remainingDuplicates = state.sandboxState.spreadsheetRows.filter((r) => r.duplicate && !r.deleted);
    expect(remainingDuplicates).toHaveLength(0);
    expect(state.notes.some((n) => n.path === "notes.md" && n.contents.includes("109.50"))).toBe(true);
    expect(state.telemetry.sampleCount).toBeGreaterThan(3);

    // Test Esc × 2 emergency stop emits computer.input.nack
    const nackPromise = new Promise<OpenDiveEnvelope>((resolve) => {
      ws.on("message", (raw) => {
        const env = JSON.parse(raw.toString("utf8")) as OpenDiveEnvelope;
        if (env.type === "computer.input.nack") resolve(env);
      });
    });
    ws.send(JSON.stringify({ type: "computer.input.nack", data: { scope: "escape" } }));
    ws.send(JSON.stringify({ type: "computer.input.nack", data: { scope: "escape" } }));
    const nack = await nackPromise;
    expect(nack.data.scope).toBe("escape");
    expect(nack.data.releasedAllHolds).toBe(true);

    // Test Auto-Review Confirmation Ring end-to-end on "Buy the camera now"
    const confirmReady = new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("Timed out waiting for pendingConfirm")), 4000);
      ws.on("message", (raw) => {
        const env = JSON.parse(raw.toString("utf8")) as OpenDiveEnvelope;
        if (env.type === "overlay.state" && env.data.pendingConfirm) {
          clearTimeout(timeout);
          resolve();
        }
      });
    });
    const buyDone = new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("Timed out waiting for buy task.finish")), 5000);
      ws.on("message", (raw) => {
        const env = JSON.parse(raw.toString("utf8")) as OpenDiveEnvelope;
        if (env.type === "task.finish") {
          clearTimeout(timeout);
          resolve();
        }
      });
    });

    ws.send(JSON.stringify({ type: "input.text.append", data: { text: "Buy the camera now" } }));
    await confirmReady;
    ws.send(JSON.stringify({ type: "confirm.approve", data: {} }));
    await buyDone;

    const afterBuy = (await (await fetch(`${srv.url}/api/state`)).json()) as {
      sandboxState: { browserOrderPlaced: boolean };
    };
    expect(afterBuy.sandboxState.browserOrderPlaced).toBe(true);

    ws.close();

    // Verify legacy /realtime/sd WebSocket route remains compatible
    const legacyWsUrl = srv.wsUrl.replace("/realtime/od", "/realtime/sd");
    const legacyWs = new WebSocket(legacyWsUrl);
    const legacyBoot = await new Promise<OpenDiveEnvelope>((resolve) => {
      legacyWs.on("message", (raw) => {
        const env = JSON.parse(raw.toString("utf8")) as OpenDiveEnvelope;
        if (env.type === "session.created") resolve(env);
      });
    });
    expect(legacyBoot.type).toBe("session.created");
    legacyWs.close();
  }, 15_000);
});
