import { describe, expect, it, vi } from "vitest";
import {
  AxTreeDiffTracker,
  formatAxDiffForPrompt,
  pruneAxElements
} from "../src/core/ax-diff.js";
import {
  computeChangeBoundingBox,
  diffBoxToCropRegion,
  pruneConversationFrames,
  pruneConversationFramesWithStats,
  type ConversationMessage
} from "../src/core/context-window.js";
import { DisplayFrameFence } from "../src/core/frame-fence.js";
import {
  buildDeciderPrompt,
  parseSemanticTargetCommand,
  resolveSemanticTarget,
  resolveSemanticTargetL1
} from "../src/core/target-resolver.js";
import type { AxElement, DesktopSnapshot } from "../src/core/types.js";

function makeEl(overrides: Partial<AxElement> & { id: string }): AxElement {
  return {
    role: "button",
    label: "Button",
    x: 100,
    y: 100,
    width: 80,
    height: 32,
    ...overrides
  };
}

function makeSnapshot(overrides: Partial<DesktopSnapshot> = {}): DesktopSnapshot {
  return {
    timestamp: 1_700_000_000_000,
    dimensions: { width: 1440, height: 900, scaleFactor: 2 },
    displayId: 1,
    cursor: { x: 720, y: 450 },
    frontmostWindow: {
      id: "win_1",
      app: "MessagingApp",
      bundleId: "com.example.messaging",
      title: "Team Channel",
      x: 100,
      y: 60,
      width: 1200,
      height: 800,
      focused: true
    },
    windows: [],
    elements: [],
    frameHash: "frame_hash_001",
    frameSeq: 1,
    cursorComposited: true,
    ...overrides
  };
}

