import type { OpenDiveLanguage } from "../core/types";
import type { ProviderSourceId, ProviderSourceStatus } from "../providers/discovery";

export interface UiCopy {
  connected: string;
  reconnecting: string;
  privacyShieldActive: string;
  shortcutsHint: string;
  resetDesktop: string;
  resetSession: string;
  resetTooltip: string;
  resetLocalNotice: string;
  inspector: string;
  sectionLanguage: string;
  sectionModels: string;
  sectionVoiceControl: string;
  advancedSettings: string;
  settingsBtnLabel: string;
  liveDesktopTitle: string;
  frontmostWindowLabel: string;
  axElementsUnit: string;
  noPreviewFrame: string;
  resetShort: string;
  // Settings modal
  settingsTitle: string;
  settingsSubtitle: string;
  languageLabel: string;
  languageHint: string;
  langZh: string;
  langEn: string;
  refreshModels: string;
  refreshingModels: string;
  searchModelsPlaceholder: string;
  fetchedAtPrefix: string;
  totalModelsUnit: string;
  modelsCountUnit: string;
  activeModelLabel: string;
  customSpecPlaceholder: string;
  applyCustomSpec: string;
  sourceFilterAll: string;
  noMatchingModels: string;
  apiKeyLabel: string;
  apiKeyHint: string;
  apiKeyPlaceholder: string;
  apiBaseLabel: string;
  apiBaseHint: string;
  apiBasePlaceholder: string;
  apiKeysToggleLabel: string;
  apiKeysHint: string;
  keyConfiguredBadge: string;
  keyNotConfiguredBadge: string;
  keyInputPlaceholder: string;
  saveKeysAndRefresh: string;
  keysSavedNotice: string;
  clearKeyBtn: string;
  customGatewayKeyLabel: string;
  showTextOnlyLabel: string;
  hideTextOnlyLabel: string;
  textOnlyBadge: string;
  textOnlyHiddenHint: string;
  maxTurnsLabel: string;
  executionModeLabel: string;
  executionModeHint: string;
  modelSpeedLabel: string;
  modelSpeedHint: string;
  cursorSpeedLabel: string;
  maxFpsLabel: string;
  overlayColorLabel: string;
  togglePrivacyShield: string;
  toggleAutoReview: string;
  toggleDrawCursor: string;
  toggleSpeakReplies: string;
  toggleContinuousVoice: string;
  toggleShowCommands: string;
  // GlassComposer
  listeningPlaceholder: string;
  continuousListeningPlaceholder: string;
  continuousVoiceBadge: string;
  composerPlaceholder: string;
  cycleModeTitle: string;
  clearAnnotationsTitle: string;
  voiceTitle: string;
  continuousVoiceTitle: string;
  stopButton: string;
  stopTitle: string;
  sendTitle: string;
  settingsBtnTitle: string;
  quickScenarios: Array<{ label: string; prompt: string }>;
  // CommandInspector
  tabDsl: string;
  tabWire: string;
  tabClocks: string;
  tabVfs: string;
  dslConsoleTitle: string;
  runDslBatch: string;
  liveCommandsTitle: string;
  noCommandsYet: string;
  wireStreamTitle: string;
  clocksTitle: string;
  avgLatency: string;
  p95Latency: string;
  actionsPerMin: string;
  videoFeed: string;
  framesSentLabel: string;
  framesSkippedLabel: string;
  vfsNotesTitle: string;
  taskHistoryTitle: string;
  // Source labels & statuses
  sourceNames: Record<ProviderSourceId, string>;
  statusNames: Record<ProviderSourceStatus, string>;
}

