# OpenDive v1.1.0 MCP 架构与安全工程深析

> **语言版本：** [English](./MCP_ARCHITECTURE_DEEP_DIVE.md) · [简体中文](./MCP_ARCHITECTURE_DEEP_DIVE.zh-CN.md)  
> **相关链接：** [README](../README.zh-CN.md) · [Official MCP Registry (`server.json`)](../server.json) · [Glama Inspector](https://glama.ai/mcp/servers/tony-sha/opendive) · [npm (`opendive-mcp`)](https://www.npmjs.com/package/opendive-mcp)

本文基于 `origin/main` 真实源码，硬核拆解 **OpenDive v1.1.0** 如何通过 Model Context Protocol (MCP) 暴露 macOS 原生 Computer-Use 能力。文中所有函数名、文件路径、阈值与工程权衡均来自可核验实现，完整覆盖架构选型、Gatekeeper 破局方案、上线前严格只读安全审计抓出的 6 个真实高危坑，以及当前的诚实边界。

---

## 目录

1. [为什么不用 Electron + 纯截图循环](#1-为什么不用-electron--纯截图循环)
2. [整体架构与 4 通道 `HybridExecutor`](#2-整体架构与-4-通道-hybridexecutor)
3. [破局 macOS Gatekeeper 死结：本地按需 `swiftc` 编译缓存](#3-破局-macos-gatekeeper-死结本地按需-swiftc-编译缓存)
4. [上线前安全审计抓出的 6 个真实高危坑](#4-上线前安全审计抓出的-6-个真实高危坑)
5. [协议层与运行时加固](#5-协议层与运行时加固)
6. [30 秒可复现配置与验证](#6-30-秒可复现配置与验证)
7. [坦诚局限与已知取舍](#7-坦诚局限与已知取舍)

---

## 1. 为什么不用 Electron + 纯截图循环

大多数 Computer-Use 方案沿用同一套流程：截一张 Retina 全屏图 → 塞进视觉模型（VLM）猜 `(x, y)` 像素坐标 → fork 外部命令行工具点一下 → 再截图。这套方案在 macOS 上很快就会撞上四堵墙：

| 维度 | 纯截图循环 / 每步 fork CLI | OpenDive 原生 Swift 守护进程 + `HybridExecutor` |
| --- | --- | --- |
| **采集链路** | 每轮调用 `screencapture`（落盘 I/O + 冷启动进程） | 常驻 `ScreenStreamCache`（`ScreenCaptureKit` / `SCStream`），默认 20 FPS（限幅 5–30 FPS）内存缓存 + 跨步像素变化门控 |
| **操控链路** | 每次点击/输入都依赖 VLM 看图猜坐标 | 优先走零截图快路径、原生 `AXUIElement`（`kAXPressAction` / `kAXValueAttribute`）与无焦点浏览器桥（CDP/AppleScript），最后才回退 `CGEvent` |
| **安全边界** | 盲点坐标忽略并排可见的密码管理器窗口 | Node + Swift 双层 Privacy Shield、`AXUIElementCopyElementAtPosition` 坐标进程命中检测、`IsSecureEventInputEnabled()` 与 `AXSecureTextField` 拦截 |
| **分发体验** | 预编译未公证二进制必撞 `com.apple.quarantine` 与 Gatekeeper | npm 包内置 `native/macos/OpenDiveBridge.swift`，按源码 SHA-256 本地 `swiftc` 按需编译，零隔离属性 |

OpenDive 的核心原则非常克制：**Node.js MCP 层保持轻量、确定性且 `stdout` 纯净；屏幕采集、辅助功能树遍历与键鼠注入统一下沉到单个常驻原生 Swift 守护进程（`opendive-mac-bridge daemon`），通过 NDJSON 通讯。**

---

## 2. 整体架构与 4 通道 `HybridExecutor`

```mermaid
flowchart TB
  Client["MCP 客户端（Claude Desktop / Cursor / Claude Code / Codex）"]
  Stdio["stdio JSON-RPC 2.0（NDJSON / Content-Length）<br/>stdout 纯净，console.log 重定向 stderr"]
  Server["OpenDiveMcpServer（src/mcp/server.ts）<br/>严格 Schema 校验 · --read-only · FIFO 串行队列"]
  Bypass["急停/诊断直通通道<br/>opendive_permissions · opendive_stop"]
  Session["DesktopSession（src/core/session.ts）<br/>lastSnapshot（原始未脱敏）· 安全门禁 · fail_closed 确认"]
  Redact["出站密钥脱敏（src/mcp/redaction.ts）<br/>仅克隆出站对象 · 跳过 image data URL"]
  Hybrid["HybridExecutor（src/core/hybrid-executor.ts）"]
  C1["instant<br/>中英零截图快路径"]
  C2["ax_direct<br/>kAXPressAction / kAXValueAttribute"]
  C3["browser<br/>CDP（300ms 探测）→ AppleScript"]
  C4["vision<br/>SCStream + SoM (#N) + CGEvent"]
  Resolver["macos-bridge-resolver.ts<br/>异步 single-flight · SHA-256 缓存 · swiftc"]
  Bridge["opendive-mac-bridge daemon（OpenDiveBridge.swift）<br/>ScreenCaptureKit · AXUIElement · CGEvent · Privacy Shield"]

  Client <--> Stdio
  Stdio <--> Server
  Server --> Bypass
  Server --> Session
  Session --> Redact --> Stdio
  Session --> Hybrid
  Hybrid --> C1
  Hybrid --> C2
  Hybrid --> C3
  Hybrid --> C4
  C2 --> Bridge
  C4 --> Bridge
  Server -. "非阻塞预热" .-> Resolver
  Resolver -. "拉起 / 版本探测" .-> Bridge
```

### 4 条运行时执行通道拆解

OpenDive 在 [`src/core/types.ts`](../src/core/types.ts#L489) 中以 `HistoryStepChannel` 记录每一步通道（`"instant" | "ax_direct" | "browser" | "vision" | "macro"`）。在 [`src/core/hybrid-executor.ts`](../src/core/hybrid-executor.ts) 内，`HybridExecutor` 负责 4 条实时执行通道（外加用于 0-LLM 本地回放的 `"macro"`）：

1. **`instant`（中英文零截图快路径）**  
   `HybridExecutor.matchFastPath` 直接匹配确定性中英文指令（打开 URL、纯单应用启动 `isPureAppLaunchTarget` + `MACOS_APP_ALIASES`、`cmd+w`/`cmd+t`/`cmd+f` 等安全快捷键、滚动与清除标注），标记 `zeroScreenshot: true`，全程 0 次截图、0 轮视觉推理。  
   安全兜底：锁屏快捷键（`ctrl+cmd+q`、`cmd+ctrl+q`）绝不走快路径；高风险提交/删除键（`RISKY_FASTPATH_CHORDS`，如 `enter`、`return`、`cmd+enter`、`delete`、`backspace`、`cmd+shift+delete`）强制置为 `zeroScreenshot: false`，确保安全门禁始终能看到真实前台窗口与 AX 树。

2. **`ax_direct`（原生 AppKit AX 语义直达）**  
   - `dispatchClick` 优先尝试 `adapter.axPress`（`kAXPressAction`），`dispatchText` 优先尝试 `adapter.axSetValue`（`kAXValueAttribute`），并做写入前后回读校验（`axRawValueString`）。
   - **来自真实踩坑的 Electron/Chromium 规避：** Node 层（`shouldUseNativeAxPress` / `shouldUseNativeAxSetValue`，[`src/core/hybrid-executor.ts`](../src/core/hybrid-executor.ts#L386-L412)）与 Swift 层（`isElectronOrBrowserApp` / `axElementInsideWebArea`，[`native/macos/OpenDiveBridge.swift`](../native/macos/OpenDiveBridge.swift#L2607-L2686)）**主动跳过** Electron、Chromium、WebArea 以及文本输入框的 `axPress`/`axSetValue`：
     - Electron/浏览器控件走 AX IPC 往往耗费数秒且未必能可靠把键盘焦点切过去，直接 `CGEvent` 坐标点击更稳定。
     - 富文本编辑器（如 ProseMirror `contenteditable`）经常出现“AX 部分写入成功、回读校验却失败”的情况，一旦回退剪贴板粘贴，就会把同一段文字或表情写两遍（真实出现过 `😊😊`）。
     - 因此 `performAxSetValue`（[`OpenDiveBridge.swift`](../native/macos/OpenDiveBridge.swift#L2992-L2997)）规定：**只有** `afterValue` 与 `beforeValue` 完全未变（真正的 no-op）时才允许回退粘贴；只要值已发生变化，绝不再贴第二次。

3. **`browser`（无焦点浏览器桥：CDP + AppleScript）**  
   `executeBrowserAction` 先以 `300ms` 超时探测本地 Chromium CDP（`cdp-bridge.ts`，支持 `list` / `active` / `open` / `click_dom` / `type_dom`），不可用时平滑回退 AppleScript（`browser-bridge.ts`），覆盖 Google Chrome、Arc、Safari 与 Microsoft Edge。每一次读写均经过 `evaluateBrowserBridgeGuardrail` 与 `verifyCdpDomGuardrails`，同时校验前台窗口与目标标签页标题/URL。

4. **`vision`（常驻 `ScreenCaptureKit` + SoM + `CGEvent` 回退）**  
   当 AX 直达或浏览器桥不适用，或 Swift 返回 `fallbackNeeded: true`（注意：`fallbackNeeded: false` 表示命中 `PRIVACY_BLOCKED` 硬拦截，严禁回退！）时，平滑落入视觉兜底通道：
   - **`ScreenStreamCache`**（[`OpenDiveBridge.swift`](../native/macos/OpenDiveBridge.swift#L340-L499)）：维护排除 `oss.opendive.app` 自身窗口的 `SCStream`，对每帧 `CVPixelBuffer` 做跨步采样哈希（画面未变直接跳过编码），按需叠加光标箭头与 Set-of-Mark (`#N`) 徽标。
   - **自适应压缩封顶**：`encodeAdaptiveFrameDataURL` 按 `1024` → `800` → `640` → `512` → `400` → `320` 逐级降采样压缩，严格控制在 `DEFAULT_MAX_IMAGE_BASE64_CHARS = 450_000` 内。
   - **隔离事件源 `CGEventSource`**：所有键鼠注入均使用 `.privateState`（`makeIsolatedInputSource`），避免合成修饰键污染用户物理按键状态。
   - **Unicode / 多行可靠输入**：`postTextReliably` 对非 ASCII、换行或超 16 字符文本走 `NSPasteboard` + `cmd+v`，并在粘贴前快照全部 `NSPasteboardItem`，仅当 `pb.changeCount == pastedChangeCount` 时才恢复原剪贴板，绝不覆盖用户刚刚复制的内容。

### AX 目标解析与漂移防护

`resolveTargetAxElement`（[`OpenDiveBridge.swift`](../native/macos/OpenDiveBridge.swift#L2766-L2865)）执行三级定位与漂移校验：

1. **系统级坐标命中检测**（`AXUIElementCopyElementAtPosition`），向上回溯最多 6 层，同步拦截受保护进程 PID、`AXSecureTextField` 并穿透透明水印覆盖层。
2. **前台窗口树矩形包含匹配**（限制 `maxVisited = 4000`、`maxDepth = 48`、`limit = 40`、`timeBudgetSec = 0.12`）。
3. **带漂移校验的 SoM `#N` / 语义匹配**：校验 `axTitlesCompatible`、`axRolesCompatible`，且坐标偏移超过 `80.0` 点（`axDistance`）时拒绝误点。

---

## 3. 破局 macOS Gatekeeper 死结：本地按需 `swiftc` 编译缓存

通过 `npx` 分发 macOS 原生 Computer-Use 工具时，最大拦路虎就是 Gatekeeper：只要你把预编译的未签名或 ad-hoc 签名二进制塞进 npm 包或浏览器下载的 `.dmg`，macOS 就会贴上 `com.apple.quarantine` 并弹出拦截框。给 `.dmg` 购买 Developer ID 公证能解决安装包问题，但在源码/npm 场景下仍然不够透明。

OpenDive 在 [`src/adapters/macos-bridge-resolver.ts`](../src/adapters/macos-bridge-resolver.ts) 中实现了一套简洁的破局机制：

### 1. npm 包随附 Swift 源码，按 SHA-256 哈希解析候选二进制

[`package.json`](../package.json#L41-L48) 将 `native/macos/OpenDiveBridge.swift` 直接打包进 npm。在 macOS 上，`ensureMacBridgeBinary` 先计算 `OpenDiveBridge.swift` 的 SHA-256 前 16 位小写十六进制作为 `expectedHash`，并按固定优先级检索候选二进制：

1. 显式 `--bridge` / `OPENDIVE_MAC_BRIDGE`
2. 应用包内 helper（`OPENDIVE_APP_BUNDLE`、`/Applications/OpenDive.app/Contents/Helpers/opendive-mac-bridge` 等）
3. 本地构建产物（`native/macos/build/opendive-mac-bridge`）
4. 版本化本地缓存（`~/Library/Application Support/OpenDive/bin/opendive-mac-bridge-<hash16>`）
5. `PATH` 检索

所有非显式候选都会经过 `--version` 探针校验（超时 `2,500ms`）；只要 `probe.sourceHash !== expectedHash` 就跳过并在 `stderr` 记录原因，彻底避免误复用旧版 `v1.0.2` 二进制。

### 2. 注入源码哈希（`-DOPENDIVE_HAS_BUILD_INFO`）与零隔离属性

若没有匹配二进制，`defaultCompileBridge` 会生成临时文件 `BridgeBuildInfo.<nonce>.swift` 写入 `let opendiveBridgeSourceHash = "<hash16>"`，随后调用本机 Xcode 命令行工具（`xcode-select --install`，**无需安装完整版 `Xcode.app`**）原地编译：

```text
swiftc -O -parse-as-library -DOPENDIVE_HAS_BUILD_INFO \
  OpenDiveBridge.swift BridgeBuildInfo.<nonce>.swift \
  -framework AppKit -framework CoreGraphics -framework CoreImage \
  -framework CoreText -framework CoreMedia -framework CoreVideo \
  -framework ApplicationServices -framework Carbon -framework ScreenCaptureKit \
  -o opendive-mac-bridge-<hash16>.tmp.<nonce>
```

由于产物是在用户本机直接编译进 `~/Library/Application Support/OpenDive/bin/`，它**天生零 `com.apple.quarantine` 属性**，不会触发任何 Gatekeeper 拦截弹窗。编译完成执行 `chmod 0o755` 后，通过 `fs.renameSync(tempOutputPath, targetPath)` 原子替换并再次 `--version` 校验。

### 3. 进程内 Single-Flight + 跨进程 `O_CREAT | O_EXCL` 陈旧锁自愈

当 Claude Desktop 和 Cursor 同时拉起 `opendive-mcp` 时，可能并发触发编译。`macos-bridge-resolver.ts` 用双层锁化解竞态：

- **进程内 single-flight**：`inFlightResolve` 合并同一解析 key 的并发 Promise。
- **跨进程原子锁文件**：`tryAcquireLock` 使用 `O_CREAT | O_EXCL | O_WRONLY`（权限 `0o600`）创建 `<targetPath>.lock` 并写入 `{ pid, startedAt }`。等待方每 `150ms` 轮询一次（上限 `120,000ms`），同步探测目标二进制是否就绪以及锁是否陈旧（`isLockStale`）：
  - 文件 `mtime` 超过 `120,000ms`，**或**
  - 持锁 PID 已不存在（`process.kill(pid, 0)`，`EPERM` 仍视作存活），**或**
  - `startedAt` 超过 `120,000ms`，**或**
  - 锁内容损坏/缺 PID 且已存在超过 `5,000ms`。
- 注册 `SIGINT` / `SIGTERM` 清理钩子（`onSignal`），进程被中断时自动清理临时产物、`BridgeBuildInfo` 与锁文件。

### 4. 异步预热不阻塞 ~92ms 的 MCP `initialize` 握手

首次 `swiftc` 编译需要数秒，如果同步阻塞启动，宿主客户端很可能判定 MCP Server 超时失败。因此 `startMcpStdioServer`（[`src/mcp/server.ts`](../src/mcp/server.ts#L2250-L2255)）只触发非阻塞预热：

```ts
if (typeof adapter.ensureBridge === "function") {
  void Promise.resolve(adapter.ensureBridge()).catch((err) => {
    console.error("[opendive-mcp] Background bridge warmup warning:", err);
  });
}
```

配合以下措施保证协议稳定性：
- 在 stdio 生命周期内劫持 `console.log` → `console.error`，且 `swiftc` 的 `stdout`/`stderr` 全部重定向到 `process.stderr`，确保 `stdout` 100% 纯净 JSON-RPC 2.0。
- `initialize`、`ping`、`tools/list` 直通不进 FIFO 队列（v1.1.0 发布验证实测 `initialize` 握手约 **92ms**）。
- 编译进行中调用 `opendive_permissions` 会主动跳过 RPC（`skipRpcWhileCompiling`），直接返回 `engineStatus: "compiling"` 与友好提示，绝不卡死。

---

## 4. 上线前安全审计抓出的 6 个真实高危坑

在 v1.1.0 上线前的严格只读代码安全审计中，我们沿着真实桌面操控链路抓出并修掉了 6 个极易在 happy-path 测试里漏掉的真实高危问题：

| # | 问题与攻击/故障场景 | 严重度 | 核心修复文件 |
| --- | --- | --- | --- |
| 1 | Privacy Shield 拦住 `release`，导致修饰键/鼠标永久卡死 | 高 | `src/core/safety.ts`, `native/macos/OpenDiveBridge.swift` |
| 2 | 仅检查前台窗口，导致并排 1Password 窗口被坐标点穿 | 严重 | `native/macos/OpenDiveBridge.swift` |
| 3 | 中文 macOS 本地化应用漏拦 + 宽泛标题子串误伤正常网页 | 高 | `src/core/app-guardrails.ts`, `src/core/safety.ts`, `OpenDiveBridge.swift` |
| 4 | 快捷键绕过（`cmd+space` / `ctrl+\``）与误伤 `cmd+\`` | 高 | `src/core/safety.ts`, `src/core/session.ts` |
| 5 | 无界面 headless 确认挂起 6–8 秒与链式免检越权 | 高 | `src/core/session.ts`, `src/mcp/server.ts` |
| 6 | 原地密钥脱敏污染内部快照，导致 `elementId` AX 匹配失效 | 中高 | `src/mcp/redaction.ts`, `src/core/session.ts`, `src/mcp/server.ts` |

### 4.1 为什么 `release` 必须永久豁免 Privacy Shield

**踩坑场景：** Agent 按住 `shift`、`cmd` 或鼠标左键的过程中，用户切到了 1Password 或触发了安全输入（`IsSecureEventInputEnabled() == true`）。如果急停清理指令 `release` 也过一遍 Privacy Shield，它会被当成普通输入事件拦截——结果修饰键或鼠标按键**永久卡在按下状态**，只能靠用户手动狂按实体键盘复位。

**修复方式：**
- Node 层（[`src/core/safety.ts`](../src/core/safety.ts#L501-L505)）：`isExemptFromWindowBlock` 显式豁免 `release`、`erase`、`label`、`speak`。
- Swift 守护进程（[`native/macos/OpenDiveBridge.swift`](../native/macos/OpenDiveBridge.swift#L3506-L3508)）：`case "release":` 无条件跳过 `checkInputPrivacyShield`，调用 `releaseAllInputs()`（[`OpenDiveBridge.swift`](../native/macos/OpenDiveBridge.swift#L2438-L2457)），在 **隔离事件源 `.privateState` 与全局事件源 `nil`** 上同时对全部 8 个左右修饰键码（`[54, 55, 56, 58, 59, 60, 61, 62]`）发送 `flags = []` 的 `.flagsChanged`，并在当前光标位置发送 `.leftMouseUp`。
- **如实备注：** `OpenDiveBridge.swift` 中的 `case "keyup":`（第 3493 行）目前仍会调用 `checkInputPrivacyShield`，因此 `opendive_stop` 走 `emergencyStop` → `release` 才是绝对可靠的解锁路径。

### 4.2 `AXUIElementCopyElementAtPosition` 防并排 1Password 窗口点穿

**踩坑场景：** 宽屏下用户把 Safari 放在左半屏（当前前台窗口），把 1Password 或「密码」App 放在右半屏。只校验 `NSWorkspace.shared.frontmostApplication` 时，向右侧坐标发送 `click`/`down`/`up`/`drag` 会直接绕过拦截，点穿进密码管理器。

**修复方式：** [`native/macos/OpenDiveBridge.swift`](../native/macos/OpenDiveBridge.swift#L2521-L2547) 的 `checkInputPrivacyShield(guardrails:points:checkFocusedSecure:)` 使用系统级 `AXUIElement` 对**每个目标坐标**（`drag` 同时检查起点与终点 `[(x1, y1), (x2, y2)]`）调用 `AXUIElementCopyElementAtPosition(sysWide, Float(pt.x), Float(pt.y), &hitRef)`，再通过 `AXUIElementGetPid` 获取真实命中进程 PID，一旦命中 `isPrivacyBlockedPid` 立即硬拒。`resolveTargetAxElement`（第 2783–2792 行）执行同样检查；键盘输入额外启用 `checkFocusedSecure: true`，检查 `IsSecureEventInputEnabled()` 与焦点控件是否为 `AXSecureTextField`。

### 4.3 中文 macOS `终端` / `密码` / `com.apple.Passwords` 精确匹配防误伤

**踩坑场景：** 本地化 macOS 下存在两个对称的坑：
1. 只拉黑英文名（`Terminal`、`Passwords`、`Keychain Access`、`Script Editor`）会漏掉中文系统返回的 `localizedName`（`终端`、`密码`、`钥匙串访问`、`脚本编辑器`、`快捷指令`、`自动操作`、`系统设置`）。
2. 若拿这些通用词对 `windowTitle` 做宽泛子串匹配，标题为 `「如何配置 macOS 终端」` 或 `「重置密码 - GitHub」` 的普通浏览器标签页会被误伤拦截。

**修复方式：**
- [`src/core/app-guardrails.ts`](../src/core/app-guardrails.ts#L44-L88) 拆出三张精确名单：
  - `MCP_DEFAULT_BLOCKED_BUNDLE_IDS`（12 个精确 ID：`com.apple.Terminal`、`com.googlecode.iterm2`、`dev.warp.Warp-Stable`、`dev.warp.Warp-Preview`、`org.alacritty`、`net.kovidgoyal.kitty`、`co.zeit.hyper`、`com.github.wez.wezterm`、`com.mitchellh.ghostty`、`com.apple.ScriptEditor2`、`com.apple.shortcuts`、`com.apple.Automator`）。
  - `MCP_DEFAULT_BLOCKED_EXACT_APP_NAMES`（16 个精确应用名，含 `Terminal`/`终端`、`Script Editor`/`脚本编辑器`、`Shortcuts`/`快捷指令`、`Automator`/`自动操作`）。
  - `PROTECTED_EXACT_APP_NAMES`（9 个精确应用名，含 `Passwords`/`密码`、`Keychain Access`/`钥匙串访问`、`System Settings`/`System Preferences`/`系统设置`/`系统偏好设置`、`LastPass`）。
- Node 与 Swift 的 `PROTECTED_BUNDLE_IDS` 均包含 macOS 15+ 独立密码应用的 `com.apple.Passwords`（统一小写归一化为 `com.apple.passwords`）。
- `evaluateAppGuardrailDetail`（第 448–477 行）、`checkPrivacyShield`（`safety.ts:275-284`）以及 Swift 侧 `matchesExactApp` / `matchesBlockedAppRule`（`OpenDiveBridge.swift:86-96, 958-961`）对上述精确名单**仅比对 `bundleId` 与 `appName`，绝不做 `windowTitle` 子串匹配**。`open_app` 启动前还会通过 `expandTargetAppCandidates` 展开 `.app` 路径、中文别名与 Bundle ID 统一校验。
- **如实备注：** `PROTECTED_APP_PATTERNS`（`safety.ts:57-67`）仍对高辨识度英文品牌词（如 `/1password/i`、`/bitwarden/i`、`/keychain/i`、`/proton\s*pass/i`）在 `win.app` 与 `win.title` 上保留兜底正则；而 `终端`、`密码`、`Terminal`、`Passwords` 等通用词严格采用精确应用名与 Bundle ID 匹配。

### 4.4 拦截 `cmd+space` / `ctrl+backtick`，但保留 `cmd+backtick`

**踩坑场景：** 即使 `open_app` 拦住了终端，遭遇提示词注入的 Agent 仍可通过 `cmd+space` 唤起 Spotlight 间接启动任意应用，或在 VS Code / Cursor 里按 `ctrl+\`` 呼出内置终端绕过 `TERMINAL_BLOCKED`。但若粗暴封禁所有反引号组合键，又会破坏 macOS 原生同应用切窗快捷键 `cmd+\``。

**修复方式：** `normalizeShortcutChord`（[`src/core/safety.ts`](../src/core/safety.ts#L314-L347)）先把修饰键别名（`Command`/`Meta`/`Super`/`⌘`、`Control`/`⌃`、`Option`/`⌥`、`Shift`/`⇧`）与键名别名（`` ` ``/`backtick`/`grave`/`backquote`、` `/`spacebar`）归一化排序，再在 [`src/core/safety.ts`](../src/core/safety.ts#L656-L678) 精确判定：
- `cmd+space` → `PRIVACY_BLOCKED`（阻止通过 Spotlight 绕过应用护栏）
- `ctrl+backtick` → `TERMINAL_BLOCKED`（阻止呼出 IDE 内置终端，除非显式 `--allow-terminal`）
- `cmd+backtick` → **明确放行**（保留 macOS 原生同应用多窗口切换）。

执行前 [`src/core/session.ts`](../src/core/session.ts#L4205-L4206) 再次将 `backtick` 还原为 `` ` `` 以匹配 Swift 虚拟键码表（`50`）。

### 4.5 无界面 Headless 确认立即 `fail_closed`，拒绝挂起 6–8 秒

**踩坑场景：** 桌面版 OpenDive 的确认环在 `smart_risk` 下等待 `6,000ms`、在 `always_ask` 下等待 `8,000ms` 后超时取消。但在无界面的独立 MCP 模式下根本没人可点，每次高危操作都会白白挂起 6–8 秒；此外交互模式下的 `turnExplicitConfirmApproved` / `batchExplicitConfirmApproved` 链式免检绝不能在 headless 场景生效。

**修复方式：**
- `startMcpStdioServer` 默认将 `headlessConfirmation` 设为 `"fail_closed"`（[`src/mcp/server.ts`](../src/mcp/server.ts#L2274)）。
- `DesktopSession.awaitConfirmation`（[`src/core/session.ts`](../src/core/session.ts#L4491-L4504)）在 `fail_closed` 模式下直接发出 `confirm.cancel` 并立即返回 `{ approved: false, code: "CONFIRMATION_REQUIRED", reason }`，零定时器等待。
- `runPlannerTurn` 与 `executeDslBatch`（[`src/core/session.ts`](../src/core/session.ts#L2879-L2928)、[`L3080-L3104`](../src/core/session.ts#L3080-L3104)）在 `fail_closed` 下彻底禁用 `justApprovedExplicitConfirm` 传递。
- `opendive_type({ submit: true })`（[`src/core/session.ts`](../src/core/session.ts#L4291-L4309)）在把 `submit: true` 传给原生适配器前，先在 Node 侧显式对合成的 `press enter` 跑一次 `evaluateCommandSafety`，堵住聊天应用静默回车发送绕过。

### 4.6 出站密钥脱敏不破坏 `elementId` AX 匹配

**踩坑场景：** 如果直接在 `DesktopSession.lastSnapshot` 上原地把 `sk-ant-...`、`ghp_...` 替换为 `[REDACTED_SECRET]`，虽然防住了密钥泄漏，但后续调用 `opendive_click({ elementId })` 或 `opendive_type({ elementId })` 时，Swift 侧 `axTitlesCompatible` 比对预期标签与屏幕真实未脱敏控件就会失配失败。

**修复方式：** [`src/mcp/redaction.ts`](../src/mcp/redaction.ts) 使用 7 条按特异性排序的高置信度正则（`PEM_PRIVATE_KEY_BLOCK_RE`、`ANTHROPIC_KEY_RE`、`OPENAI_LIKE_KEY_RE`、`GITHUB_PAT_FINE_RE`、`GITHUB_CLASSIC_RE`、`AWS_ACCESS_KEY_RE`、`BEARER_TOKEN_RE`），严格遵循两条不变量：
- 遇到 `data:image/...;base64,...`（`IMAGE_DATA_URL_RE`）原样放行，绝不破坏 MCP 图片内容块。
- `redactWindowInfo`、`redactAxElement`、`redactDesktopSnapshot`、`redactUnknownOutbound` **永远只操作浅/深克隆后的出站对象**，内部 `DesktopSession.lastSnapshot` 保持原始未脱敏状态。
- `executeAtomicAction`（[`src/core/session.ts`](../src/core/session.ts#L4112-L4151)）用客户端传回的 `elementId` 查回原始元素（优先刷新匹配同 ID 控件），确保 AX 语义校验与点击不受出站脱敏影响。
- **重要提醒：** `includeImage: true` **默认关闭**；开启后返回的是压缩截图像素块，**无法**做正则脱敏。

---

## 5. 协议层与运行时加固

- **严格 JSON-RPC 2.0 与 Schema 校验：** 协商支持 `2025-11-25`、`2025-06-18`、`2025-03-26`、`2024-11-05`；全部工具 Schema 开启 `additionalProperties: false`，在入队前完成校验（非法参数直接返回 `-32602`）。
- **FIFO 串行队列 + 急停直通：** 所有接触 `DesktopSession` 的调用严格 FIFO 串行执行（`drainQueue`），仅 `opendive_permissions` 与 `opendive_stop`（`BYPASS_QUEUE_TOOLS`）免排队；`notifications/cancelled` 通过 `AbortController` 立即取消排队中与执行中的请求。
- **`--read-only` 只读模式：** `tools/list` 仅暴露 8 个安全工具（`READ_ONLY_VISIBLE_TOOLS`），服务端对写操作（含 `opendive_browser_tabs` 的 `action: "switch"`）硬拒并返回 `isError: true` / `code: "READ_ONLY_MODE"`；`opendive_stop` 始终放行。
- **URL 协议白名单：** Node（`validateHttpUrl`）与 Swift（`performOpenUrl`，第 3224–3240 行）双层限定 `open_url` 仅允许带非空 host 的 `http:` / `https:`，严拒 `file://`、`smb://`、`afp://`、`javascript:`。
- **非 macOS 明确报错：** `--platform auto` 在非 macOS 环境直接失败，绝不静默退化到虚拟沙盒；测试需显式传 `--platform sandbox`。
- **本地状态 `0600` 权限：** `guardrails.json`、`state.json` 与 SQLite 历史/记忆目录强制 `0o700`、文件 `0o600`（`ensureSecureFileMode`）。

---

## 6. 30 秒可复现配置与验证

### 只读安全先试（推荐）

环境要求：**macOS 14+**、**Node.js 22+** 与 **Xcode 命令行工具**（`xcode-select --install`，无需完整版 `Xcode.app`）。

**Claude Desktop**（`~/Library/Application Support/Claude/claude_desktop_config.json`）或 **Cursor**（`~/.cursor/mcp.json`）：

```json
{
  "mcpServers": {
    "opendive": {
      "command": "npx",
      "args": ["-y", "opendive-mcp", "--read-only"]
    }
  }
}
```

**Claude Code：**

```bash
claude mcp add opendive -- npx -y opendive-mcp --read-only
```

验证观察与权限状态无误后，去掉 `--read-only` 即可启用点击/输入/切窗。终端与脚本引擎默认仍保持拦截，除非显式传入 `--allow-terminal`。

### 分发与 Registry 链接

- **Official MCP Registry：** `io.github.tony-sha/opendive`（清单 [`server.json`](../server.json)，由 [`.github/workflows/publish-mcp-registry.yml`](../.github/workflows/publish-mcp-registry.yml) 通过 GitHub OIDC 与 Cosign 校验后的 `mcp-publisher` 自动发布）
- **npm 包：** [`opendive-mcp@1.1.0`](https://www.npmjs.com/package/opendive-mcp)
- **Glama 目录与 Inspector：** [glama.ai/mcp/servers/tony-sha/opendive](https://glama.ai/mcp/servers/tony-sha/opendive)
- **开源仓库：** [github.com/tony-sha/opendive](https://github.com/tony-sha/opendive)（MIT 协议）

### 源码本地验证

```bash
git clone https://github.com/tony-sha/opendive.git
cd opendive
npm ci
npm run build:server
node ./dist-server/mcp/cli.js --help
npm run eval          # 16 场景离线确定性基准（< 2 秒，零费用）
```

---

## 7. 坦诚局限与已知取舍

- **当前仅支持 macOS 14+ Apple Silicon（`arm64`）。** `ScreenCaptureKit` 流采集与发行包目前只面向 Apple Silicon 的 macOS 14+；非 macOS 默认明确报错，除非显式传 `--platform sandbox`。
- **桌面 `.dmg` 仍为 ad-hoc 签名，尚未 Apple 公证。** 浏览器下载 `.dmg` 安装后首次启动需执行一次 `xattr -cr /Applications/OpenDive.app` 解除隔离属性；通过 `npx -y opendive-mcp` 启动则因本地 `swiftc` 编译天然无此问题。
- **macOS 15+ 权限缓存需重启宿主。** 在「系统设置 → 隐私与安全性」给 Claude Desktop / Cursor / 终端授予「录屏与系统录音」与「辅助功能」后，必须**重启宿主应用**以刷新 TCC 缓存。
- **截图像素无法脱敏。** 正则脱敏仅覆盖文本字段（窗口标题、AX 文本/值、SoM 摘要、历史记录）；开启 `includeImage: true` 后返回的截图像素无法做正则打码。
- **首次 `npx` 需要 Xcode 命令行工具。** 后台首次编译期间，`opendive_permissions` 会返回 `engineStatus: "compiling"` 提示稍后重试。
- **AX 遍历上限与 `keyup` 边界。** 为避免超大应用卡顿，AX 树遍历设有预算（`maxVisited = 4000`、`maxDepth = 48`、`limit = 40`、动作解析预算 `0.12s`）。如第 4.1 节所述，`keyup` 当前仍过 Privacy Shield，紧急解锁请统一使用 `opendive_stop` / `release`。
