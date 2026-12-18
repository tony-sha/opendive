import fs from "node:fs";
import path from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_OPENDIVE_SETTINGS, normalizeTheme, type OpenDiveMacro, type OpenDiveTask } from "../src/core/types.js";
import { nextCycleTheme, resolveTheme } from "../src/ui/theme.js";
import {
  BenchmarkPanel,
  aggregateTasksFallback,
  computeAccelPercentages,
  formatDurationMs,
  formatTokens,
  formatUsd,
  normalizeBenchmarkResponse,
  normalizeLeaderboardPayload,
  normalizeRouterConfigPayload,
  normalizeRouterProfilePayload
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
import {
  MacControlConsole,
  resolveConsoleNavFromHash,
  resolveConsoleTabFromHash,
  type ConsoleTabKey,
  type LegacyConsoleTabKey
} from "../src/ui/components/MacControlConsole.js";
import {
  LiveCompanionCard,
  getDefaultLiveProviders,
  normalizeLiveProviders,
  normalizeLiveStatus,
  parseOutputAudioDeltaEvent,
  shouldEnableWebLiveSpeaker
} from "../src/ui/components/LiveCompanionCard.js";
import {
  MemoryAndWorkflowsPanel,
  getDefaultPreviewWorkflows,
  normalizeMemoriesPayload,
  normalizeWorkflowRunResult,
  normalizeWorkflowsPayload
} from "../src/ui/components/MemoryAndWorkflowsPanel.js";
import {
  SkillPacksPanel,
  getDefaultBuiltinPacks,
  normalizeBuiltinPacksPayload,
  parseSkillPackPreview
} from "../src/ui/components/SkillPacksPanel.js";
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
    expect(populatedHtml).toContain("GPT-4o");
    expect(populatedHtml).not.toContain("openai:gpt-4o");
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

  it("renders MacControlConsole cleanly across all 4 primary tabs, secondary sub-tabs, and 4/4 permission header pill", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const tabKeys: ConsoleTabKey[] = ["overview", "automation", "safety", "activity"];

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
        expect(htmlZh).toContain(UI_TEXT["zh-CN"].consoleTabWorkspace);
        expect(htmlZh).toContain(UI_TEXT["zh-CN"].consoleTabAutomation);
        expect(htmlZh).toContain(UI_TEXT["zh-CN"].consoleTabMemorySafety);
        expect(htmlZh).toContain(UI_TEXT["zh-CN"].consoleTabActivityInsights);
      }

      // Secondary sub-tabs appear inside their respective primary tabs
      const legacyTargets: LegacyConsoleTabKey[] = ["macros", "workflows", "packs", "memory", "guardrails", "tools", "history", "stats"];
      const automationHtml = renderToStaticMarkup(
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
          initialTab: legacyTargets[2] // "packs" -> automation sub-tab packs
        })
      );
      expect(automationHtml).toContain(UI_TEXT["zh-CN"].subTabMacros);
      expect(automationHtml).toContain(UI_TEXT["zh-CN"].subTabWorkflows);
      expect(automationHtml).toContain(UI_TEXT["zh-CN"].subTabPacks);
      expect(automationHtml).toContain(UI_TEXT["zh-CN"].packsTitle);

      // Overview renders SmartRouterControl, collapses 4/4 permissions into green header pill, and omits old bottom quick-links
      const makePermItem = (
        key: "screenRecording" | "accessibility" | "microphone" | "speechRecognition",
        status: "granted" | "denied",
        critical: boolean
      ) => ({
        key,
        status,
        critical,
        name: { "zh-CN": key, "en-US": key },
        description: { "zh-CN": key, "en-US": key },
        settingsUrl: "x-apple.systempreferences:com.apple.preference.security"
      });
      const allGrantedPerms: Parameters<typeof MacControlConsole>[0]["permissions"] = {
        platform: "macos",
        osPlatform: "darwin",
        supported: true,
        allGranted: true,
        criticalGranted: true,
        ready: true,
        source: "native_app",
        reportedAt: Date.now(),
        reportedBy: "test",
        permissions: [
          makePermItem("screenRecording", "granted", true),
          makePermItem("accessibility", "granted", true),
          makePermItem("microphone", "granted", false),
          makePermItem("speechRecognition", "granted", false)
        ]
      };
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
          permissions: allGrantedPerms,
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
      expect(normalizedOverview).toContain(UI_TEXT["en-US"].routerSectionTitle);
      expect(normalizedOverview).toContain(UI_TEXT["en-US"].permsReadyCompactPill);
      expect(normalizedOverview).toContain(UI_TEXT["en-US"].overviewRecentTasksTitle);
      expect(normalizedOverview).not.toContain(UI_TEXT["en-US"].guardrailsSensitiveTitle);
      expect(normalizedOverview).not.toContain(UI_TEXT["en-US"].benchmarkEmptyTitle);
      expect(normalizedOverview).not.toContain("overview-quick-grid");
      expect(normalizedOverview).toContain(UI_TEXT["en-US"].consoleTitle);

      // Missing permissions (< 4/4) renders the top permissions guidance card
      const missingPerms: Parameters<typeof MacControlConsole>[0]["permissions"] = {
        platform: "macos",
        osPlatform: "darwin",
        supported: true,
        allGranted: false,
        criticalGranted: false,
        ready: false,
        source: "native_app",
        reportedAt: Date.now(),
        reportedBy: "test",
        permissions: [
          makePermItem("screenRecording", "granted", true),
          makePermItem("accessibility", "denied", true),
          makePermItem("microphone", "granted", false),
          makePermItem("speechRecognition", "granted", false)
        ]
      };
      const missingPermsHtml = renderToStaticMarkup(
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
          permissions: missingPerms,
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
      expect(missingPermsHtml).toContain(UI_TEXT["zh-CN"].permsTitle);
      expect(missingPermsHtml).not.toContain("overview-quick-grid");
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
        expect(html).toContain(UI_TEXT[lang].routerSectionTitle);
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
      "/api/live",
      "/api/memory",
      "/api/workflows",
      "/api/packs",
      "/api/router",
      "/api/eval",
      "/schedule",
      "等待挂载",
      "SQLite",
      "autoEscalate",
      "bargeIn",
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
      ),
      renderToStaticMarkup(
        React.createElement(LiveCompanionCard, {
          lang: "zh-CN",
          initialPreviewMode: true,
          initialProviders: getDefaultLiveProviders("zh-CN")
        })
      ),
      renderToStaticMarkup(
        React.createElement(LiveCompanionCard, {
          lang: "en-US",
          initialPreviewMode: true,
          initialProviders: getDefaultLiveProviders("en-US")
        })
      ),
      renderToStaticMarkup(
        React.createElement(MemoryAndWorkflowsPanel, {
          lang: "zh-CN",
          initialPreviewMode: true,
          initialMemories: [],
          initialWorkflows: getDefaultPreviewWorkflows("zh-CN")
        })
      ),
      renderToStaticMarkup(
        React.createElement(MemoryAndWorkflowsPanel, {
          lang: "en-US",
          initialPreviewMode: true,
          initialMemories: [],
          initialWorkflows: getDefaultPreviewWorkflows("en-US")
        })
      ),
      renderToStaticMarkup(
        React.createElement(SkillPacksPanel, {
          lang: "zh-CN",
          initialPreviewMode: true,
          initialPacks: getDefaultBuiltinPacks("zh-CN")
        })
      ),
      renderToStaticMarkup(
        React.createElement(SkillPacksPanel, {
          lang: "en-US",
          initialPreviewMode: true,
          initialPacks: getDefaultBuiltinPacks("en-US")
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

  it("renders LiveCompanionCard with 3 realtime channels, manual-only guarantee, and active barge-in/stop controls (v1.0 Track 6)", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const normalizedProv = normalizeLiveProviders(
        {
          providers: [
            { id: "gemini-live", ready: true },
            { id: "qwen-omni-realtime", ready: true },
            { id: "openai-realtime", ready: false }
          ]
        },
        "zh-CN"
      );
      expect(normalizedProv).toHaveLength(3);
      expect(normalizedProv[1].label).toBe("Qwen Omni");
      expect(normalizedProv[2].ready).toBe(false);

      const status = normalizeLiveStatus({ active: true, state: "speaking", provider: "gemini-live" });
      expect(status.active).toBe(true);
      expect(status.phase).toBe("active");
      expect(status.provider).toBe("gemini-live");

      const idleZh = renderToStaticMarkup(
        React.createElement(LiveCompanionCard, {
          lang: "zh-CN",
          initialPreviewMode: true,
          initialProviders: normalizedProv,
          initialStatus: { active: false, phase: "idle", provider: "gemini-live", ready: true }
        })
      );
      expect(idleZh).toContain("Gemini Live");
      expect(idleZh).toContain("Qwen Omni");
      expect(idleZh).toContain("OpenAI Live");
      expect(idleZh).toContain("live-orb state-standby");
      expect(idleZh).toContain("live-beta-badge");
      expect(idleZh).toContain(UI_TEXT["zh-CN"].liveSubtitle);
      expect(idleZh).toContain(UI_TEXT["zh-CN"].liveManualOnlyNote);
      expect(idleZh).toContain(UI_TEXT["zh-CN"].liveStartBtn);

      const activeEn = renderToStaticMarkup(
        React.createElement(LiveCompanionCard, {
          lang: "en-US",
          initialProviders: getDefaultLiveProviders("en-US"),
          initialStatus: { active: true, phase: "active", provider: "openai-realtime", ready: true }
        })
      );
      expect(activeEn).toContain("live-orb state-watching");
      expect(activeEn).toContain(UI_TEXT["en-US"].liveStageWatching);
      expect(activeEn).toContain(UI_TEXT["en-US"].liveStarter2);
      expect(activeEn).toContain(UI_TEXT["en-US"].liveStarter3);
      expect(activeEn).toContain(UI_TEXT["en-US"].liveBargeInBtn);
      expect(activeEn).toContain(UI_TEXT["en-US"].liveStopBtn);
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("normalizes Live connecting/error states and persistently renders sanitized provider errors with retry", () => {
    const connecting = normalizeLiveStatus({
      active: true,
      state: "connecting",
      provider: "qwen-omni-realtime",
      model: "qwen3.8-omni-flash-realtime"
    });
    expect(connecting).toMatchObject({
      active: true,
      phase: "connecting",
      state: "connecting",
      ready: false
    });

    const failed = normalizeLiveStatus({
      active: false,
      state: "error",
      provider: "qwen-omni-realtime",
      model: "qwen-omni-turbo-realtime",
      lastError: "Model not exist.\u0000\nBearer sk-should-not-leak-123456",
      lastErrorCode: "InvalidParameter",
      lastErrorProvider: "qwen-omni-realtime",
      lastErrorModel: "qwen-omni-turbo-realtime",
      lastErrorAttempt: 1,
      lastErrorRecoverable: false
    });
    expect(failed.phase).toBe("error");
    expect(failed.lastError).toBe("Model not exist. Bearer <redacted>");
    expect(failed.lastErrorCode).toBe("InvalidParameter");
    expect(failed.lastErrorAttempt).toBe(1);
    expect(failed.lastErrorProvider).toBe("qwen-omni-realtime");
    expect(failed.lastErrorModel).toBe("qwen-omni-turbo-realtime");

    const activeTerminalError = normalizeLiveStatus({
      active: true,
      state: "error",
      provider: "qwen-omni-realtime",
      lastError: "Input data may contain inappropriate content.",
      lastErrorCode: "DataInspectionFailed",
      lastErrorRecoverable: false
    });
    expect(activeTerminalError.phase).toBe("error");
    expect(activeTerminalError.ready).toBe(false);

    const errorHtml = renderToStaticMarkup(
      React.createElement(LiveCompanionCard, {
        lang: "en-US",
        initialProviders: getDefaultLiveProviders("en-US"),
        initialStatus: failed
      })
    );
    expect(errorHtml).toContain("Live connection failed");
    expect(errorHtml).toContain("Model not exist.");
    expect(errorHtml).toContain("InvalidParameter");
    expect(errorHtml).toContain("qwen-omni-turbo-realtime");
    expect(errorHtml).toContain("Attempt 1");
    expect(errorHtml).toContain(UI_TEXT["en-US"].liveRetryBtn);
    expect(errorHtml).not.toContain("sk-should-not-leak");

    const connectingHtml = renderToStaticMarkup(
      React.createElement(LiveCompanionCard, {
        lang: "zh-CN",
        initialProviders: getDefaultLiveProviders("zh-CN"),
        initialStatus: connecting
      })
    );
    expect(connectingHtml).toContain(UI_TEXT["zh-CN"].liveConnectingState);
  });

  it("keeps Web and native Live clients on server status with generation guards", () => {
    const cardSrc = fs.readFileSync(
      path.join(process.cwd(), "src/ui/components/LiveCompanionCard.tsx"),
      "utf8"
    );
    expect(cardSrc).toContain("liveRequestSeqRef");
    expect(cardSrc).toContain("status.lastError");
    expect(cardSrc).toContain("lastErrorProvider");
    expect(cardSrc).not.toContain("active: true,\n          phase: next.phase === \"idle\" ? \"active\" : next.phase");

    const swiftSrc = fs.readFileSync(
      path.join(process.cwd(), "native/macos/OpenDiveMacApp.swift"),
      "utf8"
    );
    expect(swiftSrc).toContain('appendingPathComponent("api/live/status")');
    expect(swiftSrc).toContain("liveRequestGeneration");
    expect(swiftSrc).toContain("liveLastError");
    expect(swiftSrc).toContain("applyLiveStatusPayload");
    expect(swiftSrc).toContain("lastErrorAttempt");
    expect(swiftSrc).toContain("Retry Live Companion");
  });

  it("renders MemoryAndWorkflowsPanel with local-only notice, 4 categories, two-step clear confirmation, and workflow step chain (v1.0 Track 6)", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const memories = normalizeMemoriesPayload({
        memories: [
          { id: "m1", category: "contact", key: "设计组小王", value: "飞书 @wangwei" },
          { id: "m2", category: "path", key: "周报目录", value: "~/Documents/Weekly" },
          { id: "m3", category: "app", key: "默认浏览器", value: "Arc" },
          { id: "m4", category: "habit", key: "汇报风格", value: "先结论后数据" }
        ]
      });
      expect(memories.map((m) => m.category)).toEqual(["contact", "path", "app", "habit"]);

      const workflows = normalizeWorkflowsPayload(
        {
          workflows: [
            {
              id: "wf1",
              name: "每日巡检汇总",
              steps: [
                { id: "s1", kind: "browser", label: "浏览器" },
                { id: "s2", kind: "ask", label: "问屏总结" },
                { id: "s3", kind: "confirm", label: "人工确认" },
                { id: "s4", kind: "notify", label: "通知" }
              ]
            }
          ]
        },
        "zh-CN"
      );
      const runSummary = normalizeWorkflowRunResult(
        {
          ok: true,
          steps: [
            { stepId: "s1", kind: "browser", label: "浏览器", status: "completed", durationMs: 120 },
            { stepId: "s2", kind: "ask", label: "问屏总结", status: "completed", durationMs: 310 }
          ]
        },
        workflows[0],
        "zh-CN"
      );

      const htmlZh = renderToStaticMarkup(
        React.createElement(MemoryAndWorkflowsPanel, {
          lang: "zh-CN",
          incognito: true,
          initialMemories: memories,
          initialWorkflows: workflows,
          initialConfirmClearAll: true,
          initialRunResults: { wf1: runSummary }
        })
      );

      expect(htmlZh).toContain("100% 存本机、无痕模式下自动暂停读写");
      expect(htmlZh).toContain(UI_TEXT["zh-CN"].memoryIncognitoPausedBanner);
      expect(htmlZh).toContain(UI_TEXT["zh-CN"].memoryCatContact);
      expect(htmlZh).toContain(UI_TEXT["zh-CN"].memoryCatPath);
      expect(htmlZh).toContain(UI_TEXT["zh-CN"].memoryCatApp);
      expect(htmlZh).toContain(UI_TEXT["zh-CN"].memoryCatHabit);
      expect(htmlZh).toContain(UI_TEXT["zh-CN"].memoryClearAllConfirm);
      expect(htmlZh).toContain(UI_TEXT["zh-CN"].memoryClearAllConfirmBtn);
      expect(htmlZh).toContain("每日巡检汇总");
      expect(htmlZh).toContain("浏览器");
      expect(htmlZh).toContain("问屏总结");
      expect(htmlZh).toContain("人工确认");
      expect(htmlZh).toContain("通知");
      expect(htmlZh).toContain("120ms");
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("renders SkillPacksPanel with 3 built-in packs, .opendive-pack.json export, and safe import preview (v1.0 Track 6)", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const defaultsZh = getDefaultBuiltinPacks("zh-CN");
      expect(defaultsZh).toHaveLength(3);

      const normalizedPacks = normalizeBuiltinPacksPayload(null, "zh-CN");
      expect(normalizedPacks).toHaveLength(3);

      const parsedValid = parseSkillPackPreview(
        JSON.stringify({
          name: "Team Efficiency Pack",
          version: "1.0.0",
          playbooks: [{ id: "p1" }, { id: "p2" }],
          macros: [{ id: "m1" }],
          workflows: [{ id: "w1" }, { id: "w2" }, { id: "w3" }]
        })
      );
      expect(parsedValid).not.toBeNull();
      expect(parsedValid!.counts).toEqual({ playbooks: 2, macros: 1, workflows: 3, rules: 0 });
      expect(parseSkillPackPreview("not valid json")).toBeNull();
      expect(parseSkillPackPreview("{}")).toBeNull();

      const htmlZh = renderToStaticMarkup(
        React.createElement(SkillPacksPanel, {
          lang: "zh-CN",
          initialPreviewMode: true,
          initialPacks: defaultsZh,
          initialImportPreview: parsedValid
        })
      );
      expect(htmlZh).toContain(defaultsZh[0].name);
      expect(htmlZh).toContain(defaultsZh[1].name);
      expect(htmlZh).toContain(defaultsZh[2].name);
      expect(htmlZh).toContain(".opendive-pack.json");
      expect(htmlZh).toContain("Team Efficiency Pack");
      expect(htmlZh).toContain(`2 ${UI_TEXT["zh-CN"].packsPlaybooksUnit}`);
      expect(htmlZh).toContain(`1 ${UI_TEXT["zh-CN"].packsMacrosUnit}`);
      expect(htmlZh).toContain(`3 ${UI_TEXT["zh-CN"].packsWorkflowsUnit}`);
      expect(htmlZh).toContain(UI_TEXT["zh-CN"].packsConfirmImportBtn);
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("upgrades BenchmarkPanel with Smart Model Routing and Multi-Model Eval Leaderboard (v1.0 Track 6)", () => {
    const routerCfg = normalizeRouterConfigPayload({ enabled: true, strategy: "accuracy" });
    expect(routerCfg).toEqual({ enabled: true, strategy: "accuracy" });

    const profiles = normalizeRouterProfilePayload({
      profiles: [{ scene: "Browser Research", recommendedModel: "claude-sonnet-4" }]
    });
    expect(profiles).toEqual([{ scene: "Browser Research", recommendedModel: "claude-sonnet-4" }]);

    const leaderboard = normalizeLeaderboardPayload({
      leaderboard: [
        {
          model: "claude-sonnet-4",
          firstPassRate: 0.92,
          avgTurns: 2.1,
          p50LatencyMs: 1450,
          estimatedCostUsd: 0.018
        },
        {
          model: "demo:balanced",
          firstPassRate: 0.88,
          avgTurns: 2.4,
          p50LatencyMs: 1200,
          estimatedCostUsd: 0.012
        }
      ]
    });
    expect(leaderboard[0].firstPassRate).toBe(92);

    const htmlZh = renderToStaticMarkup(
      React.createElement(BenchmarkPanel, {
        lang: "zh-CN",
        initialData: {
          models: [],
          summary: { totalTasks: 0, completedTasks: 0, successRate: 0, totalTokens: 0, estimatedCostUsd: 0 }
        },
        initialRouterConfig: routerCfg,
        initialRouterProfile: profiles,
        initialLeaderboard: leaderboard,
        onAdjustRouting: () => {}
      })
    );

    // Pure observability: displays profile, friendly baseline names, and "Adjust Routing ->" CTA (no strategy editor buttons here)
    expect(htmlZh).toContain(UI_TEXT["zh-CN"].routerProfileTitle);
    expect(htmlZh).toContain(UI_TEXT["zh-CN"].routerAdjustStrategyBtn);
    expect(htmlZh).toContain("Browser Research");
    expect(htmlZh).toContain("Claude-Sonnet-4");
    expect(htmlZh).toContain("离线基准 · 均衡档");
    expect(htmlZh).not.toContain("demo:balanced");
    expect(htmlZh).not.toContain("router-strategy-group");
    expect(htmlZh).toContain(UI_TEXT["zh-CN"].leaderboardSectionTitle);
    expect(htmlZh).toContain(UI_TEXT["zh-CN"].leaderboardRunEvalBtn);
    expect(htmlZh).toContain("92%");
    expect(htmlZh).toContain("2.1");
    expect(htmlZh).toContain("1.4s");
    expect(htmlZh).toContain("$0.02");
  });

  it("resolves all current and legacy URL hashes to 4-tab ConsoleNavTarget cleanly", () => {
    expect(resolveConsoleNavFromHash("#overview")).toEqual({ tab: "overview", canonicalHash: "#overview" });
    expect(resolveConsoleNavFromHash("#live")).toEqual({ tab: "overview", canonicalHash: "#overview" });
    expect(resolveConsoleNavFromHash("#automation")).toEqual({
      tab: "automation",
      automationSub: "macros",
      canonicalHash: "#macros"
    });
    expect(resolveConsoleNavFromHash("#macros")).toEqual({
      tab: "automation",
      automationSub: "macros",
      canonicalHash: "#macros"
    });
    expect(resolveConsoleNavFromHash("#workflows")).toEqual({
      tab: "automation",
      automationSub: "workflows",
      canonicalHash: "#workflows"
    });
    expect(resolveConsoleNavFromHash("#packs")).toEqual({
      tab: "automation",
      automationSub: "packs",
      canonicalHash: "#packs"
    });
    expect(resolveConsoleNavFromHash("#skills")).toEqual({
      tab: "automation",
      automationSub: "packs",
      canonicalHash: "#packs"
    });
    expect(resolveConsoleNavFromHash("#memory")).toEqual({
      tab: "safety",
      safetySub: "memory",
      canonicalHash: "#memory"
    });
    expect(resolveConsoleNavFromHash("#guardrails")).toEqual({
      tab: "safety",
      safetySub: "guardrails",
      canonicalHash: "#guardrails"
    });
    expect(resolveConsoleNavFromHash("#tools")).toEqual({
      tab: "safety",
      safetySub: "tools",
      canonicalHash: "#tools"
    });
    expect(resolveConsoleNavFromHash("#history")).toEqual({
      tab: "activity",
      activitySub: "history",
      canonicalHash: "#history"
    });
    expect(resolveConsoleNavFromHash("#benchmark")).toEqual({
      tab: "activity",
      activitySub: "benchmark",
      canonicalHash: "#benchmark"
    });
    expect(resolveConsoleNavFromHash("#leaderboard")).toEqual({
      tab: "activity",
      activitySub: "benchmark",
      canonicalHash: "#benchmark"
    });

    expect(resolveConsoleTabFromHash("#memory")).toBe("safety");
    expect(resolveConsoleTabFromHash("#workflows")).toBe("automation");
    expect(resolveConsoleTabFromHash("#packs")).toBe("automation");
    expect(resolveConsoleTabFromHash("#live")).toBe("overview");
    expect(resolveConsoleTabFromHash("#leaderboard")).toBe("activity");
    expect(resolveConsoleTabFromHash("#/tab=packs")).toBe("automation");
    expect(resolveConsoleTabFromHash("#tab=memory")).toBe("safety");
    expect(resolveConsoleTabFromHash("#unknown-section")).toBeNull();
  });

  it("enforces P0/P1/P2 audit polish in UI components and zh-CN terminology", () => {
    const zhCopy = Object.values(UI_TEXT["zh-CN"]).join("\n");
    expect(zhCopy).not.toContain(".opendive-pack.json");
    expect(zhCopy).not.toContain("Live Provider");
    expect(zhCopy).not.toContain("Provider Key");
    expect(zhCopy).not.toContain("Barge-in");

    const normalizedWf = normalizeWorkflowsPayload(
      {
        workflows: [
          {
            id: "audit-wf",
            name: "Mixed Steps",
            steps: [
              { id: "s1", kind: "mcp_tool", serverId: "fs", toolName: "read_file" },
              { id: "s2", kind: "macro", macroId: "m-1" },
              { id: "s3", kind: "dsl_batch", commands: ["sleep 10", "done ok"] },
              { id: "s4", kind: "ask_screen", question: "Summarize screen" }
            ]
          }
        ]
      },
      "zh-CN"
    );
    expect(normalizedWf[0].steps.map((s) => s.kind)).toEqual(["mcp", "macro", "dsl", "ask"]);
    expect(normalizedWf[0].steps[0].prompt).toBe("fs:read_file");
    expect(normalizedWf[0].steps[1].prompt).toBe("m-1");
    expect(normalizedWf[0].steps[2].prompt).toBe("sleep 10 · done ok");
    expect(normalizedWf[0].steps[3].prompt).toBe("Summarize screen");

    const localizedProfile = normalizeRouterProfilePayload({
      routes: [{ sceneKey: "ask", scene: "Ask Screen", recommendedModel: "demo:opendive" }]
    });
    const benchHtml = renderToStaticMarkup(
      React.createElement(BenchmarkPanel, {
        lang: "zh-CN",
        initialData: {
          models: [],
          summary: { totalTasks: 0, completedTasks: 0, successRate: 0, totalTokens: 0, estimatedCostUsd: 0 }
        },
        initialRouterProfile: localizedProfile
      })
    );
    expect(benchHtml).toContain(UI_TEXT["zh-CN"].routerSceneAsk);

    const unconfiguredLiveHtml = renderToStaticMarkup(
      React.createElement(LiveCompanionCard, {
        lang: "zh-CN",
        initialPreviewMode: false,
        initialProviders: [
          {
            id: "qwen-omni-realtime",
            label: UI_TEXT["zh-CN"].liveChannelQwen,
            ready: false
          }
        ],
        initialStatus: {
          active: false,
          phase: "idle",
          provider: "qwen-omni-realtime",
          ready: false
        }
      })
    );
    expect(unconfiguredLiveHtml).toContain(UI_TEXT["zh-CN"].liveMissingKeyHint);
    expect(unconfiguredLiveHtml).toContain(UI_TEXT["zh-CN"].liveSaveKeyBtn);
  });

  it("supports Light (default), Dark, and System themes across SettingsModal, theme helpers, index.html, and styles.css", () => {
    expect(DEFAULT_OPENDIVE_SETTINGS.theme).toBe("light");
    expect(normalizeTheme(undefined, "light")).toBe("light");
    expect(normalizeTheme("unknown", "light")).toBe("light");
    expect(normalizeTheme("dark")).toBe("dark");
    expect(normalizeTheme("system")).toBe("system");

    expect(resolveTheme("light")).toBe("light");
    expect(resolveTheme("dark")).toBe("dark");
    expect(nextCycleTheme("light")).toBe("dark");
    expect(nextCycleTheme("dark")).toBe("system");
    expect(nextCycleTheme("system")).toBe("light");

    const zhCopy = getUiCopy("zh-CN");
    const enCopy = getUiCopy("en-US");
    const zhSettings = renderToStaticMarkup(
      React.createElement(SettingsModal, {
        open: true,
        settings: { ...DEFAULT_OPENDIVE_SETTINGS, language: "zh-CN", theme: "light" },
        providers: [],
        providerCatalog: null,
        onRefreshProviders: () => {},
        onUpdate: () => {},
        onClose: () => {}
      })
    );
    expect(zhSettings).toContain(zhCopy.themeLabel);
    expect(zhSettings).toContain(zhCopy.themeLight);
    expect(zhSettings).toContain(zhCopy.themeDark);
    expect(zhSettings).toContain(zhCopy.themeSystem);
    expect(zhSettings).toContain('role="radiogroup"');

    const enDarkSettings = renderToStaticMarkup(
      React.createElement(SettingsModal, {
        open: true,
        settings: { ...DEFAULT_OPENDIVE_SETTINGS, language: "en-US", theme: "dark" },
        providers: [],
        providerCatalog: null,
        onRefreshProviders: () => {},
        onUpdate: () => {},
        onClose: () => {}
      })
    );
    expect(enDarkSettings).toContain(enCopy.themeLabel);
    expect(enDarkSettings).toContain(enCopy.themeLight);
    expect(enDarkSettings).toContain(enCopy.themeDark);
    expect(enDarkSettings).toContain(enCopy.themeSystem);

    const indexHtml = fs.readFileSync(path.join(process.cwd(), "index.html"), "utf8");
    expect(indexHtml).toContain("opendive.theme.v1");
    expect(indexHtml).toContain("dataset.theme");

    const stylesCss = fs.readFileSync(path.join(process.cwd(), "src/ui/styles.css"), "utf8");
    expect(stylesCss).toContain(':root[data-theme="light"]');
    expect(stylesCss).toContain(':root[data-theme="dark"]');
    expect(stylesCss).toContain(".theme-segmented");
  });

  it("parses output.audio.delta reliably and suppresses Web echo when native macOS app handles playback", () => {
    expect(
      parseOutputAudioDeltaEvent({
        id: "e1",
        session: "s1",
        ts: 1,
        type: "output.audio.delta",
        data: { audio: "AQIDBA==", sampleRateHz: 24000, mimeType: "audio/pcm;rate=24000", live: true }
      })
    ).toEqual({
      audio: "AQIDBA==",
      sampleRateHz: 24000,
      live: true
    });

    // Active live session fallback & invalid rate clamping
    expect(
      parseOutputAudioDeltaEvent(
        {
          id: "e2",
          session: "s1",
          ts: 2,
          type: "output.audio.delta",
          data: { audio: "AQIDBA==", sampleRateHz: 999999 }
        },
        true
      )
    ).toEqual({
      audio: "AQIDBA==",
      sampleRateHz: 24000,
      live: true
    });

    // Non-live event when session is idle must not hijack Live playback
    expect(
      parseOutputAudioDeltaEvent(
        {
          id: "e3",
          session: "s1",
          ts: 3,
          type: "output.audio.delta",
          data: { audio: "AQIDBA==" }
        },
        false
      )
    ).toBeNull();

    // Native macOS client connected -> Web defaults muted to prevent double-echo unless overridden
    expect(shouldEnableWebLiveSpeaker({ platform: "macos", nativeAudioPlayback: true })).toBe(false);
    expect(
      shouldEnableWebLiveSpeaker({
        platform: "macos",
        nativeAudioPlayback: true,
        userOverride: true
      })
    ).toBe(true);
    // Headless macOS or non-macOS browser -> Web playback auto-enabled
    expect(shouldEnableWebLiveSpeaker({ platform: "macos", nativeAudioPlayback: false })).toBe(true);
    expect(shouldEnableWebLiveSpeaker({ platform: "sandbox", nativeAudioPlayback: false })).toBe(true);

    const nativeHandledHtml = renderToStaticMarkup(
      React.createElement(LiveCompanionCard, {
        lang: "zh-CN",
        platform: "macos",
        nativeAudioPlayback: true,
        initialProviders: getDefaultLiveProviders("zh-CN"),
        initialStatus: { active: true, phase: "active", provider: "qwen-omni-realtime", ready: true }
      })
    );
    expect(nativeHandledHtml).toContain("live-native-audio-pill");
    expect(nativeHandledHtml).toContain(UI_TEXT["zh-CN"].liveSpeakerNativeShortBadge);
    expect(nativeHandledHtml).toContain(UI_TEXT["zh-CN"].liveSpeakerNativeHandledTitle);

    const browserFallbackHtml = renderToStaticMarkup(
      React.createElement(LiveCompanionCard, {
        lang: "zh-CN",
        platform: "macos",
        nativeAudioPlayback: false,
        initialProviders: getDefaultLiveProviders("zh-CN"),
        initialStatus: { active: true, phase: "active", provider: "qwen-omni-realtime", ready: true }
      })
    );
    expect(browserFallbackHtml).toContain("speaker-on");
    expect(browserFallbackHtml).not.toContain("live-native-audio-pill");
  });
});

type HistoryPanelPropsTask = React.ComponentProps<typeof HistoryPanel>["initialTasks"] extends
  | Array<infer T>
  | undefined
  ? T
  : never;
