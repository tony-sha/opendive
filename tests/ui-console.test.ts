import fs from "node:fs";
import path from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_OPENDIVE_SETTINGS, type OpenDiveMacro, type OpenDiveTask } from "../src/core/types.js";
import {
  BenchmarkPanel,
  aggregateTasksFallback,
  computeAccelPercentages,
  formatDurationMs,
  formatTokens,
  formatUsd,
  normalizeBenchmarkResponse
} from "../src/ui/components/BenchmarkPanel.js";
import {
  GlassComposer,
  composePromptWithClipboard,
  formatClipboardPillLabel
} from "../src/ui/components/GlassComposer.js";
import {
  DEFAULT_BLOCKED_PRESETS,
  DEFAULT_SENSITIVE_PRESETS,
  GuardrailsPanel,
  addGuardrailApp,
  addGuardrailApps,
  isGuardrailPresetApplied,
  normalizeGuardrailsPayload,
  removeGuardrailApp
} from "../src/ui/components/GuardrailsPanel.js";
import {
  HistoryPanel,
  buildHistoryClearByQueryUrl,
  pruneRunningStepsCache,
  type HistoryStepWithThumbnail
} from "../src/ui/components/HistoryPanel.js";
import { MacControlConsole, type ConsoleTabKey } from "../src/ui/components/MacControlConsole.js";
import { SettingsModal } from "../src/ui/components/SettingsModal.js";
import {
  MacrosPanel,
  applyMacroParamValues,
  buildMacroSchedulePayload,
  extractMacroParams,
  extractMacroScheduleConfig,
  normalizeSlashAlias,
  type ScheduledOpenDiveMacro
} from "../src/ui/components/MacrosPanel.js";
import {
  PlaybooksAndToolsPanel,
  getDefaultPlaybooks,
  normalizeCdpStatusPayload,
  normalizeMcpClientsPayload,
  normalizePlaybooksPayload,
  sanitizeEndpointDisplay
} from "../src/ui/components/PlaybooksAndToolsPanel.js";
import { getUiCopy, UI_TEXT } from "../src/ui/i18n.js";

