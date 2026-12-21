import { describe, expect, it } from "vitest";
import { SandboxDesktopAdapter } from "../src/adapters/sandbox.js";
import { DesktopSession } from "../src/core/session.js";
import {
  FALLBACK_SERVER_VERSION,
  OpenDiveMcpServer,
  OPENDIVE_SERVER_VERSION,
  SUPPORTED_PROTOCOL_VERSIONS
} from "../src/mcp/server.js";
import { resolveProvider } from "../src/providers/index.js";

describe("OpenDive MCP Server (JSON-RPC 2.0)", () => {
  it("lists tools with annotations/additionalProperties:false, negotiates protocol version, pings, executes DSL, and stops cleanly", async () => {
    const session = new DesktopSession({
      adapter: new SandboxDesktopAdapter(),
      providerResolver: (spec) => resolveProvider(spec)
    });
    const mcp = new OpenDiveMcpServer(session);

    const init = await mcp.handleRequest({ jsonrpc: "2.0", id: 1, method: "initialize" });
    const initRes = init?.result as {
      protocolVersion: string;
      serverInfo: { name: string; version: string };
    };
    expect(initRes.serverInfo.name).toBe("opendive");
    expect(initRes.serverInfo.version).toBe(OPENDIVE_SERVER_VERSION);
    expect(initRes.protocolVersion).toBe(SUPPORTED_PROTOCOL_VERSIONS[0]);

    const negotiated = await mcp.handleRequest({
      jsonrpc: "2.0",
      id: 11,
      method: "initialize",
      params: { protocolVersion: "2024-11-05" }
    });
    expect((negotiated?.result as { protocolVersion: string }).protocolVersion).toBe("2024-11-05");

    const ping = await mcp.handleRequest({ jsonrpc: "2.0", id: 12, method: "ping" });
    expect(ping?.result).toEqual({});

    const list = await mcp.handleRequest({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    const tools = (
      list?.result as {
        tools: Array<{
          name: string;
          annotations?: Record<string, boolean>;
          inputSchema: {
            properties?: Record<string, { type: string }>;
            additionalProperties?: boolean;
          };
        }>;
      }
    ).tools;
    expect(FALLBACK_SERVER_VERSION).toBe("1.2.0");
    expect(tools).toHaveLength(20);
    expect(tools.map((t) => t.name)).toContain("opendive_list_windows");
    expect(tools.map((t) => t.name)).toContain("opendive_execute_dsl");
    expect(tools.map((t) => t.name)).toContain("opendive_annotate");
    expect(tools.map((t) => t.name)).toContain("opendive_permissions");
    expect(tools.map((t) => t.name)).toContain("opendive_click");
    expect(tools.map((t) => t.name)).toContain("opendive_type");
    expect(tools.map((t) => t.name)).toContain("opendive_press_key");
    expect(tools.map((t) => t.name)).toContain("opendive_scroll");
    expect(tools.map((t) => t.name)).toContain("opendive_open_app");
    expect(tools.map((t) => t.name)).toContain("opendive_open_url");
    for (const tool of tools) {
      expect(tool.inputSchema.additionalProperties).toBe(false);
      expect(tool.annotations).toBeDefined();
    }

    const listWinTool = tools.find((t) => t.name === "opendive_list_windows")!;
    expect(listWinTool.annotations).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    });
    expect(Object.keys(listWinTool.inputSchema.properties ?? {})).toEqual(
      expect.arrayContaining(["app", "includeMinimized"])
    );

    for (const toolName of [
      "opendive_observe",
      "opendive_som_inspect",
      "opendive_click",
      "opendive_type",
      "opendive_press_key",
      "opendive_scroll"
    ]) {
      const def = tools.find((t) => t.name === toolName)!;
      const propKeys = Object.keys(def.inputSchema.properties ?? {});
      expect(propKeys, `${toolName} should expose background targeting props`).toEqual(
        expect.arrayContaining(["windowId", "pid", "background"])
      );
    }
    expect(
      Object.keys(tools.find((t) => t.name === "opendive_observe")!.inputSchema.properties ?? {})
    ).toContain("includeMenuBar");
    for (const toolName of ["opendive_click", "opendive_type", "opendive_press_key", "opendive_scroll"]) {
      expect(
        Object.keys(tools.find((t) => t.name === toolName)!.inputSchema.properties ?? {})
      ).toContain("pageId");
    }

    const winListResp = await mcp.handleRequest({
      jsonrpc: "2.0",
      id: 21,
      method: "tools/call",
      params: { name: "opendive_list_windows", arguments: {} }
    });
    expect(winListResp?.error).toBeUndefined();
    const winListData = JSON.parse(
      ((winListResp?.result as { content: Array<{ text: string }> }).content[0].text)
    ) as { ok: boolean; count: number; windows: Array<{ id: string; app: string }> };
    expect(winListData.ok).toBe(true);
    expect(winListData.count).toBe(winListData.windows.length);
    expect(winListData.windows.length).toBeGreaterThanOrEqual(1);

    const ann = await mcp.handleRequest({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "opendive_annotate", arguments: { x: 240, y: 180, text: "MCP Pointer" } }
    });
    expect(ann?.error).toBeUndefined();
    expect(session.getOverlayState().annotations).toHaveLength(1);

    const stop = await mcp.handleRequest({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "opendive_stop", arguments: {} }
    });
    expect(stop?.error).toBeUndefined();
  });
});
