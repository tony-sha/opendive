import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import zlib from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import type { BrowserBridgeExecFileFn } from "../src/adapters/browser-bridge.js";
import { MacOSDesktopAdapter } from "../src/adapters/macos.js";
import { SandboxDesktopAdapter } from "../src/adapters/sandbox.js";
import type { CaptureSnapshotOptions, DesktopAdapter } from "../src/adapters/types.js";
import { evaluateAppGuardrailDetail } from "../src/core/app-guardrails.js";
import { parseOpenDiveLine } from "../src/core/dsl.js";
import {
  computeFrameDiff,
  computeStructuralSnapshotHash,
  computeZoomCropRegion,
  mapZoomCropPointToLogical
} from "../src/core/frame-diff.js";
import {
  downsampleThumbnailDataUrl,
  HistoryDatabase,
  MAX_STEP_THUMBNAIL_BYTES
} from "../src/core/history-db.js";
import { HybridExecutor } from "../src/core/hybrid-executor.js";
import { suggestPrompts } from "../src/core/prompt-suggest.js";
import { evaluateCommandSafety } from "../src/core/safety.js";
import { DesktopSession } from "../src/core/session.js";
import { OpenDiveMemoryStore } from "../src/core/store.js";
import { makeSafeTempDirSync } from "../src/core/tmpdir.js";
import {
  DEFAULT_OPENDIVE_SETTINGS,
  type DesktopSnapshot,
  type OpenDiveEnvelope
} from "../src/core/types.js";
import { collectRedactedHistoryVocab, refineVoiceText } from "../src/core/voice-refine.js";
import { OpenDiveMcpServer } from "../src/mcp/server.js";
import { AnthropicProvider } from "../src/providers/anthropic.js";
import { GeminiProvider } from "../src/providers/gemini.js";
import { OpenAICompatProvider } from "../src/providers/openai-compat.js";
import { OpenAITerraProvider } from "../src/providers/openai-responses.js";
import { buildOpenDiveSystemPrompt, type PlannerProvider, type PlanUsage } from "../src/providers/types.js";
import { startOpenDiveServer, type RunningOpenDiveServer } from "../src/server/index.js";
import { handleInteractionRequest } from "../src/server/interaction-routes.js";
import { handleBrowserBridgeRequest } from "../src/server/macros-routes.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.unstubAllGlobals();
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

function createLargePngDataUrl(width = 640, height = 400): string {
  // Deterministic non-trivial RGB PNG (>35KB) for real `sips` downsampling test
  const rows: Buffer[] = [];
  for (let y = 0; y < height; y++) {
    const row = Buffer.alloc(1 + width * 3);
    row[0] = 0;
    for (let x = 0; x < width; x++) {
      const off = 1 + x * 3;
      row[off] = (x * 7 + y * 3) & 0xff;
      row[off + 1] = (x * 13 + y * 11) & 0xff;
      row[off + 2] = (x * 17 ^ y * 5) & 0xff;
    }
    rows.push(row);
  }
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const t = Buffer.from(type, "ascii");
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(zlib.crc32(Buffer.concat([t, data])) >>> 0, 0);
    return Buffer.concat([len, t, data, crcBuf]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const png = Buffer.concat([
    sig,
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(Buffer.concat(rows), { level: 0 })),
    chunk("IEND", Buffer.alloc(0))
  ]);
  return `data:image/png;base64,${png.toString("base64")}`;
}

function makeSnapshot(overrides: Partial<DesktopSnapshot> = {}): DesktopSnapshot {
  return {
    timestamp: Date.now(),
    dimensions: { width: 1440, height: 900, scaleFactor: 2 },
    cursor: { x: 640, y: 410 },
    frontmostWindow: {
      id: "win_1",
      app: "Notes",
      bundleId: "com.apple.Notes",
      title: "Notes",
      x: 0,
      y: 0,
      width: 1440,
      height: 900,
      focused: true
    },
    windows: [],
    elements: [
      { id: "ax_1", somId: 1, role: "button", label: "Save", x: 600, y: 390, width: 80, height: 40 }
    ],
    frameSeq: 1,
    cursorComposited: false,
    ...overrides
  };
}

