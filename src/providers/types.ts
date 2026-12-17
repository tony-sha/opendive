import type { ConversationMessage } from "../core/context-window.js";
import type { RecentTaskMemory } from "../core/history-db.js";
import { formatSomElementsPrompt } from "../core/som.js";
import type { DesktopSnapshot, HistoryEntry, ModelSpeed, OpenDiveSettings } from "../core/types.js";

export type ReasoningEffort = "none" | "low" | "medium" | "high";

export function resolveReasoningEffort(model: string, speed: ModelSpeed): ReasoningEffort | undefined {
  const lower = model.trim().toLowerCase();
  const bare = lower.includes("/") ? lower.split("/").pop()! : lower;

  // DeepSeek (e.g. deepseek-chat / deepseek-v4.1-flash) and GLM-5 only support low/high/max (no "none")
  if (bare.includes("deepseek") || bare.includes("glm")) {
    return speed === "Default" ? "high" : "low";
  }

  // OpenAI GPT-5 / GPT-6 / Terra / Sol / Astra / Luna reasoning models
  if (/^gpt-[56]|terra|sol|astra|luna/i.test(bare)) {
    if (speed === "Default") return "high";
    if (speed === "Fast") return "low";
    // codex/* routing group supports low..ultra (no "none"); other GPT-6 routes support "none"
    return lower.startsWith("codex/") ? "low" : "none";
  }

  // OpenAI o1/o3/o4 models
  if (/^o[134](?:-|$)/i.test(bare)) {
    return speed === "Default" ? "medium" : "low";
  }

  return undefined;
}

export function buildEffortFallbacks(initial?: ReasoningEffort): Array<ReasoningEffort | undefined> {
  if (!initial) return [undefined];
  if (initial === "none") return ["none", "low", undefined];
  return [initial, undefined];
}

export interface PlanUsage {
  inputTokens: number;
  outputTokens: number;
}

export interface PlanRequest {
  prompt: string;
  snapshot: DesktopSnapshot;
  settings: OpenDiveSettings;
  history: HistoryEntry[];
  recentTaskMemories?: RecentTaskMemory[];
  /** Optional local personal desktop memory snippet (filtered & skipped in incognito mode) */
  desktopMemoryPrompt?: string;
  /** Optional app shortcut playbook prompt block matched for the active foreground app */
  playbookPrompt?: string;
  /** Optional connected external MCP tools prompt block */
  mcpToolsPrompt?: string;
  /** Optional AX tree full/incremental diff prompt block (from AxTreeDiffTracker) */
  axDiffPrompt?: string;
  /** Optional localized screen change bounding box prompt hint (from computeChangeBoundingBox) */
  diffBoxPrompt?: string;
  /** Optional pruned multi-turn conversation messages (from pruneConversationFrames) */
  conversationMessages?: ConversationMessage[];
  /** Optional plain-text system prompt override (bypasses OpenDive Line DSL instructions) */
  systemPromptOverride?: string;
  /** Optional max output tokens override */
  maxTokens?: number;
  /** Optional callback receiving real token usage from provider SSE stream */
  onUsage?: (usage: PlanUsage) => void;
  signal: AbortSignal;
}

export interface PlannerProvider {
  readonly id: string;
  readonly name: string;
  streamPlan(req: PlanRequest): AsyncIterable<string>;
}

export function extractPrunedTurnMessages(
  conversationMessages?: ConversationMessage[]
): Array<{ role: "user" | "assistant"; text: string }> {
  if (!conversationMessages || conversationMessages.length === 0) return [];
  const out: Array<{ role: "user" | "assistant"; text: string }> = [];
  for (const msg of conversationMessages) {
    const role = msg.role === "assistant" ? "assistant" : "user";
    let text = "";
    if (typeof msg.content === "string") {
      text = msg.content.trim();
    } else if (Array.isArray(msg.content)) {
      text = msg.content
        .map((part) => (typeof part?.text === "string" ? part.text.trim() : ""))
        .filter(Boolean)
        .join("\n");
    }
    if (text) {
      out.push({ role, text });
    }
  }
  return out;
}

