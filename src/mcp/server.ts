#!/usr/bin/env node
// OpenDive Model Context Protocol (MCP) Stdio Server (JSON-RPC 2.0)
// Allows Claude Code, Codex, Cursor, or Antigravity to observe & control the desktop
// through the exact same OpenDive DSL, Safety Gate, and Inkwash overlay engine.

import readline from "node:readline";
import { SandboxDesktopAdapter } from "../adapters/sandbox.js";
import { DesktopSession } from "../core/session.js";
import { resolveProvider } from "../providers/index.js";

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string };
}

export const MCP_TOOLS = [
  {
    name: "opendive_observe",
    description: "Capture current desktop state, active window, visible AX elements, and Privacy Shield status.",
    inputSchema: { type: "object", properties: {} }
  },
  {
    name: "opendive_prompt",
    description: "Run a natural-language voice/text instruction through OpenDive's instant grammar or streaming planner.",
    inputSchema: {
      type: "object",
      properties: { prompt: { type: "string" } },
      required: ["prompt"]
    }
  },
  {
    name: "opendive_execute_dsl",
    description: "Execute one or more OpenDive line-oriented DSL commands (move, click, text, pen1, text1, confirm, release, etc.) through the Safety Gate.",
    inputSchema: {
      type: "object",
      properties: {
        lines: { type: "array", items: { type: "string" } }
      },
      required: ["lines"]
    }
  },
  {
    name: "opendive_annotate",
    description: "Place a frosted glass annotation card (text1) on screen without moving the user's mouse.",
    inputSchema: {
      type: "object",
      properties: {
        x: { type: "number" },
        y: { type: "number" },
        text: { type: "string" },
        color: { type: "string" }
      },
      required: ["x", "y", "text"]
    }
  },
  {
    name: "opendive_clear_annotations",
    description: "Clear all active Inkwash strokes and frosted glass annotations.",
    inputSchema: { type: "object", properties: {} }
  },
  {
    name: "opendive_stop",
    description: "Trigger emergency stop (equivalent to Esc × 2) and release all held keys & mouse buttons.",
    inputSchema: { type: "object", properties: {} }
  }
];

export class OpenDiveMcpServer {
  constructor(private readonly session: DesktopSession) {}

  async handleRequest(req: JsonRpcRequest): Promise<JsonRpcResponse | null> {
    if (req.id === undefined) return null; // notification

    try {
      switch (req.method) {
        case "initialize":
          return {
            jsonrpc: "2.0",
            id: req.id,
            result: {
              protocolVersion: "2024-11-05",
              serverInfo: { name: "opendive", version: "1.0.0" },
              capabilities: { tools: {} }
            }
          };

        case "tools/list":
          return {
            jsonrpc: "2.0",
            id: req.id,
            result: { tools: MCP_TOOLS }
          };

        case "tools/call": {
          const name = String(req.params?.name ?? "");
          const args = (req.params?.arguments ?? {}) as Record<string, unknown>;
          const output = await this.dispatchTool(name, args);
          return {
            jsonrpc: "2.0",
            id: req.id,
            result: {
              content: [{ type: "text", text: JSON.stringify(output, null, 2) }]
            }
          };
        }

        default:
          return {
            jsonrpc: "2.0",
            id: req.id,
            error: { code: -32601, message: `Method not found: ${req.method}` }
          };
      }
    } catch (err) {
      return {
        jsonrpc: "2.0",
        id: req.id,
        error: { code: -32000, message: err instanceof Error ? err.message : String(err) }
      };
    }
  }

  private async dispatchTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    switch (name) {
      case "opendive_observe":
        return await this.session.observe();
      case "opendive_prompt":
        return await this.session.submitPrompt(String(args.prompt ?? ""), "mcp");
      case "opendive_execute_dsl": {
        const lines = Array.isArray(args.lines) ? args.lines.map(String) : [];
        return { results: await this.session.executeDslBatch(lines, "mcp") };
      }
      case "opendive_annotate": {
        const x = Math.round(Number(args.x ?? 400));
        const y = Math.round(Number(args.y ?? 300));
        const color = String(args.color ?? "#38bdf8");
        const text = String(args.text ?? "Annotation");
        const results = await this.session.executeDslBatch([`text1 ${color} 15 ${x},${y}:${text}`], "mcp");
        return { results, overlay: this.session.getOverlayState() };
      }
      case "opendive_clear_annotations":
        this.session.clearAnnotations("model");
        return { ok: true };
      case "opendive_stop":
        await this.session.emergencyStop("mcp_stop", "Stopped via MCP");
        return { ok: true };
      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  }
}

// Run stdio server if invoked directly
if (import.meta.url === `file://${process.argv[1]}`) {
  const session = new DesktopSession({
    adapter: new SandboxDesktopAdapter(),
    providerResolver: (spec) => resolveProvider(spec)
  });
  const mcp = new OpenDiveMcpServer(session);
  const rl = readline.createInterface({ input: process.stdin });
  rl.on("line", async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const req = JSON.parse(trimmed) as JsonRpcRequest;
      const resp = await mcp.handleRequest(req);
      if (resp) process.stdout.write(JSON.stringify(resp) + "\n");
    } catch {
      process.stdout.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Parse error" }
        }) + "\n"
      );
    }
  });
}