describe("TargetResolver (3-tier semantic targeting)", () => {
  it("L1 resolves bilingual semantic targets in <5ms with 0 tokens", async () => {
    const elements: AxElement[] = [
      makeEl({ id: "ax_avatar", somId: 1, role: "button", label: "Profile", x: 30, y: 40, width: 36, height: 36 }),
      makeEl({ id: "ax_search", somId: 2, role: "searchfield", label: "Search", x: 240, y: 55, width: 320, height: 32 }),
      makeEl({ id: "ax_msg", somId: 3, role: "textarea", label: "Message", x: 240, y: 780, width: 820, height: 48 }),
      makeEl({ id: "ax_send", somId: 4, role: "button", label: "Send", x: 1120, y: 786, width: 72, height: 34 }),
      makeEl({ id: "ax_secret", somId: 5, role: "textfield", label: "Search Token", x: 240, y: 120, width: 200, height: 30, secure: true })
    ];

    const deciderSpy = vi.fn();

    // Sync L1 for "搜索框" -> matches [searchfield] "Search"
    const searchSync = resolveSemanticTargetL1({
      query: "搜索框",
      elements,
      screenWidth: 1440,
      screenHeight: 900
    });
    expect(searchSync).not.toBeNull();
    expect(searchSync!.tier).toBe("ax_fuzzy");
    expect(searchSync!.element.id).toBe("ax_search");
    expect(searchSync!.x).toBe(400);
    expect(searchSync!.y).toBe(71);
    expect(searchSync!.confidence).toBeGreaterThanOrEqual(0.78);
    expect(searchSync!.elapsedMs).toBeLessThan(10);

    // Full async resolver for "发送按钮" -> hits L1 without calling L2 decider
    const sendRes = await resolveSemanticTarget({
      query: "发送按钮",
      elements,
      decideWithLlm: deciderSpy
    });
    expect(sendRes.tier).toBe("ax_fuzzy");
    if (sendRes.tier === "ax_fuzzy") {
      expect(sendRes.element.id).toBe("ax_send");
      expect(sendRes.confidence).toBeGreaterThanOrEqual(0.78);
    }
    expect(deciderSpy).not.toHaveBeenCalled();

    // Role hint disambiguates same label between input & button
    const dualElements: AxElement[] = [
      makeEl({ id: "search_input", somId: 1, role: "textfield", label: "Search", x: 300, y: 80, width: 260, height: 32 }),
      makeEl({ id: "search_btn", somId: 2, role: "button", label: "Search", x: 580, y: 80, width: 70, height: 32 })
    ];
    const inputRes = await resolveSemanticTarget({
      query: "Search",
      roleHint: "input",
      elements: dualElements
    });
    expect(inputRes.tier).toBe("ax_fuzzy");
    if (inputRes.tier === "ax_fuzzy") {
      expect(inputRes.element.id).toBe("search_input");
    }
  });

  it("L2 invokes lightweight text-only Decider over Top-8 candidates on ambiguity", async () => {
    const elements: AxElement[] = Array.from({ length: 12 }, (_, idx) =>
      makeEl({
        id: `btn_submit_${idx + 1}`,
        somId: idx + 1,
        role: "button",
        label: "Submit",
        x: 300,
        y: 120 + idx * 50,
        width: 90,
        height: 32
      })
    );

    const deciderSpy = vi.fn(async (prompt: string) => {
      // Prompt must be compact text-only without image payloads and capped at Top-8
      expect(prompt).not.toContain("data:image");
      expect(prompt).toContain("[1]");
      expect(prompt).toContain("[8]");
      expect(prompt).not.toContain("[9]");
      return "2";
    });

    const res = await resolveSemanticTarget({
      query: "Submit",
      roleHint: "button",
      elements,
      decideWithLlm: deciderSpy
    });

    expect(deciderSpy).toHaveBeenCalledTimes(1);
    expect(res.tier).toBe("decider");
    if (res.tier === "decider") {
      expect(res.candidates).toHaveLength(8);
      expect(res.element.id).toBe(res.candidates[1].element.id);
      expect(res.x).toBe(res.candidates[1].x);
      expect(res.y).toBe(res.candidates[1].y);
    }

    const compactPrompt = buildDeciderPrompt("Submit", res.candidates, "button", 8);
    expect(compactPrompt.split("\n").length).toBeLessThanOrEqual(10);
  });

  it("L3 returns vision_fallback when L1/L2 cannot locate a target", async () => {
    const elements: AxElement[] = [
      makeEl({ id: "ax_1", somId: 1, role: "button", label: "Cancel", x: 100, y: 100, width: 80, height: 30 })
    ];

    const noMatch = await resolveSemanticTarget({
      query: "导出绿色图标",
      elements
    });
    expect(noMatch.tier).toBe("vision_fallback");
    if (noMatch.tier === "vision_fallback") {
      expect(noMatch.hints).toContain("use_som");
      expect(noMatch.hints).toContain("zoom_crop_2x");
    }

    // Ambiguous candidates where L2 returns NONE also escalate to L3
    const ambiguous = [
      makeEl({ id: "a", somId: 1, role: "button", label: "Apply", x: 200, y: 200, width: 80, height: 30 }),
      makeEl({ id: "b", somId: 2, role: "button", label: "Apply", x: 200, y: 260, width: 80, height: 30 })
    ];
    const deciderNone = await resolveSemanticTarget({
      query: "Apply",
      elements: ambiguous,
      decideWithLlm: async () => "NONE"
    });
    expect(deciderNone.tier).toBe("vision_fallback");
  });

  it("parses click_target and type_target semantic primitives", () => {
    expect(parseSemanticTargetCommand("click_target 发送按钮")).toEqual({
      kind: "click_target",
      raw: "click_target 发送按钮",
      target: "发送按钮"
    });
    expect(parseSemanticTargetCommand('click_target "Search Box"')).toEqual({
      kind: "click_target",
      raw: 'click_target "Search Box"',
      target: "Search Box"
    });
    expect(parseSemanticTargetCommand("type_target 搜索框 :: hello world")).toEqual({
      kind: "type_target",
      raw: "type_target 搜索框 :: hello world",
      target: "搜索框",
      text: "hello world"
    });
    expect(parseSemanticTargetCommand("click 100,200")).toBeNull();
    expect(parseSemanticTargetCommand("# comment")).toBeNull();
  });
});

