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

  it("aligns HUD protocol for ConfirmRing, AgentCursor label+cursor updates, and PlatterGlassCard annotations.remove", async () => {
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

    // 1. text1 glass cards + single annotations.remove + annotations.clear
    const twoCardsDone = new Promise<OpenDiveEnvelope>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("Timed out waiting for text1 annotations")), 4000);
      ws.on("message", (raw) => {
        const env = JSON.parse(raw.toString("utf8")) as OpenDiveEnvelope;
        if (
          env.type === "overlay.state" &&
          Array.isArray(env.data.annotations) &&
          env.data.annotations.length === 2
        ) {
          clearTimeout(timeout);
          resolve(env);
        }
      });
    });

    ws.send(
      JSON.stringify({
        type: "computer.commands",
        data: {
          lines: [
            "move 220,310",
            "pen1 #38bdf8 4 100,100 180,100 180,160 100,160",
            "pen1 #38bdf8 4 180,130 220,310",
            "pen1 #10b981 4 400,320 440,380",
            "text1 #38bdf8 14 220,310:Card One",
            "text1 #10b981 15 440,380:Card Two"
          ]
        }
      })
    );

    const twoCardsEnv = await twoCardsDone;
    const annotations = twoCardsEnv.data.annotations as Array<{
      id: string;
      x: number;
      y: number;
      text: string;
      color: string;
      size: number;
    }>;
    const strokes = twoCardsEnv.data.strokes as Array<{ id: string; color: string }>;
    expect(strokes).toHaveLength(3);
    expect(annotations[0]).toMatchObject({
      x: 220,
      y: 310,
      text: "Card One",
      color: "#38bdf8",
      size: 14
    });
    expect(annotations[1]).toMatchObject({
      x: 440,
      y: 380,
      text: "Card Two",
      color: "#10b981",
      size: 15
    });

    // Verify computer.label.updated carries cursor coordinates from move
    const labelWithCursor = received.find(
      (e) =>
        e.type === "computer.label.updated" &&
        e.data.cursor &&
        typeof (e.data.cursor as { x?: number }).x === "number"
    );
    expect(labelWithCursor).toBeTruthy();

    // Remove Card One AND its 2 associated cyan strokes (circle + leader) via batch annotations.remove
    const removedOne = new Promise<OpenDiveEnvelope>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("Timed out waiting for annotations.remove")), 3000);
      ws.on("message", (raw) => {
        const env = JSON.parse(raw.toString("utf8")) as OpenDiveEnvelope;
        if (
          env.type === "overlay.state" &&
          Array.isArray(env.data.annotations) &&
          env.data.annotations.length === 1 &&
          Array.isArray(env.data.strokes) &&
          env.data.strokes.length === 1
        ) {
          clearTimeout(timeout);
          resolve(env);
        }
      });
    });
    ws.send(
      JSON.stringify({
        type: "annotations.remove",
        data: {
          id: annotations[0].id,
          ids: [annotations[0].id, strokes[0].id, strokes[1].id]
        }
      })
    );
    const oneLeft = await removedOne;
    expect((oneLeft.data.annotations as Array<{ id: string }>)[0].id).toBe(annotations[1].id);
    expect((oneLeft.data.strokes as Array<{ id: string }>)[0].id).toBe(strokes[2].id);
    expect(received.some((e) => e.type === "annotations.remove" && e.data.id === annotations[0].id)).toBe(true);

    // Clear all remaining annotations
    const clearedAll = new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("Timed out waiting for annotations.clear")), 3000);
      ws.on("message", (raw) => {
        const env = JSON.parse(raw.toString("utf8")) as OpenDiveEnvelope;
        if (
          env.type === "overlay.state" &&
          Array.isArray(env.data.annotations) &&
          env.data.annotations.length === 0
        ) {
          clearTimeout(timeout);
          resolve();
        }
      });
    });
    ws.send(JSON.stringify({ type: "annotations.clear", data: {} }));
    await clearedAll;

    // 2. Confirm ring payload completeness (x, y, timeoutMs, durationMs, startedAt, reason, id) & id matching
    const confirmEventPromise = new Promise<OpenDiveEnvelope>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("Timed out waiting for confirm event")), 4000);
      ws.on("message", (raw) => {
        const env = JSON.parse(raw.toString("utf8")) as OpenDiveEnvelope;
        if (env.type === "confirm") {
          clearTimeout(timeout);
          resolve(env);
        }
      });
    });

    const batchDonePromise = new Promise<OpenDiveEnvelope>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("Timed out waiting for confirm batch result")), 4000);
      ws.on("message", (raw) => {
        const env = JSON.parse(raw.toString("utf8")) as OpenDiveEnvelope;
        if (
          env.type === "computer.command.results" &&
          Array.isArray(env.data.results) &&
          (env.data.results as Array<{ raw: string }>).some((r) => r.raw.startsWith("confirm "))
        ) {
          clearTimeout(timeout);
          resolve(env);
        }
      });
    });

    ws.send(
      JSON.stringify({
        type: "computer.commands",
        data: { lines: ["confirm 4000 320,240 Verify Confirm Ring"] }
      })
    );

    const confirmEvt = await confirmEventPromise;
    expect(confirmEvt.data).toMatchObject({
      x: 320,
      y: 240,
      timeoutMs: 4000,
      durationMs: 4000,
      reason: "Verify Confirm Ring"
    });
    expect(typeof confirmEvt.data.id).toBe("string");
    expect(typeof confirmEvt.data.startedAt).toBe("number");

    // Stale/wrong confirm id should NOT resolve pending confirm
    ws.send(JSON.stringify({ type: "confirm.cancel", data: { id: "cfm_wrong_id" } }));
    await new Promise((r) => setTimeout(r, 60));
    expect(srv.session.getOverlayState().pendingConfirm?.id).toBe(confirmEvt.data.id);

    // Matching confirm id approves cleanly
    ws.send(JSON.stringify({ type: "confirm.approve", data: { id: confirmEvt.data.id } }));
    const batchRes = await batchDonePromise;
    const confirmResults = batchRes.data.results as Array<{ ok: boolean; raw: string }>;
    expect(confirmResults[0].ok).toBe(true);

    ws.close();
  }, 15_000);
});