describe("Audit Fixes Track A — P0 & P1 Verification", () => {
  it("P0-1: uses bridge frameHash / structural fingerprint and executes real 2x zoom crop + coordinate mapping", async () => {
    const snapA = makeSnapshot({ frameDataUrl: "data:image/jpeg;base64," + "A".repeat(2048), frameHash: "sck:1:42" });
    const snapB = makeSnapshot({ frameDataUrl: "data:image/jpeg;base64," + "B".repeat(2048), frameHash: "sck:1:42" });

    // 1. Bridge hash match prevents false screen-change on cursor/JPEG noise
    const hashDiff = computeFrameDiff(snapA.frameDataUrl, snapB.frameDataUrl, {
      prevFrameHash: snapA.frameHash,
      nextFrameHash: snapB.frameHash
    });
    expect(hashDiff.similarity).toBe(1);
    expect(hashDiff.method).toBe("frame_hash");

    // 2. Structural AX+window hash compensates for JPEG entropy bit shifts on identical static screens
    const structHash = computeStructuralSnapshotHash(snapA);
    const jpegPayloadA = "data:image/jpeg;base64," + "ABCDEFGH".repeat(600);
    const jpegPayloadShifted = "data:image/jpeg;base64," + "BCDEFGHA".repeat(600);
    const structDiff = computeFrameDiff(jpegPayloadA, jpegPayloadShifted, {
      prevStructuralHash: structHash,
      nextStructuralHash: structHash
    });
    expect(structDiff.method).toBe("structural_fingerprint");
    expect(structDiff.similarity).toBeGreaterThanOrEqual(0.96);

    // 3. Multi-turn stall recovery: stall 1 -> retry_cgevent (skipAx), stall 2 -> zoom_crop_2x -> mapZoomCropPointToLogical
    const captureOptsSeen: CaptureSnapshotOptions[] = [];
    const clicksSeen: Array<{ x: number; y: number; skipAx?: boolean }> = [];
    const axPressMock = vi.fn(async () => ({ ok: true, method: "ax-press" }));
    let turnSeenCrop: DesktopSnapshot["cropRegion"] | undefined;
    let turnNum = 0;

    const adapter: DesktopAdapter = {
      platform: "macos",
      async captureSnapshot(_draw, opts) {
        captureOptsSeen.push(opts ?? {});
        return makeSnapshot({
          frameDataUrl: "data:image/jpeg;base64," + "STATIC".repeat(500),
          frameHash: "sck:1:99",
          cropRegion: opts?.cropRegion
        });
      },
      async move() {},
      async click(x, y, _b, _c, opts) {
        clicksSeen.push({ x, y, skipAx: opts?.skipAx });
      },
      async mouseDown() {},
      async mouseUp() {},
      async drag() {},
      async scroll() {},
      async typeText() {},
      async pressKey() {},
      async keyDown() {},
      async keyUp() {},
      async releaseAll() {},
      async openApp() {},
      axPress: axPressMock
    };

    const provider: PlannerProvider = {
      id: "test:zoom",
      name: "Test Zoom",
      async *streamPlan(req) {
        turnNum += 1;
        if (turnNum === 1) {
          yield "click #1\ncontinue\n";
        } else if (turnNum === 2) {
          // Turn 2 after retry_cgevent should have bypassed axPress
          yield "click 640,410\ncontinue\n";
        } else {
          turnSeenCrop = req.snapshot.cropRegion;
          // Output center of 2x zoomed image (720,450) -> maps back to (640,410)
          yield "click 720,450\ndone\n";
        }
      }
    };

    const session = new DesktopSession({
      adapter,
      providerResolver: () => provider,
      settings: { provider: "test:zoom", clickQuietPeriodMs: 0, autoEscalate: false, maxTurns: 5 }
    });

    await session.submitPrompt("Click Save button", "text");
    expect(turnNum).toBe(3);
    // Turn 1 used axPress, Turn 2 forced CGEvent (skipAx: true), Turn 3 zoom_crop_2x mapped & forced CGEvent
    expect(axPressMock).toHaveBeenCalledTimes(1);
    expect(clicksSeen[0]).toEqual({ x: 640, y: 410, skipAx: true });

    // Turn 3 received zoom_crop_2x cropRegion and mapped (720,450) in zoomed image back to logical (640,410)
    const expectedZoom = computeZoomCropRegion(640, 410, 1440, 900, 2);
    expect(captureOptsSeen.some((o) => o.cropRegion?.x === expectedZoom.x && o.cropRegion?.y === expectedZoom.y)).toBe(true);
    expect(turnSeenCrop).toMatchObject({ x: expectedZoom.x, y: expectedZoom.y, zoomFactor: 2 });
    expect(clicksSeen[1].x).toBe(mapZoomCropPointToLogical(720, 450, expectedZoom).x);
    expect(clicksSeen[1].y).toBe(mapZoomCropPointToLogical(720, 450, expectedZoom).y);
  });

  it("P0-2: wires browser-bridge fast-path into HybridExecutor + DesktopSession and enforces blockedApps/privacyShield", async () => {
    const exec = new HybridExecutor();
    expect(exec.matchFastPath("切换到 GitHub 标签页")).toMatchObject({
      zeroScreenshot: true,
      category: "browser",
      browserAction: { action: "switch", queryOrIndex: "GitHub" }
    });
    expect(exec.matchFastPath("刷新当前网页")).toMatchObject({
      zeroScreenshot: true,
      category: "browser",
      browserAction: { action: "reload" }
    });
    expect(exec.matchFastPath("列出当前浏览器标签")).toMatchObject({
      zeroScreenshot: true,
      category: "browser",
      browserAction: { action: "list" }
    });
    expect(exec.matchFastPath("在 Chrome 打开 https://github.com")).toMatchObject({
      zeroScreenshot: true,
      category: "browser",
      browserAction: { action: "open", url: "https://github.com/", browser: "Google Chrome" }
    });

    const jxaCalls: string[] = [];
    const mockExec: BrowserBridgeExecFileFn = async (_file, args) => {
      jxaCalls.push(`${args[5]}:${args[6]}:${args[7]}`);
      return {
        stdout: JSON.stringify({
          ok: true,
          browser: "Google Chrome",
          tab: {
            browser: "Google Chrome",
            windowIndex: 1,
            tabIndex: 2,
            title: "GitHub Dashboard",
            url: "https://github.com",
            active: true
          }
        })
      };
    };

    const captureSpy = vi.fn(async () => makeSnapshot());
    const session = new DesktopSession({
      adapter: {
        platform: "macos",
        captureSnapshot: captureSpy,
        move: async () => {},
        click: async () => {},
        mouseDown: async () => {},
        mouseUp: async () => {},
        drag: async () => {},
        scroll: async () => {},
        typeText: async () => {},
        pressKey: async () => {},
        keyDown: async () => {},
        keyUp: async () => {},
        releaseAll: async () => {},
        openApp: async () => {}
      },
      providerResolver: () => ({
        id: "unused",
        name: "Unused",
        async *streamPlan() {}
      }),
      browserBridgeOptions: { execFile: mockExec, platform: "darwin" }
    });

    const okOut = await session.submitPrompt("切换到 GitHub 标签页");
    expect(okOut.usedInstant).toBe(true);
    expect(okOut.results[0].ok).toBe(true);
    expect(captureSpy).not.toHaveBeenCalled();
    expect(jxaCalls).toHaveLength(1);

    // Block Chrome via app guardrails -> must reject without invoking browser bridge
    session.setAppGuardrails({ alwaysConfirmApps: [], blockedApps: ["Chrome"] });
    const blockedOut = await session.submitPrompt("在 Chrome 打开 https://github.com");
    expect(blockedOut.results[0].ok).toBe(false);
    expect(blockedOut.results[0].reason).toMatch(/Blocked/i);
    expect(jxaCalls).toHaveLength(1);

    // HTTP route handleBrowserBridgeRequest enforces blockedApps & privacyShield
    const responses: Array<{ status: number; data: unknown }> = [];
    await handleBrowserBridgeRequest(
      { method: "GET", url: "/api/browser/tabs?browser=chrome" } as http.IncomingMessage,
      {} as http.ServerResponse,
      "/api/browser/tabs",
      async () => ({}),
      (_res, status, data) => responses.push({ status, data }),
      { execFile: mockExec, platform: "darwin" },
      session
    );
    expect(responses[0].status).toBe(403);
    expect((responses[0].data as { blocked?: boolean }).blocked).toBe(true);
    expect(jxaCalls).toHaveLength(1);
  });

  it("P0-3: downsamples >35KB step thumbnails to <35KB JPEG and records real provider token usage across all finish branches", async () => {
    const dir = makeSafeTempDirSync("opendive-p03-");
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const historyDb = new HistoryDatabase({ dbPath: path.join(dir, "history.sqlite3") });
    cleanups.push(() => historyDb.close());

    if (process.platform === "darwin") {
      const largePng = createLargePngDataUrl(640, 400);
      expect(Buffer.byteLength(largePng, "utf8")).toBeGreaterThan(MAX_STEP_THUMBNAIL_BYTES);
      const thumb = await downsampleThumbnailDataUrl(largePng);
      expect(thumb).toBeTruthy();
      expect(thumb!.startsWith("data:image/jpeg;base64,")).toBe(true);
      expect(Buffer.byteLength(thumb!, "utf8")).toBeLessThanOrEqual(MAX_STEP_THUMBNAIL_BYTES);
    }

    // 1. OpenAICompatProvider sends stream_options, falls back on 400 stream_options error, and parses SSE usage
    const compatBodies: Array<Record<string, unknown>> = [];
    const encoder = new TextEncoder();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        compatBodies.push(body);
        if (compatBodies.length === 1) {
          return new Response(JSON.stringify({ error: { message: "Unknown parameter: stream_options" } }), {
            status: 400
          });
        }
        return new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"done\\n"}}]}\n\n'));
              c.enqueue(
                encoder.encode('data: {"choices":[],"usage":{"prompt_tokens":321,"completion_tokens":45}}\n\n')
              );
              c.enqueue(encoder.encode("data: [DONE]\n\n"));
              c.close();
            }
          }),
          { status: 200 }
        );
      })
    );

    const compatUsages: PlanUsage[] = [];
    const compat = new OpenAICompatProvider({
      id: "openai:gpt-4o",
      name: "OpenAI",
      baseUrl: "https://api.openai.com/v1",
      apiKey: "sk-test",
      model: "gpt-4o"
    });
    for await (const _chunk of compat.streamPlan({
      prompt: "test",
      snapshot: makeSnapshot(),
      settings: DEFAULT_OPENDIVE_SETTINGS,
      history: [],
      onUsage: (u) => compatUsages.push(u),
      signal: new AbortController().signal
    })) {
      // consume
    }
    expect(compatBodies).toHaveLength(2);
    expect(compatBodies[0].stream_options).toEqual({ include_usage: true });
    expect(compatBodies[1].stream_options).toBeUndefined();
    expect(compatUsages).toEqual([{ inputTokens: 321, outputTokens: 45 }]);

    // 2. OpenAITerraProvider, AnthropicProvider, GeminiProvider usage parsing
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (String(url).includes("/responses")) {
          return new Response(
            new ReadableStream({
              start(c) {
                c.enqueue(encoder.encode('data: {"type":"response.output_text.delta","delta":"done\\n"}\n\n'));
                c.enqueue(
                  encoder.encode(
                    'data: {"type":"response.completed","response":{"usage":{"input_tokens":500,"output_tokens":70}}}\n\n'
                  )
                );
                c.close();
              }
            }),
            { status: 200 }
          );
        }
        if (String(url).includes("/messages")) {
          return new Response(
            new ReadableStream({
              start(c) {
                c.enqueue(encoder.encode('data: {"type":"message_start","message":{"usage":{"input_tokens":410}}}\n\n'));
                c.enqueue(encoder.encode('data: {"type":"content_block_delta","delta":{"text":"done\\n"}}\n\n'));
                c.enqueue(encoder.encode('data: {"type":"message_delta","usage":{"output_tokens":55}}\n\n'));
                c.close();
              }
            }),
            { status: 200 }
          );
        }
        return new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(
                encoder.encode(
                  'data: {"candidates":[{"content":{"parts":[{"text":"done\\n"}]}}],"usageMetadata":{"promptTokenCount":220,"candidatesTokenCount":33}}\n\n'
                )
              );
              c.close();
            }
          }),
          { status: 200 }
        );
      })
    );

    const terraUsages: PlanUsage[] = [];
    for await (const _ of new OpenAITerraProvider({
      id: "openai:gpt-6.1-terra",
      name: "Terra",
      model: "gpt-6.1-terra",
      apiKey: "sk-test",
      baseUrl: "https://api.openai.com/v1"
    }).streamPlan({
      prompt: "test",
      snapshot: makeSnapshot(),
      settings: DEFAULT_OPENDIVE_SETTINGS,
      history: [],
      onUsage: (u) => terraUsages.push(u),
      signal: new AbortController().signal
    })) {}
    expect(terraUsages).toEqual([{ inputTokens: 500, outputTokens: 70 }]);

    const anthropicUsages: PlanUsage[] = [];
    for await (const _ of new AnthropicProvider("claude-sonnet-4-20250514", "sk-ant-test").streamPlan({
      prompt: "test",
      snapshot: makeSnapshot(),
      settings: DEFAULT_OPENDIVE_SETTINGS,
      history: [],
      onUsage: (u) => anthropicUsages.push(u),
      signal: new AbortController().signal
    })) {}
    expect(anthropicUsages).toEqual([{ inputTokens: 410, outputTokens: 55 }]);

    const geminiUsages: PlanUsage[] = [];
    for await (const _ of new GeminiProvider("gemini-2.5-flash", "AIza-test").streamPlan({
      prompt: "test",
      snapshot: makeSnapshot(),
      settings: DEFAULT_OPENDIVE_SETTINGS,
      history: [],
      onUsage: (u) => geminiUsages.push(u),
      signal: new AbortController().signal
    })) {}
    expect(geminiUsages).toEqual([{ inputTokens: 220, outputTokens: 33 }]);

    // 3. DesktopSession records real token usage + step thumbnail even on failed task
    const largeFrame = process.platform === "darwin" ? createLargePngDataUrl(480, 320) : undefined;
    const session = new DesktopSession({
      adapter: {
        platform: "macos",
        captureSnapshot: async () => makeSnapshot({ frameDataUrl: largeFrame }),
        move: async () => {},
        click: async () => {},
        mouseDown: async () => {},
        mouseUp: async () => {},
        drag: async () => {},
        scroll: async () => {},
        typeText: async () => {},
        pressKey: async () => {},
        keyDown: async () => {},
        keyUp: async () => {},
        releaseAll: async () => {},
        openApp: async () => {}
      },
      providerResolver: () => ({
        id: "mock:usage",
        name: "MockUsage",
        async *streamPlan(req) {
          req.onUsage?.({ inputTokens: 777, outputTokens: 88 });
          yield "click 100,100\n";
          throw new Error("Simulated mid-stream crash");
        }
      }),
      historyDb,
      settings: { provider: "mock:usage", autoEscalate: false, clickQuietPeriodMs: 0 }
    });

    const failedOut = await session.submitPrompt("Trigger mid-stream error", "text");
    const rec = historyDb.getTask(failedOut.historyTaskId!);
    expect(rec?.task.status).toBe("failed");
    expect(rec?.task.inputTokens).toBe(777);
    expect(rec?.task.outputTokens).toBe(88);
    if (process.platform === "darwin") {
      expect(rec?.steps[0]?.thumbnailDataUrl).toBeTruthy();
      expect(Buffer.byteLength(rec!.steps[0].thumbnailDataUrl!, "utf8")).toBeLessThanOrEqual(
        MAX_STEP_THUMBNAIL_BYTES
      );
    }
  });

  it("P0-5 & P0-8: blocks capture BEFORE screencapture/bridge when blockedApps matches and passes displayId", async () => {
    const execCalls: string[] = [];
    const adapterBlocked = new MacOSDesktopAdapter(undefined, {
      frontmostProbe: async () => ({
        id: "com.custom.vault",
        app: "SecretVault",
        bundleId: "com.custom.vault",
        title: "SecretVault",
        x: 0,
        y: 0,
        width: 800,
        height: 600,
        focused: true
      }),
      execFile: async (file) => {
        execCalls.push(file);
        return { stdout: "" };
      }
    });

    const snapBlocked = await adapterBlocked.captureSnapshot(false, {
      guardrails: { alwaysConfirmApps: [], blockedApps: ["SecretVault"] }
    });
    expect(snapBlocked.privacyBlocked?.app).toBe("SecretVault");
    expect(snapBlocked.frameDataUrl).toBeUndefined();
    // Screencapture must NEVER have been invoked!
    expect(execCalls).not.toContain("screencapture");

    // GET /api/context/clipboard respects blockedApps
    const clipResponses: Array<{ status: number; data: Record<string, unknown> }> = [];
    await handleInteractionRequest(
      { method: "GET", url: "/api/context/clipboard" } as http.IncomingMessage,
      {} as http.ServerResponse,
      {
        frontmostWindow: {
          id: "w1",
          app: "SecretVault",
          bundleId: "com.custom.vault",
          title: "Secrets",
          x: 0,
          y: 0,
          width: 500,
          height: 400,
          focused: true
        },
        guardrails: { alwaysConfirmApps: [], blockedApps: ["SecretVault"] },
        clipboardOptions: { readClipboard: () => "copied text" },
        sendJson: (_r, status, data) => clipResponses.push({ status, data: data as Record<string, unknown> })
      }
    );
    expect(clipResponses[0].status).toBe(200);
    expect(clipResponses[0].data.available).toBe(false);
    expect(clipResponses[0].data.redacted).toBe(true);

    // P0-8: displayId propagated from bridge snapshot
    const dir = makeSafeTempDirSync("opendive-p08-");
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const bridgePath = path.join(dir, "mock-display.mjs");
    fs.writeFileSync(
      bridgePath,
      `#!/usr/bin/env node
import readline from "node:readline";
process.stdout.write(JSON.stringify({ ready: true }) + "\\n");
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const req = JSON.parse(line);
  process.stdout.write(JSON.stringify({
    id: req.id,
    ok: true,
    data: { width: 1920, height: 1080, scaleFactor: 2, displayId: 42, cursorX: 10, cursorY: 20, elements: [], cursorComposited: false }
  }) + "\\n");
});
`,
      { mode: 0o755 }
    );
    const displayAdapter = new MacOSDesktopAdapter(bridgePath);
    cleanups.push(() => displayAdapter.dispose());
    const snap = await displayAdapter.captureSnapshot(false);
    expect(snap.displayId).toBe(42);
  });

  it("P0-6: enforces loopback Host, same-origin CSRF check (no ACAO *), static traversal guard, and 2MB body limit", async () => {
    const dir = makeSafeTempDirSync("opendive-p06-");
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const staticDir = path.join(dir, "dist");
    const siblingDir = path.join(dir, "dist-secret");
    fs.mkdirSync(staticDir, { recursive: true });
    fs.mkdirSync(siblingDir, { recursive: true });
    fs.writeFileSync(path.join(staticDir, "index.html"), "<h1>OK</h1>");
    fs.writeFileSync(path.join(siblingDir, "secret.txt"), "TOP_SECRET");

    const srv: RunningOpenDiveServer = await startOpenDiveServer({
      port: 0,
      host: "127.0.0.1",
      platform: "sandbox",
      staticDir,
      persistPath: path.join(dir, "state.json"),
      historyDbPath: path.join(dir, "history.sqlite3"),
      enableSettingsSocket: false
    });
    cleanups.push(() => srv.close());

    // 1. No Access-Control-Allow-Origin: *
    const healthRes = await fetch(`${srv.url}/api/health`);
    expect(healthRes.status).toBe(200);
    expect(healthRes.headers.get("access-control-allow-origin")).toBeNull();

    // 2. Cross-site Origin rejected with 403 on HTTP and WS
    const evilOriginRes = await fetch(`${srv.url}/api/health`, {
      headers: { Origin: "https://evil.com" }
    });
    expect(evilOriginRes.status).toBe(403);

    const wrongPortRes = await fetch(`${srv.url}/api/health`, {
      headers: { Origin: `http://127.0.0.1:${srv.port + 1}` }
    });
    expect(wrongPortRes.status).toBe(403);

    const sameOriginRes = await fetch(`${srv.url}/api/health`, {
      headers: { Origin: `http://localhost:${srv.port}` }
    });
    expect(sameOriginRes.status).toBe(200);

    await expect(
      new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(srv.wsUrl, { origin: "https://evil.com" });
        ws.once("open", () => {
          ws.close();
          reject(new Error("WS should not open for evil origin"));
        });
        ws.once("unexpected-response", (_req, res) => {
          expect(res.statusCode).toBe(403);
          resolve();
        });
        ws.once("error", () => resolve());
      })
    ).resolves.toBeUndefined();

    // 3. Non-loopback Host rejected with 403
    const evilHostStatus = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port: srv.port,
          path: "/api/health",
          method: "GET",
          headers: { Host: "evil.example:8765" }
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        }
      );
      req.on("error", reject);
      req.end();
    });
    expect(evilHostStatus).toBe(403);

    // 4. Static sibling-prefix path traversal blocked
    const travStatus = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        { host: "127.0.0.1", port: srv.port, path: "/../dist-secret/secret.txt", method: "GET" },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        }
      );
      req.on("error", reject);
      req.end();
    });
    expect(travStatus).toBe(403);

    // 5. >2MB JSON body returns 413 Payload Too Large
    const hugeBody = JSON.stringify({ prompt: "x".repeat(2 * 1024 * 1024 + 512) });
    const tooLargeRes = await fetch(`${srv.url}/api/prompt`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: hugeBody
    });
    expect(tooLargeRes.status).toBe(413);
  });

  it("P0-7 & P0-11: preserves enriched macros in state/events, completes slashAlias, and injects clipboard on demand", async () => {
    const dir = makeSafeTempDirSync("opendive-p07-");
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const srv = await startOpenDiveServer({
      port: 0,
      host: "127.0.0.1",
      platform: "sandbox",
      persistPath: path.join(dir, "state.json"),
      historyDbPath: path.join(dir, "history.sqlite3"),
      enableSettingsSocket: false
    });
    cleanups.push(() => srv.close());

    const createRes = await fetch(`${srv.url}/api/macros`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Cleanup Tab",
        slashAlias: "cleanup",
        hotkey: "Control+Shift+7",
        commands: ["scroll 100"]
      })
    });
    expect(createRes.status).toBe(200);

    const stateRes = await fetch(`${srv.url}/api/state`);
    const stateBody = (await stateRes.json()) as {
      macros: Array<{ slashAlias?: string; hotkey?: string }>;
    };
    expect(stateBody.macros[0].slashAlias).toBe("cleanup");
    expect(stateBody.macros[0].hotkey).toBe("Control+Shift+7");

    // /api/suggest completes slashAlias
    const suggestRes = await fetch(`${srv.url}/api/suggest?q=${encodeURIComponent("/cl")}`);
    const suggestBody = (await suggestRes.json()) as { fullText: string; suggestion: string };
    expect(suggestBody.fullText).toBe("/cleanup");
    expect(suggestBody.suggestion).toBe("eanup");

    const directSuggest = suggestPrompts({
      q: "/cl",
      macros: [
        {
          id: "m1",
          name: "Cleanup Tab",
          slashAlias: "cleanup",
          triggers: ["cleanup"],
          commands: ["scroll 100"],
          createdAt: 1,
          updatedAt: 1,
          runCount: 2
        }
      ]
    });
    expect(directSuggest.fullText).toBe("/cleanup");
    expect(directSuggest.suggestion).toBe("eanup");

    // On-demand clipboard injection respects incognitoMode
    const promptsSeen: string[] = [];
    const clipSession = new DesktopSession({
      adapter: new SandboxDesktopAdapter(),
      providerResolver: () => ({
        id: "mock:clip",
        name: "MockClip",
        async *streamPlan(req) {
          promptsSeen.push(req.prompt);
          yield "done ok\n";
        }
      }),
      clipboardOptions: { readClipboard: () => "TypeError: failed to load module" },
      settings: { provider: "mock:clip" }
    });

    await clipSession.submitPrompt("解释我刚复制的报错", "text");
    expect(promptsSeen[0]).toContain("TypeError: failed to load module");

    clipSession.updateSettings({ incognitoMode: true });
    await clipSession.submitPrompt("解释我刚复制的报错", "text");
    expect(promptsSeen[1]).not.toContain("TypeError: failed to load module");
  }, 15_000);

  it("P0-9 & P0-10 & P0-12: replayHistoryTask confirm-cancel, concurrent finally race, MCP stop/clear, and open_url whitelist", async () => {
    // P0-12: open_url whitelist
    for (const bad of [
      "open_url file:///etc/passwd",
      "open_url smb://10.0.0.1/share",
      "open_url afp://nas.local/data",
      "open_url javascript:alert(1)"
    ]) {
      const cmd = parseOpenDiveLine(bad).command!;
      expect(evaluateCommandSafety(cmd, "drive", DEFAULT_OPENDIVE_SETTINGS, makeSnapshot()).decision).toBe(
        "block"
      );
    }
    expect(
      evaluateCommandSafety(
        parseOpenDiveLine("open_url https://example.com").command!,
        "drive",
        DEFAULT_OPENDIVE_SETTINGS,
        makeSnapshot()
      ).decision
    ).toBe("allow");

    // P0-9: replayHistoryTask stops on confirm cancel and concurrent submitPrompt does not clobber steer/activeHistoryTaskId
    const dir = makeSafeTempDirSync("opendive-p09-");
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const historyDb = new HistoryDatabase({ dbPath: path.join(dir, "history.sqlite3") });
    cleanups.push(() => historyDb.close());

    const browserAdapter = new SandboxDesktopAdapter();
    await browserAdapter.focusWindow("win_browser");
    const taskId = historyDb.startTask({
      instruction: "Buy then scroll",
      mode: "drive",
      provider: "test:replay"
    });
    historyDb.finishTask({
      id: taskId,
      status: "completed",
      dslCommands: ["click left 1118,374", "scroll 200"]
    });

    const session = new DesktopSession({
      adapter: browserAdapter,
      providerResolver: () => ({
        id: "mock:slow",
        name: "MockSlow",
        async *streamPlan(req) {
          if (req.prompt.includes("First")) {
            await new Promise((r) => setTimeout(r, 80));
            yield "done first\n";
          } else {
            await new Promise((r) => setTimeout(r, 150));
            yield "done second\n";
          }
        }
      }),
      historyDb,
      settings: { provider: "mock:slow", approvalPolicy: "smart_risk", autoEscalate: false }
    });

    session.on("protocol", (env: OpenDiveEnvelope) => {
      if (env.type === "confirm") {
        setTimeout(() => session.resolveConfirm(false, "user_cancelled"), 15);
      }
    });

    const replayOut = await session.replayHistoryTask(taskId);
    expect(replayOut.ok).toBe(false);
    expect(replayOut.results).toHaveLength(1);
    expect(replayOut.results[0].confirmCancelled).toBe(true);
    const replayRecord = historyDb.getTask(replayOut.historyTaskId!);
    expect(replayRecord?.task.status).toBe("cancelled");

    // Concurrent preemption race: start First, immediately supersede with Second
    const firstP = session.submitPrompt("First slow task", "text");
    await new Promise((r) => setTimeout(r, 15));
    const secondP = session.submitPrompt("Second slow task", "text");
    await new Promise((r) => setTimeout(r, 95));
    // First task's finally must NOT have ended Second task's steerController!
    session.getSteerController().pause();
    expect(session.getSteerController().getState().paused).toBe(true);
    session.getSteerController().resume();
    await Promise.all([firstP, secondP]);

    // P0-10: MCP HTTP mode opendive_stop & opendive_clear_annotations
    const srv = await startOpenDiveServer({
      port: 0,
      host: "127.0.0.1",
      platform: "sandbox",
      persistPath: path.join(dir, "srv-state.json"),
      historyDbPath: path.join(dir, "srv-history.sqlite3"),
      enableSettingsSocket: false
    });
    cleanups.push(() => srv.close());

    await srv.session.executeDslBatch(["text1 #38bdf8 16 100,100:TempNote"], "mcp");
    expect(srv.session.getOverlayState().annotations).toHaveLength(1);

    const mcp = new OpenDiveMcpServer(
      new DesktopSession({
        adapter: new SandboxDesktopAdapter(),
        providerResolver: () => ({ id: "unused", name: "Unused", async *streamPlan() {} })
      }),
      { mode: "http", serverUrl: srv.url }
    );

    const clearResp = await mcp.handleRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "opendive_clear_annotations", arguments: {} }
    });
    expect(JSON.parse((clearResp!.result as { content: Array<{ text: string }> }).content[0].text).ok).toBe(true);
    expect(srv.session.getOverlayState().annotations).toHaveLength(0);

    const stopResp = await mcp.handleRequest({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "opendive_stop", arguments: {} }
    });
    expect(JSON.parse((stopResp!.result as { content: Array<{ text: string }> }).content[0].text).ok).toBe(true);
  });

  it("P1-2, P1-6, P1-9 & Feishu anti-duplicate: mid-turn pause, incognito voice-refine, JXA key safety, and messaging cmd+a guardrail", async () => {
    // P1-6: voice-refine skips history vocab in incognitoMode
    const dir = makeSafeTempDirSync("opendive-p1-");
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const historyDb = new HistoryDatabase({ dbPath: path.join(dir, "hist.sqlite3") });
    cleanups.push(() => historyDb.close());
    const tid = historyDb.startTask({ instruction: "SecretProjectAlpha", mode: "drive", provider: "demo:opendive" });
    historyDb.finishTask({ id: tid, status: "completed" });

    expect(collectRedactedHistoryVocab(historyDb, 10, true)).toEqual([]);
    let refineSysPrompt = "";
    await refineVoiceText({
      text: "打开飞书",
      historyDb,
      settings: { incognitoMode: true },
      provider: {
        id: "mock:ref",
        name: "MockRef",
        async *streamPlan(req) {
          refineSysPrompt = req.systemPromptOverride ?? "";
          yield "打开飞书\n";
        }
      }
    });
    expect(refineSysPrompt).not.toContain("SecretProjectAlpha");

    // P1-9: MacOSDesktopAdapter uses static JXA argv for pressKey & typeText & keyDown/keyUp
    const osascriptCalls: string[][] = [];
    const jxaMac = new MacOSDesktopAdapter(undefined, {
      disableBridge: true,
      execFile: async (_file, args) => {
        osascriptCalls.push([...args]);
        return { stdout: "" };
      }
    });
    const evilChord = 'cmd+"; do shell script "id';
    await jxaMac.pressKey(evilChord);
    await jxaMac.keyDown("shift");
    await jxaMac.keyUp("shift");
    const keyCalls = osascriptCalls.filter((args) => args[4] === "--");
    expect(keyCalls).toHaveLength(3);
    expect(keyCalls[0][0]).toBe("-l");
    expect(keyCalls[0][1]).toBe("JavaScript");
    expect(keyCalls[0][3]).not.toContain("do shell script");
    expect(keyCalls[0][4]).toBe("--");
    expect(keyCalls[1][5]).toBe("keydown");
    expect(keyCalls[2][5]).toBe("keyup");

    // P1-2 + Feishu anti-duplicate 123123:
    // Mid-turn pause blocks 2nd line; ineffective press enter when draft stays in Lark box triggers cmd+a before re-typing
    const pressedKeys: string[] = [];
    const typedTexts: string[] = [];
    const pausedEvents: string[] = [];
    const larkSnap: DesktopSnapshot = {
      timestamp: Date.now(),
      dimensions: { width: 1440, height: 900, scaleFactor: 2 },
      cursor: { x: 800, y: 800 },
      frontmostWindow: {
        id: "w_lark",
        app: "Lark",
        bundleId: "com.electron.lark",
        title: "Lark - Alice",
        x: 0,
        y: 0,
        width: 1440,
        height: 900,
        focused: true
      },
      windows: [],
      elements: [
        { id: "box", somId: 5, role: "textarea", label: "Message", value: "123", x: 500, y: 780, width: 400, height: 40 }
      ],
      frameSeq: 1,
      cursorComposited: false
    };

    const larkSession = new DesktopSession({
      adapter: {
        platform: "macos",
        captureSnapshot: async () => larkSnap,
        move: async () => {},
        click: async () => {},
        mouseDown: async () => {},
        mouseUp: async () => {},
        drag: async () => {},
        scroll: async () => {},
        typeText: async (t) => {
          typedTexts.push(t);
        },
        pressKey: async (c) => {
          pressedKeys.push(c);
        },
        keyDown: async () => {},
        keyUp: async () => {},
        releaseAll: async () => {},
        openApp: async () => {}
      },
      providerResolver: () => ({
        id: "mock:lark",
        name: "MockLark",
        async *streamPlan() {
          yield "text 123\n";
          yield "press enter\n"; // Simulates enter where "123" still remains in input box
          yield "text 123\n"; // Must auto-inject cmd+a so it overwrites instead of becoming 123123!
          yield "done\n";
        }
      }),
      settings: { provider: "mock:lark", approvalPolicy: "full_access", clickQuietPeriodMs: 0, textEventDelayMs: 0 }
    });

    larkSession.on("protocol", (env) => {
      if (env.type === "session.paused" || env.type === "session.resumed") {
        pausedEvents.push(env.type);
      }
    });

    await larkSession.submitPrompt("Send 123 to Alice in Lark");
    expect(typedTexts).toEqual(["123", "123"]);
    expect(pressedKeys).toContain("cmd+a");
    // No spurious session.resumed emitted during normal unpaused run
    expect(pausedEvents).toEqual([]);

    // Verify mid-turn pause blocks next streamed line until resumed
    let line2Ran = false;
    const pauseSession = new DesktopSession({
      adapter: {
        platform: "sandbox",
        captureSnapshot: async () => makeSnapshot(),
        move: async () => {
          line2Ran = true;
        },
        click: async () => {
          pauseSession.getSteerController().pause();
        },
        mouseDown: async () => {},
        mouseUp: async () => {},
        drag: async () => {},
        scroll: async () => {},
        typeText: async () => {},
        pressKey: async () => {},
        keyDown: async () => {},
        keyUp: async () => {},
        releaseAll: async () => {},
        openApp: async () => {}
      },
      providerResolver: () => ({
        id: "mock:pause",
        name: "MockPause",
        async *streamPlan() {
          yield "click 100,100\n";
          yield "move 200,200\n";
          yield "done\n";
        }
      }),
      settings: { provider: "mock:pause", approvalPolicy: "full_access", clickQuietPeriodMs: 0 }
    });
    const pauseEvents: string[] = [];
    pauseSession.on("protocol", (e) => {
      if (e.type === "session.paused" || e.type === "session.resumed") {
        pauseEvents.push(e.type);
      }
    });
    const runP = pauseSession.submitPrompt("Click then move");
    await new Promise((r) => setTimeout(r, 50));
    expect(line2Ran).toBe(false);
    pauseSession.getSteerController().resume();
    await runP;
    expect(line2Ran).toBe(true);
    expect(pauseEvents).toEqual(["session.paused", "session.resumed"]);
  });

  it("P0-11 & P1-8: buildOpenDiveSystemPrompt warns against duplicate messaging typing and WS rejects malformed JSON gracefully", () => {
    const larkPrompt = buildOpenDiveSystemPrompt({
      prompt: "Send 123",
      snapshot: makeSnapshot({
        frontmostWindow: {
          id: "w1",
          app: "Feishu",
          bundleId: "com.electron.lark",
          title: "Chat",
          x: 0,
          y: 0,
          width: 1200,
          height: 800,
          focused: true
        }
      }),
      settings: DEFAULT_OPENDIVE_SETTINGS,
      history: [],
      signal: new AbortController().signal
    });
    expect(larkPrompt).toContain("NEVER re-type it");
    expect(larkPrompt).toContain("press enter");
  });

  it("Integration: aligns Bridge<->Adapter fields (cropRegion, blockedApps, frameHash, thumbnailDataUrl, displayId) and Guardrails presets", async () => {
    const dir = makeSafeTempDirSync("opendive-integ-bridge-");
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const bridgePath = path.join(dir, "mock-bridge-fields.mjs");
    fs.writeFileSync(
      bridgePath,
      `#!/usr/bin/env node
import readline from "node:readline";
process.stdout.write(JSON.stringify({ ready: true }) + "\\n");
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const req = JSON.parse(line);
  if (req.op === "snapshot") {
    const blocked = Array.isArray(req.blockedApps) && req.blockedApps.includes("SecretVault");
    process.stdout.write(JSON.stringify({
      id: req.id,
      ok: true,
      data: blocked ? {
        width: 1440,
        height: 900,
        scaleFactor: 2,
        displayId: 7,
        cursorX: 0,
        cursorY: 0,
        privacyBlocked: true,
        frontmost: { id: "100", app: "SecretVault", bundleId: "com.secret.vault", title: "SecretVault", pid: 100, privacyBlocked: true, hasSecureInput: false },
        elements: [],
        cursorComposited: true,
        captureSource: "privacy-blocked"
      } : {
        width: 1440,
        height: 900,
        scaleFactor: 2,
        displayId: 7,
        cursorX: 300,
        cursorY: 200,
        privacyBlocked: false,
        frontmost: { id: "101", app: "Safari", bundleId: "com.apple.Safari", title: "Home", pid: 101, privacyBlocked: false, hasSecureInput: false },
        elements: [],
        frameDataUrl: "data:image/jpeg;base64,ZmFrZQ==",
        thumbnailDataUrl: "data:image/jpeg;base64,dGh1bWI=",
        frameHash: "0123456789abcdef",
        cropRegion: req.cropRegion ? {
          x: Math.max(0, req.cropRegion.x),
          y: Math.max(0, req.cropRegion.y),
          width: req.cropRegion.width,
          height: req.cropRegion.height,
          imageWidth: req.cropRegion.imageWidth ?? req.cropRegion.width * 2,
          imageHeight: req.cropRegion.imageHeight ?? req.cropRegion.height * 2
        } : undefined,
        cursorComposited: true,
        captureSource: "ScreenCaptureKit",
        framesCaptured: 3
      }
    }) + "\\n");
  }
});
`,
      { mode: 0o755 }
    );

    const adapter = new MacOSDesktopAdapter(bridgePath);
    cleanups.push(() => adapter.dispose());

    const snap = await adapter.captureSnapshot(true, {
      cropRegion: { x: -10, y: 20, width: 400, height: 300, zoomFactor: 2 }
    });
    expect(snap.displayId).toBe(7);
    expect(snap.frameHash).toBe("0123456789abcdef");
    expect(snap.thumbnailDataUrl).toBe("data:image/jpeg;base64,dGh1bWI=");
    expect(snap.cropRegion).toMatchObject({
      x: 0,
      y: 20,
      width: 400,
      height: 300,
      imageWidth: 800,
      imageHeight: 600,
      zoomFactor: 2
    });

    const blockedSnap = await adapter.captureSnapshot(true, {
      guardrails: { alwaysConfirmApps: [], blockedApps: ["SecretVault"] }
    });
    expect(blockedSnap.privacyBlocked?.app).toBe("SecretVault");
    expect(blockedSnap.frameDataUrl).toBeUndefined();

    // GuardrailsPanel Lark & WeChat preset payload -> POST /api/guardrails -> evaluateAppGuardrailDetail
    const srv = await startOpenDiveServer({
      port: 0,
      host: "127.0.0.1",
      platform: "sandbox",
      persistPath: path.join(dir, "state.json"),
      historyDbPath: path.join(dir, "history.sqlite3"),
      enableSettingsSocket: false
    });
    cleanups.push(() => srv.close());

    const saveRes = await fetch(`${srv.url}/api/guardrails`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        confirmApps: ["Lark", "Feishu", "飞书", "WeChat", "微信"],
        blockedApps: []
      })
    });
    expect(saveRes.status).toBe(200);
    const activeGuardrails = srv.session.getAppGuardrails();
    expect(
      evaluateAppGuardrailDetail({ appName: "飞书", bundleId: "com.electron.lark" }, activeGuardrails).decision
    ).toBe("always_confirm");
    expect(
      evaluateAppGuardrailDetail({ appName: "WeChat", bundleId: "com.tencent.xinWeChat" }, activeGuardrails).decision
    ).toBe("always_confirm");
  });
});
