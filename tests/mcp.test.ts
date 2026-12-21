import { describe, expect, it } from "vitest";
import { SandboxDesktopAdapter } from "../src/adapters/sandbox.js";
import { DesktopSession } from "../src/core/session.js";
import {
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
          inputSchema: { additionalProperties?: boolean };
        }>;
      }
    ).tools;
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
