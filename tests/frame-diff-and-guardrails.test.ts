import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SandboxDesktopAdapter } from "../src/adapters/sandbox.js";
import {
  evaluateAppGuardrail,
  evaluateAppGuardrailDetail,
  getDefaultSensitiveAppPresets,
  loadAppGuardrails,
  mergeWithSensitiveAppPresets,
  resolveGuardrailsPath,
  saveAppGuardrails
} from "../src/core/app-guardrails.js";
import {
  StallRecoveryTracker,
  computeFrameDiff,
  computeFrameSimilarity,
  computeZoomCropRegion,
  mapLogicalPointToZoomCrop,
  mapZoomCropPointToLogical
} from "../src/core/frame-diff.js";
import { DesktopSession } from "../src/core/session.js";
import { OpenDiveMemoryStore } from "../src/core/store.js";
import { makeSafeTempDirSync } from "../src/core/tmpdir.js";
import { handleGuardrailsRequest } from "../src/server/history-routes.js";

const tmpDirs: string[] = [];

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Frame Differential Self-Healing & 2x Zoom Crop Mapping", () => {
  it("computes similarity quickly (<5ms) for identical, slightly changed, and distinct data URLs", () => {
    const basePayload = "ABCD1234efgh5678".repeat(12_000); // ~192KB payload
    const frameA = `data:image/png;base64,${basePayload}`;
    const frameSame = `data:image/png;base64,${basePayload}`;
    const frameTinyChange = `data:image/png;base64,${basePayload.slice(0, -16)}ZZZZZZZZZZZZZZZZ`;
    const frameDistinct = `data:image/png;base64,${"WXYZ9876".repeat(6_000)}`;

    expect(computeFrameSimilarity(null, frameA)).toBe(0);
    expect(computeFrameSimilarity(frameA, "")).toBe(0);

    const exact = computeFrameDiff(frameA, frameSame);
    expect(exact.similarity).toBe(1);
    expect(exact.method).toBe("exact");
    expect(exact.elapsedMs).toBeLessThan(5);

    const tiny = computeFrameDiff(frameA, frameTinyChange);
    expect(tiny.similarity).toBeGreaterThan(0.98);
    expect(tiny.elapsedMs).toBeLessThan(5);

    const distinct = computeFrameDiff(frameA, frameDistinct);
    expect(distinct.similarity).toBeLessThan(0.6);
    expect(distinct.elapsedMs).toBeLessThan(5);
  });

  it("supports injectable pixelComparator and raw pixel buffers", () => {
    const customSim = computeFrameSimilarity("data:image/png;base64,AAA", "data:image/png;base64,BBB", {
      pixelComparator: () => 0.9125
    });
    expect(customSim).toBe(0.9125);

    const bufA = new Uint8Array(64 * 4).fill(100);
    const bufB = new Uint8Array(64 * 4).fill(100);
    bufB[0] = 120;
    const samePixels = computeFrameSimilarity("a", "b", {
      prevPixels: { width: 8, height: 8, data: bufA },
      nextPixels: { width: 8, height: 8, data: bufB }
    });
    expect(samePixels).toBeGreaterThan(0.99);

    const bufC = new Uint8Array(64 * 4).fill(255);
    const diffPixels = computeFrameSimilarity("a", "b", {
      prevPixels: { width: 8, height: 8, data: bufA },
      nextPixels: { width: 8, height: 8, data: bufC }
    });
    expect(diffPixels).toBeLessThan(0.5);
  });

  it("escalates StallRecoveryTracker across retry_cgevent -> zoom_crop_2x -> ask_user and resets on frame change", () => {
    const tracker = new StallRecoveryTracker({ stallThreshold: 0.96 });
    const f1 = "data:image/png;base64," + "A".repeat(4096);
    const f2 = "data:image/png;base64," + "B".repeat(2048);

    const s1 = tracker.record(f1, f1, { action: "click 400 300", targetX: 400, targetY: 300 });
    expect(s1.stalled).toBe(true);
    expect(s1.consecutiveStalls).toBe(1);
    expect(s1.strategy).toBe("retry_cgevent");
    expect(s1.target).toEqual({ x: 400, y: 300 });

    const s2 = tracker.record(f1, f1, { action: "click 400 300", targetX: 400, targetY: 300 });
    expect(s2.stalled).toBe(true);
    expect(s2.consecutiveStalls).toBe(2);
    expect(s2.strategy).toBe("zoom_crop_2x");

    const s3 = tracker.record(f1, f1, { action: "click 400 300", targetX: 400, targetY: 300 });
    expect(s3.stalled).toBe(true);
    expect(s3.consecutiveStalls).toBe(3);
    expect(s3.strategy).toBe("ask_user");

    // Meaningful screen update resets stall counter
    const recovered = tracker.record(f1, f2, { action: "click 402 301" });
    expect(recovered.stalled).toBe(false);
    expect(recovered.consecutiveStalls).toBe(0);
    expect(recovered.strategy).toBe("none");
    expect(tracker.getStallCount()).toBe(0);
  });

  it("computes clamped 2x zoom crop regions and maps crop coordinates 100% back to logical screen coordinates", () => {
    // Center region on 1440x900
    const centerRegion = computeZoomCropRegion(640, 410, 1440, 900, 2);
    expect(centerRegion.width).toBe(720);
    expect(centerRegion.height).toBe(450);
    expect(centerRegion.x).toBe(280);
    expect(centerRegion.y).toBe(185);
    expect(centerRegion.imageWidth).toBe(1440);
    expect(centerRegion.imageHeight).toBe(900);

    // Exact center in 2x image maps back to exact (640, 410)
    expect(mapZoomCropPointToLogical(720, 450, centerRegion)).toEqual({ x: 640, y: 410 });

    // Round-trip arbitrary interior point
    const logicalPt = { x: 513, y: 299 };
    const cropPt = mapLogicalPointToZoomCrop(logicalPt.x, logicalPt.y, centerRegion);
    expect(mapZoomCropPointToLogical(cropPt.x, cropPt.y, centerRegion)).toEqual(logicalPt);

    // Top-left corner clamping
    const topLeftRegion = computeZoomCropRegion(15, 12, 1440, 900, 2);
    expect(topLeftRegion.x).toBe(0);
    expect(topLeftRegion.y).toBe(0);
    const topLeftCrop = mapLogicalPointToZoomCrop(15, 12, topLeftRegion);
    expect(topLeftCrop).toEqual({ x: 30, y: 24 });
    expect(mapZoomCropPointToLogical(topLeftCrop.x, topLeftCrop.y, topLeftRegion)).toEqual({
      x: 15,
      y: 12
    });

    // Bottom-right corner clamping
    const bottomRightRegion = computeZoomCropRegion(1428, 886, 1440, 900, 2);
    expect(bottomRightRegion.x).toBe(720);
    expect(bottomRightRegion.y).toBe(450);
    const brCrop = mapLogicalPointToZoomCrop(1428, 886, bottomRightRegion);
    expect(mapZoomCropPointToLogical(brCrop.x, brCrop.y, bottomRightRegion)).toEqual({
      x: 1428,
      y: 886
    });
  });
});