const ZH_COPY: UiCopy = {
  connected: "/realtime/od 已连接",
  reconnecting: "正在重连...",
  privacyShieldActive: "隐私护盾已激活",
  shortcutsHint: "⌃Space 呼出 · Esc 清标注 · Esc×2 急停",
  resetDesktop: "重置桌面",
  resetSession: "重置会话",
  resetTooltip: "终止当前任务、取消确认框、清除标注并重置会话状态",
  resetLocalNotice: "后端未连接 — 已重置前端本地状态",
  inspector: "调试",
  sectionLanguage: "语言",
  sectionModels: "模型配置",
  sectionVoiceControl: "语音与操控",
  advancedSettings: "高级设置（API 覆盖 / 视觉 / 隐私开关）",
  settingsBtnLabel: "设置",
  liveDesktopTitle: "macOS 实时桌面",
  frontmostWindowLabel: "前台窗口",
  axElementsUnit: "个可交互元素",
  noPreviewFrame: "等待桌面视频帧（若屏幕已锁定，解锁后自动恢复）",
  resetShort: "重置",
  settingsTitle: "OpenDive 设置",
  settingsSubtitle: "通过 /realtime/od 与 settings.sock 实时同步，自动持久化到 .opendive-state.json",
  languageLabel: "界面与回复语言",
  languageHint: "同步控制 Web 后台、原生浮窗、语音识别及模型状态回复语言。",
  langZh: "简体中文 (zh-CN)",
  langEn: "English (en-US)",
  refreshModels: "刷新模型列表",
  refreshingModels: "刷新中...",
  searchModelsPlaceholder: "搜索模型 ID、名称或订阅来源...",
  fetchedAtPrefix: "上次拉取",
  totalModelsUnit: "个可用模型",
  modelsCountUnit: "个模型",
  activeModelLabel: "当前激活模型",
  customSpecPlaceholder: "自定义模型 Spec，例如 magpie:codex/gpt-6.1-terra 或 deepseek:deepseek-chat",
  applyCustomSpec: "应用 Spec",
  sourceFilterAll: "全部来源",
  noMatchingModels: "未找到匹配的模型，请调整关键词或点击刷新。",
  apiKeyLabel: "API Key（可选覆盖）",
  apiKeyHint: "保存于本地 0600 权限状态文件，接口响应与日志绝不返回明文。",
  apiKeyPlaceholder: "sk-...（留空则保持已有 Key 或使用环境变量）",
  apiBaseLabel: "自定义兼容网关 Base URL（OpenRouter / Ark / Ollama / Azure）",
  apiBaseHint: "独立于 Magpie 共存；支持带 ?api-version=... 的地址。",
  apiBasePlaceholder: "https://openrouter.ai/api/v1 或 http://127.0.0.1:1234/v1",
  apiKeysToggleLabel: "多厂商 API Key 与自定义网关配置（免环境变量）",
  apiKeysHint: "留空不会覆盖已保存的 Key；密钥仅写入 0600 权限本地状态文件，绝不回传给前端或日志。",
  keyConfiguredBadge: "已配置",
  keyNotConfiguredBadge: "未配置",
  keyInputPlaceholder: "输入新 Key（留空保持不变）",
  saveKeysAndRefresh: "保存配置并刷新模型",
  keysSavedNotice: "配置已保存（0600 加密权限落盘），正在刷新模型目录...",
  clearKeyBtn: "清除",
  customGatewayKeyLabel: "自定义网关 API Key",
  showTextOnlyLabel: "显示纯文本模型",
  hideTextOnlyLabel: "隐藏纯文本模型",
  textOnlyBadge: "纯文本 · 无视觉",
  textOnlyHiddenHint: "个纯文本模型已默认隐藏（不支持桌面看屏）",
  maxTurnsLabel: "闭环视觉最大轮数",
  executionModeLabel: "执行模式",
  executionModeHint: "Guide（引导）模式严格禁止所有键鼠操作，仅绘制标注。",
  modelSpeedLabel: "模型速度档位",
  modelSpeedHint: "调整推理深度与图像细节（下轮生效）。",
  cursorSpeedLabel: "光标移动速度",
  maxFpsLabel: "最大视频帧率",
  overlayColorLabel: "标注与光标主题色",
  togglePrivacyShield: "密码管理器与无痕窗口隐私护盾",
  toggleAutoReview: "高危操作自动确认环（购买 / 发送 / 删除）",
  toggleDrawCursor: "将光标箭头合成到模型视频帧",
  toggleSpeakReplies: "语音朗读回复（Web Speech TTS）",
  toggleContinuousVoice: "持续语音输入模式（实时监听 + 停顿自动执行）",
  toggleShowCommands: "显示右侧实时命令检查器",
  listeningPlaceholder: "正在聆听... 请直接说出你的桌面操作需求",
  continuousListeningPlaceholder: "持续语音监听中... 说完自动分句执行（说「停止」可急停）",
  continuousVoiceBadge: "持续语音",
  composerPlaceholder: "告诉 OpenDive 你想做什么...（或快捷指令: 向下滚动 / label Hi）",
  cycleModeTitle: "切换执行模式：Drive → Guide → Background → Dry-Run",
  clearAnnotationsTitle: "清除屏幕墨迹与玻璃标注 (Esc)",
  voiceTitle: "点击开始 / 停止语音输入",
  continuousVoiceTitle: "持续语音监听中 · 点击停止",
  stopButton: "停止",
  stopTitle: "紧急停止 (Esc × 2)",
  sendTitle: "发送指令",
  settingsBtnTitle: "OpenDive 设置",
  quickScenarios: [
    { label: "清理重复账单", prompt: "Remove the duplicate charges" },
    { label: "查看相机评测", prompt: "Can you pull up the reviews for the camera?" },
    { label: "墨迹操作指引", prompt: "Draw an interactive guide showing what I can do here" },
    { label: "触发安全确认环", prompt: "Buy the camera now" },
    { label: "测试隐私护盾", prompt: "Open Bitwarden password vault" },
    { label: "记笔记示例", prompt: "记笔记: OpenDive 验证完成" }
  ],
  tabDsl: "指令",
  tabWire: "协议",
  tabClocks: "六时钟",
  tabVfs: "记忆",
  dslConsoleTitle: "OPENDIVE DSL 直连控制台",
  runDslBatch: "批量执行 DSL",
  liveCommandsTitle: "实时执行指令记录",
  noCommandsYet: "暂无执行记录。可点击快捷场景或在底部指令条输入命令。",
  wireStreamTitle: "/realtime/od 协议事件流",
  clocksTitle: "六时钟延迟分析器",
  avgLatency: "平均延迟",
  p95Latency: "P95 延迟",
  actionsPerMin: "操作 / 分钟",
  videoFeed: "视频帧率",
  framesSentLabel: "已发送帧",
  framesSkippedLabel: "变化门控跳过（节省带宽）",
  vfsNotesTitle: "VFS 任务笔记",
  taskHistoryTitle: "任务历史",
  sourceNames: {
    chatgpt: "ChatGPT 订阅",
    claude: "Claude 订阅",
    agy: "AGY 订阅",
    deepseek: "DeepSeek 订阅",
    magpie: "Magpie 可用模型",
    custom: "自定义网关"
  },
  statusNames: {
    connected: "已连接",
    disabled: "已关闭",
    unconfigured: "未配置",
    unavailable: "不可用"
  }
};

