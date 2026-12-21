// Minimal zero-dependency structural types aligned with @earendil-works/pi-coding-agent 1.10.0.
// Avoids TS2307 when Pi is declared as an optional peerDependency and prevents host-version drift.

export interface PiTextContent {
  type: "text";
  text: string;
}

export interface PiImageContent {
  type: "image";
  data: string;
  mimeType: string;
}

export type PiToolContent = PiTextContent | PiImageContent;

export interface PiToolResult<TDetails = unknown> {
  content: PiToolContent[];
  details: TDetails;
  isError?: boolean;
}

export interface PiToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface PiUIContext {
  notify(message: string, type?: "info" | "warning" | "error"): void;
}

export interface PiSessionEntry {
  type: string;
  id?: string;
  parentId?: string | null;
  timestamp?: string;
  customType?: string;
  data?: unknown;
}

export interface PiReadonlySessionManager {
  getBranch(): readonly PiSessionEntry[];
}

export interface PiSessionContext {
  ui: PiUIContext;
  hasUI: boolean;
  cwd: string;
  sessionManager: PiReadonlySessionManager;
}

export type PiCommandContext = PiSessionContext;

export interface PiSessionStartEvent {
  type: "session_start";
  reason: "startup" | "reload" | "new" | "resume" | "fork";
  previousSessionFile?: string;
}

export interface PiSessionShutdownEvent {
  type: "session_shutdown";
  reason: "quit" | "reload" | "new" | "resume" | "fork";
  targetSessionFile?: string;
}

export type PiSessionEvent = PiSessionStartEvent | PiSessionShutdownEvent;

export interface PiToolDefinition<TParams = Record<string, unknown>, TDetails = unknown> {
  name: string;
  label: string;
  description: string;
  promptSnippet?: string;
  promptGuidelines?: string[];
  parameters: Record<string, unknown>;
  annotations?: PiToolAnnotations;
  defaultActive?: boolean;
  executionMode?: "sequential" | "parallel";
  execute(
    toolCallId: string,
    params: TParams,
    signal: AbortSignal | undefined,
    onUpdate: ((partialResult: PiToolResult<TDetails>) => void) | undefined,
    ctx: PiSessionContext
  ): Promise<PiToolResult<TDetails>>;
}

export type PiFlagDefinition =
  | {
      description?: string;
      type: "boolean";
      default?: boolean;
    }
  | {
      description?: string;
      type: "string";
      default?: string;
    };

export interface PiAutocompleteItem {
  value: string;
  label: string;
  description?: string;
}

export interface PiCommandDefinition {
  description?: string;
  getArgumentCompletions?: (
    argumentPrefix: string
  ) => PiAutocompleteItem[] | null | Promise<PiAutocompleteItem[] | null>;
  handler: (args: string, ctx: PiCommandContext) => Promise<void> | void;
}

export interface PiExtensionAPI {
  on(
    event: "session_start",
    handler: (event: PiSessionStartEvent, ctx: PiSessionContext) => Promise<void> | void
  ): () => void;
  on(
    event: "session_shutdown",
    handler: (event: PiSessionShutdownEvent, ctx: PiSessionContext) => Promise<void> | void
  ): () => void;
  registerTool<TParams = Record<string, unknown>, TDetails = unknown>(
    tool: PiToolDefinition<TParams, TDetails>
  ): void;
  registerCommand(name: string, options: PiCommandDefinition): void;
  registerFlag(name: string, options: PiFlagDefinition): void;
  getFlag(name: string): boolean | string | undefined;
  appendEntry<T = unknown>(customType: string, data?: T): void;
  getActiveTools(): string[];
  setActiveTools(toolNames: string[]): void;
}