describe("DisplayFrameFence (stale-click protection)", () => {
  it("issues monotonic epochs and allows matching actions", () => {
    const fence = new DisplayFrameFence();
    const t1 = fence.recordFrame({
      appName: "Browser",
      windowTitle: "Home",
      frameHash: "h1",
      displayId: 1,
      timestamp: 1000
    });
    const t2 = fence.recordSnapshot(makeSnapshot({ frameHash: "h2" }));

    expect(t1.epoch).toBe(1);
    expect(t2.epoch).toBe(2);
    expect(fence.currentEpoch).toBe(2);

    const okClick = fence.validateBeforeAction(t2.epoch, {
      appName: "MessagingApp",
      windowTitle: "Team Channel",
      frameHash: "h2",
      displayId: 1
    });
    expect(okClick.ok).toBe(true);
    expect(okClick.expectedEpoch).toBe(2);
    expect(okClick.currentEpoch).toBe(2);
  });

  it("blocks stale clicks on app switch, drastic title change, or frameHash mutation", () => {
    const fence = new DisplayFrameFence();
    const token = fence.recordFrame({
      appName: "Editor",
      windowTitle: "Project Notes",
      frameHash: "hash_before",
      displayId: 1
    });

    const appChanged = fence.validateBeforeAction(token.epoch, {
      appName: "Terminal",
      windowTitle: "Project Notes",
      frameHash: "hash_before",
      displayId: 1
    });
    expect(appChanged.ok).toBe(false);
    expect(appChanged.code).toBe("stale_context");
    expect(appChanged.changeKind).toBe("app_changed");

    const titleChanged = fence.validateBeforeAction(token.epoch, {
      appName: "Editor",
      windowTitle: "Preferences — Billing",
      frameHash: "hash_before",
      displayId: 1
    });
    expect(titleChanged.ok).toBe(false);
    expect(titleChanged.code).toBe("stale_context");
    expect(titleChanged.changeKind).toBe("window_title_changed");

    const hashMutated = fence.validateBeforeAction(
      token.epoch,
      {
        appName: "Editor",
        windowTitle: "Project Notes",
        frameHash: "hash_after_modal_closed",
        displayId: 1
      },
      { actionKind: "coordinate_click" }
    );
    expect(hashMutated.ok).toBe(false);
    expect(hashMutated.code).toBe("stale_context");
    expect(hashMutated.changeKind).toBe("frame_hash_mutated");
    expect(hashMutated.expectedEpoch).toBe(1);
    expect(hashMutated.currentEpoch).toBe(1);
  });

  it("allows safe in-window text_input/key_press while still blocking cross-window drift", () => {
    const fence = new DisplayFrameFence();
    const t1 = fence.recordFrame({
      appName: "Notes",
      windowTitle: "Meeting Draft",
      frameHash: "h_1",
      displayId: 1
    });
    fence.recordFrame({
      appName: "Notes",
      windowTitle: "Meeting Draft - Edited",
      frameHash: "h_2_pixels_changed_from_typing",
      displayId: 1
    });

    // Safe typing in same window (strictHashCheck defaults false for text_input)
    const typingOk = fence.validateBeforeAction(t1.epoch, undefined, {
      actionKind: "text_input"
    });
    expect(typingOk.ok).toBe(true);
    expect(typingOk.expectedEpoch).toBe(1);
    expect(typingOk.currentEpoch).toBe(2);

    // Key press with explicit strictHashCheck=false
    const keyOk = fence.validateBeforeAction(
      t1.epoch,
      {
        appName: "Notes",
        windowTitle: "Meeting Draft - Edited",
        frameHash: "h_3",
        displayId: 1
      },
      { actionKind: "key_press", strictHashCheck: false }
    );
    expect(keyOk.ok).toBe(true);

    // Even text_input is blocked if foreground app switched
    const crossAppTyping = fence.validateBeforeAction(
      t1.epoch,
      {
        appName: "Mail",
        windowTitle: "Inbox",
        frameHash: "h_mail",
        displayId: 1
      },
      { actionKind: "text_input" }
    );
    expect(crossAppTyping.ok).toBe(false);
    expect(crossAppTyping.code).toBe("stale_context");
  });
});

