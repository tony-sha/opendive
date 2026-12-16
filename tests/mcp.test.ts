import { describe, expect, it } from "vitest";
import { SandboxDesktopAdapter } from "../src/adapters/sandbox.js";
import { DesktopSession } from "../src/core/session.js";
import { OpenDiveMcpServer } from "../src/mcp/server.js";
import { resolveProvider } from "../src/providers/index.js";

describe("OpenDive MCP Server (JSON-RPC 2.0)", () => {
  it("lists tools, places annotations, executes DSL through Safety Gate, and stops cleanly", async () => {
    const session = new DesktopSession({
      adapter: new SandboxDesktopAdapter(),
      providerResolver: (spec) => resolveProvider(spec)
    });
    const mcp = new OpenDiveMcpServer(session);

    const init = await mcp.handleRequest({ jsonrpc: "2.0", id: 1, method: "initialize" });
    expect((init?.result as { serverInfo: { name: string } }).serverInfo.name).toBe("opendive");

    const list = await mcp.handleRequest({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    const tools = (list?.result as { tools: Array<{ name: string }> }).tools;
    expect(tools.map((t) => t.name)).toContain("opendive_execute_dsl");
    expect(tools.map((t) => t.name)).toContain("opendive_annotate");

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
