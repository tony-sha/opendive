import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SandboxDesktopAdapter } from "../src/adapters/sandbox.js";
import { DesktopSession } from "../src/core/session.js";
import { makeSafeTempDirSync } from "../src/core/tmpdir.js";
import { StdioJsonRpcReader, type StdioJsonRpcFraming } from "../src/mcp/client.js";
import {
  OpenDiveMcpServer,
  OPENDIVE_SERVER_VERSION,
  SUPPORTED_PROTOCOL_VERSIONS,
  type JsonRpcResponse
} from "../src/mcp/server.js";
import { resolveProvider } from "../src/providers/index.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

interface SpawnedMcpClient {
  child: ChildProcessWithoutNullStreams;
  sendNdjson: (msg: Record<string, unknown>) => void;
  sendContentLength: (msg: Record<string, unknown>) => void;
  sendRaw: (text: string) => void;
  waitForId: (id: number | string | null, timeoutMs?: number) => Promise<{
    msg: JsonRpcResponse;
    framing: StdioJsonRpcFraming;
  }>;
  stderrLines: () => string;
  close: () => Promise<void>;
}

function spawnMcpServer(extraArgs: string[], dataDir: string): SpawnedMcpClient {
  const tsxBin = path.resolve(process.cwd(), "node_modules/.bin/tsx");
  const serverEntry = path.resolve(process.cwd(), "src/mcp/server.ts");
  const child = spawn(tsxBin, [serverEntry, "--platform", "sandbox", "--data-dir", dataDir, ...extraArgs], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, OPENDIVE_DATA_DIR: dataDir }
  });

  const reader = new StdioJsonRpcReader({ maxMessageBytes: 16 * 1024 * 1024 });
  const received: Array<{ msg: JsonRpcResponse; framing: StdioJsonRpcFraming }> = [];
  const waiters = new Set<() => void>();
  let stderr = "";

  child.stdout.on("data", (chunk) => {
    reader.push(chunk, (msg, framing) => {
      received.push({ msg: msg as JsonRpcResponse, framing });
      for (const w of waiters) w();
    });
  });
  child.stderr.on("data", (chunk) => {
    stderr += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
  });

  const client: SpawnedMcpClient = {
    child,
    sendNdjson(msg) {
      child.stdin.write(JSON.stringify(msg) + "\n", "utf8");
    },
    sendContentLength(msg) {
      const body = Buffer.from(JSON.stringify(msg), "utf8");
      const header = Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "utf8");
      child.stdin.write(Buffer.concat([header, body]));
    },
    sendRaw(text) {
      child.stdin.write(text, "utf8");
    },
    waitForId(id, timeoutMs = 8000) {
      return new Promise((resolve, reject) => {
        const check = () => {
          const idx = received.findIndex((item) => item.msg.id === id);
          if (idx !== -1) {
            const [hit] = received.splice(idx, 1);
            clearTimeout(timer);
            waiters.delete(check);
            resolve(hit);
          }
        };
        const timer = setTimeout(() => {
          waiters.delete(check);
          reject(
            new Error(
              `Timed out waiting for JSON-RPC id=${String(id)}. received=${JSON.stringify(received.map((r) => r.msg.id))}, stderr=${stderr}`
            )
          );
        }, timeoutMs);
        waiters.add(check);
        check();
      });
    },
    stderrLines: () => stderr,
    async close() {
      if (!child.killed && child.exitCode === null) {
        child.stdin.end();
        await new Promise<void>((resolve) => {
          const t = setTimeout(() => {
            child.kill("SIGKILL");
            resolve();
          }, 2000);
          child.once("exit", () => {
            clearTimeout(t);
            resolve();
          });
        });
      }
    }
  };

  cleanups.push(() => client.close());
  return client;
}