describe("AX 9-Dimension Pruning & Incremental Tree Diff", () => {
  it("applies 9-dimension pruning (secure, zero-size, noise, truncation, dedup, priority, viewport, cap)", () => {
    const raw: AxElement[] = [
      makeEl({ id: "sec", role: "AXTextField", label: "Password", x: 100, y: 100, width: 200, height: 30, secure: true }),
      makeEl({ id: "zero", role: "AXButton", label: "Zero", x: 10, y: 10, width: 0, height: 20 }),
      makeEl({ id: "noise_group", role: "AXGroup", label: "", x: 0, y: 0, width: 400, height: 400 }),
      makeEl({ id: "offscreen", role: "AXButton", label: "Offscreen", x: 1600, y: 200, width: 80, height: 30 }),
      makeEl({ id: "dup1", somId: 1, role: "AXButton", label: "Save", x: 200, y: 300, width: 80, height: 32 }),
      makeEl({ id: "dup2", role: "button", label: "Save", x: 202, y: 301, width: 80, height: 32 }),
      makeEl({ id: "txt", role: "AXStaticText", label: "A".repeat(100), x: 50, y: 50, width: 300, height: 20 }),
      makeEl({ id: "input1", somId: 2, role: "AXTextField", label: "Query", value: "B".repeat(120), x: 50, y: 100, width: 250, height: 32 })
    ];

    const pruned = pruneAxElements(raw, {
      screenWidth: 1440,
      screenHeight: 900,
      maxLabelLength: 30,
      maxValueLength: 40,
      maxElements: 10
    });

    expect(pruned.map((e) => e.id)).toEqual(["input1", "dup1", "txt"]);
    expect(pruned[0].role).toBe("textfield");
    expect(pruned[0].value!.length).toBe(40);
    expect(pruned[0].value!.endsWith("…")).toBe(true);
    expect(pruned[2].label.length).toBe(30);
    expect(pruned[2].label.endsWith("…")).toBe(true);
  });

  it("tracks turn 1 full summary and turn 2+ [+ADDED]/[-REMOVED]/[~CHANGED] including cleared input values", () => {
    const tracker = new AxTreeDiffTracker();

    const turn1Raw: AxElement[] = [
      makeEl({ id: "search_box", somId: 1, role: "textfield", label: "Search", value: "123", x: 200, y: 80, width: 300, height: 32 }),
      makeEl({ id: "modal_cancel", somId: 2, role: "button", label: "Cancel Modal", x: 600, y: 400, width: 90, height: 32 }),
      makeEl({ id: "title_lbl", role: "statictext", label: "Home", x: 40, y: 20, width: 100, height: 20 })
    ];

    const diff1 = tracker.update(turn1Raw);
    expect(diff1.mode).toBe("full");
    expect(diff1.turn).toBe(1);
    expect(diff1.prunedCount).toBe(3);

    const prompt1 = formatAxDiffForPrompt(diff1, "zh-CN");
    expect(prompt1).toContain("AX 全量摘要 #1");
    expect(prompt1).toContain("Search");

    // Turn 2: input cleared ("123" -> ""), modal closed (-REMOVED), search result + send button appeared (+ADDED)
    const turn2Raw: AxElement[] = [
      makeEl({ id: "search_box", somId: 1, role: "textfield", label: "Search", value: "", x: 200, y: 80, width: 300, height: 32 }),
      makeEl({ id: "title_lbl", role: "statictext", label: "Home", x: 40, y: 20, width: 100, height: 20 }),
      makeEl({ id: "result_row_1", somId: 3, role: "listitem", label: "Result Item 1", x: 200, y: 130, width: 300, height: 36 }),
      makeEl({ id: "send_btn", somId: 4, role: "button", label: "Send", x: 520, y: 80, width: 70, height: 32 })
    ];

    const diff2 = tracker.update(turn2Raw);
    expect(diff2.mode).toBe("diff");
    expect(diff2.turn).toBe(2);
    expect(diff2.added.map((e) => e.id)).toEqual(["send_btn", "result_row_1"]);
    expect(diff2.removed.map((e) => e.id)).toEqual(["modal_cancel"]);
    expect(diff2.changed).toHaveLength(1);
    expect(diff2.changed[0].id).toBe("search_box");
    expect(diff2.changed[0].prevValue).toBe("123");
    expect(diff2.changed[0].nextValue).toBe("");
    expect(diff2.changed[0].valueCleared).toBe(true);
    expect(diff2.unchangedCount).toBe(1);

    const prompt2Zh = formatAxDiffForPrompt(diff2, "zh-CN");
    expect(prompt2Zh).toContain("[+ADDED]");
    expect(prompt2Zh).toContain("[-REMOVED]");
    expect(prompt2Zh).toContain("[~CHANGED]");
    expect(prompt2Zh).toContain("已清空!");

    const prompt2En = formatAxDiffForPrompt(diff2, "en-US");
    expect(prompt2En).toContain("cleared!");

    // Turn 3: identical tree -> ultra-compact no-change summary
    const diff3 = tracker.update(turn2Raw);
    expect(formatAxDiffForPrompt(diff3, "en-US")).toContain("no changes");
  });
});