const EN_COPY: UiCopy = {
  connected: "/realtime/od Connected",
  reconnecting: "Reconnecting...",
  privacyShieldActive: "Privacy Shield Active",
  shortcutsHint: "⌃Space Toggle · Esc Clear · Esc×2 Stop",
  resetDesktop: "Reset Desktop",
  resetSession: "Reset Session",
  resetTooltip: "Stop active task, cancel pending confirms, clear annotations & reset session",
  resetLocalNotice: "Backend disconnected — local state reset",
  inspector: "Inspector",
  sectionLanguage: "Language",
  sectionModels: "Model Configuration",
  sectionVoiceControl: "Voice & Control",
  advancedSettings: "Advanced (API Override / Visual / Safety Toggles)",
  settingsBtnLabel: "Settings",
  liveDesktopTitle: "macOS Live Desktop",
  frontmostWindowLabel: "Frontmost",
  axElementsUnit: "AX elements",
  noPreviewFrame: "Waiting for desktop frame (unlock screen if locked)",
  resetShort: "Reset",
  settingsTitle: "OpenDive Settings",
  settingsSubtitle: "Synced via /realtime/od & settings.sock, persisted in .opendive-state.json",
  languageLabel: "Language / 界面语言",
  languageHint: "Controls Web Studio, native overlay UI, speech recognition, and model replies.",
  langZh: "简体中文 (zh-CN)",
  langEn: "English (en-US)",
  refreshModels: "Refresh Models",
  refreshingModels: "Refreshing...",
  searchModelsPlaceholder: "Search model ID, name, or source...",
  fetchedAtPrefix: "Updated",
  totalModelsUnit: "models available",
  modelsCountUnit: "models",
  activeModelLabel: "Active Model",
  customSpecPlaceholder: "Custom model spec, e.g. magpie:codex/gpt-6.1-terra or deepseek:deepseek-chat",
  applyCustomSpec: "Apply Spec",
  sourceFilterAll: "All Sources",
  noMatchingModels: "No matching models found. Try adjusting search or refreshing.",
  apiKeyLabel: "API Key (Optional)",
  apiKeyHint: "Stored locally with 0600 permissions; never returned in API responses or logs.",
  apiKeyPlaceholder: "sk-... (leave empty to keep existing or use env)",
  apiBaseLabel: "Custom Gateway Base URL (OpenRouter / Ark / Ollama / Azure)",
  apiBaseHint: "Coexists with Magpie; supports query strings like ?api-version=...",
  apiBasePlaceholder: "https://openrouter.ai/api/v1 or http://127.0.0.1:1234/v1",
  apiKeysToggleLabel: "Provider API Keys & Custom Gateway (No .zshrc Needed)",
  apiKeysHint: "Blank inputs will not overwrite saved keys. Keys are stored in a 0600 file and never exposed back over HTTP/WS.",
  keyConfiguredBadge: "Configured",
  keyNotConfiguredBadge: "Not Set",
  keyInputPlaceholder: "Enter new key (leave blank to keep)",
  saveKeysAndRefresh: "Save Keys & Refresh Models",
  keysSavedNotice: "Saved (0600 permissions); refreshing model catalog...",
  clearKeyBtn: "Clear",
  customGatewayKeyLabel: "Custom Gateway API Key",
  showTextOnlyLabel: "Show text-only",
  hideTextOnlyLabel: "Hide text-only",
  textOnlyBadge: "Text-only · No Vision",
  textOnlyHiddenHint: "text-only models hidden by default (cannot see screen)",
  maxTurnsLabel: "Closed-Loop Visual Max Turns",
  executionModeLabel: "Execution Mode",
  executionModeHint: "Guide mode strictly blocks every mouse/keyboard command.",
  modelSpeedLabel: "Model Speed",
  modelSpeedHint: "Adjusts reasoning effort and visual detail.",
  cursorSpeedLabel: "Cursor Speed",
  maxFpsLabel: "Maximum Video Frame Rate",
  overlayColorLabel: "Overlay & Cursor Color",
  togglePrivacyShield: "Password Manager & Incognito Privacy Shield",
  toggleAutoReview: "Auto-Review Confirmation Ring (Buy / Send / Delete)",
  toggleDrawCursor: "Composite Cursor Arrow into Model Video Stream",
  toggleSpeakReplies: "Speak Replies Aloud (Web Speech TTS)",
  toggleContinuousVoice: "Continuous Voice Mode (Real-time Listen & Auto-Act)",
  toggleShowCommands: "Show Streaming Command Inspector",
  listeningPlaceholder: "Listening... speak naturally to control desktop",
  continuousListeningPlaceholder: "Continuous voice active... pause to run (say 'stop' to abort)",
  continuousVoiceBadge: "LIVE VOICE",
  composerPlaceholder: "Tell OpenDive what to do... (or instant: scroll down / label Hi)",
  cycleModeTitle: "Cycle execution mode: Drive -> Guide -> Background -> Dry-Run",
  clearAnnotationsTitle: "Clear Inkwash drawings & glass labels (Esc)",
  voiceTitle: "Push to talk / live voice",
  continuousVoiceTitle: "Continuous voice active · click to stop",
  stopButton: "Stop",
  stopTitle: "Emergency Stop (Esc × 2)",
  sendTitle: "Send instruction",
  settingsBtnTitle: "OpenDive Settings",
  quickScenarios: [
    { label: "Remove duplicate charges", prompt: "Remove the duplicate charges" },
    { label: "Pull up camera reviews", prompt: "Can you pull up the reviews for the camera?" },
    { label: "Inkwash guide", prompt: "Draw an interactive guide showing what I can do here" },
    { label: "Trigger Safety Confirm", prompt: "Buy the camera now" },
    { label: "Test Privacy Shield", prompt: "Open Bitwarden password vault" },
    { label: "Write VFS note", prompt: "Write note: OpenDive verification complete" }
  ],
  tabDsl: "DSL",
  tabWire: "Wire",
  tabClocks: "6-Clock",
  tabVfs: "VFS",
  dslConsoleTitle: "DIRECT OPENDIVE DSL CONSOLE",
  runDslBatch: "Stream DSL Batch",
  liveCommandsTitle: "LIVE EXECUTED COMMANDS",
  noCommandsYet: "No commands executed yet. Click a scenario chip or use the floating composer.",
  wireStreamTitle: "/realtime/od PROTOCOL STREAM",
  clocksTitle: "SIX-CLOCK TELEMETRY PROFILER",
  avgLatency: "Avg Latency",
  p95Latency: "P95 Latency",
  actionsPerMin: "Actions / Min",
  videoFeed: "Video Feed",
  framesSentLabel: "Change-Gated Frames Sent",
  framesSkippedLabel: "skipped (saved bandwidth)",
  vfsNotesTitle: "VFS TASK NOTES",
  taskHistoryTitle: "TASK HISTORY",
  sourceNames: {
    chatgpt: "ChatGPT Subscription",
    claude: "Claude Subscription",
    agy: "AGY Subscription",
    deepseek: "DeepSeek Subscription",
    magpie: "Magpie Models",
    custom: "Custom Gateway"
  },
  statusNames: {
    connected: "Connected",
    disabled: "Switched Off",
    unconfigured: "Unconfigured",
    unavailable: "Unavailable"
  }
};