describe("App-Level High-Sensitivity & Block Guardrails + REST Handler", () => {
  it("resolves guardrails.json alongside state.json and supports OPENDIVE_DATA_DIR isolation with 0600 mode", () => {
    const dir = makeSafeTempDirSync("opendive-guardrails-");
    tmpDirs.push(dir);
    const statePath = path.join(dir, ".opendive-state.json");

    expect(resolveGuardrailsPath({ persistPath: statePath, env: {} })).toBe(
      path.join(dir, "guardrails.json")
    );
    expect(
      resolveGuardrailsPath({
        persistPath: statePath,
        env: { OPENDIVE_DATA_DIR: path.join(dir, "isolated") }
      })
    ).toBe(path.join(dir, "isolated", "guardrails.json"));

    const saved = saveAppGuardrails(
      {
        alwaysConfirmApps: ["  Feishu ", "feishu", "WeChat"],
        blockedApps: ["com.1password.1password", "Keychain Access"]
      },
      { persistPath: statePath, env: {} }
    );
    expect(saved.path).toBe(path.join(dir, "guardrails.json"));
    expect(saved.config.alwaysConfirmApps).toEqual(["Feishu", "WeChat"]);
    expect(saved.config.blockedApps).toEqual(["com.1password.1password", "Keychain Access"]);

    const mode = fs.statSync(saved.path!).mode & 0o777;
    expect(mode).toBe(0o600);

    const loaded = loadAppGuardrails({ persistPath: statePath, env: {} });
    expect(loaded).toEqual(saved.config);
  });

  it("evaluates block vs always_confirm vs allow with case-insensitive substring and bundleId matching", () => {
    const config = {
      blockedApps: ["com.1password.1password", "VaultApp"],
      alwaysConfirmApps: ["lark", "WeChat", "Production Admin"]
    };

    // Blocked takes precedence over alwaysConfirm even if both could match
    expect(
      evaluateAppGuardrail(
        { appName: "Lark", bundleId: "COM.1PASSWORD.1PASSWORD", windowTitle: "Secrets" },
        config
      )
    ).toBe("block");

    expect(
      evaluateAppGuardrail(
        { appName: "My VaultApp Pro", windowTitle: "Unlock" },
        config
      )
    ).toBe("block");

    // always_confirm via appName / bundleId / windowTitle
    expect(
      evaluateAppGuardrail(
        { appName: "Feishu", bundleId: "com.electron.lark", windowTitle: "Team Chat" },
        config
      )
    ).toBe("always_confirm");

    expect(
      evaluateAppGuardrail(
        { appName: "Chrome", bundleId: "com.google.Chrome", windowTitle: "Production Admin Console" },
        config
      )
    ).toBe("always_confirm");

    const detail = evaluateAppGuardrailDetail(
      { appName: "WeChat Desktop", bundleId: "com.tencent.xinWeChat" },
      config
    );
    expect(detail.decision).toBe("always_confirm");
    expect(detail.matchedRule).toBe("WeChat");

    // Non-matching apps are allowed (no false positive on short substring inside bundleId)
    expect(
      evaluateAppGuardrail(
        { appName: "TextEdit", bundleId: "com.apple.TextEdit", windowTitle: "notes.txt" },
        config
      )
    ).toBe("allow");

    // Presets helper includes common sensitive apps and merges cleanly
    const presets = getDefaultSensitiveAppPresets();
    expect(presets.blockedApps.length).toBeGreaterThan(0);
    expect(presets.alwaysConfirmApps.length).toBeGreaterThan(0);

    const merged = mergeWithSensitiveAppPresets({
      blockedApps: ["CustomSecretApp"],
      alwaysConfirmApps: ["WeChat", "CustomBank"]
    });
    expect(merged.blockedApps).toContain("CustomSecretApp");
    expect(merged.alwaysConfirmApps.filter((x) => x.toLowerCase() === "wechat")).toHaveLength(1);
    expect(merged.alwaysConfirmApps).toContain("CustomBank");
  });

  it("exposes handleGuardrailsRequest for GET/POST /api/guardrails", async () => {
    const dir = makeSafeTempDirSync("opendive-guardrails-http-");
    tmpDirs.push(dir);
    const persistPath = path.join(dir, ".opendive-state.json");
    const store = new OpenDiveMemoryStore(persistPath);
    const session = new DesktopSession({
      adapter: new SandboxDesktopAdapter(),
      providerResolver: () => ({
        id: "demo:opendive",
        name: "Demo",
        async *streamPlan() {
          yield "done\n";
        }
      }),
      store
    });

    const server = http.createServer(async (req, res) => {
      const urlObj = new URL(req.url ?? "/", "http://127.0.0.1");
      const readJsonBody = (r: http.IncomingMessage) =>
        new Promise<Record<string, unknown>>((resolve, reject) => {
          let buf = "";
          r.on("data", (c) => (buf += c));
          r.on("end", () => {
            try {
              resolve(buf ? (JSON.parse(buf) as Record<string, unknown>) : {});
            } catch (err) {
              reject(err);
            }
          });
          r.on("error", reject);
        });
      const sendJson = (r: http.ServerResponse, status: number, data: unknown) => {
        r.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
        r.end(JSON.stringify(data));
      };

      const handled = await handleGuardrailsRequest(req, res, urlObj, session, readJsonBody, sendJson);
      if (!handled) {
        sendJson(res, 404, { error: "Not found" });
      }
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const get1 = await fetch(`${baseUrl}/api/guardrails`);
      expect(get1.status).toBe(200);
      const body1 = (await get1.json()) as {
        config: { alwaysConfirmApps: string[]; blockedApps: string[] };
        presets: { alwaysConfirmApps: string[]; blockedApps: string[] };
        path: string | null;
      };
      expect(body1.config).toEqual({ alwaysConfirmApps: [], blockedApps: [] });
      expect(body1.presets.blockedApps.length).toBeGreaterThan(0);
      expect(body1.path).toBe(path.join(dir, "guardrails.json"));

      const post1 = await fetch(`${baseUrl}/api/guardrails`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          alwaysConfirmApps: ["Lark", "Mail"],
          blockedApps: ["1Password"],
          applyPresets: false
        })
      });
      expect(post1.status).toBe(200);
      const postBody = (await post1.json()) as {
        ok: boolean;
        config: { alwaysConfirmApps: string[]; blockedApps: string[] };
      };
      expect(postBody.ok).toBe(true);
      expect(postBody.config).toEqual({
        alwaysConfirmApps: ["Lark", "Mail"],
        blockedApps: ["1Password"]
      });

      const get2 = await fetch(`${baseUrl}/api/guardrails`);
      const body2 = (await get2.json()) as {
        config: { alwaysConfirmApps: string[]; blockedApps: string[] };
      };
      expect(body2.config).toEqual({
        alwaysConfirmApps: ["Lark", "Mail"],
        blockedApps: ["1Password"]
      });

      const badPost = await fetch(`${baseUrl}/api/guardrails`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ blockedApps: 123 })
      });
      expect(badPost.status).toBe(400);
    } finally {
      session.getHistoryDb().close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