export function buildOpenDiveSystemPrompt(req: PlanRequest): string {
  if (req.systemPromptOverride?.trim()) {
    return req.systemPromptOverride;
  }
  const { dimensions, cursor, frontmostWindow, elements, cropRegion } = req.snapshot;
  const elSummary = formatSomElementsPrompt(elements, 40);
  const hasSomElements = elements.some((e) => !e.secure && e.somId !== undefined);

  const secondaryCollageH = req.snapshot.secondaryCollageHeight ?? 0;
  const primaryImgW = req.snapshot.primaryImageWidth ?? dimensions.width;
  const primaryImgH = req.snapshot.primaryImageHeight ?? dimensions.height;
  const multiDisplayNotice =
    secondaryCollageH > 0
      ? [
          `Multi-Display Collage Active: The attached screenshot places the primary display in the TOP region (${primaryImgW}x${primaryImgH} image pixels mapping to logical 0..${dimensions.width}, 0..${dimensions.height}) and appends a ${secondaryCollageH}px secondary-display thumbnail strip at the BOTTOM. All DSL coordinates (X,Y) and [#N] elements map ONLY to the TOP primary display region — NEVER scale vertical Y against the combined height including the bottom thumbnail strip.`
        ]
      : [];

  const cropNotice = cropRegion
    ? (() => {
        const imgW = cropRegion.imageWidth ?? cropRegion.width;
        const imgH = cropRegion.imageHeight ?? cropRegion.height;
        if (cropRegion.zoomFactor && cropRegion.zoomFactor > 1) {
          return [
            `Focus Window Crop Active (${cropRegion.zoomFactor}x Zoom Re-Focus): The attached image is zoomed ${cropRegion.zoomFactor}x around (${cropRegion.x},${cropRegion.y}) logicalSize=${cropRegion.width}x${cropRegion.height}, imageSize=${imgW}x${imgH} (within full ${dimensions.width}x${dimensions.height} screen).`,
            `Coordinate Consistency: Prefer "click #N" / "move #N" (which use exact full logical coordinates), OR output coordinates (X,Y) directly in this zoomed image pixel space (0..${imgW}, 0..${imgH}) — OpenDive automatically maps zoomed-image coordinates back to logical screen coordinates.`
          ];
        }
        return [
          `Focus Window Crop Active: The attached image is cropped to the frontmost window region origin=(${cropRegion.x},${cropRegion.y}), logicalSize=${cropRegion.width}x${cropRegion.height}, imageSize=${imgW}x${imgH} (within full ${dimensions.width}x${dimensions.height} screen).`,
          `Coordinate Consistency: All [#N] elements and DSL coordinates (X,Y) are in FULL logical screen coordinates (0..${dimensions.width}, 0..${dimensions.height}). Prefer "click #N" / "move #N"; if mapping an image pixel (ix,iy), convert via screenX=${cropRegion.x}+round(ix*${cropRegion.width}/${imgW}), screenY=${cropRegion.y}+round(iy*${cropRegion.height}/${imgH}).`
        ];
      })()
    : [];

  const somGuidance =
    hasSomElements || req.settings.somEnabled !== false
      ? [
          `Set-of-Mark (SoM) & Semantic Targeting: 优先使用语义命令 "click_target <控件描述>" / "type_target <输入框描述> :: <文本>"，或带编号框的 "click #N" / "move #N" / "drag #A #B"，避免盲猜像素坐标。若 ## Visible UI Elements 中已有明确的“搜索/Search”按钮 #N，可直接 "click #N" 或 "click_target 搜索"（或用 "press cmd+k"），严禁在顶部头像栏或标题区盲猜坐标。`,
          `Messaging & Search Accuracy: Searching a contact needs "sleep 450" before clicking the top result (verify the row is the target contact, not a bot/tab). Type messages into the bottom composer [textarea] (never top header status buttons). In messaging apps (Feishu/Lark/WeChat/Slack), if the composer already displays the intended message text, NEVER re-type it; emit "confirm MS X,Y <reason>" and prefer "press enter" (keeping composer focus) to send.`
        ]
      : [
          `Semantic Targeting: Prefer "click_target <控件描述>" and "type_target <输入框描述> :: <文本>" over raw pixel guessing whenever accessibility labels are available.`
        ];

  const langInstruction =
    req.settings.language === "en-US"
      ? `Response Language: English (en-US). Write all "done <summary>", "label <short status>", "speak <text>", "text1 ...", and "confirm ... <reason>" messages in concise natural English.`
      : `Response Language: Simplified Chinese (zh-CN). Write all "done <summary>", "label <short status>", "speak <text>", "text1 ...", and "confirm ... <reason>" messages in concise natural Simplified Chinese (简体中文).`;

  const memorySection =
    req.recentTaskMemories && req.recentTaskMemories.length > 0
      ? [
          ``,
          `## Recent Completed Tasks (Cross-Session Memory)`,
          ...req.recentTaskMemories.map(
            (m) => `- "${m.instruction}"${m.summary ? ` -> ${m.summary}` : ""}`
          )
        ]
      : [];

  const desktopMemorySection = req.desktopMemoryPrompt?.trim()
    ? [``, req.desktopMemoryPrompt.trim()]
    : [];

  const playbookSection = req.playbookPrompt?.trim()
    ? [``, `## Active App Playbook`, req.playbookPrompt.trim()]
    : [];

  const mcpToolsSection = req.mcpToolsPrompt?.trim()
    ? [``, `## Connected External MCP Tools`, req.mcpToolsPrompt.trim()]
    : [];

  const axDiffSection = req.axDiffPrompt?.trim()
    ? [``, `## AX Tree State`, req.axDiffPrompt.trim()]
    : [];

  const diffBoxSection = req.diffBoxPrompt?.trim()
    ? [``, `## Screen Change Focus`, req.diffBoxPrompt.trim()]
    : [];

  return [
    `You are OpenDive, a real-time computer-use agent operating at the speed of thought.`,
    `Output ONLY valid OpenDive DSL commands, ONE COMMAND PER LINE. NEVER output plain prose, explanations, or markdown fences outside DSL arguments (put summaries inside "done <summary>").`,
    langInstruction,
    `Execution Mode: ${req.settings.mode.toUpperCase()} (${req.settings.mode === "guide" ? "ANNOTATIONS AND INK ONLY — NEVER output mouse/keyboard input commands!" : "full desktop control"}).`,
    `Screen: ${dimensions.width}x${dimensions.height} logical points (ALWAYS output coordinates in this ${dimensions.width}x${dimensions.height} space), current pointer: (${cursor.x},${cursor.y}).`,
    `Frontmost Window: ${frontmostWindow ? `${frontmostWindow.app}${frontmostWindow.bundleId ? ` (${frontmostWindow.bundleId})` : ""} — "${frontmostWindow.title}"` : "None"}.`,
    ...multiDisplayNotice,
    ...cropNotice,
    ...somGuidance,
    ...memorySection,
    ...desktopMemorySection,
    ...playbookSection,
    ...mcpToolsSection,
    ...diffBoxSection,
    ...axDiffSection,
    ``,
    `## Visible UI Elements`,
    elSummary || "(no AX elements available — use visual coordinates)",
    ``,
    `## OpenDive Line DSL`,
    `move X,Y|#N [SPEED]           # Absolute move (or #N element); use +DX,+DY for relative`,
    `click [left|right|double] [X,Y|#N]`,
    `click_target <description>    # Semantic target click (L1 AX fuzzy -> L2 decider -> L3 vision)`,
    `type_target <desc> :: <text>  # Semantic target focus + text entry`,
    `drag X1,Y1|#A X2,Y2|#B`,
    `scroll DY[,DX]                # Integer pixels`,
    `release                       # MUST call before text or confirm if keys/buttons held`,
    `text <literal text>           # Type literal text (supports Chinese & Unicode)`,
    `type #N "<text>"              # Set text directly on SoM input element #N (AX fast-path)`,
    `press <chord>                 # e.g., cmd+t, cmd+k, ctrl+c, enter`,
    `sleep MILLISECONDS`,
    `confirm MILLISECONDS X,Y <reason>   # Pause for user confirmation on risky actions`,
    `pen1 [@SPEED] [COLOR] [WIDTH] X1,Y1 X2,Y2 ...  # Inkwash polyline annotation`,
    `bg move [@SPEED] X,Y / bg down [COLOR] [WIDTH] / bg up  # Highlighter`,
    `text1 [COLOR] [SIZE] X,Y:TEXT # Frosted glass on-screen callout`,
    `annotations.clear             # Clear all drawings`,
    `label <short status>          # Update floating composer status badge`,
    `open <AppName>                # Focus/launch application (supports Chinese or English names)`,
    `open_url <https://...>        # Open URL or deep link directly in default handler`,
    ...(req.mcpToolsPrompt?.trim()
      ? [`mcp <serverId> <toolName> [<jsonArgs>] # Call connected external MCP tool`]
      : []),
    `note.write notes.md:<content> # Save to session VFS memory`,
    `continue [reason]             # Request a fresh screen frame and continue multi-step task`,
    `done [summary]                # End task cleanly once goal is verified on screen`,
    ``,
    `## Rules`,
    `- Output each command on its own line. Never concatenate commands (e.g. never write "continuecontinue").`,
    `- Emit at most ONE "continue" or "done" per turn, as the very last line. Never repeat commands after "continue" or "done".`,
    `- Batch deterministic actions within the same visible screen in ONE turn instead of splitting every step (e.g., click search box -> sleep 120 -> text query -> press enter -> sleep 300 -> continue).`,
    `- Keep "sleep" short (150-350ms is enough for UI animations; avoid 800-1500ms unless waiting for a cold app launch).`,
    `- NEVER output an idle turn with only "sleep" + "continue" and no real action.`,
    `- When the goal is already complete or visible on screen, output "done [summary]" immediately instead of adding an extra confirmation turn.`,
    `- If the target app is already the Frontmost Window, do NOT call "open" again — interact with its UI elements or shortcuts directly.`,
    `- NEVER repeat the same "text <literal>" if the screenshot shows the target input box already contains that text — in messaging apps (Feishu/Lark/WeChat/Slack) directly emit "confirm" and prefer "press enter" to send. To replace existing text, always run "press cmd+a" first.`,
    `- Before clicking any Send/Submit/Delete/Recall/Pay action (or pressing Enter to send a message), emit "confirm 6000 X,Y <reason>" first so the user sees the confirmation ring.`
  ].join("\n");
}
