import {
  createOpenDiveMcpRuntime,
  type McpPlatformMode,
  type OpenDiveMcpRuntime,
  type OpenDiveMcpServerOptions
} from "../mcp/server.js";
import type { PiToolContent } from "./types.js";

export interface OpenDivePiRuntimeConfig {
  platform: McpPlatformMode;
  readOnly: boolean;
  allowTerminal: boolean;
  dataDir?: string;
  bridgePath?: string;
}

export interface OpenDivePiRuntimeSnapshot extends OpenDivePiRuntimeConfig {
  initialized: boolean;
}

export interface OpenDivePiToolCallResult {
  content: PiToolContent[];
  details: Record<string, unknown>;
  isError: boolean;
}

type RuntimeFactory = (options: OpenDiveMcpServerOptions) => OpenDiveMcpRuntime;

function getAbortMessage(signal: AbortSignal): string {
  const reason = signal.reason;
  if (reason instanceof Error && reason.message) return reason.message;
  if (typeof reason === "string" && reason.trim()) return reason.trim();
  return "Request cancelled";
}

function parseDetailsFromContent(content: PiToolContent[], isError: boolean): Record<string, unknown> {
  const firstText = content.find((block): block is { type: "text"; text: string } => block.type === "text");
  if (!firstText) {
    return { ok: !isError };
  }
  try {
    const parsed = JSON.parse(firstText.text) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return { ok: !isError, value: parsed };
  } catch {
    return { ok: !isError, raw: firstText.text };
  }
}

function normalizeMcpContent(rawContent: unknown): PiToolContent[] {
  if (!Array.isArray(rawContent)) return [];
  const blocks: PiToolContent[] = [];
  for (const item of rawContent) {
    if (!item || typeof item !== "object") continue;
    const candidate = item as { type?: unknown; text?: unknown; data?: unknown; mimeType?: unknown };
    if (candidate.type === "text" && typeof candidate.text === "string") {
      blocks.push({ type: "text", text: candidate.text });
    } else if (
      candidate.type === "image" &&
      typeof candidate.data === "string" &&
      typeof candidate.mimeType === "string"
    ) {
      blocks.push({ type: "image", data: candidate.data, mimeType: candidate.mimeType });
    }
  }
  return blocks;
}

/**
 * Lazy in-process runtime wrapper for OpenDive's Pi Agent extension.
 * Construction performs zero side effects (no subprocesses, Swift compile, or SQLite).
 */
export class OpenDivePiRuntime {
  private config: OpenDivePiRuntimeConfig;
  private readonly runtimeFactory: RuntimeFactory;
  private runtime: OpenDiveMcpRuntime | null = null;
  private disposePromise: Promise<void> | null = null;
  private nextRequestId = 1;

  constructor(
    initialConfig: Partial<OpenDivePiRuntimeConfig> = {},
    runtimeFactory: RuntimeFactory = createOpenDiveMcpRuntime
  ) {
    this.config = {
      platform: initialConfig.platform ?? "auto",
      readOnly: Boolean(initialConfig.readOnly),
      allowTerminal: Boolean(initialConfig.allowTerminal),
      ...(initialConfig.dataDir ? { dataDir: initialConfig.dataDir } : {}),
      ...(initialConfig.bridgePath ? { bridgePath: initialConfig.bridgePath } : {})
    };
    this.runtimeFactory = runtimeFactory;
  }

  configure(partial: Partial<OpenDivePiRuntimeConfig>): void {
    if (partial.platform !== undefined) {
      this.config.platform = partial.platform;
    }
    if (partial.allowTerminal !== undefined) {
      this.config.allowTerminal = Boolean(partial.allowTerminal);
    }
    if (partial.dataDir !== undefined) {
      this.config.dataDir = partial.dataDir;
    }
    if (partial.bridgePath !== undefined) {
      this.config.bridgePath = partial.bridgePath;
    }
    if (partial.readOnly !== undefined) {
      this.setReadOnly(partial.readOnly);
    }
  }

  setReadOnly(value: boolean): void {
    const next = Boolean(value);
    this.config.readOnly = next;
    if (this.runtime) {
      this.runtime.mcp.setReadOnly(next);
    }
  }

  isReadOnly(): boolean {
    return this.runtime ? this.runtime.mcp.isReadOnly() : this.config.readOnly;
  }

  getConfig(): OpenDivePiRuntimeSnapshot {
    return {
      ...this.config,
      readOnly: this.isReadOnly(),
      initialized: this.runtime !== null
    };
  }

  private ensureRuntime(): OpenDiveMcpRuntime {
    if (!this.runtime) {
      this.runtime = this.runtimeFactory({
        mode: "session",
        platform: this.config.platform,
        readOnly: this.config.readOnly,
        allowTerminal: this.config.allowTerminal,
        headlessConfirmation: "fail_closed",
        ...(this.config.dataDir ? { dataDir: this.config.dataDir } : {}),
        ...(this.config.bridgePath ? { bridgePath: this.config.bridgePath } : {})
      });
    }
    return this.runtime;
  }

  async callTool(
    name: string,
    args: Record<string, unknown> = {},
    signal?: AbortSignal
  ): Promise<OpenDivePiToolCallResult> {
    if (signal?.aborted) {
      const payload = { ok: false, code: "ABORTED", error: getAbortMessage(signal) };
      return {
        content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
        details: payload,
        isError: true
      };
    }

    const runtime = this.ensureRuntime();
    const resp = await runtime.mcp.handleRequest(
      {
        jsonrpc: "2.0",
        id: this.nextRequestId++,
        method: "tools/call",
        params: {
          name,
          arguments: args
        }
      },
      signal ? { signal } : undefined
    );

    if (!resp) {
      const payload = { ok: false, code: "EMPTY_RESPONSE", error: `Tool "${name}" returned no response.` };
      return {
        content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
        details: payload,
        isError: true
      };
    }

    if (resp.error) {
      const payload = {
        ok: false,
        code: "RPC_ERROR",
        rpcCode: resp.error.code,
        error: resp.error.message
      };
      return {
        content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
        details: payload,
        isError: true
      };
    }

    const rawResult =
      resp.result && typeof resp.result === "object"
        ? (resp.result as { content?: unknown; isError?: unknown })
        : {};
    const content = normalizeMcpContent(rawResult.content);
    const flaggedError = rawResult.isError === true;
    const details = parseDetailsFromContent(content, flaggedError);
    const isError = flaggedError || details.ok === false;

    if (content.length === 0) {
      const fallback = JSON.stringify(details, null, 2);
      return {
        content: [{ type: "text", text: fallback }],
        details,
        isError
      };
    }

    return {
      content,
      details,
      isError
    };
  }

  /** Idempotently disposes the underlying MCP runtime if initialized. */
  async dispose(): Promise<void> {
    if (this.disposePromise) {
      await this.disposePromise;
      return;
    }
    const active = this.runtime;
    if (!active) {
      return;
    }
    this.runtime = null;
    this.disposePromise = active.dispose().finally(() => {
      this.disposePromise = null;
    });
    await this.disposePromise;
  }
}
