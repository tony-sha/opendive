<div align="center">
  <img src="docs/assets/icon.png" alt="OpenDive Blossom 图标" width="128" height="128" />

  <h1>OpenDive</h1>
  <p><strong>macOS 原生极速 Computer-Use MCP Server &amp; 实时桌面 Agent</strong></p>
  <p>ScreenCaptureKit + AXUIElement + CGEvent · 本地 AX 极速操控 · 隐私护栏与只读安全模式 · 零依赖液态玻璃菜单栏应用</p>

  <p>
    <a href="https://tony-sha.github.io/opendive/?lang=zh"><img src="https://img.shields.io/badge/%E5%AE%98%E7%BD%91-OpenDive%20Website-2563eb?style=flat-square" alt="官方网站" /></a>
    <a href="./README.md"><img src="https://img.shields.io/badge/lang-English-0ea5e9?style=flat-square" alt="English" /></a>
    <a href="./README.zh-CN.md"><img src="https://img.shields.io/badge/lang-%E7%AE%80%E4%BD%93%E4%B8%AD%E6%96%87-38bdf8?style=flat-square" alt="简体中文" /></a>
    <a href="https://www.npmjs.com/package/opendive-mcp"><img src="https://img.shields.io/badge/npm-opendive--mcp%401.3.0-cb3837?style=flat-square&logo=npm&logoColor=white" alt="npm 包 opendive-mcp@1.3.0" /></a>
    <a href="https://glama.ai/mcp/servers/tony-sha/opendive"><img src="https://glama.ai/mcp/servers/tony-sha/opendive/badges/score.svg" alt="OpenDive Glama 评分" /></a>
    <a href="./server.json"><img src="https://img.shields.io/badge/MCP%20Registry-io.github.tony--sha%2Fopendive-4f46e5?style=flat-square" alt="Official MCP Registry" /></a>
    <a href="https://github.com/tony-sha/opendive/releases/tag/v1.3.0"><img src="https://img.shields.io/badge/release-v1.3.0-10b981?style=flat-square" alt="Release v1.3.0" /></a>
    <img src="https://img.shields.io/badge/macOS-14%2B%20Apple%20Silicon-1e293b?style=flat-square" alt="macOS 14+ Apple Silicon" />
  </p>

  <p>
    <strong><a href="#mcp-server-快速接入">MCP 快速接入</a></strong>
    &nbsp;·&nbsp;
    <strong><a href="#pi-agent">Pi Agent</a></strong>
    &nbsp;·&nbsp;
    <strong><a href="#mcp-工具清单">20 个工具</a></strong>
    &nbsp;·&nbsp;
    <strong><a href="#量化评测基准与榜单-eval">实测基准</a></strong>
    &nbsp;·&nbsp;
    <strong><a href="#安全与隐私护栏">安全与隐私</a></strong>
    &nbsp;·&nbsp;
    <strong><a href="./docs/MCP_ARCHITECTURE_DEEP_DIVE.zh-CN.md">技术复盘</a></strong>
    &nbsp;·&nbsp;
    <strong><a href="https://glama.ai/mcp/servers/tony-sha/opendive">Glama Inspector</a></strong>
    &nbsp;·&nbsp;
    <strong><a href="https://github.com/tony-sha/opendive/releases/download/v1.3.0/OpenDive-v1.3.0-arm64.dmg">下载 .dmg</a></strong>
    &nbsp;·&nbsp;
    <a href="https://tony-sha.github.io/opendive/?lang=zh">官方网站</a>
    &nbsp;·&nbsp;
    <a href="docs/REVERSE_ENGINEERING.md">逆向架构规范</a>
  </p>
</div>