export function getUiCopy(language?: OpenDiveLanguage): UiCopy {
  return language === "en-US" ? EN_COPY : ZH_COPY;
}

// Bilingual i18n Dictionary for OpenDive Web Control Console (zh-CN / en-US)

export type UILanguage = "zh-CN" | "en-US";

const STORAGE_KEY = "opendive.lang";
const LEGACY_STORAGE_KEY = "skydive.lang";

export function getInitialLanguage(): UILanguage {
  if (typeof window !== "undefined") {
    const params = new URLSearchParams(window.location.search);
    const urlLang = params.get("lang");
    if (urlLang === "zh-CN" || urlLang === "en-US") {
      try {
        window.localStorage.setItem(STORAGE_KEY, urlLang);
      } catch {
        // Ignore storage errors
      }
      return urlLang;
    }

    try {
      const saved = window.localStorage.getItem(STORAGE_KEY) ?? window.localStorage.getItem(LEGACY_STORAGE_KEY);
      if (saved === "zh-CN" || saved === "en-US") {
        return saved;
      }
    } catch {
      // Ignore storage errors
    }

    if (typeof navigator !== "undefined" && navigator.language.toLowerCase().startsWith("zh")) {
      return "zh-CN";
    }
  }
  return "zh-CN";
}

export function saveLanguage(lang: UILanguage): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(STORAGE_KEY, lang);
  } catch {
    // Ignore storage errors
  }
}