describe("Web Control Console UI Upgrade (Wave 1 · Track 5)", () => {
  it("keeps complete bilingual key parity between zh-CN and en-US in i18n.ts", () => {
    const zhKeys = Object.keys(UI_TEXT["zh-CN"]).sort();
    const enKeys = Object.keys(UI_TEXT["en-US"]).sort();
    expect(zhKeys).toEqual(enKeys);
    for (const key of zhKeys) {
      const zhVal = UI_TEXT["zh-CN"][key as keyof (typeof UI_TEXT)["zh-CN"]];
      const enVal = UI_TEXT["en-US"][key as keyof (typeof UI_TEXT)["en-US"]];
      expect(typeof zhVal).toBe("string");
      expect(typeof enVal).toBe("string");
      expect(zhVal.trim().length).toBeGreaterThan(0);
      expect(enVal.trim().length).toBeGreaterThan(0);
    }
  });

  it("normalizes and mutates GuardrailsPanel app lists cleanly with deduplication", () => {
    const normalized = normalizeGuardrailsPayload({
      guardrails: {
        alwaysConfirmApps: ["Lark", "lark", " Slack ", ""],
        privacyBlockedApps: ["Photos", "Notes", "photos"]
      }
    });
    expect(normalized.confirmApps).toEqual(["Lark", "Slack"]);
    expect(normalized.blockedApps).toEqual(["Photos", "Notes"]);

    const added = addGuardrailApp(["Mail"], "mail");
    expect(added).toEqual(["Mail"]);
    expect(addGuardrailApp(added, "Terminal")).toEqual(["Mail", "Terminal"]);
    expect(removeGuardrailApp(["Mail", "Terminal"], "mail")).toEqual(["Terminal"]);
  });

  it("renders GuardrailsPanel with sensitive & blocked cards, presets, and 404 local preview badge", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const htmlZh = renderToStaticMarkup(
        React.createElement(GuardrailsPanel, {
          lang: "zh-CN",
          initialPreviewMode: true,
          initialConfig: {
            confirmApps: ["Lark", "Slack"],
            blockedApps: ["Photos", "Notes"]
          }
        })
      );

      expect(htmlZh).toContain(UI_TEXT["zh-CN"].guardrailsTitle);
      expect(htmlZh).toContain(UI_TEXT["zh-CN"].guardrailsPreviewBadge);
      expect(htmlZh).toContain(UI_TEXT["zh-CN"].guardrailsSensitiveTitle);
      expect(htmlZh).toContain(UI_TEXT["zh-CN"].guardrailsBlockedTitle);
      expect(htmlZh).toContain("Lark");
      expect(htmlZh).toContain("Photos");
      for (const preset of DEFAULT_SENSITIVE_PRESETS) {
        expect(htmlZh).toContain(preset.label["zh-CN"]);
      }
      for (const preset of DEFAULT_BLOCKED_PRESETS) {
        expect(htmlZh).toContain(preset.label["zh-CN"]);
      }

      const htmlEn = renderToStaticMarkup(
        React.createElement(GuardrailsPanel, {
          lang: "en-US",
          initialPreviewMode: false,
          initialConfig: { confirmApps: [], blockedApps: [] }
        })
      );
      expect(htmlEn).toContain(UI_TEXT["en-US"].guardrailsTitle);
      expect(htmlEn).toContain(UI_TEXT["en-US"].guardrailsLiveBadge);
      expect(htmlEn).toContain(UI_TEXT["en-US"].guardrailsEmptyList);
      for (const preset of DEFAULT_SENSITIVE_PRESETS) {
        expect(htmlEn).toContain(preset.label["en-US"]);
      }
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("expands Lark and WeChat presets into real matchable app rules without display slashes (P0-4)", () => {
    const larkPreset = DEFAULT_SENSITIVE_PRESETS.find((p) => p.id === "lark");
    const wechatPreset = DEFAULT_SENSITIVE_PRESETS.find((p) => p.id === "wechat");
    expect(larkPreset).toBeDefined();
    expect(wechatPreset).toBeDefined();
    expect(larkPreset!.rules).toEqual(["Lark", "Feishu", "飞书"]);
    expect(wechatPreset!.rules).toEqual(["WeChat", "微信"]);

    let rules = addGuardrailApps(["Lark"], larkPreset!.rules);
    expect(rules).toEqual(["Lark", "Feishu", "飞书"]);
    expect(rules.some((r) => r.includes("/"))).toBe(false);
    expect(isGuardrailPresetApplied(rules, larkPreset!)).toBe(true);
    expect(isGuardrailPresetApplied(rules, wechatPreset!)).toBe(false);

    rules = addGuardrailApps(rules, wechatPreset!.rules);
    expect(rules).toEqual(["Lark", "Feishu", "飞书", "WeChat", "微信"]);
    expect(isGuardrailPresetApplied(rules, wechatPreset!)).toBe(true);
  });

  it("normalizes BenchmarkPanel stats, aggregates Wave 1 fallback tasks, and renders comparison & empty state", () => {
    const normalized = normalizeBenchmarkResponse({
      models: [
        {
          provider: "openai:gpt-4o",
          taskCount: 10,
          completedCount: 9,
          successRate: 0.9,
          avgDurationMs: 2450,
          totalTokens: 15200,
          estimatedCostUsd: 0.042,
          accelInstant: 4,
          accelAx: 5,
          accelVision: 1
        }
      ]
    });

    expect(normalized.models).toHaveLength(1);
    expect(normalized.models[0].successRate).toBe(90);
    expect(normalized.summary.totalTasks).toBe(10);
    expect(normalized.summary.totalTokens).toBe(15200);
    expect(formatDurationMs(2450)).toBe("2.5s");
    expect(formatTokens(15200)).toBe("15.2k");
    expect(formatUsd(0.042)).toBe("$0.04");
    expect(computeAccelPercentages(normalized.models[0])).toEqual({
      instantPct: 40,
      axPct: 50,
      visionPct: 10,
      total: 10
    });

    const fallback = aggregateTasksFallback([
      {
        id: "t1",
        instruction: "Open Mail",
        mode: "drive",
        provider: "instant:fast-path",
        status: "completed",
        startedAt: 1000,
        finishedAt: 1200,
        durationMs: 200,
        turns: 1,
        accelInstant: 1,
        accelAx: 0,
        accelVision: 0,
        summary: null,
        error: null,
        dslCommands: []
      }
    ]);
    expect(fallback.models[0].provider).toBe("instant:fast-path");
    expect(fallback.models[0].successRate).toBe(100);

    const populatedHtml = renderToStaticMarkup(
      React.createElement(BenchmarkPanel, {
        lang: "zh-CN",
        initialData: normalized
      })
    );
    expect(populatedHtml).toContain("openai:gpt-4o");
    expect(populatedHtml).toContain("90%");
    expect(populatedHtml).toContain("15.2k");
    expect(populatedHtml).toContain("快路径 40%");

    const emptyHtml = renderToStaticMarkup(
      React.createElement(BenchmarkPanel, {
        lang: "en-US",
        initialPreviewMode: true,
        initialData: {
          models: [],
          summary: { totalTasks: 0, completedTasks: 0, successRate: 0, totalTokens: 0, estimatedCostUsd: 0 }
        }
      })
    );
    expect(emptyHtml).toContain(UI_TEXT["en-US"].benchmarkEmptyTitle);
    expect(emptyHtml).toContain(UI_TEXT["en-US"].benchmarkPreviewBadge);
  });

  it("upgrades HistoryPanel with incognito banner, query-scoped DELETE URL, and step thumbnail timeline", () => {
    expect(buildHistoryClearByQueryUrl("  open github  ")).toBe("/api/history?q=open+github");
    expect(buildHistoryClearByQueryUrl("   ")).toBe("/api/history");

    const steps: HistoryStepWithThumbnail[] = [
      {
        id: 1,
        taskId: "task_1",
        stepIndex: 0,
        command: "click #12",
        channel: "ax_direct",
        latencyMs: 8.4,
        ok: true,
        detail: null,
        createdAt: 1000,
        thumbnailDataUrl: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
      },
      {
        id: 2,
        taskId: "task_1",
        stepIndex: 1,
        command: "done",
        channel: "instant",
        latencyMs: 0.5,
        ok: true,
        detail: null,
        createdAt: 1010
      }
    ];

    const html = renderToStaticMarkup(
      React.createElement(HistoryPanel, {
        lang: "zh-CN",
        incognito: true,
        onToggleIncognito: () => {},
        initialTasks: [
          {
            id: "task_1",
            instruction: "Click Save",
            mode: "drive",
            provider: "openai:gpt-4o",
            status: "completed",
            startedAt: 1000,
            finishedAt: 1200,
            durationMs: 200,
            turns: 1,
            accelInstant: 1,
            accelAx: 1,
            accelVision: 0,
            summary: "Done",
            error: null,
            dslCommands: ["click #12"]
          }
        ],
        initialExpandedId: "task_1",
        initialStepsByTask: { task_1: steps }
      })
    );

    expect(html).toContain(UI_TEXT["zh-CN"].historyIncognitoHint);
    expect(html).toContain(UI_TEXT["zh-CN"].historyIncognitoOn);
    expect(html).toContain("history-step-thumb");
    expect(html).toContain("data:image/png;base64,");
    expect(html).toContain("click #12");
  });

  it("upgrades MacrosPanel with slash alias, shortcut tag, and interval/daily schedule payload", () => {
    expect(normalizeSlashAlias("daily check")).toBe("/daily-check");
    expect(normalizeSlashAlias("/clean")).toBe("/clean");
    expect(normalizeSlashAlias("   ")).toBe("");

    const payload = buildMacroSchedulePayload({
      enabled: true,
      kind: "interval",
      intervalMinutes: 9999,
      dailyTime: "bad",
      notifyOnComplete: true,
      slashAlias: "sync mail",
      shortcutLabel: "⌥⇧M"
    });
    expect(payload).toEqual({
      enabled: true,
      kind: "interval",
      intervalMinutes: 1440,
      dailyTime: "09:00",
      notifyOnComplete: true,
      slashAlias: "/sync-mail",
      shortcutLabel: "⌥⇧M"
    });

    const macro: ScheduledOpenDiveMacro = {
      id: "m1",
      name: "Daily Inbox Cleanup",
      triggers: ["clean inbox"],
      commands: ["open_app Mail"],
      createdAt: 1000,
      updatedAt: 1000,
      runCount: 3,
      slashAlias: "/inbox-clean",
      shortcutLabel: "⌥⇧I",
      schedule: {
        enabled: true,
        kind: "daily",
        dailyTime: "09:30",
        notifyOnComplete: true
      }
    };

    const extracted = extractMacroScheduleConfig(macro);
    expect(extracted.slashAlias).toBe("/inbox-clean");
    expect(extracted.shortcutLabel).toBe("⌥⇧I");
    expect(extracted.enabled).toBe(true);
    expect(extracted.kind).toBe("daily");

    const tasks: OpenDiveTask[] = [];
    const macros: OpenDiveMacro[] = [macro];
    const htmlEn = renderToStaticMarkup(
      React.createElement(MacrosPanel, {
        lang: "en-US",
        macros,
        tasks
      })
    );
    const normalizedHtml = htmlEn.replace(/&amp;/g, "&");
    expect(normalizedHtml).toContain("inbox-clean");
    expect(normalizedHtml).toContain("⌥⇧I");
    expect(normalizedHtml).toContain("09:30");
    expect(normalizedHtml).toContain(UI_TEXT["en-US"].macrosScheduleBtn);
  });

  it("renders MacControlConsole cleanly across all 6 segmented tabs in zh-CN and en-US", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const tabKeys: ConsoleTabKey[] = ["overview", "history", "macros", "tools", "guardrails", "stats"];

      for (const tab of tabKeys) {
        const htmlZh = renderToStaticMarkup(
          React.createElement(MacControlConsole, {
            lang: "zh-CN",
            onChangeLang: () => {},
            settings: DEFAULT_OPENDIVE_SETTINGS,
            providers: [],
            tasks: [],
            macros: [],
            history: [],
            telemetry: null,
            pendingConfirm: null,
            permissions: null,
            permissionsLoading: false,
            openingPermission: null,
            onRefreshPermissions: () => {},
            onOpenPermission: () => {},
            onUpdateSettings: () => {},
            onOpenSettings: () => {},
            onApproveConfirm: () => {},
            onCancelConfirm: () => {},
            initialTab: tab
          })
        );
        expect(htmlZh).toContain(UI_TEXT["zh-CN"].consoleTabOverview);
        expect(htmlZh).toContain(UI_TEXT["zh-CN"].consoleTabHistory);
        expect(htmlZh).toContain(UI_TEXT["zh-CN"].consoleTabMacros);
        expect(htmlZh).toContain(UI_TEXT["zh-CN"].consoleTabTools);
        expect(htmlZh).toContain(UI_TEXT["zh-CN"].consoleTabGuardrails);
        expect(htmlZh).toContain(UI_TEXT["zh-CN"].consoleTabStats);
      }

      // Overview remains uncluttered and does not mount Guardrails/Benchmark panels simultaneously
      const overviewHtml = renderToStaticMarkup(
        React.createElement(MacControlConsole, {
          lang: "en-US",
          onChangeLang: () => {},
          settings: DEFAULT_OPENDIVE_SETTINGS,
          providers: [],
          tasks: [],
          macros: [],
          history: [],
          telemetry: null,
          pendingConfirm: null,
          permissions: null,
          permissionsLoading: false,
          openingPermission: null,
          onRefreshPermissions: () => {},
          onOpenPermission: () => {},
          onUpdateSettings: () => {},
          onOpenSettings: () => {},
          onApproveConfirm: () => {},
          onCancelConfirm: () => {},
          initialTab: "overview"
        })
      );
      const normalizedOverview = overviewHtml.replace(/&amp;/g, "&");
      expect(normalizedOverview).toContain(UI_TEXT["en-US"].modelCardTitle);
      expect(normalizedOverview).toContain(UI_TEXT["en-US"].overviewRecentTasksTitle);
      expect(normalizedOverview).not.toContain(UI_TEXT["en-US"].guardrailsSensitiveTitle);
      expect(normalizedOverview).not.toContain(UI_TEXT["en-US"].benchmarkEmptyTitle);
      expect(normalizedOverview).toContain(UI_TEXT["en-US"].consoleTitle);
      expect(normalizedOverview).not.toContain("Nested desktop preview");
      expect(normalizedOverview).not.toContain("console-lead");

      const zhOverviewHtml = renderToStaticMarkup(
        React.createElement(MacControlConsole, {
          lang: "zh-CN",
          onChangeLang: () => {},
          settings: DEFAULT_OPENDIVE_SETTINGS,
          providers: [],
          tasks: [],
          macros: [],
          history: [],
          telemetry: null,
          pendingConfirm: null,
          permissions: null,
          permissionsLoading: false,
          openingPermission: null,
          onRefreshPermissions: () => {},
          onOpenPermission: () => {},
          onUpdateSettings: () => {},
          onOpenSettings: () => {},
          onApproveConfirm: () => {},
          onCancelConfirm: () => {},
          initialTab: "overview"
        })
      );
      expect(zhOverviewHtml).toContain(UI_TEXT["zh-CN"].consoleTitle);
      expect(zhOverviewHtml).not.toContain("已移除冗余桌面预览画中画");
      expect(zhOverviewHtml).not.toContain("console-lead");
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("renders dynamic execution mode hints and localized labels in SettingsModal", () => {
    for (const lang of ["zh-CN", "en-US"] as const) {
      const copy = getUiCopy(lang);
      for (const mode of ["drive", "guide", "background", "dry-run"] as const) {
        const html = renderToStaticMarkup(
          React.createElement(SettingsModal, {
            open: true,
            settings: { ...DEFAULT_OPENDIVE_SETTINGS, language: lang, mode },
            providers: [],
            providerCatalog: null,
            onRefreshProviders: () => {},
            onUpdate: () => {},
            onClose: () => {}
          })
        );
        expect(html).toContain(copy.executionModeLabels[mode]);
        expect(html).toContain(copy.executionModeHints[mode]);
        for (const other of ["drive", "guide", "background", "dry-run"] as const) {
          if (other !== mode) {
            expect(html).not.toContain(copy.executionModeHints[other]);
          }
        }
      }
    }
  });

  it("requires inline two-step confirmation before clearing all history and prunes running step cache (P1-3, P2-3)", () => {
    const sampleTask: HistoryPanelPropsTask = {
      id: "task_running",
      instruction: "Check logs",
      mode: "drive",
      provider: "openai:gpt-4o",
      status: "running",
      startedAt: 1000,
      finishedAt: null,
      durationMs: null,
      turns: 1,
      accelInstant: 0,
      accelAx: 1,
      accelVision: 0,
      summary: null,
      error: null,
      dslCommands: []
    };
    const doneTask: HistoryPanelPropsTask = {
      ...sampleTask,
      id: "task_done",
      status: "completed",
      finishedAt: 2000,
      durationMs: 1000
    };

    const htmlConfirmZh = renderToStaticMarkup(
      React.createElement(HistoryPanel, {
        lang: "zh-CN",
        initialTasks: [sampleTask, doneTask],
        initialConfirmClearAll: true
      })
    );
    expect(htmlConfirmZh).toContain(UI_TEXT["zh-CN"].historyClearAllConfirm);
    expect(htmlConfirmZh).toContain(UI_TEXT["zh-CN"].historyConfirmAllBtn);
    expect(htmlConfirmZh).toContain(UI_TEXT["zh-CN"].historyCancelBtn);

    const pruned = pruneRunningStepsCache(
      {
        task_running: [
          {
            id: 1,
            taskId: "task_running",
            stepIndex: 0,
            command: "click #1",
            channel: "ax_direct",
            latencyMs: 5,
            ok: true,
            detail: null,
            createdAt: 1100
          }
        ],
        task_done: [
          {
            id: 2,
            taskId: "task_done",
            stepIndex: 0,
            command: "done",
            channel: "instant",
            latencyMs: 1,
            ok: true,
            detail: null,
            createdAt: 1200
          }
        ]
      },
      [sampleTask, doneTask]
    );
    expect(pruned.task_running).toBeUndefined();
    expect(pruned.task_done).toHaveLength(1);
  });

  it("renders GlassComposer with localized mode pill and clipboard context badge without fake demo filler (P0-7, P1-1, P1-5)", () => {
    const clipboard = {
      available: true as const,
      redacted: false as const,
      preview: "TypeError: Cannot read properties of undefined",
      text: "TypeError: Cannot read properties of undefined",
      charCount: 44,
      kind: "error" as const,
      truncated: false
    };

    expect(formatClipboardPillLabel(clipboard, "zh-CN")).toBe("剪贴板 · 报错日志");
    expect(formatClipboardPillLabel(clipboard, "en-US")).toBe("Clipboard · Error log");
    expect(composePromptWithClipboard("帮我分析报错", clipboard, false)).toBe("帮我分析报错");
    expect(composePromptWithClipboard("帮我分析报错", clipboard, true)).toContain("Sanitized Clipboard Context");
    expect(composePromptWithClipboard("帮我分析报错", clipboard, true)).toContain(clipboard.text);

    const composerZh = renderToStaticMarkup(
      React.createElement(GlassComposer, {
        visible: true,
        platform: "sandbox",
        working: false,
        privacyBlocked: false,
        hasConfirm: false,
        hasAnnotations: false,
        label: getUiCopy("zh-CN").connectingLabel,
        settings: { ...DEFAULT_OPENDIVE_SETTINGS, language: "zh-CN", mode: "drive" },
        initialClipboard: clipboard,
        onSubmit: () => {},
        onStop: () => {},
        onClearAnnotations: () => {},
        onModeChange: () => {},
        onOpenSettings: () => {}
      })
    );
    expect(composerZh).toContain("剪贴板 · 报错日志");
    expect(composerZh).toContain(getUiCopy("zh-CN").executionModeLabels.drive);
    expect(composerZh).not.toContain("DRIVE");
    expect(composerZh).not.toContain("Remove the duplicate charges");
  });

  it("keeps server macro metadata priority over stale localStorage overrides (P0-11, P2-2)", () => {
    const macro: ScheduledOpenDiveMacro = {
      id: "m2",
      name: "Daily Sync",
      triggers: ["sync"],
      commands: ["open_app Mail"],
      createdAt: 1000,
      updatedAt: 2000,
      runCount: 1,
      slashAlias: "/server-alias",
      hotkey: "⌥⇧S",
      schedule: {
        enabled: true,
        kind: "daily",
        dailyTime: "08:30",
        notifyOnComplete: false
      }
    };

    const extracted = extractMacroScheduleConfig(macro, {
      m2: {
        enabled: false,
        kind: "interval",
        intervalMinutes: 15,
        dailyTime: "12:00",
        notifyOnComplete: true,
        slashAlias: "/stale-local",
        shortcutLabel: "⌘1"
      }
    });
    expect(extracted).toEqual({
      enabled: true,
      kind: "daily",
      intervalMinutes: 30,
      dailyTime: "08:30",
      notifyOnComplete: false,
      slashAlias: "/server-alias",
      shortcutLabel: "⌥⇧S"
    });
  });

  it("eliminates internal API routes, variable names, and mixed-language labels across UI & i18n (P1-1, P2-5)", () => {
    const forbiddenTokens = [
      "/realtime/od",
      "settings.sock",
      ".opendive-state.json",
      ".zshrc",
      "/api/guardrails",
      "/api/history/stats",
      "/api/playbooks",
      "/api/mcp-clients",
      "/api/cdp/status",
      "/api/recorder",
      "/schedule",
      "等待挂载",
      "SQLite",
      "autoEscalate",
      "fallbackProvider",
      "somEnabled",
      "focusWindowCrop",
      "WORKFLOWS",
      "0600 加密权限落盘"
    ];

    const zhCopy = getUiCopy("zh-CN");
    const enCopy = getUiCopy("en-US");
    expect(zhCopy.modelSpeedLabels).toEqual({ Default: "默认", Fast: "快速", Fastest: "极速" });
    expect(zhCopy.cursorSpeedLabels).toEqual({
      Slow: "慢速",
      Default: "标准",
      Fast: "快速",
      Instant: "瞬移"
    });

    // All Chinese quick scenarios must use localized Chinese prompts
    for (const scenario of zhCopy.quickScenarios) {
      expect(scenario.prompt).not.toMatch(/^(Remove the|Can you pull up|Draw an interactive|Buy the camera|Open Bitwarden)/);
    }
    expect(enCopy.quickScenarios.length).toBe(zhCopy.quickScenarios.length);

    const settingsModalZhHtml = renderToStaticMarkup(
      React.createElement(SettingsModal, {
        open: true,
        initialAdvancedOpen: true,
        settings: { ...DEFAULT_OPENDIVE_SETTINGS, language: "zh-CN" },
        providers: [
          {
            spec: "openai:gpt-4o",
            label: "GPT-4o",
            sourceId: "chatgpt",
            requiresKey: true,
            configured: false,
            supportsVision: true
          }
        ],
        providerCatalog: null,
        onRefreshProviders: () => {},
        onUpdate: () => {},
        onClose: () => {}
      })
    );
    expect(settingsModalZhHtml).toContain("(需配置 Key)");
    expect(settingsModalZhHtml).not.toContain("(key needed)");
    expect(settingsModalZhHtml).toContain("视觉元素编号标注");
    expect(settingsModalZhHtml).toContain("前景窗口智能裁剪放大");
    expect(settingsModalZhHtml).toContain("快慢双模型自动升级破局");

    const renderedCorpus = [
      ...Object.values(UI_TEXT["zh-CN"]),
      ...Object.values(UI_TEXT["en-US"]),
      JSON.stringify(zhCopy),
      JSON.stringify(enCopy),
      settingsModalZhHtml,
      renderToStaticMarkup(
        React.createElement(GuardrailsPanel, {
          lang: "zh-CN",
          initialPreviewMode: true,
          initialConfig: { confirmApps: [], blockedApps: [] }
        })
      ),
      renderToStaticMarkup(
        React.createElement(PlaybooksAndToolsPanel, {
          lang: "zh-CN",
          initialPreviewMode: true,
          initialState: {
            playbooks: getDefaultPlaybooks("zh-CN"),
            mcpClients: [],
            cdp: { ready: false }
          }
        })
      ),
      renderToStaticMarkup(
        React.createElement(PlaybooksAndToolsPanel, {
          lang: "en-US",
          initialPreviewMode: true,
          initialState: {
            playbooks: getDefaultPlaybooks("en-US"),
            mcpClients: [],
            cdp: { ready: false }
          }
        })
      ),
      renderToStaticMarkup(
        React.createElement(BenchmarkPanel, {
          lang: "zh-CN",
          initialPreviewMode: true,
          initialData: {
            models: [],
            summary: { totalTasks: 0, completedTasks: 0, successRate: 0, totalTokens: 0, estimatedCostUsd: 0 }
          }
        })
      ),
      renderToStaticMarkup(
        React.createElement(MacrosPanel, {
          lang: "zh-CN",
          macros: [],
          tasks: [],
          initialRecorderState: { recording: false, stepCount: 0 }
        })
      )
    ].join("\n");

    for (const token of forbiddenTokens) {
      expect(renderedCorpus).not.toContain(token);
    }

    const css = fs.readFileSync(path.resolve(process.cwd(), "src/ui/styles.css"), "utf8");
    expect(css).toContain("min-width: min(480px, calc(100% - 24px));");
  });

  it("renders PlaybooksAndToolsPanel cleanly with built-in playbooks, CDP status, and secret redaction (v0.3 Track 6)", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(sanitizeEndpointDisplay("https://mcp.example.com/sse?token=super_secret_123")).toBe(
        "https://mcp.example.com/sse?token=***"
      );
      expect(sanitizeEndpointDisplay("https://user:pass@mcp.example.com/sse")).toBe(
        "https://***@mcp.example.com/sse"
      );

      const normalizedPlaybooks = normalizePlaybooksPayload(null, "zh-CN");
      expect(normalizedPlaybooks.length).toBeGreaterThanOrEqual(4);

      const normalizedMcp = normalizeMcpClientsPayload({
        clients: [
          {
            id: "gh",
            name: "GitHub MCP",
            endpoint: "https://api.example.com/mcp?api_key=ghp_SECRET999",
            apiKey: "ghp_SECRET999",
            status: "connected",
            toolCount: 14,
            enabled: true
          }
        ]
      });
      expect(normalizedMcp).toHaveLength(1);
      expect(normalizedMcp[0].hasSecret).toBe(true);
      expect(normalizedMcp[0].endpoint).not.toContain("ghp_SECRET999");

      const cdpReady = normalizeCdpStatusPayload({
        ready: true,
        browser: "Chrome",
        port: 9222,
        tabCount: 6
      });
      expect(cdpReady).toEqual({ ready: true, browser: "Chrome", port: 9222, tabCount: 6 });

      const htmlZh = renderToStaticMarkup(
        React.createElement(PlaybooksAndToolsPanel, {
          lang: "zh-CN",
          initialPreviewMode: false,
          initialState: {
            playbooks: normalizedPlaybooks,
            mcpClients: normalizedMcp,
            cdp: cdpReady
          }
        })
      );
      expect(htmlZh).toContain("通讯软件快捷策略");
      expect(htmlZh).toContain("浏览器极速导航策略");
      expect(htmlZh).toContain("GitHub MCP");
      expect(htmlZh).toContain("14 个工具");
      expect(htmlZh).toContain(UI_TEXT["zh-CN"].mcpSecretProtectedBadge);
      expect(htmlZh).not.toContain("ghp_SECRET999");
      expect(htmlZh).toContain("Chrome :9222");
      expect(htmlZh).toContain("6 个标签页");

      const htmlInactiveEn = renderToStaticMarkup(
        React.createElement(PlaybooksAndToolsPanel, {
          lang: "en-US",
          initialPreviewMode: true,
          initialState: {
            playbooks: getDefaultPlaybooks("en-US"),
            mcpClients: [],
            cdp: { ready: false }
          }
        })
      );
      expect(htmlInactiveEn).toContain(UI_TEXT["en-US"].toolsPreviewBadge);
      expect(htmlInactiveEn).toContain(UI_TEXT["en-US"].cdpInactiveBadge);
      expect(htmlInactiveEn).toContain("--remote-debugging-port=9222");
      expect(htmlInactiveEn).toContain(UI_TEXT["en-US"].mcpEmptyHint);
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("supports demo recorder indicator and parameterized {{var}} macro inline inputs in MacrosPanel (v0.3 Track 6)", () => {
    const paramMacro: ScheduledOpenDiveMacro = {
      id: "m-param",
      name: "Search Repo Issues",
      triggers: ["search issues"],
      commands: ["open_url https://github.com/{{owner=skydive}}/{{repo}}/issues"],
      params: [
        { name: "owner", label: "Owner", defaultValue: "skydive" },
        { name: "repo", label: "Repository", defaultValue: "opendive" }
      ],
      createdAt: 1000,
      updatedAt: 1000,
      runCount: 2
    };

    const specs = extractMacroParams(paramMacro);
    expect(specs).toEqual([
      { name: "owner", label: "Owner", defaultValue: "skydive" },
      { name: "repo", label: "Repository", defaultValue: "opendive" }
    ]);
    expect(applyMacroParamValues(paramMacro.commands, { owner: "acme", repo: "console" })).toEqual([
      "open_url https://github.com/acme/console/issues"
    ]);

    const htmlZh = renderToStaticMarkup(
      React.createElement(MacrosPanel, {
        lang: "zh-CN",
        macros: [paramMacro],
        tasks: [],
        initialRecorderState: { recording: true, stepCount: 5 },
        initialParamRunnerId: "m-param"
      })
    );

    expect(htmlZh).toContain(UI_TEXT["zh-CN"].macrosRecordStopBtn);
    expect(htmlZh).toContain("macro-record-dot");
    expect(htmlZh).toContain("5 步已录");
    expect(htmlZh).toContain("{{owner}}");
    expect(htmlZh).toContain("{{repo}}");
    expect(htmlZh).toContain(UI_TEXT["zh-CN"].macrosParamsPromptTitle);
    expect(htmlZh).toContain('value="skydive"');
    expect(htmlZh).toContain('value="opendive"');
    expect(htmlZh).toContain(UI_TEXT["zh-CN"].macrosParamsRunBtn);
  });

  it("renders execution channel efficiency distribution and recent evaluation summary in BenchmarkPanel (v0.3 Track 6)", () => {
    const normalized = normalizeBenchmarkResponse({
      models: [
        {
          provider: "openai:gpt-4o",
          taskCount: 8,
          completedCount: 7,
          successRate: 87.5,
          avgDurationMs: 1800,
          totalTokens: 9200,
          estimatedCostUsd: 0.03,
          accelInstant: 3,
          accelAx: 3,
          accelVision: 2
        }
      ],
      channels: {
        playbook: { steps: 10, avgLatencyMs: 25 },
        ax: { steps: 15, avgLatencyMs: 60 },
        browser: { steps: 15, avgLatencyMs: 140 },
        vision: { steps: 10, avgLatencyMs: 1200 }
      },
      recentEvaluations: [
        {
          id: "eval-1",
          suite: "Desktop Core v0.3",
          passedCases: 18,
          totalCases: 20,
          avgStepMs: 420
        }
      ]
    });

    expect(normalized.channels?.browser).toEqual({ steps: 15, avgLatencyMs: 140 });
    expect(normalized.recentEvaluations).toHaveLength(1);
    expect(normalized.recentEvaluations?.[0].passRate).toBe(90);

    const htmlZh = renderToStaticMarkup(
      React.createElement(BenchmarkPanel, {
        lang: "zh-CN",
        initialData: normalized
      })
    );
    expect(htmlZh).toContain(UI_TEXT["zh-CN"].benchmarkChannelSectionTitle);
    expect(htmlZh).toContain(UI_TEXT["zh-CN"].channelPlaybookLabel);
    expect(htmlZh).toContain(UI_TEXT["zh-CN"].channelAxLabel);
    expect(htmlZh).toContain(UI_TEXT["zh-CN"].channelBrowserLabel);
    expect(htmlZh).toContain(UI_TEXT["zh-CN"].channelVisionLabel);
    expect(htmlZh).toContain("Desktop Core v0.3");
    expect(htmlZh).toContain("18/20 项用例");
    expect(htmlZh).toContain("90%");

    const emptyEvalHtml = renderToStaticMarkup(
      React.createElement(BenchmarkPanel, {
        lang: "en-US",
        initialData: {
          models: [],
          summary: { totalTasks: 0, completedTasks: 0, successRate: 0, totalTokens: 0, estimatedCostUsd: 0 }
        }
      })
    );
    expect(emptyEvalHtml).toContain(UI_TEXT["en-US"].benchmarkEvalEmptyHint);
  });
});

type HistoryPanelPropsTask = React.ComponentProps<typeof HistoryPanel>["initialTasks"] extends
  | Array<infer T>
  | undefined
  ? T
  : never;
