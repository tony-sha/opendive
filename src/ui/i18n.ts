import type { CursorSpeed, ExecutionMode, ModelSpeed, OpenDiveLanguage } from "../core/types";
import type { ProviderSourceId, ProviderSourceStatus } from "../providers/discovery";

export interface UiCopy {
  connected: string;
  connectingLabel: string;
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
  executionModeLabels: Record<ExecutionMode, string>;
  executionModeHints: Record<ExecutionMode, string>;
  modelSpeedLabel: string;
  modelSpeedHint: string;
  modelSpeedLabels: Record<ModelSpeed, string>;
  cursorSpeedLabel: string;
  cursorSpeedLabels: Record<CursorSpeed, string>;
  keyNeededBadge: string;
  configuredFallbackBadge: string;
  closeSettingsLabel: string;
  modelSelectorAriaLabel: string;
  maxFpsLabel: string;
  overlayColorLabel: string;
  togglePrivacyShield: string;
  toggleAutoReview: string;
  approvalPolicyLabel: string;
  approvalPolicyAlwaysAskTitle: string;
  approvalPolicyAlwaysAskDesc: string;
  approvalPolicySmartRiskTitle: string;
  approvalPolicySmartRiskDesc: string;
  approvalPolicyFullAccessTitle: string;
  approvalPolicyFullAccessDesc: string;
  toggleDrawCursor: string;
  toggleSpeakReplies: string;
  toggleContinuousVoice: string;
  toggleAutoRefineVoice: string;
  toggleVoiceAutoSend: string;
  toggleIncludeSecondaryDisplays: string;
  toggleShowCommands: string;
  // GlassComposer
  listeningPlaceholder: string;
  continuousListeningPlaceholder: string;
  continuousVoiceBadge: string;
  voiceRefiningLabel: string;
  composerPlaceholder: string;
  cycleModeTitle: string;
  clearAnnotationsTitle: string;
  voiceTitle: string;
  continuousVoiceTitle: string;
  voiceUnsupportedNotice: string;
  clipboardAttachHint: string;
  clipboardAttachedLabel: string;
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
  connected: "本地服务已连接",
  connectingLabel: "正在连接本地服务...",
  reconnecting: "正在重连...",
  privacyShieldActive: "隐私护盾已激活",
  shortcutsHint: "⌃Space 呼出 · Esc 清标注 · Esc×2 急停",
  resetDesktop: "重置桌面",
  resetSession: "重置会话",
  resetTooltip: "终止当前任务、取消确认框、清除标注并重置会话状态",
  resetLocalNotice: "本地服务未连接 — 已重置界面状态",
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
  settingsSubtitle: "配置实时同步，自动保存在本机",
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
  customSpecPlaceholder: "自定义模型标识，例如 openai:gpt-4o 或 deepseek:deepseek-chat",
  applyCustomSpec: "应用模型",
  sourceFilterAll: "全部来源",
  noMatchingModels: "未找到匹配的模型，请调整关键词或点击刷新。",
  apiKeyLabel: "API Key（可选覆盖）",
  apiKeyHint: "仅当前用户可读（0600 权限）保存于本机，绝不回传明文。",
  apiKeyPlaceholder: "sk-...（留空则保持已有密钥或使用环境变量）",
  apiBaseLabel: "自定义兼容网关地址（OpenRouter / Ark / Ollama / Azure）",
  apiBaseHint: "可与其他模型来源共存；支持包含查询参数的地址。",
  apiBasePlaceholder: "https://openrouter.ai/api/v1 或 http://127.0.0.1:1234/v1",
  apiKeysToggleLabel: "多厂商 API Key 与自定义网关配置",
  apiKeysHint: "留空不会覆盖已保存的密钥；密钥仅当前用户可读（0600 权限）保存于本机，绝不外泄。",
  keyConfiguredBadge: "已配置",
  keyNotConfiguredBadge: "未配置",
  keyInputPlaceholder: "输入新密钥（留空保持不变）",
  saveKeysAndRefresh: "保存配置并刷新模型",
  keysSavedNotice: "配置已保存（仅当前用户可读 · 0600 权限），正在刷新模型目录...",
  clearKeyBtn: "清除",
  customGatewayKeyLabel: "自定义网关 API Key",
  showTextOnlyLabel: "显示纯文本模型",
  hideTextOnlyLabel: "隐藏纯文本模型",
  textOnlyBadge: "纯文本 · 无视觉",
  textOnlyHiddenHint: "个纯文本模型已默认隐藏（不支持桌面看屏）",
  maxTurnsLabel: "闭环视觉最大轮数",
  executionModeLabel: "执行模式",
  executionModeHint: "严格禁止所有键鼠操作，仅在屏幕上绘制圈选与文字标注进行引导。",
  executionModeLabels: {
    drive: "接管操控",
    guide: "屏幕引导",
    background: "后台协同",
    "dry-run": "仅演练"
  },
  executionModeHints: {
    drive: "直接执行点击、输入与快捷键操控，风险动作遵循批准策略确认。",
    guide: "严格禁止所有键鼠操作，仅在屏幕上绘制圈选与文字标注进行引导。",
    background: "优先使用无焦点语义通道与浏览器快路径，尽量减少打断当前操作。",
    "dry-run": "仅规划并预览将要执行的步骤，不会真实触发任何点击或键盘输入。"
  },
  modelSpeedLabel: "模型速度档位",
  modelSpeedHint: "调整推理深度与图像细节（下轮生效）。",
  modelSpeedLabels: {
    Default: "默认",
    Fast: "快速",
    Fastest: "极速"
  },
  cursorSpeedLabel: "光标移动速度",
  cursorSpeedLabels: {
    Slow: "慢速",
    Default: "标准",
    Fast: "快速",
    Instant: "瞬移"
  },
  keyNeededBadge: "(需配置 Key)",
  configuredFallbackBadge: "已配置兜底",
  closeSettingsLabel: "关闭设置",
  modelSelectorAriaLabel: "按来源分组的模型选择器",
  maxFpsLabel: "最大视频帧率",
  overlayColorLabel: "标注与光标主题色",
  togglePrivacyShield: "密码管理器与无痕窗口隐私护盾",
  toggleAutoReview: "高危操作自动确认环（购买 / 发送 / 删除）",
  approvalPolicyLabel: "批准策略（控制桌面操控的安全确认级别）",
  approvalPolicyAlwaysAskTitle: "请求批准",
  approvalPolicyAlwaysAskDesc: "编辑外部文件、点击提交和使用互联网时始终询问",
  approvalPolicySmartRiskTitle: "帮我批准",
  approvalPolicySmartRiskDesc: "仅对检测到的风险操作请求批准（默认）",
  approvalPolicyFullAccessTitle: "完全访问权限",
  approvalPolicyFullAccessDesc: "可不受限制地执行桌面操控，跳过确认环",
  toggleDrawCursor: "将光标箭头合成到模型视频帧",
  toggleSpeakReplies: "语音朗读回复",
  toggleContinuousVoice: "持续语音输入模式（实时监听 + 停顿自动执行）",
  toggleAutoRefineVoice: "语音停顿自动语义整理（口语改口整理 / 不改手写）",
  toggleVoiceAutoSend: "手动开麦停顿后自动发送（绝不自动开麦）",
  toggleIncludeSecondaryDisplays: "多屏拼接截图感知（附加副屏缩略条）",
  toggleShowCommands: "显示右侧实时命令检查器",
  listeningPlaceholder: "正在聆听... 请直接说出你的桌面操作需求",
  continuousListeningPlaceholder: "持续语音监听中... 说完自动分句执行（说「停止」可急停）",
  continuousVoiceBadge: "持续语音",
  voiceRefiningLabel: "正在整理语音语义…",
  composerPlaceholder: "告诉 OpenDive 你想做什么...（如：向下滚动、打开浏览器）",
  cycleModeTitle: "切换执行模式：接管操控 → 屏幕引导 → 后台协同 → 仅演练",
  clearAnnotationsTitle: "清除屏幕墨迹与玻璃标注 (Esc)",
  voiceTitle: "点击开始 / 停止语音输入",
  continuousVoiceTitle: "持续语音监听中 · 点击停止",
  voiceUnsupportedNotice: "当前浏览器不支持语音识别",
  clipboardAttachHint: "点击开关是否将脱敏剪贴板内容附带给本次指令",
  clipboardAttachedLabel: "已附带",
  stopButton: "停止",
  stopTitle: "紧急停止 (Esc × 2)",
  sendTitle: "发送指令",
  settingsBtnTitle: "OpenDive 设置",
  quickScenarios: [
    { label: "清理重复账单", prompt: "清理重复账单" },
    { label: "查看相机评测", prompt: "帮我查看这台相机的评测" },
    { label: "墨迹操作指引", prompt: "在屏幕上画出这里可以做什么的交互指引" },
    { label: "触发安全确认环", prompt: "现在就购买这台相机" },
    { label: "测试隐私护盾", prompt: "打开 Bitwarden 密码库" },
    { label: "记笔记示例", prompt: "记笔记: OpenDive 验证完成" }
  ],
  tabDsl: "指令",
  tabWire: "事件",
  tabClocks: "耗时",
  tabVfs: "记忆",
  dslConsoleTitle: "快捷指令控制台",
  runDslBatch: "批量执行指令",
  liveCommandsTitle: "实时执行指令记录",
  noCommandsYet: "暂无执行记录。可点击快捷场景或在底部指令条输入命令。",
  wireStreamTitle: "实时事件流",
  clocksTitle: "执行耗时分析",
  avgLatency: "平均延迟",
  p95Latency: "P95 延迟",
  actionsPerMin: "操作 / 分钟",
  videoFeed: "视频帧率",
  framesSentLabel: "已发送帧",
  framesSkippedLabel: "变化门控跳过（节省带宽）",
  vfsNotesTitle: "任务笔记",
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
  connected: "Local service connected",
  connectingLabel: "Connecting to local service...",
  reconnecting: "Reconnecting...",
  privacyShieldActive: "Privacy Shield Active",
  shortcutsHint: "⌃Space Toggle · Esc Clear · Esc×2 Stop",
  resetDesktop: "Reset Desktop",
  resetSession: "Reset Session",
  resetTooltip: "Stop active task, cancel pending confirms, clear annotations & reset session",
  resetLocalNotice: "Local service disconnected — UI state reset",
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
  settingsSubtitle: "Settings sync in real time and save automatically on this device",
  languageLabel: "Language / 界面语言",
  languageHint: "Controls Web Console, native overlay UI, speech recognition, and model replies.",
  langZh: "简体中文 (zh-CN)",
  langEn: "English (en-US)",
  refreshModels: "Refresh Models",
  refreshingModels: "Refreshing...",
  searchModelsPlaceholder: "Search model ID, name, or source...",
  fetchedAtPrefix: "Updated",
  totalModelsUnit: "models available",
  modelsCountUnit: "models",
  activeModelLabel: "Active Model",
  customSpecPlaceholder: "Custom model spec, e.g. openai:gpt-4o or deepseek:deepseek-chat",
  applyCustomSpec: "Apply Model",
  sourceFilterAll: "All Sources",
  noMatchingModels: "No matching models found. Try adjusting search or refreshing.",
  apiKeyLabel: "API Key (Optional)",
  apiKeyHint: "Saved on this device with owner-only (0600) permissions; never returned in plain text.",
  apiKeyPlaceholder: "sk-... (leave empty to keep existing or use env)",
  apiBaseLabel: "Custom Gateway Base URL (OpenRouter / Ark / Ollama / Azure)",
  apiBaseHint: "Coexists with other providers; supports query strings like ?api-version=...",
  apiBasePlaceholder: "https://openrouter.ai/api/v1 or http://127.0.0.1:1234/v1",
  apiKeysToggleLabel: "Provider API Keys & Custom Gateway",
  apiKeysHint: "Blank inputs will not overwrite saved keys. Keys are saved locally with owner-only (0600) permissions and never exposed.",
  keyConfiguredBadge: "Configured",
  keyNotConfiguredBadge: "Not Set",
  keyInputPlaceholder: "Enter new key (leave blank to keep)",
  saveKeysAndRefresh: "Save Keys & Refresh Models",
  keysSavedNotice: "Saved locally (owner-only 0600 permissions); refreshing model catalog...",
  clearKeyBtn: "Clear",
  customGatewayKeyLabel: "Custom Gateway API Key",
  showTextOnlyLabel: "Show text-only",
  hideTextOnlyLabel: "Hide text-only",
  textOnlyBadge: "Text-only · No Vision",
  textOnlyHiddenHint: "text-only models hidden by default (cannot see screen)",
  maxTurnsLabel: "Closed-Loop Visual Max Turns",
  executionModeLabel: "Execution Mode",
  executionModeHint: "Strictly blocks all mouse/keyboard input and only draws on-screen visual annotations.",
  executionModeLabels: {
    drive: "Drive",
    guide: "Guide",
    background: "Background",
    "dry-run": "Dry-Run"
  },
  executionModeHints: {
    drive: "Directly executes clicks, typing, and shortcuts with your approval policy.",
    guide: "Strictly blocks all mouse/keyboard input and only draws on-screen visual annotations.",
    background: "Prefers focus-free semantic actions and browser fast-paths to minimize interruption.",
    "dry-run": "Plans and previews actions without sending any real mouse or keyboard events."
  },
  modelSpeedLabel: "Model Speed",
  modelSpeedHint: "Adjusts reasoning effort and visual detail.",
  modelSpeedLabels: {
    Default: "Default",
    Fast: "Fast",
    Fastest: "Fastest"
  },
  cursorSpeedLabel: "Cursor Speed",
  cursorSpeedLabels: {
    Slow: "Slow",
    Default: "Default",
    Fast: "Fast",
    Instant: "Instant"
  },
  keyNeededBadge: "(key needed)",
  configuredFallbackBadge: "Configured Fallback",
  closeSettingsLabel: "Close settings",
  modelSelectorAriaLabel: "Grouped model selector",
  maxFpsLabel: "Maximum Video Frame Rate",
  overlayColorLabel: "Overlay & Cursor Color",
  togglePrivacyShield: "Password Manager & Incognito Privacy Shield",
  toggleAutoReview: "Auto-Review Confirmation Ring (Buy / Send / Delete)",
  approvalPolicyLabel: "Approval Policy",
  approvalPolicyAlwaysAskTitle: "Ask for approval",
  approvalPolicyAlwaysAskDesc: "Always ask before acting on external files, web, or submissions",
  approvalPolicySmartRiskTitle: "Auto-approve safe actions",
  approvalPolicySmartRiskDesc: "Only ask for approval on detected risky actions (Default)",
  approvalPolicyFullAccessTitle: "Full access",
  approvalPolicyFullAccessDesc: "Run desktop actions without confirmation prompts",
  toggleDrawCursor: "Composite Cursor Arrow into Model Video Stream",
  toggleSpeakReplies: "Speak Replies Aloud",
  toggleContinuousVoice: "Continuous Voice Mode (Real-time Listen & Auto-Act)",
  toggleAutoRefineVoice: "Auto-Refine Voice on Pause (Self-Correction & Typos)",
  toggleVoiceAutoSend: "Auto-Send Voice on Pause (Manual Mic Only)",
  toggleIncludeSecondaryDisplays: "Multi-Display Collage Capture (Secondary Strip)",
  toggleShowCommands: "Show Live Command Inspector",
  listeningPlaceholder: "Listening... speak naturally to control desktop",
  continuousListeningPlaceholder: "Continuous voice active... pause to run (say 'stop' to abort)",
  continuousVoiceBadge: "LIVE VOICE",
  voiceRefiningLabel: "Refining voice transcript…",
  composerPlaceholder: "Tell OpenDive what to do... (e.g. scroll down, open browser)",
  cycleModeTitle: "Cycle execution mode: Drive -> Guide -> Background -> Dry-Run",
  clearAnnotationsTitle: "Clear Inkwash drawings & glass labels (Esc)",
  voiceTitle: "Push to talk / live voice",
  continuousVoiceTitle: "Continuous voice active · click to stop",
  voiceUnsupportedNotice: "Speech recognition is not supported in this browser",
  clipboardAttachHint: "Click to toggle attaching sanitized clipboard context to this instruction",
  clipboardAttachedLabel: "Attached",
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
    { label: "Write note", prompt: "Write note: OpenDive verification complete" }
  ],
  tabDsl: "Commands",
  tabWire: "Events",
  tabClocks: "Latency",
  tabVfs: "Notes",
  dslConsoleTitle: "DIRECT COMMAND CONSOLE",
  runDslBatch: "Run Command Batch",
  liveCommandsTitle: "LIVE EXECUTED COMMANDS",
  noCommandsYet: "No commands executed yet. Click a scenario chip or use the floating composer.",
  wireStreamTitle: "LIVE EVENT STREAM",
  clocksTitle: "EXECUTION LATENCY PROFILER",
  avgLatency: "Avg Latency",
  p95Latency: "P95 Latency",
  actionsPerMin: "Actions / Min",
  videoFeed: "Video Feed",
  framesSentLabel: "Change-Gated Frames Sent",
  framesSkippedLabel: "skipped (saved bandwidth)",
  vfsNotesTitle: "TASK NOTES",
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
    connected: "本地服务已连接",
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
    modeDryRun: "演练",

    historyTitle: "任务历史与加速明细",
    historySearchPlaceholder: "搜索历史指令或模型...",
    historyEmpty: "暂无任务历史记录。",
    historyRefresh: "刷新",
    historyClearAll: "清空",
    historyClearAllConfirm: "确认清空全部任务历史记录？此操作不可恢复。",
    historyConfirmAllBtn: "确认清空全部",
    historyReplay: "重放",
    historySaveMacro: "存为宏",
    historySavedMacro: "已存宏",
    historyDelete: "删除",
    historyStepsLoading: "正在加载步骤明细...",
    historyNoSteps: "无步骤明细",
    historyStatusRunning: "执行中",
    historyStatusCompleted: "已完成",
    historyStatusFailed: "失败",
    historyStatusCancelled: "已取消",
    accelAxBadge: "AX直操",
    accelInstantBadge: "快路径",
    accelVisionBadge: "视觉",
    accelMacroBadge: "宏",
    historyDurationUnit: "耗时",
    historyIncognitoLabel: "无痕会话",
    historyIncognitoOn: "已开启",
    historyIncognitoOff: "已关闭",
    historyIncognitoHint: "无痕会话已开启：本次操作不写入跨会话长期记忆",
    historyIncognitoOffHint: "跨会话记忆已启用：自动沉淀常用操作路径",
    historyClearByQuery: "按当前搜索词清理",
    historyClearByQueryConfirm: "确认清理匹配当前搜索词的任务记录？",
    historyConfirmBtn: "确认清理",
    historyCancelBtn: "取消",
    historyThumbAlt: "步骤截图缩略图",
    historyThumbZoomTitle: "点击放大查看步骤截图",
    historyLightboxTitle: "步骤执行截图",
    historyLightboxClose: "关闭预览",
    historyStepLabel: "步骤",

    consoleTabOverview: "概览",
    consoleTabHistory: "历史",
    consoleTabMacros: "宏",
    consoleTabTools: "工具与策略",
    consoleTabGuardrails: "护栏",
    consoleTabStats: "统计",
    overviewQuickSummaryTitle: "控制台运行摘要",
    overviewRecentTasksTitle: "近期活动",
    overviewViewAllHistory: "查看完整历史",
    overviewOpenGuardrails: "配置应用护栏",
    overviewOpenStats: "查看模型统计",
    overviewOpenMacros: "管理快捷宏",
    overviewOpenTools: "工具与策略",
    overviewMacrosCount: "个已存宏",
    overviewTasksCount: "条会话任务",

    guardrailsTitle: "应用级安全护栏",
    guardrailsSubtitle: "按应用粒度精细控制操作确认与隐私截屏屏蔽规则",
    guardrailsPreviewBadge: "本地预览",
    guardrailsLiveBadge: "已同步",
    guardrailsSaveBtn: "保存护栏配置",
    guardrailsSavingBtn: "保存中…",
    guardrailsReloadBtn: "重新加载",
    guardrailsSavedNotice: "护栏规则已保存",
    guardrailsPreviewSavedNotice: "已保存至本机预览（连接服务后将自动同步）",
    guardrailsSensitiveTitle: "高敏感应用（始终弹窗确认）",
    guardrailsSensitiveDesc: "操控以下应用时强制触发人工确认环，防止误发消息或执行危险命令。",
    guardrailsBlockedTitle: "隐私屏蔽应用（拒绝截屏与操控）",
    guardrailsBlockedDesc: "以下应用处于前台时自动隐藏屏幕画面并阻止任何键鼠注入。",
    guardrailsInputPlaceholder: "输入应用名或 Bundle ID，回车添加…",
    guardrailsAddBtn: "添加",
    guardrailsPresetsLabel: "一键添加常见预设：",
    guardrailsEmptyList: "暂无规则，可从下方预设一键添加或手动输入。",
    guardrailsRemoveTagTitle: "移除此应用规则",

    benchmarkTitle: "模型操控耗时 & Token 性价比看板",
    benchmarkSubtitle: "横向对比各模型桌面操控成功率、平均延迟、Token 消耗与混合加速占比",
    benchmarkPreviewBadge: "本地预览",
    benchmarkRefreshBtn: "刷新统计",
    benchmarkSortLabel: "排序",
    benchmarkSortTasks: "按任务数",
    benchmarkSortSpeed: "按耗时",
    benchmarkSortSuccess: "按成功率",
    benchmarkSortCost: "按成本",
    benchmarkTotalTasks: "总任务数",
    benchmarkOverallSuccess: "综合成功率",
    benchmarkTotalTokens: "总 Token 消耗",
    benchmarkEstCost: "预估总成本",
    benchmarkModelCol: "模型 / Provider",
    benchmarkTasksCol: "任务数",
    benchmarkSuccessCol: "成功率",
    benchmarkAvgTimeCol: "平均耗时",
    benchmarkTokensCostCol: "Token / 成本",
    benchmarkAccelCol: "混合加速分布",
    benchmarkEmptyTitle: "暂无模型统计数据",
    benchmarkEmptyDesc: "使用不同模型执行桌面任务后，这里将自动汇总耗时、Token 性价比与快路径/AX直操/视觉占比。",
    benchmarkChannelSectionTitle: "执行通道效率分布",
    benchmarkChannelSectionDesc: "按操作步数统计各执行通道占比与平均响应速度",
    channelPlaybookLabel: "快捷策略",
    channelAxLabel: "语义直操",
    channelBrowserLabel: "浏览器通道",
    channelVisionLabel: "视觉定位",
    benchmarkChannelStepsUnit: "步",
    benchmarkEvalSectionTitle: "最近评测基准摘要",
    benchmarkEvalSuiteLabel: "评测套件",
    benchmarkEvalPassRate: "通过率",
    benchmarkEvalAvgStepTime: "单步耗时",
    benchmarkEvalCasesUnit: "项用例",
    benchmarkEvalEmptyHint: "暂无近期基准评测记录，运行本地评测套件后将自动汇总准确率与通道耗时。",

    macrosHeaderTitle: "快捷宏",
    macrosNewBtn: "新建宏",
    macrosCancelBtn: "取消",
    macrosNamePlaceholder: "宏名称（例如：去重账单）",
    macrosTriggersPlaceholder: "触发口令，逗号分隔（例如：清理重复账单）",
    macrosCommandsPlaceholder: "自动化指令（每行一条）\nmove 538,120\nclick left 538,120",
    macrosDescPlaceholder: "说明（可选）",
    macrosSaveBtn: "保存本地宏",
    macrosSavingBtn: "保存中…",
    macrosEmptyHint: "暂无已保存宏。点击上方「新建宏」，或将下方最近成功任务一键「存为宏」实现极速回放。",
    macrosValidationErr: "请填写宏名称与至少一条指令",
    macrosStepUnit: "步",
    macrosRunBtn: "回放",
    macrosRunTitle: "立即回放宏",
    macrosDeleteTitle: "删除宏",
    macrosScheduleBtn: "别名与定时",
    macrosSlashAliasLabel: "/ 斜杠别名",
    macrosSlashAliasPlaceholder: "例如：/clean-bills",
    macrosShortcutLabel: "自定义快捷键标签",
    macrosShortcutPlaceholder: "例如：⌥⇧1",
    macrosShortcutHint: "当前优先支持 /斜杠别名 与定时触发；快捷键暂仅作展示标签",
    macrosScheduleToggle: "启用轻量定时执行",
    macrosScheduleInterval: "每隔 N 分钟",
    macrosScheduleDaily: "每天固定时间",
    macrosIntervalMinutesUnit: "分钟",
    macrosNotifyOnComplete: "完成后发送系统通知",
    macrosSaveScheduleBtn: "保存配置",
    macrosScheduleSaved: "已保存别名与定时",
    macrosSchedulePreviewSaved: "已保存至本机预览（连接定时服务后生效）",
    macrosRecentTasksTitle: "最近成功任务 · 存为宏",
    macrosSaveAsMacroBtn: "存为宏",
    macrosRecordStartBtn: "录制演示宏",
    macrosRecordStopBtn: "停止并保存",
    macrosRecordingLabel: "正在录制操作",
    macrosRecordedStepsUnit: "步已录",
    macrosRecordNamePlaceholder: "宏名称（留空自动命名）",
    macrosRecordStartedNotice: "已开始录制操作演示，请在桌面点击或输入后停止保存",
    macrosRecordSavedNotice: "演示宏已保存",
    macrosRecordEmptyNotice: "未录到任何操作步骤，请先在桌面点击或输入后再停止保存",
    macrosRecordPreviewNotice: "已保存演示宏至本机预览",
    macrosParamBadgePrefix: "参数",
    macrosParamsPromptTitle: "填写运行参数",
    macrosParamsRunBtn: "填入并执行",
    macrosParamDefaultHint: "默认",
    macrosParamInputPlaceholder: "请输入参数值",

    toolsPanelTitle: "应用快捷策略与外部工具",
    toolsPanelSubtitle: "管理常用应用快捷操作策略、外部工具扩展与浏览器极速直连状态",
    toolsPreviewBadge: "本地预览",
    toolsSyncedBadge: "已同步",
    toolsRefreshBtn: "刷新状态",
    playbooksTitle: "应用快捷操作策略",
    playbooksDesc: "为常用桌面应用配置免视觉快捷键与加速路径，减少屏幕定位等待",
    playbooksNewBtn: "新增策略",
    playbooksCancelBtn: "取消",
    playbooksSaveBtn: "保存策略",
    playbooksSavingBtn: "保存中…",
    playbooksNamePlaceholder: "策略名称（例如：Slack 快速切换频道）",
    playbooksAppPlaceholder: "适用应用（例如：Slack, 飞书）",
    playbooksShortcutPlaceholder: "快捷键与操作说明（例如：⌘K · 跳转会话）",
    playbooksEnabledLabel: "已启用",
    playbooksDisabledLabel: "已停用",
    playbooksCustomBadge: "自定义",
    playbooksBuiltinBadge: "内置",
    playbooksValidationErr: "请填写策略名称与快捷键说明",
    playbooksSavedNotice: "应用快捷策略已保存",
    playbooksPreviewNotice: "已保存快捷策略至本机预览",
    mcpToolsTitle: "外部工具扩展 (MCP)",
    mcpToolsDesc: "连接兼容的外部工具服务，扩展文件检索、代码库与外部系统操作能力",
    mcpAddBtn: "添加外部工具",
    mcpCancelBtn: "取消",
    mcpSaveBtn: "保存工具",
    mcpNamePlaceholder: "工具服务名称（例如：GitHub 助手）",
    mcpEndpointPlaceholder: "启动命令或服务地址（例如：npx -y ... 或 https://...）",
    mcpAuthPlaceholder: "可选访问凭据（加密保护，界面永不回显明文）",
    mcpSecretProtectedBadge: "凭据已安全保护",
    mcpToolsCountUnit: "个工具",
    mcpStatusConnected: "已连接",
    mcpStatusDisconnected: "未连接",
    mcpStatusDisabled: "已停用",
    mcpEmptyHint: "暂未配置外部工具服务。点击右上角「添加外部工具」即可接入扩展能力。",
    mcpValidationErr: "请填写工具名称与启动命令或服务地址",
    mcpSavedNotice: "外部工具配置已更新",
    mcpPreviewNotice: "已保存外部工具配置至本机预览",
    cdpTitle: "浏览器极速直连通道",
    cdpReadyBadge: "通道就绪",
    cdpInactiveBadge: "未开启",
    cdpReadyDesc: "本机 Chrome / Arc 极速通道已就绪，网页交互将优先直达页面元素。",
    cdpInactiveHint: "提示：在终端以 --remote-debugging-port=9222 启动 Chrome 或 Arc 即可开启极速 DOM 通道。",
    cdpRecheckBtn: "重新检测",
    cdpTabsUnit: "个标签页"
  },
  "en-US": {
    brandMac: "OpenDive macOS Console",
    brandSandbox: "OpenDive",
    connected: "Local service connected",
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
    modeDryRun: "Dry-Run",

    historyTitle: "Task History & Acceleration",
    historySearchPlaceholder: "Search instructions or provider...",
    historyEmpty: "No recorded task history yet.",
    historyRefresh: "Refresh",
    historyClearAll: "Clear",
    historyClearAllConfirm: "Clear all task history? This cannot be undone.",
    historyConfirmAllBtn: "Confirm Clear All",
    historyReplay: "Replay",
    historySaveMacro: "Save as Macro",
    historySavedMacro: "Saved",
    historyDelete: "Delete",
    historyStepsLoading: "Loading step details...",
    historyNoSteps: "No step details recorded",
    historyStatusRunning: "Running",
    historyStatusCompleted: "Completed",
    historyStatusFailed: "Failed",
    historyStatusCancelled: "Cancelled",
    accelAxBadge: "AX Direct",
    accelInstantBadge: "Fast-Path",
    accelVisionBadge: "Vision",
    accelMacroBadge: "Macro",
    historyDurationUnit: "Duration",
    historyIncognitoLabel: "Incognito",
    historyIncognitoOn: "On",
    historyIncognitoOff: "Off",
    historyIncognitoHint: "Incognito active: actions won't persist to cross-session memory",
    historyIncognitoOffHint: "Cross-session memory active: learns recurring workflows",
    historyClearByQuery: "Clear Matching",
    historyClearByQueryConfirm: "Clear all history entries matching this search?",
    historyConfirmBtn: "Confirm Clear",
    historyCancelBtn: "Cancel",
    historyThumbAlt: "Step screenshot thumbnail",
    historyThumbZoomTitle: "Click to zoom step screenshot",
    historyLightboxTitle: "Step Execution Screenshot",
    historyLightboxClose: "Close",
    historyStepLabel: "Step",

    consoleTabOverview: "Overview",
    consoleTabHistory: "History",
    consoleTabMacros: "Macros",
    consoleTabTools: "Tools",
    consoleTabGuardrails: "Guardrails",
    consoleTabStats: "Stats",
    overviewQuickSummaryTitle: "Console Summary",
    overviewRecentTasksTitle: "Recent Activity",
    overviewViewAllHistory: "View Full History",
    overviewOpenGuardrails: "App Guardrails",
    overviewOpenStats: "Model Stats",
    overviewOpenMacros: "Manage Macros",
    overviewOpenTools: "Tools & Playbooks",
    overviewMacrosCount: "macros",
    overviewTasksCount: "session tasks",

    guardrailsTitle: "App Guardrails",
    guardrailsSubtitle: "Control per-app confirmation prompts and screen privacy blocking rules",
    guardrailsPreviewBadge: "Local Preview",
    guardrailsLiveBadge: "Synced",
    guardrailsSaveBtn: "Save Guardrails",
    guardrailsSavingBtn: "Saving...",
    guardrailsReloadBtn: "Reload",
    guardrailsSavedNotice: "Guardrails saved",
    guardrailsPreviewSavedNotice: "Saved to local preview (syncs when connected)",
    guardrailsSensitiveTitle: "High-Sensitivity Apps (Always Confirm)",
    guardrailsSensitiveDesc: "Always show confirmation prompt before interacting with these apps.",
    guardrailsBlockedTitle: "Privacy-Blocked Apps (No Capture & Control)",
    guardrailsBlockedDesc: "Block screen capture and input dispatch whenever these apps are frontmost.",
    guardrailsInputPlaceholder: "App name or bundle ID, press Enter...",
    guardrailsAddBtn: "Add",
    guardrailsPresetsLabel: "Quick presets:",
    guardrailsEmptyList: "No apps configured. Add from presets below or type a name.",
    guardrailsRemoveTagTitle: "Remove app rule",

    benchmarkTitle: "Model Latency & Token Efficiency",
    benchmarkSubtitle: "Compare desktop control success rate, average latency, token usage, and acceleration mix",
    benchmarkPreviewBadge: "Local Preview",
    benchmarkRefreshBtn: "Refresh",
    benchmarkSortLabel: "Sort",
    benchmarkSortTasks: "Tasks",
    benchmarkSortSpeed: "Latency",
    benchmarkSortSuccess: "Success",
    benchmarkSortCost: "Cost",
    benchmarkTotalTasks: "Total Tasks",
    benchmarkOverallSuccess: "Success Rate",
    benchmarkTotalTokens: "Total Tokens",
    benchmarkEstCost: "Est. Cost",
    benchmarkModelCol: "Model / Provider",
    benchmarkTasksCol: "Tasks",
    benchmarkSuccessCol: "Success",
    benchmarkAvgTimeCol: "Avg Time",
    benchmarkTokensCostCol: "Tokens / Cost",
    benchmarkAccelCol: "Acceleration Mix",
    benchmarkEmptyTitle: "No benchmark data yet",
    benchmarkEmptyDesc: "Run desktop tasks across models to compare latency, token cost, and Fast-Path / AX Direct / Vision ratios.",
    benchmarkChannelSectionTitle: "Execution Channel Efficiency",
    benchmarkChannelSectionDesc: "Step distribution and response efficiency across desktop and browser channels",
    channelPlaybookLabel: "Playbooks",
    channelAxLabel: "AX Direct",
    channelBrowserLabel: "Browser",
    channelVisionLabel: "Vision",
    benchmarkChannelStepsUnit: "steps",
    benchmarkEvalSectionTitle: "Recent Evaluation Benchmark",
    benchmarkEvalSuiteLabel: "Suite",
    benchmarkEvalPassRate: "Pass Rate",
    benchmarkEvalAvgStepTime: "Avg Step Time",
    benchmarkEvalCasesUnit: "cases",
    benchmarkEvalEmptyHint: "No recent evaluation runs yet. Run the local benchmark suite to review pass rate and channel latency.",

    macrosHeaderTitle: "Macros",
    macrosNewBtn: "New Macro",
    macrosCancelBtn: "Cancel",
    macrosNamePlaceholder: "Macro name (e.g. Clean duplicates)",
    macrosTriggersPlaceholder: "Trigger phrases, comma-separated (e.g. clean duplicates)",
    macrosCommandsPlaceholder: "Automation commands (one per line)\nmove 538,120\nclick left 538,120",
    macrosDescPlaceholder: "Description (optional)",
    macrosSaveBtn: "Save Macro",
    macrosSavingBtn: "Saving...",
    macrosEmptyHint: "No saved macros yet. Click New Macro above or save a recent completed task below for instant replay.",
    macrosValidationErr: "Enter a macro name and at least one command",
    macrosStepUnit: "steps",
    macrosRunBtn: "Run",
    macrosRunTitle: "Run macro now",
    macrosDeleteTitle: "Delete macro",
    macrosScheduleBtn: "Alias & Schedule",
    macrosSlashAliasLabel: "/ Slash Alias",
    macrosSlashAliasPlaceholder: "e.g. /clean-bills",
    macrosShortcutLabel: "Custom Shortcut Tag",
    macrosShortcutPlaceholder: "e.g. ⌥⇧1",
    macrosShortcutHint: "Slash aliases (/alias) and schedules are active; global shortcut tags are display-only for now",
    macrosScheduleToggle: "Enable lightweight schedule",
    macrosScheduleInterval: "Every N minutes",
    macrosScheduleDaily: "Daily at HH:MM",
    macrosIntervalMinutesUnit: "min",
    macrosNotifyOnComplete: "System notification on finish",
    macrosSaveScheduleBtn: "Save Config",
    macrosScheduleSaved: "Alias & schedule saved",
    macrosSchedulePreviewSaved: "Saved to local preview (scheduler unavailable)",
    macrosRecentTasksTitle: "RECENT COMPLETED · SAVE AS MACRO",
    macrosSaveAsMacroBtn: "Save as Macro",
    macrosRecordStartBtn: "Record Demo",
    macrosRecordStopBtn: "Stop & Save",
    macrosRecordingLabel: "Recording",
    macrosRecordedStepsUnit: "steps",
    macrosRecordNamePlaceholder: "Macro name (optional, auto-named if blank)",
    macrosRecordStartedNotice: "Demo recording started — click or type on desktop, then stop to save",
    macrosRecordSavedNotice: "Recorded macro saved",
    macrosRecordEmptyNotice: "No desktop steps recorded. Please click or type on the desktop before stopping to save.",
    macrosRecordPreviewNotice: "Recorded macro saved to local preview",
    macrosParamBadgePrefix: "Vars",
    macrosParamsPromptTitle: "Run Parameters",
    macrosParamsRunBtn: "Run with Values",
    macrosParamDefaultHint: "Default",
    macrosParamInputPlaceholder: "Enter parameter value",

    toolsPanelTitle: "App Playbooks & External Tools",
    toolsPanelSubtitle: "Manage app shortcut playbooks, external tool extensions, and fast browser direct channel",
    toolsPreviewBadge: "Local Preview",
    toolsSyncedBadge: "Synced",
    toolsRefreshBtn: "Refresh",
    playbooksTitle: "App Shortcut Playbooks",
    playbooksDesc: "Configure deterministic keyboard shortcuts and fast paths for common desktop apps",
    playbooksNewBtn: "Add Playbook",
    playbooksCancelBtn: "Cancel",
    playbooksSaveBtn: "Save Playbook",
    playbooksSavingBtn: "Saving...",
    playbooksNamePlaceholder: "Playbook name (e.g. Slack Quick Switch)",
    playbooksAppPlaceholder: "Target apps (e.g. Slack, Lark)",
    playbooksShortcutPlaceholder: "Shortcut hint (e.g. ⌘K · Jump to chat)",
    playbooksEnabledLabel: "Enabled",
    playbooksDisabledLabel: "Paused",
    playbooksCustomBadge: "Custom",
    playbooksBuiltinBadge: "Built-in",
    playbooksValidationErr: "Enter a playbook name and shortcut hint",
    playbooksSavedNotice: "Playbook updated",
    playbooksPreviewNotice: "Saved playbook to local preview",
    mcpToolsTitle: "External Tools (MCP)",
    mcpToolsDesc: "Connect external tool servers to extend automation with files, repositories, or data sources",
    mcpAddBtn: "Add Tool Server",
    mcpCancelBtn: "Cancel",
    mcpSaveBtn: "Save Server",
    mcpNamePlaceholder: "Server name (e.g. GitHub Helper)",
    mcpEndpointPlaceholder: "Launch command or endpoint URL (e.g. npx -y ... or https://...)",
    mcpAuthPlaceholder: "Optional access token (protected, never displayed in plain text)",
    mcpSecretProtectedBadge: "Credentials Protected",
    mcpToolsCountUnit: "tools",
    mcpStatusConnected: "Connected",
    mcpStatusDisconnected: "Disconnected",
    mcpStatusDisabled: "Disabled",
    mcpEmptyHint: "No external tool servers configured yet. Click Add Tool Server above to connect an extension.",
    mcpValidationErr: "Enter a server name and command or endpoint URL",
    mcpSavedNotice: "External tool configuration updated",
    mcpPreviewNotice: "Saved external tool configuration to local preview",
    cdpTitle: "Fast Browser Direct Channel",
    cdpReadyBadge: "Ready",
    cdpInactiveBadge: "Not Ready",
    cdpReadyDesc: "Local Chrome / Arc fast web channel is active for direct page actions.",
    cdpInactiveHint: "Tip: Launch Chrome or Arc with --remote-debugging-port=9222 to enable the fast DOM channel.",
    cdpRecheckBtn: "Re-check",
    cdpTabsUnit: "tabs"
  }
} as const;