export const UI_TEXT = {
  "zh-CN": {
    brandMac: "OpenDive macOS 控制台",
    brandSandbox: "OpenDive",
    connected: "实时通道已连接",
    reconnecting: "正在重连…",
    privacyShield: "隐私保护盾激活",
    shortcutsHint: "⌃Space 呼出 · Esc 清标注 · Esc×2 急停",
    resetDesktop: "重置桌面",
    inspector: "调试面板",
    settings: "设置",
    switchLangLabel: "EN",
    switchLangTitle: "Switch to English",

    criticalBannerTitle: "缺少关键系统权限，桌面看屏与操控受限",
    criticalBannerDesc: "请开启「屏幕录制」与「辅助功能」权限，授权后 OpenDive 即可正常工作。",
    grantAccess: "前往授权",
    recheck: "重新检测",

    permsTitle: "隐私权限体检",
    permsSubtitle: "4 项 macOS 核心系统权限实时聚合状态",
    permsAllReady: "4 项 macOS 隐私权限已全部就绪",
    permsDetails: "查看详情",
    permsCollapse: "收起",
    permsNonMacTitle: "非 macOS 运行环境",
    permsNonMacDesc: "当前平台无需 macOS 系统隐私授权，权限向导已自动降级。",
    permsSourceNative: "来源：OpenDive.app 原生上报",
    permsSourcePending: "等待 OpenDive.app 原生应用上报（如仅启动浏览器，状态可能显示待检测）",
    permsSourceProbe: "来源：本地服务探测",
    permsSourceNonMac: "非 macOS 宿主",
    permBadgeRequired: "关键",
    permBadgeVoice: "语音",
    permStatusGranted: "已授权",
    permStatusDenied: "未授权",
    permStatusNotDetermined: "未决定",
    permStatusUnknown: "待检测",
    permOpenSettings: "前往授权",
    permViewSettings: "系统设置",
    permOpening: "正在打开…",

    consoleBadge: "macOS 原生协同模式",
    consoleTitle: "控制中心",
    consoleDesc: "已移除冗余桌面预览画中画，请通过下方指令条或 ⌃Space 原生浮窗直接操控当前 Mac。",

    modelCardTitle: "当前模型与运行状态",
    activeModel: "激活模型",
    modelSpeed: "推理档位",
    executionMode: "执行模式",
    languageLabel: "界面语言",
    continuousVoice: "语音播报回复",
    continuousVoiceOn: "已开启",
    continuousVoiceOff: "已关闭",
    privacyShieldLabel: "隐私保护盾",
    autoReviewLabel: "高危操作确认",
    enabled: "开启",
    disabled: "关闭",
    avgLatency: "平均延迟",
    actionsPerMin: "指令 / 分",
    openSettingsBtn: "打开模型与参数设置",
    openInspectorBtn: "切换实时调试抽屉",

    tasksCardTitle: "最近任务与执行记录",
    tasksCountSuffix: "条任务",
    tasksEmpty: "暂无任务记录。在下方液态玻璃输入框输入指令，或按 ⌃Space 呼出原生悬浮条开始。",
    cmdsUnit: "条指令",
    durationLabel: "耗时",
    latestReplyLabel: "最新回复",
    taskStateActive: "执行中",
    taskStateCompleted: "已完成",
    taskStateAborted: "已中断",
    taskStatePaused: "已暂停",
    taskStateDismissed: "已忽略",

    confirmBannerTitle: "高风险操作安全确认",
    confirmApprove: "允许一次",
    confirmCancel: "取消",

    modeDrive: "操控",
    modeGuide: "仅引导",
    modeBackground: "后台",
    modeDryRun: "演练"
  },
  "en-US": {
    brandMac: "OpenDive macOS Console",
    brandSandbox: "OpenDive",
    connected: "/realtime/od Connected",
    reconnecting: "Reconnecting...",
    privacyShield: "Privacy Shield Active",
    shortcutsHint: "⌃Space Toggle · Esc Clear · Esc×2 Stop",
    resetDesktop: "Reset Desktop",
    inspector: "Inspector",
    settings: "Settings",
    switchLangLabel: "中文",
    switchLangTitle: "切换为简体中文",

    criticalBannerTitle: "Critical macOS permissions are missing",
    criticalBannerDesc: "Grant Screen Recording and Accessibility so OpenDive can observe and control your Mac.",
    grantAccess: "Grant Access",
    recheck: "Re-check",

    permsTitle: "Privacy Permissions Checkup",
    permsSubtitle: "Real-time status across 4 core macOS privacy permissions",
    permsAllReady: "All 4 macOS privacy permissions are ready",
    permsDetails: "Details",
    permsCollapse: "Collapse",
    permsNonMacTitle: "Non-macOS Host",
    permsNonMacDesc: "Privacy permission checks are gracefully bypassed on non-macOS hosts.",
    permsSourceNative: "Source: OpenDive.app",
    permsSourcePending: "Waiting for OpenDive.app native status report",
    permsSourceProbe: "Source: Local server probe",
    permsSourceNonMac: "Non-macOS host",
    permBadgeRequired: "Required",
    permBadgeVoice: "Voice",
    permStatusGranted: "Granted",
    permStatusDenied: "Denied",
    permStatusNotDetermined: "Not Determined",
    permStatusUnknown: "Pending",
    permOpenSettings: "Open Settings",
    permViewSettings: "Settings",
    permOpening: "Opening...",

    consoleBadge: "macOS Native Mode",
    consoleTitle: "Control Center",
    consoleDesc: "Nested desktop preview is disabled on macOS. Use the glass bar below or ⌃Space overlay to control your Mac directly.",

    modelCardTitle: "Active Model & Status",
    activeModel: "Active Model",
    modelSpeed: "Model Speed",
    executionMode: "Execution Mode",
    languageLabel: "Language",
    continuousVoice: "Speak Replies",
    continuousVoiceOn: "On",
    continuousVoiceOff: "Off",
    privacyShieldLabel: "Privacy Shield",
    autoReviewLabel: "Auto-Review Gate",
    enabled: "On",
    disabled: "Off",
    avgLatency: "Avg Latency",
    actionsPerMin: "Cmds / Min",
    openSettingsBtn: "Open Settings",
    openInspectorBtn: "Toggle Inspector",

    tasksCardTitle: "Recent Tasks & Execution History",
    tasksCountSuffix: "tasks",
    tasksEmpty: "No tasks recorded yet. Send an instruction below or press ⌃Space in the native overlay.",
    cmdsUnit: "cmds",
    durationLabel: "Duration",
    latestReplyLabel: "Latest reply",
    taskStateActive: "Active",
    taskStateCompleted: "Completed",
    taskStateAborted: "Aborted",
    taskStatePaused: "Paused",
    taskStateDismissed: "Dismissed",

    confirmBannerTitle: "Safety Confirmation Required",
    confirmApprove: "Allow Once",
    confirmCancel: "Cancel",

    modeDrive: "Drive",
    modeGuide: "Guide",
    modeBackground: "Background",
    modeDryRun: "Dry-Run"
  }
} as const;