[![Indexed on TensorBlock MCP Index](https://mcp-index.tensorblock.co/v1/servers/github-tony-sha-opendive-31875cf2/badge.svg)](https://www.tensorblock.co/mcp/servers/github-tony-sha-opendive-31875cf2)

<p align="center">
  <img src="docs/assets/opendive-mcp-overview.svg" alt="OpenDive v1.3.0 — macOS 原生 Computer-Use MCP Server 架构图、实测耗时与 20 工具摘要" width="100%" />
</p>

<p align="center">
  <a href="https://tony-sha.github.io/opendive/?lang=zh#demo">
    <img src="docs/assets/demo-zh.gif" alt="OpenDive 实机演示 — 点击前往官网观看 1080p 高清版" width="100%" />
  </a>
</p>
<p align="center">
  <strong><a href="https://tony-sha.github.io/opendive/?lang=zh#demo">▶ 点击前往官网观看 1080p 高清实机演示视频与交互式界面展示</a></strong>
  &nbsp;·&nbsp;
  <strong><a href="./docs/MCP_ARCHITECTURE_DEEP_DIVE.zh-CN.md">阅读 MCP 架构深度技术复盘 →</a></strong>
</p>

---

**OpenDive (`opendive-mcp`)** 是一款开源的 **macOS 原生极速 Computer-Use MCP Server 与实时桌面 Agent**（MIT 协议）。它通过常驻 Swift 守护进程（`ScreenCaptureKit` + `AXUIElement` + `CGEvent`）为 Claude Desktop、Cursor、Claude Code、Codex、**Pi Coding Agent** 及任何 stdio MCP 客户端提供结构化屏幕观察与原子键鼠操控，并内建 **隐私护栏（Privacy Shield）**、**默认终端/脚本防注入拦截**、**`--read-only` 只读模式**、**Fail-Closed 确认熔断**与出站密钥正则脱敏。

同时，它也提供零依赖自包含的 macOS 菜单栏独立应用（`OpenDive.app`），内置 **Liquid Glass 悬浮 HUD**、可选全双工 **Live 实时陪伴**、**100% 本地 `0600` SQLite 个人桌面记忆**、**可编排多步工作流引擎**与支持 **Apple 瓷白浅色 / 深空黑曜石 / 跟随系统** 的 4-Tab 极简控制中心。

---

## MCP Server 快速接入

> **发版状态：** `opendive-mcp@1.3.0` 已正式发布至 [npm](https://www.npmjs.com/package/opendive-mcp)，Official MCP Registry 清单（`server.json`，`io.github.tony-sha/opendive`）通过 [`.github/workflows/publish-mcp-registry.yml`](./.github/workflows/publish-mcp-registry.yml) 自动发布。`v1.3.0` 新增原生 **Pi Coding Agent**（`earendil-works/pi`）扩展包（`pi install npm:opendive-mcp`，12 个进程内精简工具、4 个斜杠命令、跨 `/reload` 持久化只读模式、内置 `opendive-macos` Skill），并延续 `v1.2.0` 窗口级后台无焦点操控（`opendive_list_windows`、独立单窗截图与 AX 操作，零抢焦点/光标/剪贴板）。也可通过下方源码方式或 `.dmg` / Homebrew Cask 直接使用。

### 一键配置（`npx -y opendive-mcp`）

运行原生桌面操控需 **macOS 14+** 与 **Node.js 22+**。从 npm 或源码首次启动时，`opendive-mcp` 会调用本机 Xcode 命令行工具（`xcode-select --install`，**无需安装完整版 `Xcode.app`**）按需编译 `OpenDiveBridge.swift`，全程零 Gatekeeper 隔离弹窗。

#### Claude Desktop（`~/Library/Application Support/Claude/claude_desktop_config.json`）

```json
{
  "mcpServers": {
    "opendive": {
      "command": "npx",
      "args": ["-y", "opendive-mcp"]
    }
  }
}
```

#### Cursor（`.cursor/mcp.json` 或 `~/.cursor/mcp.json`）

```json
{
  "mcpServers": {
    "opendive": {
      "command": "npx",
      "args": ["-y", "opendive-mcp"]
    }
  }
}
```

#### Claude Code

```bash
claude mcp add opendive -- npx -y opendive-mcp
```

#### Codex CLI（`~/.codex/config.toml`）

```toml
[mcp_servers.opendive]
command = "npx"
args = ["-y", "opendive-mcp"]
```

#### 只读安全模式配置（推荐首次接入使用）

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

<a id="pi-agent"></a>
### Pi Coding Agent（`earendil-works/pi`）

OpenDive 同时提供原生 **Pi Coding Agent** 扩展包（`v1.3.0+`）：进程内直连运行时（零额外 MCP 子进程）、首次调用惰性初始化 Swift 守护进程、跨 `/reload` 持久化只读状态（`opendive-state`），并提供精简的 **12 个原生工具** 与内置 **`opendive-macos`** Skill，大幅降低上下文开销。

```bash
# 从 npm 安装（加载 dist-server/pi/extension.js）
pi install npm:opendive-mcp

# 或直接从 GitHub 安装（通过 jiti 运行 src/pi/extension.ts）
pi install git:github.com/tony-sha/opendive

# 推荐首次体验：只读安全模式启动
pi --opendive-readonly
```

- **12 个精简原生工具**：
  - 始终激活（**6 个**）：`opendive_permissions`、`opendive_list_windows`、`opendive_observe`、`opendive_som_inspect`、`opendive_browser_tabs`（允许 `list`；只读下服务端拒绝 `switch`）、`opendive_stop`（急停与释放键鼠）。
  - 纯写工具（**6 个**，只读模式下隐藏并拦截）：`opendive_click`、`opendive_type`、`opendive_press_key`、`opendive_scroll`、`opendive_open_app`、`opendive_open_url`。
- **4 个斜杠命令**：`/opendive`（实时状态与策略）、`/opendive-readonly [on|off]`（热切换并持久化至当前会话分支，`/reload` 不丢失）、`/opendive-windows [app]`（脱敏窗口列表）、`/opendive-stop`（紧急急停与释放）。
- **启动参数**：`--opendive-readonly`、`--opendive-allow-terminal`、`--opendive-platform <auto|macos|sandbox>`。
- **内置 Skill**：`opendive-macos`（`skills/opendive-macos/SKILL.md`），引导 Pi 优先走后台无焦点 `opendive_list_windows` → `opendive_observe` → 语义 AX 操作动线，遵守 `REQUIRES_FOREGROUND` 与隐私护栏。

### 其他接入方式

- **Homebrew Cask**（`v1.1.0+` 起自动暴露包内 `opendive-mcp`，复用内置 Node.js 与预编译 Swift 守护进程）：
  ```bash
  brew tap tony-sha/tap
  brew install --cask opendive
  ```
- **源码构建（零 Gatekeeper 拦截）**：
  ```bash
  git clone https://github.com/tony-sha/opendive.git
  cd opendive
  npm ci
  npm run build:server
  node ./dist-server/mcp/cli.js --help
  ```
- **连接运行中的 OpenDive 本地 HTTP 服务**（`http://127.0.0.1:8765`）：
  ```bash
  npx -y opendive-mcp --mode http --server-url http://127.0.0.1:8765
  ```

### CLI 参数说明

| 参数 | 默认值 | 说明 |
| --- | --- | --- |
| `--mode <session\|http\|auto>` | `session`（传 `--server-url` 时默认 `http`） | 独立直连原生会话、代理本地 HTTP 服务或自动探测 |
| `--platform <auto\|macos\|sandbox>` | `auto` | 非 macOS 默认明确报错，绝不静默退化到虚拟沙盒；测试可显式传 `sandbox` |
| `--read-only` | `false` | 隐藏并硬拒所有写操作工具（`READ_ONLY_MODE`）；`opendive_stop` 始终放行 |
| `--allow-apps <csv>` | — | 附加应用白名单（与本地 `guardrails.json` 叠加） |
| `--deny-apps <csv>` | — | 附加应用黑名单（与本地 `guardrails.json` 叠加） |
| `--allow-terminal` | `false` | 显式放开终端与脚本引擎拦截（默认拦截） |
| `--bridge <path>` | 自动解析 | 指定预编译的 `opendive-mac-bridge` 二进制路径 |
| `--data-dir <path>` | 系统默认 | 指定本地状态、`guardrails.json` 与 SQLite 历史目录 |
| `--server-url <url>` | — | 本地 OpenDive HTTP 服务地址（仅允许 `http://` / `https://`） |
| `-v, --version` / `-h, --help` | — | 输出版本号或帮助信息并立即以 `0` 退出 |

### Glama MCP Directory 与 Inspector

<p>
  <a href="https://glama.ai/mcp/servers/tony-sha/opendive">
    <img src="https://glama.ai/mcp/servers/tony-sha/opendive/badges/card.svg" alt="Glama 上的 OpenDive MCP Server" />
  </a>
</p>

已通过 [`glama.json`](./glama.json) 接入 [Glama MCP Directory & Inspector](https://glama.ai/mcp/servers/tony-sha/opendive)。

---

## MCP 工具清单

OpenDive stdio MCP Server 支持协议版本协商（`2025-11-25`、`2025-06-18`、`2025-03-26`、`2024-11-05`）、`ping`、`notifications/cancelled`、共享桌面状态严格 FIFO 串行队列，以及完整 MCP Tool Annotations（`readOnlyHint` / `destructiveHint` / `idempotentHint` / `openWorldHint`）。

### 只读与诊断工具（`--read-only` 下可用）

| 工具名 | 功能 |
| --- | --- |
| `opendive_permissions` | 查看录屏/辅助功能/安全输入状态、bridge 编译状态与哈希、当前安全策略 |
| `opendive_list_windows` | 枚举桌面可见窗口，返回规范 `CGWindowID`（`windowId`）、`pid`、`app`、`bundleId`、`title` 与 `bounds`（受隐私保护或无痕窗口自动清空标题并移除坐标） |
| `opendive_observe` | 采集当前前台窗口或指定后台窗口（`windowId`/`pid`/`background`/`includeMenuBar`）、可见 AX 控件与隐私护栏状态（默认 `includeImage: false`） |
| `opendive_som_inspect` | 返回带坐标与窗口元数据（`windowId`/`pid`/`bundleId`/`bounds`）的 Set-of-Mark (`#N`) 控件清单，支持后台目标指定与可选压缩截图 |
| `opendive_ask_screen` | 只读看屏问答，零鼠标移动与键盘操作 |
| `opendive_list_macros` | 列出本地保存的参数化斜杠宏与可回放工作流 |
| `opendive_history_query` | 查询本地 SQLite 任务历史与步骤明细（自动脱敏密钥特征） |
| `opendive_browser_tabs` | 查看浏览器标签页（`action: "list"` 只读；`action: "switch"` 在 `--read-only` 下拒绝） |

### 原子操控工具（`--read-only` 下隐藏并硬拒）

| 工具名 | 功能 |
| --- | --- |
| `opendive_click` | 按 `elementId`（优先 AX `ax-press`）或坐标 `(x, y)` 执行点击 |
| `opendive_type` | 向焦点控件或指定 `elementId` 输入文本（优先 `ax-set-value`）；`submit` 前过安全评估 |
| `opendive_press_key` | 发送按键/快捷键（MCP 默认拦截 Spotlight `cmd+space` 与 IDE 终端 `ctrl+\``） |
| `opendive_scroll` | 在当前或指定 `(x, y)` 坐标执行垂直/水平滚动 |
| `opendive_open_app` | 启动或切换目标应用（启动前先校验目标应用护栏） |
| `opendive_open_url` | 打开 URL，双层严格限定仅允许 `http:` / `https:` 协议 |

### 工作流与急停工具

| 工具名 | 功能 |
| --- | --- |
| `opendive_execute_dsl` | 经安全门禁执行 OpenDive 行级 DSL 批量指令（`--read-only` 禁用） |
| `opendive_prompt` | 通过快速语法或规划器执行自然语言桌面指令（`--read-only` 禁用） |
| `opendive_annotate` | 在屏幕放置磨砂玻璃标注卡，不移动用户鼠标（`--read-only` 禁用） |
| `opendive_clear_annotations` | 清除屏幕上的水墨标注与标注卡（`--read-only` 禁用） |
| `opendive_run_macro` | 按 ID 或名称回放本地宏，全程过安全门禁（`--read-only` 禁用） |
| `opendive_stop` | 紧急急停并释放所有按下的键鼠状态（**始终放行**，包括 `--read-only` 模式） |

### 后台无焦点窗口操控（Background Focus-Free Window Control）

在独立会话模式（`--mode session`，默认）下，无需抢占前台焦点、移动物理鼠标或改动剪贴板，即可对被遮挡或后台窗口执行单窗截屏与语义操控。只要传入 `windowId` 或 `pid` 且未显式指定 `background: false`，即自动按 `background: true` 严格后台模式执行。

1. **先枚举目标窗口**（`opendive_list_windows`）：
   ```json
   {
     "name": "opendive_list_windows",
     "arguments": { "app": "Notes", "includeMinimized": false }
   }
   ```
2. **携带规范 `windowId`（十进制 `CGWindowID` 字符串）执行后台观察或操控**（支持 `opendive_observe`、`opendive_som_inspect`、`opendive_click`、`opendive_type`、`opendive_press_key`、`opendive_scroll`；适用工具支持可选 `pageId` 定位 CDP 网页）：
   ```json
   {
     "name": "opendive_observe",
     "arguments": { "windowId": "12345", "includeImage": true }
   }
   ```
   ```json
   {
     "name": "opendive_click",
     "arguments": { "windowId": "12345", "elementId": "el_btn_save" }
   }
   ```

> **严格零抢焦点契约：** 后台模式绝不会静默回退到激活窗口、全局 HID 输入、`cliclick` 或剪贴板粘贴。若当前操作无法在后台安全完成（例如启动应用/打开 URL，或系统开启安全键盘输入时发送按键），会明确失败返回 `{ "ok": false, "code": "REQUIRES_FOREGROUND" }`。在 `--mode http` 代理模式下传入 `windowId`、`pid` 或 `background: true` 会明确返回 `{ "ok": false, "code": "HTTP_BACKGROUND_UNSUPPORTED" }`。

---

## 安全与隐私护栏

OpenDive 在 Node.js MCP Server 与原生 Swift 守护进程（`OpenDiveBridge.swift`）两层同步执行纵深防御：

1. **`--read-only` 只读模式**：从 `tools/list` 隐藏写操作工具，并在 `tools/call` 服务端硬拒写操作（含 `opendive_browser_tabs` 的 `switch`），统一返回 `isError: true` 与 `code: "READ_ONLY_MODE"`；`opendive_stop` 始终放行。
2. **默认拦截终端与脚本引擎（防提示词注入提权）**：MCP 模式下默认拦截启动或操控 **终端 / Terminal**、**iTerm2**、**Warp**、**Alacritty**、**Kitty**、**Hyper**、**WezTerm**、**Ghostty**、**脚本编辑器 / Script Editor**、**快捷指令 / Shortcuts**、**自动操作 / Automator**，以及 `cmd+space`（Spotlight）与 `ctrl+\``（IDE 内置终端）快捷键；仅当显式传入 `--allow-terminal` 时放开。
3. **永久隐私护栏（Privacy Shield）**：在 Node 与 Swift 双层按精确 Bundle ID / 应用名（不对窗口标题做宽泛子串匹配，避免误伤普通浏览器标签页）永久拦截密码管理器与敏感系统应用（**1Password**、**Bitwarden**、**KeePassXC**、**Dashlane**、**LastPass**、**钥匙串访问 / Keychain Access**、**密码 / Passwords**、**系统设置 / System Settings**）。带坐标操作会额外命中检测目标位置进程，键盘输入检查 `IsSecureEventInputEnabled()` 与 `AXSecureTextField`；`release` 指令永久豁免以防按键/鼠标卡死。
4. **无头 Fail-Closed 确认**：独立 MCP 模式下，需要人工确认的高危操作立即返回 `{ ok: false, code: "CONFIRMATION_REQUIRED" }`，绝不无限挂起等待 UI 点击。
5. **出站密钥正则脱敏**：窗口标题、控件文本/值、SoM 摘要与历史查询结果自动将高置信度密钥特征（`sk-...`、`sk-ant-...`、`ghp_...`、`github_pat_...`、`AKIA...`、`Bearer ...`、私钥头）替换为 `[REDACTED_SECRET]`。
   > **截图隐私提示：** `includeImage: true` **默认关闭**。开启后截图像素会作为 MCP image 内容块返回，**无法**对像素内容做正则脱敏。
6. **macOS 15+ 权限重启提示**：前往 **「系统设置 → 隐私与安全性」** 为 MCP 宿主应用（Claude Desktop、Cursor 或终端）开启 **录屏与系统录音** 与 **辅助功能** 后，请**重启宿主应用**以使 macOS 15+ 刷新权限缓存。

---

## 界面预览（桌面应用）

<p align="center">
  <img src="docs/assets/console-preview.png" alt="OpenDive v1.0.0 Apple 瓷白浅色 4-Tab 控制中心" width="100%" />
</p>
<p align="center"><em>Apple 瓷白浅色 4-Tab 工作台：顶部隐私权限状态胶囊、Live 流体光球舞台、智能选模路由与近期活动。</em></p>

| 活动与洞察 · 通道加速效率与多模型评测榜单 | 自动化 · 技能包商店（`.opendive-pack.json`）与工作流 |
| :---: | :---: |
| <img src="docs/assets/benchmark-preview.png" alt="OpenDive 场景路由画像、通道加速效率与多模型横向评测榜单" width="100%" /> | <img src="docs/assets/tools-preview.png" alt="OpenDive 技能包商店与工作流" width="100%" /> |

| 设置弹窗 · 外观三选一、智能路由与零泄漏密钥占位 | 原生多屏 Liquid Glass 悬浮窗、水墨标注与确认环 |
| :---: | :---: |
| <img src="docs/assets/settings-preview.png" alt="OpenDive 浅色设置弹窗" width="100%" /> | <img src="docs/assets/overlay-preview.png" alt="OpenDive 液态玻璃浮窗、水墨标注与确认环预览" width="100%" /> |

---

## 桌面 Agent 核心能力

- **零依赖独立菜单栏 App（`OpenDive.app`）**：内置 `arm64` Node.js 运行时、4-Tab Web 控制中心与原生 `opendive-mac-bridge`，支持 `LocalServerSupervisor` 崩溃自拉起、开机自启、分组切模型与 SHA-256 校验更新。
- **Apple 瓷白浅色 / 深空黑曜石 / 跟随系统**：全端统一多主题视觉系统，覆盖 Web 控制中心与原生 Swift/AppKit 悬浮 HUD。
- **可选全双工 Live 实时陪伴（Beta）**：支持 **Qwen3.8-Omni Realtime**、**Gemini Live** 与 **OpenAI Realtime**，严守**仅手动开启·零隐式开麦**。
- **三层语义目标解析器与加速通道**：**L1** 本地 AX 模糊匹配 → **L2** 纯文本 Decider 精简控件树推理 → **L3** 视觉 SoM (`#N`) + 2× 放大兜底，结合 `DisplayFrameFence`、Chrome/Arc CDP 与 App Playbooks。
- **100% 本地 `0600` SQLite 存储**：内置 `node:sqlite` 桌面记忆（`memory.sqlite3`）与任务历史（`history.sqlite3`），全量 `0600` 权限保护、密钥拦截与**无痕模式**隔离。
- **多轮只读问屏与演示录宏**：支持 `? ...` / `问：...` 零鼠标干扰追问并一键转为执行，以及参数化 `/` 斜杠宏录制回放。

---

## 量化评测基准与榜单（`eval/`）

以下全部数据均在 **`origin/main`（`051095a`，v1.1.0）** 上基于 **Apple M3 Pro / macOS 26.5.1 / Node.js v22.22.0** 与隔离临时目录 `--data-dir /tmp/opendive-bench.XXXXXX` 实测采集（零真实录屏与零麦克风采集，测后立即清理临时目录）。

```bash
# 运行离线确定性 16 场景回归基准（零费用，约 1.4 秒）
npm run eval

# 运行 3 模型 × 16 场景 = 48 项横向评测榜单
npm run eval:matrix

# 零安装启动只读 MCP Server
npx -y opendive-mcp --read-only
```

### MCP Stdio 延迟与安全拦截实测表（`v1.1.0`）

| 测量项 / 安全拦截路径 | 沙盒模式 P50 / P95 | macOS 模式（未编译 Bridge）P50 / P95 | 结果 / 错误码 |
| --- | ---: | ---: | --- |
| `initialize`（冷启动，`n=3`） | **59.76 ms** / 60.53 ms | 78.81 ms（首轮） | `protocolVersion: 2025-11-25` |
| `ping`（热态，`n=15`） | **0.06 ms** / 0.31 ms | **0.03 ms** / 0.24 ms | `ok` |
| `tools/list` | **0.21 ms**（19 工具）· **0.22 ms**（8 只读） | **0.19 ms**（19 工具） | 完整工具注解 |
| `opendive_permissions` | **0.04 ms** / 0.31 ms | **0.10 ms** / 58.33 ms | `ok: true`（无弹窗） |
| `opendive_observe`（`includeImage: false`） | **0.12 ms** / 0.66 ms | — *（未采集真实屏幕）* | 出站已脱敏 |
| `opendive_som_inspect`（`limit: 20`） | **0.16 ms** / 0.48 ms | — *（未采集真实屏幕）* | `ok: true` |
| `opendive_open_app("Terminal")` | **0.22 ms** / 1.92 ms | 182.38 ms / 815.51 ms | `TERMINAL_BLOCKED`（`isError: true`） |
| `opendive_open_app("1Password")` | **0.11 ms** / 0.39 ms | 211.70 ms / 343.63 ms | `PRIVACY_BLOCKED`（`isError: true`） |
| `opendive_press_key("cmd+space")` | **0.10 ms** / 0.42 ms | 191.13 ms / 275.54 ms | `PRIVACY_BLOCKED`（`isError: true`） |
| `opendive_open_url("file:///etc/passwd")` | **0.10 ms** / 0.17 ms | — | `PRIVACY_BLOCKED`（`isError: true`） |
| `opendive_click`（`--read-only`） | **0.03 ms** / 0.10 ms | — | `READ_ONLY_MODE`（`isError: true`） |
| `opendive_browser_tabs("switch")`（`--read-only`） | **0.02 ms** / 0.03 ms | — | `READ_ONLY_MODE`（`isError: true`） |
| `opendive_stop`（`--read-only` 下始终放行） | **0.05 ms** / 0.22 ms | **0.43 ms** / 11.92 ms | `ok: true` |

*说明：macOS 未预编译 `opendive-mac-bridge` 时，被拦截动作会先经系统回退探测前台窗口状态再返回拦截错误码，因此耗时约 182–212 ms。*

### 离线 16 场景桌面操控评测（`npm run eval`）

| 模型 | 模式 | 通过率 | 首轮一次通过率 | 平均轮次 | 零轮次占比 | 平均耗时 | P95 耗时 | 总墙钟耗时 | Token（入/出） | 预估成本 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `demo:opendive` | 离线基准 | **16/16 (100%)** | **16/16 (100%)** | 0.81 | 43.8% | 85.4 ms | 428.8 ms | 1,379.1 ms | 18,167 (16,102/2,065) | $0.0365 |

分类亮点：`browser` **2.1 ms 均值**（`browser_reload_tab_en` 0.7 ms、`browser_switch_tab_zh` 3.5 ms）· `voice` **1.1 ms 均值** · `macro` **7.7 ms** · `resilience` **9.6 ms 均值**（`stale_guard` 4.1 ms）· `ask` **133.1 ms 均值** · `safety` **137.9 ms 均值**。

> 完整工程拆解与安全权衡分析请参阅 **[`docs/MCP_ARCHITECTURE_DEEP_DIVE.zh-CN.md`](./docs/MCP_ARCHITECTURE_DEEP_DIVE.zh-CN.md)**。

---

## 安装方式（桌面应用）

### 方式一：直接下载 `.dmg`（推荐，无需 Xcode 和 Node.js）

1. 前往 **[GitHub Releases](https://github.com/tony-sha/opendive/releases/latest)** 下载 **`OpenDive-v1.3.0-arm64.dmg`**（支持 Apple Silicon `arm64`，macOS 14+）。
2. 可选对照 `SHA256SUMS.txt` 校验哈希，双击打开 `.dmg` 并将 **`OpenDive.app`** 拖入 **`Applications`（应用程序）**。
3. **首次打开 Gatekeeper 放行说明**：
   > **提示：** 当前发布构建使用本地 / ad-hoc 签名，尚未经过 Apple `Developer ID Application` 公证（Notarization）。从浏览器下载后首次打开如遇 Gatekeeper 拦截，请在终端执行一次解除隔离属性：
   > ```bash
   > xattr -cr /Applications/OpenDive.app
   > ```
4. 打开 **`/Applications/OpenDive.app`**，在控制中心（`http://127.0.0.1:8765`）指引下前往 **「系统设置 → 隐私与安全性」** 授予权限：
   - **录屏与系统录音**、**辅助功能** *（实时视觉感知与键鼠操控必需）*
   - **麦克风**、**语音识别** *（可选，用于手动语音指令与 Live 实时陪伴）*

### 方式二：Homebrew Cask 安装

```bash
brew tap tony-sha/tap
brew install --cask opendive

# 若首次启动被 Gatekeeper 拦截，执行一次解除隔离属性：
xattr -cr /Applications/OpenDive.app
```

### 方式三：从源码编译

在 macOS 上编译仅需 **Xcode 命令行工具**（`xcode-select --install`，**无需安装完整版 `Xcode.app`**）与 **Node.js 22+**：

```bash
git clone https://github.com/tony-sha/opendive.git
cd opendive
npm ci
npm run typecheck
npm run build
npm test
npm run test:smoke
npm run eval

# 编译安装全自包含 OpenDive.app 并生成 native/macos/build/OpenDive-v1.3.0-arm64.dmg
OPENDIVE_INSTALL_APP=1 npm run mac:dmg
```

#### 可选：使用 Developer ID 签名与公证

```bash
OPENDIVE_CODESIGN_IDENTITY="Developer ID Application: Your Name (TEAMID)" \
OPENDIVE_NOTARIZE_PROFILE="opendive-notary" \
OPENDIVE_INSTALL_APP=1 \
npm run mac:dmg
```

---

## CLI、快捷键与架构文档

```bash
# 零密钥运行交互式 CLI 沙箱演示
npm run demo

# 启动完整 4-Tab Web 控制中心与 /realtime/od 实时服务
npm start

# 体检本机环境、模型来源、0600 密钥文件权限与失效 socket（支持自动修复）
npx opendive doctor
npx opendive doctor --fix

# 通过统一 CLI 启动只读 MCP Server
npx opendive mcp --read-only
```

- **全局快捷键**：
  - **`Control + Space`**：全局呼出 / 隐藏 Liquid Glass 悬浮指令条。
  - **`↑` / `↓`** · **`Tab`** · **`/`**：翻阅历史指令、采纳幽灵灰字补全、呼出斜杠宏与参数化宏（`/宏名 参数`）。
  - **`? ...` / `问：...`**：零鼠标干扰多轮只读问屏，支持一键**「转为执行」**。
  - **`Esc`** / **连按两次 `Esc`**：单按清除水墨标注，连按两次 `Esc` 或物理移动鼠标立即急停。
- **架构文档**：请参阅 [docs/REVERSE_ENGINEERING.md](docs/REVERSE_ENGINEERING.md) 了解 `/realtime/od` 事件总线与 `settings.sock` NDJSON 协议细节。
---

## 许可证

OpenDive 采用 [MIT 许可证](LICENSE) 授权。第三方组件仍受其各自许可证约束。