describe("ContextWindow (frame pruning & diff_box computation)", () => {
  it("prunes older vision frames while preserving latest N frames and text summaries", () => {
    const messages: ConversationMessage[] = [
      { role: "system", content: "You are a desktop agent." },
      {
        role: "user",
        meta: { turn: 1, app: "Notes", windowTitle: "Draft", action: "open" },
        content: [
          { type: "text", text: "Turn 1 observation" },
          { type: "image_url", image_url: { url: "data:image/jpeg;base64," + "A".repeat(2000), detail: "high" } }
        ]
      },
      { role: "assistant", content: "click #1" },
      {
        role: "user",
        meta: { turn: 2, app: "Notes", windowTitle: "Draft", action: "click #1" },
        content: [
          { type: "text", text: "Turn 2 observation" },
          { type: "image", source: { type: "base64", media_type: "image/png", data: "B".repeat(1500) } }
        ]
      },
      {
        role: "user",
        meta: { turn: 3, app: "Notes", windowTitle: "Draft" },
        content: [
          { type: "text", text: "Turn 3 observation" },
          { type: "image_url", image_url: { url: "data:image/jpeg;base64," + "C".repeat(1800), detail: "high" } }
        ]
      }
    ];

    const stats = pruneConversationFramesWithStats(messages, 1, { language: "en-US" });
    expect(stats.totalFrames).toBe(3);
    expect(stats.keptFrames).toBe(1);
    expect(stats.prunedFrames).toBe(2);
    expect(stats.estimatedSavedChars).toBeGreaterThan(3400);

    // Original array remains untouched
    expect((messages[1].content as Array<Record<string, unknown>>)[1].type).toBe("image_url");

    // Older turns replaced image parts with text summaries; latest turn still has image_url
    const turn1Parts = stats.messages[1].content as Array<Record<string, unknown>>;
    expect(turn1Parts.some((p) => p.type === "image_url")).toBe(false);
    expect(String(turn1Parts[1].text)).toContain("Previous screenshot #1 omitted");
    expect(String(turn1Parts[1].text)).toContain("app=Notes");

    const turn2Parts = stats.messages[3].content as Array<Record<string, unknown>>;
    expect(turn2Parts.some((p) => p.type === "image")).toBe(false);

    const turn3Parts = stats.messages[4].content as Array<Record<string, unknown>>;
    expect(turn3Parts.some((p) => p.type === "image_url")).toBe(true);

    // Keep latest 2 frames -> Turn 1 pruned, Turn 2 & Turn 3 kept
    const kept2 = pruneConversationFrames(messages, 2);
    expect((kept2[1].content as Array<Record<string, unknown>>).some((p) => p.type === "image_url")).toBe(false);
    expect((kept2[3].content as Array<Record<string, unknown>>).some((p) => p.type === "image")).toBe(true);
    expect((kept2[4].content as Array<Record<string, unknown>>).some((p) => p.type === "image_url")).toBe(true);
  });

  it("computes clamped diffBox from AX changes and last action point", () => {
    const prev: AxElement[] = [
      makeEl({ id: "menu_btn", role: "button", label: "Menu", x: 100, y: 80, width: 60, height: 28 }),
      makeEl({ id: "static", role: "statictext", label: "Header", x: 20, y: 20, width: 100, height: 20 })
    ];
    const next: AxElement[] = [
      makeEl({ id: "menu_btn", role: "button", label: "Menu", x: 100, y: 80, width: 60, height: 28 }),
      makeEl({ id: "static", role: "statictext", label: "Header", x: 20, y: 20, width: 100, height: 20 }),
      makeEl({ id: "dropdown_item_1", role: "menuitem", label: "Export", x: 100, y: 112, width: 140, height: 32 }),
      makeEl({ id: "dropdown_item_2", role: "menuitem", label: "Duplicate", x: 100, y: 144, width: 140, height: 32 })
    ];

    const res = computeChangeBoundingBox(prev, next, 1440, 900, {
      lastActionPoint: { x: 130, y: 94 },
      padding: 20,
      actionPointRadius: 30,
      language: "zh-CN"
    });

    expect(res.source).toBe("ax_diff+action_point");
    expect(res.addedCount).toBe(2);
    expect(res.diffBox).not.toBeNull();
    expect(res.diffBox!.x).toBeGreaterThanOrEqual(0);
    expect(res.diffBox!.y).toBeGreaterThanOrEqual(0);
    expect(res.diffBox!.x).toBeLessThanOrEqual(100);
    expect(res.diffBox!.y).toBeLessThanOrEqual(94 - 30);
    expect(res.diffBox!.x + res.diffBox!.width).toBeGreaterThanOrEqual(240);
    expect(res.diffBox!.y + res.diffBox!.height).toBeGreaterThanOrEqual(176);
    expect(res.promptHint).toContain("diff_box");

    const crop = diffBoxToCropRegion(res.diffBox!, 1440, 900, 2);
    expect(crop.zoomFactor).toBe(2);
    expect(crop.imageWidth).toBe(crop.width * 2);

    // Fallback when no AX delta occurs but lastActionPoint is known
    const fallbackRes = computeChangeBoundingBox(prev, prev, 1440, 900, {
      lastActionPoint: { x: 1420, y: 880 },
      fallbackActionRadius: 100
    });
    expect(fallbackRes.source).toBe("action_point");
    expect(fallbackRes.diffBox).not.toBeNull();
    expect(fallbackRes.diffBox!.x + fallbackRes.diffBox!.width).toBeLessThanOrEqual(1440);
    expect(fallbackRes.diffBox!.y + fallbackRes.diffBox!.height).toBeLessThanOrEqual(900);

    // No change and no action point -> null
    const noneRes = computeChangeBoundingBox(prev, prev, 1440, 900);
    expect(noneRes.source).toBe("none");
    expect(noneRes.diffBox).toBeNull();
  });
});