describe("OpenDive MCP Stdio E2E (Real Subprocess)", () => {
  it("handles NDJSON & Content-Length framing, version negotiation, ping, parse error (-32700), and -32602 validation", async () => {
    const dataDir = makeSafeTempDirSync("opendive-mcp-e2e-");
    cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));

    const client = spawnMcpServer([], dataDir);

    // 1. NDJSON initialize with fallback unknown version -> negotiates SUPPORTED_PROTOCOL_VERSIONS[0]
    client.sendNdjson({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "1999-01-01" }
    });
    const initResp = await client.waitForId(1);
    expect(initResp.framing).toBe("ndjson");
    expect((initResp.msg.result as { protocolVersion: string }).protocolVersion).toBe(
      SUPPORTED_PROTOCOL_VERSIONS[0]
    );
    expect((initResp.msg.result as { serverInfo: { version: string } }).serverInfo.version).toBe(
      OPENDIVE_SERVER_VERSION
    );

    // 2. Content-Length framed ping -> response MUST match Content-Length framing
    client.sendContentLength({ jsonrpc: "2.0", id: 2, method: "ping" });
    const pingResp = await client.waitForId(2);
    expect(pingResp.framing).toBe("content-length");
    expect(pingResp.msg.result).toEqual({});

    // 3. Version negotiation match (2025-06-18)
    client.sendContentLength({
      jsonrpc: "2.0",
      id: 3,
      method: "initialize",
      params: { protocolVersion: "2025-06-18" }
    });
    const initMatch = await client.waitForId(3);
    expect(initMatch.framing).toBe("content-length");
    expect((initMatch.msg.result as { protocolVersion: string }).protocolVersion).toBe("2025-06-18");

    // 4. Malformed JSON -> -32700 Parse error
    client.sendRaw("{not valid json\n");
    const parseErr = await client.waitForId(null);
    expect(parseErr.msg.error?.code).toBe(-32700);

    // 5. Unknown tool -> -32602 Invalid params
    client.sendNdjson({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "opendive_nonexistent", arguments: {} }
    });
    const unknownTool = await client.waitForId(4);
    expect(unknownTool.msg.error?.code).toBe(-32602);

    // 6. Extra property under additionalProperties: false -> -32602
    client.sendNdjson({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "opendive_observe", arguments: { bogusExtra: true } }
    });
    const badArgs = await client.waitForId(5);
    expect(badArgs.msg.error?.code).toBe(-32602);

    // 7. opendive_permissions returns sandbox status
    client.sendNdjson({
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { name: "opendive_permissions", arguments: {} }
    });
    const perms = await client.waitForId(6);
    const permsOut = JSON.parse(
      (perms.msg.result as { content: Array<{ text: string }> }).content[0].text
    ) as { ok: boolean; engineStatus: string; security: { headlessConfirmation: string } };
    expect(permsOut.ok).toBe(true);
    expect(permsOut.engineStatus).toBe("sandbox");
    expect(permsOut.security.headlessConfirmation).toBe("fail_closed");

    // 8. opendive_observe default includeImage=false returns NO image block
    client.sendNdjson({
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: { name: "opendive_observe", arguments: {} }
    });
    const obsDefault = await client.waitForId(7);
    const obsDefaultContent = (obsDefault.msg.result as { content: Array<{ type: string; text?: string }> }).content;
    expect(obsDefaultContent).toHaveLength(1);
    expect(obsDefaultContent[0].type).toBe("text");
    expect(obsDefaultContent[0].text).not.toContain("frameDataUrl");

    // 9. Strict -32602 validation on new background targeting params
    for (const [reqId, toolName, badParams] of [
      [8, "opendive_list_windows", { bogus: 1 }],
      [9, "opendive_observe", { windowId: 12345 }],
      [10, "opendive_observe", { includeMenuBar: "yes" }],
      [11, "opendive_som_inspect", { pid: "not-a-number" }],
      [12, "opendive_click", { background: "true" }],
      [13, "opendive_type", { text: "hi", pageId: 99 }],
      [14, "opendive_press_key", { key: "a", extraField: true }],
      [15, "opendive_scroll", { deltaY: -100, windowId: false }]
    ] as const) {
      client.sendNdjson({
        jsonrpc: "2.0",
        id: reqId,
        method: "tools/call",
        params: { name: toolName, arguments: badParams }
      });
      const errResp = await client.waitForId(reqId);
      expect(errResp.msg.error?.code, `${toolName} ${JSON.stringify(badParams)}`).toBe(-32602);
    }
  }, 20_000);

  it("enforces --read-only hiding write tools and rejecting mutating calls + browser_tabs(switch)", async () => {
    const dataDir = makeSafeTempDirSync("opendive-mcp-ro-");
    cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));

    const client = spawnMcpServer(["--read-only"], dataDir);

    client.sendNdjson({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const listResp = await client.waitForId(1);
    const names = (listResp.msg.result as { tools: Array<{ name: string }> }).tools.map((t) => t.name);
    expect(names).toHaveLength(9);
    expect(names).toContain("opendive_list_windows");
    expect(names).toContain("opendive_observe");
    expect(names).toContain("opendive_permissions");
    expect(names).toContain("opendive_browser_tabs");
    expect(names).toContain("opendive_stop");
    expect(names).not.toContain("opendive_click");
    expect(names).not.toContain("opendive_type");
    expect(names).not.toContain("opendive_open_app");
    expect(names).not.toContain("opendive_execute_dsl");

    // opendive_list_windows is allowed in --read-only
    client.sendNdjson({
      jsonrpc: "2.0",
      id: 101,
      method: "tools/call",
      params: { name: "opendive_list_windows", arguments: {} }
    });
    const roWinResp = await client.waitForId(101);
    const roWinRes = roWinResp.msg.result as { isError?: boolean; content: Array<{ text: string }> };
    expect(roWinRes.isError).toBeUndefined();
    expect(JSON.parse(roWinRes.content[0].text).ok).toBe(true);

    // Direct call to write tool -> READ_ONLY_MODE
    client.sendNdjson({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "opendive_click", arguments: { x: 100, y: 100 } }
    });
    const clickResp = await client.waitForId(2);
    const clickRes = clickResp.msg.result as { isError?: boolean; content: Array<{ text: string }> };
    expect(clickRes.isError).toBe(true);
    expect(JSON.parse(clickRes.content[0].text).code).toBe("READ_ONLY_MODE");

    // opendive_browser_tabs action="switch" -> READ_ONLY_MODE
    client.sendNdjson({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "opendive_browser_tabs", arguments: { action: "switch", tabId: "tab-2" } }
    });
    const switchResp = await client.waitForId(3);
    const switchRes = switchResp.msg.result as { isError?: boolean; content: Array<{ text: string }> };
    expect(switchRes.isError).toBe(true);
    expect(JSON.parse(switchRes.content[0].text).code).toBe("READ_ONLY_MODE");

    // opendive_stop always allowed even in --read-only
    client.sendNdjson({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "opendive_stop", arguments: {} }
    });
    const stopResp = await client.waitForId(4);
    expect((stopResp.msg.result as { isError?: boolean }).isError).toBeUndefined();
  }, 20_000);

  it("serializes DesktopSession tool calls in FIFO order, cancels queued requests, and emits native image blocks without frameDataUrl", async () => {
    const adapter = new SandboxDesktopAdapter();
    const origCapture = adapter.captureSnapshot.bind(adapter);
    const fakePngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    const callOrder: string[] = [];
    let activeCount = 0;
    let maxConcurrent = 0;

    adapter.captureSnapshot = async (drawCursor: boolean) => {
      activeCount += 1;
      maxConcurrent = Math.max(maxConcurrent, activeCount);
      callOrder.push("start");
      await new Promise((r) => setTimeout(r, 40));
      const snap = await origCapture(drawCursor);
      snap.frameDataUrl = `data:image/png;base64,${fakePngBase64}`;
      activeCount -= 1;
      callOrder.push("end");
      return snap;
    };

    const session = new DesktopSession({
      adapter,
      providerResolver: (spec) => resolveProvider(spec),
      headlessConfirmation: "fail_closed"
    });
    const mcp = new OpenDiveMcpServer(session);

    // Enqueue observe + list_windows + observe + som_inspect concurrently + cancel q2 while queued
    const p1 = mcp.handleRequest({
      jsonrpc: "2.0",
      id: "q1",
      method: "tools/call",
      params: { name: "opendive_observe", arguments: { includeImage: true } }
    });
    const pWin = mcp.handleRequest({
      jsonrpc: "2.0",
      id: "qWin",
      method: "tools/call",
      params: { name: "opendive_list_windows", arguments: {} }
    });
    const p2 = mcp.handleRequest({
      jsonrpc: "2.0",
      id: "q2",
      method: "tools/call",
      params: { name: "opendive_observe", arguments: {} }
    });
    const p3 = mcp.handleRequest({
      jsonrpc: "2.0",
      id: "q3",
      method: "tools/call",
      params: { name: "opendive_som_inspect", arguments: { includeImage: true } }
    });

    // Bypass ping finishes while q1 is still executing
    const pingResp = await mcp.handleRequest({ jsonrpc: "2.0", id: "ping1", method: "ping" });
    expect(pingResp?.result).toEqual({});

    // Cancel q2 while it is sitting in FIFO queue
    await mcp.handleRequest({
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: "q2", reason: "User cancelled" }
    });

    const [r1, rWin, r2, r3] = await Promise.all([p1, pWin, p2, p3]);
    expect(maxConcurrent).toBe(1);
    expect(callOrder).toEqual(["start", "end", "start", "end"]); // q2 never ran!
    expect((rWin?.result as { isError?: boolean }).isError).toBeUndefined();

    // r2 was aborted cleanly
    const r2Res = r2?.result as { isError?: boolean; content: Array<{ text: string }> };
    expect(r2Res.isError).toBe(true);
    expect(JSON.parse(r2Res.content[0].text).code).toBe("ABORTED");

    // r1 and r3 emit native image content block and strip frameDataUrl from JSON text
    for (const resp of [r1, r3]) {
      const content = (
        resp?.result as {
          content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
        }
      ).content;
      expect(content).toHaveLength(2);
      expect(content[0].type).toBe("text");
      expect(content[0].text).not.toContain("frameDataUrl");
      expect(content[1]).toEqual({
        type: "image",
        data: fakePngBase64,
        mimeType: "image/png"
      });
    }
  });

  it("rejects oversized messages safely in StdioJsonRpcReader", () => {
    const errors: Array<{ oversized?: boolean; framing: StdioJsonRpcFraming }> = [];
    const reader = new StdioJsonRpcReader({
      maxMessageBytes: 64,
      onParseError: (info) => errors.push({ oversized: info.oversized, framing: info.framing })
    });
    const messages: unknown[] = [];

    const bigBody = "a".repeat(200);
    const frame = `Content-Length: ${bigBody.length}\r\n\r\n${bigBody}`;
    reader.push(frame, (m) => messages.push(m));
    expect(errors).toHaveLength(1);
    expect(errors[0].oversized).toBe(true);
    expect(errors[0].framing).toBe("content-length");
    expect(messages).toHaveLength(0);

    // Subsequent valid message still parses cleanly!
    reader.push(JSON.stringify({ jsonrpc: "2.0", id: 9, method: "ping" }) + "\n", (m) =>
      messages.push(m)
    );
    expect(messages).toHaveLength(1);
    expect(reader.getLastFraming()).toBe("ndjson");
  });

  it("supports real cross-window SandboxDesktopAdapter background E2E (list -> observe -> click -> stale -> requires_foreground)", async () => {
    const dataDir = makeSafeTempDirSync("opendive-mcp-bg-e2e-");
    cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));

    const client = spawnMcpServer([], dataDir);

    const callTool = async (id: number, name: string, args: Record<string, unknown>) => {
      client.sendNdjson({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name, arguments: args }
      });
      const resp = await client.waitForId(id);
      const result = resp.msg.result as { isError?: boolean; content: Array<{ type: string; text: string }> };
      return {
        isError: Boolean(result?.isError),
        data: JSON.parse(result.content[0].text) as Record<string, unknown>
      };
    };

    // 1. Foreground baseline: win_sheet is active, cursor at (640, 380)
    const fgBefore = await callTool(1, "opendive_observe", {});
    expect(fgBefore.isError).toBe(false);
    expect((fgBefore.data.frontmostWindow as { id: string }).id).toBe("win_sheet");
    expect(fgBefore.data.cursor).toEqual({ x: 640, y: 380 });

    // 2. list_windows finds background win_notes while redacting win_vault
    const winList = await callTool(2, "opendive_list_windows", {});
    expect(winList.isError).toBe(false);
    const windows = winList.data.windows as Array<{
      id: string;
      pid?: number;
      focused?: boolean;
      privacyBlocked?: boolean;
      title?: string;
    }>;
    const notesWin = windows.find((w) => w.id === "win_notes");
    expect(notesWin).toBeDefined();
    expect(notesWin?.focused).toBe(false);
    // session.listWindows filters out privacy-blocked windows by default
    expect(windows.find((w) => w.id === "win_vault")).toBeUndefined();

    // Direct background observe on privacy-blocked win_vault fails closed
    const vaultObs = await callTool(21, "opendive_observe", { windowId: "win_vault" });
    expect(vaultObs.data.privacyBlocked).toBeTruthy();
    expect(vaultObs.data.elements).toEqual([]);

    // 3. Background observe(windowId="win_notes") returns scoped elements only
    const bgObs = await callTool(3, "opendive_observe", { windowId: "win_notes" });
    expect(bgObs.isError).toBe(false);
    expect(bgObs.data.captureScope).toBe("window");
    expect((bgObs.data.targetWindow as { id: string }).id).toBe("win_notes");
    const bgElements = bgObs.data.elements as Array<{ id: string; windowId?: string }>;
    expect(bgElements.length).toBeGreaterThan(0);
    expect(bgElements.every((el) => el.windowId === "win_notes")).toBe(true);

    // 4. Background click on notes_editor succeeds without moving cursor or switching active window
    const bgClick = await callTool(4, "opendive_click", {
      windowId: "win_notes",
      elementId: "notes_editor"
    });
    expect(bgClick.isError).toBe(false);
    expect(bgClick.data.ok).toBe(true);
    expect(bgClick.data.method).toBe("ax-press");

    // 4b. Background click on sensitive "Send Summary Email" still fails closed with CONFIRMATION_REQUIRED
    const bgSensitive = await callTool(41, "opendive_click", {
      windowId: "win_notes",
      elementId: "notes_send_btn"
    });
    expect(bgSensitive.isError).toBe(true);
    expect(bgSensitive.data.code).toBe("CONFIRMATION_REQUIRED");

    const fgAfter = await callTool(5, "opendive_observe", {});
    expect(fgAfter.isError).toBe(false);
    expect((fgAfter.data.frontmostWindow as { id: string }).id).toBe("win_sheet");
    expect(fgAfter.data.cursor).toEqual({ x: 640, y: 380 });

    // 5. Cross-window element mismatch -> STALE_OR_MISMATCHED_ELEMENT
    const mismatch = await callTool(6, "opendive_click", {
      windowId: "win_notes",
      elementId: "sheet_dedupe_btn"
    });
    expect(mismatch.isError).toBe(true);
    expect(mismatch.data.ok).toBe(false);
    expect(mismatch.data.code).toBe("STALE_OR_MISMATCHED_ELEMENT");

    // 6. Background scroll / browser click without CDP -> REQUIRES_FOREGROUND
    const bgScroll = await callTool(7, "opendive_scroll", {
      windowId: "win_notes",
      deltaY: -120
    });
    expect(bgScroll.isError).toBe(true);
    expect(bgScroll.data.code).toBe("REQUIRES_FOREGROUND");
    expect(bgScroll.data.requiresForeground).toBe(true);

    await callTool(8, "opendive_observe", { windowId: "win_browser" });
    const bgBrowserClick = await callTool(9, "opendive_click", {
      windowId: "win_browser",
      elementId: "browser_reviews_tab"
    });
    expect(bgBrowserClick.isError).toBe(true);
    expect(bgBrowserClick.data.code).toBe("REQUIRES_FOREGROUND");
    expect(bgBrowserClick.data.requiresForeground).toBe(true);

    // Final invariant: foreground window and cursor are still completely untouched
    const fgFinal = await callTool(10, "opendive_observe", {});
    expect((fgFinal.data.frontmostWindow as { id: string }).id).toBe("win_sheet");
    expect(fgFinal.data.cursor).toEqual({ x: 640, y: 380 });
  }, 20_000);
});
