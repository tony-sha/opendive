<div align="center">
  <img src="docs/assets/icon.png" alt="OpenDive Blossom 图标" width="128" height="128" />

  <h1>OpenDive</h1>
  <p><strong>面向 macOS 的实时桌面操控与液态玻璃悬浮 AI 助手</strong></p>
  <p>零依赖自包含独立菜单栏应用 · 多屏 Liquid Glass HUD · 只读问屏 · 5 大来源动态模型发现</p>

  <p>
    <a href="./README.md"><img src="https://img.shields.io/badge/lang-English-0ea5e9?style=flat-square" alt="English" /></a>
    <a href="./README.zh-CN.md"><img src="https://img.shields.io/badge/lang-%E7%AE%80%E4%BD%93%E4%B8%AD%E6%96%87-38bdf8?style=flat-square" alt="简体中文" /></a>
    <a href="https://github.com/tony-sha/opendive/releases/latest"><img src="https://img.shields.io/github/v/release/tony-sha/opendive?label=%E4%B8%8B%E8%BD%BD%20.dmg&color=10b981&style=flat-square" alt="最新发布" /></a>
    <img src="https://img.shields.io/badge/macOS-14%2B%20Apple%20Silicon-1e293b?style=flat-square" alt="macOS 14+ Apple Silicon" />
  </p>

  <p>
    <strong><a href="https://github.com/tony-sha/opendive/releases/latest">下载最新版 macOS .dmg（GitHub Releases）</a></strong>
    &nbsp;·&nbsp;
    <a href="#安装方式">安装方式</a>
    &nbsp;·&nbsp;
    <a href="#核心能力">核心能力</a>
    &nbsp;·&nbsp;
    <a href="#cli-mcp-server-与-homebrew">CLI 与 MCP</a>
    &nbsp;·&nbsp;
    <a href="docs/REVERSE_ENGINEERING.md">逆向架构规范</a>
  </p>
</div>

---

**OpenDive (`opendive`)** 是 **OpenAI Skydive (`com.openai.sky.dive`)** 的开源跨平台净室复刻与增强实现。它将原生 Swift/AppKit macOS 菜单栏托管与 Liquid Glass 悬浮叠加层，和流式行级操控 DSL、Set-of-Mark (`#N`) 视觉定位、只读问屏以及 5-Tab Web 控制中心融为一体。

## 界面预览

<p align="center">
  <img src="docs/assets/overlay-preview.png" alt="OpenDive 液态玻璃浮窗与水墨标注预览" width="100%" />
</p>
<p align="center"><em>Liquid Glass 悬浮指令条（<code>Ctrl+Space</code> 全局呼出）、水墨高亮笔迹、磨砂玻璃批注卡片与指针实时合成。</em></p>

| 5-Tab 控制中心与 4 项隐私权限体检 | 5 大来源模型发现与三档批准策略设置 |
| :---: | :---: |
| <img src="docs/assets/console-preview.png" alt="OpenDive 控制中心" width="100%" /> | <img src="docs/assets/settings-preview.png" alt="OpenDive 设置与三档批准策略" width="100%" /> |

---

## 核心能力

### 1. 原生 macOS Liquid Glass HUD 与多屏体验
- **零依赖独立菜单栏 App（`OpenDive.app`）**：内置 `arm64` Node.js 运行时、已构建的 5-Tab 控制台与服务端，以及原生 `opendive-mac-bridge`（`ScreenCaptureKit` + `AXUIElement` + `CGEvent`）；内建 `LocalServerSupervisor` 崩溃自拉起、开机自启、菜单栏分组切模型与**一键检查更新**。
- **纯图标菜单栏 & 零隐式开麦**：极简菜单栏图标仅在主动语音聆听时亮起红点提示，绝不在后台隐式激活麦克风。
- **多显示器智能跟随 & 30 秒新手引导**：`Control + Space` 悬浮指令条与叠加层自动跟随当前活动窗口所在显示器；首次启动提供 30 秒 3 步新手引导卡。
- **原地圆形 Confirm 确认环 & 三档批准策略**：在高危操作坐标原地弹出径向 `ConfirmRingPanel` 倒计时确认环，并支持三档安全策略：**请求批准**、**帮我批准** *（默认）*、**完全访问权限**。
- **平滑 AI 虚拟光标、可单条清除标注卡 & 实时进度胶囊**：带实时动作胶囊的平滑 `AgentCursorPanel`、支持悬停单点 `×` 清除并连带清理水墨引线的磨砂标注卡，以及执行态迷你进度胶囊（支持**暂停 / 继续 / 中途改口令 Steer**）。

### 2. 零快捷键语音与指令输入体验
- **高效键盘流与补全**：`↑` / `↓` 翻阅历史指令、`Tab` 一键采纳幽灵灰字「猜你想问」建议、`/` 触发斜杠宏自动补全。
- **手动改字 + 语音增量混编 & 停顿自动语义纠偏**：支持文字编辑与语音口述无缝叠加；语音停顿间自动完成口语纠偏（例如 *「帮我打开备忘录，不不不，还是打开日历吧」* → 自动整理为 *「打开日历」*）。
- **脱敏剪贴板感知**：按需读取剪贴板上下文，并自动对密钥/Token 等高敏片段做脱敏处理。

### 3. 只读问屏（`? ...` / `问：...`）
- 在指令前加上 `? `、`问：`、`/ask ` 或 `ask: `，即可在不移动鼠标、不干扰当前窗口的情况下直接看屏回答。
- 回答内容将弹出悬浮可一键复制的 `AskResultPanel` 结果卡片。

### 4. 操控准确率、速度引擎与安全护栏
- **Set-of-Mark (`#N`) + Frame Diff 画面差分自愈 + 2× 局部放大精定位**：自动标记前台控件 `#N` 编号，通过画面差分检测卡顿自愈，并对目标区域进行 2× 局部放大精定位。
- **无焦点浏览器轻通道 & 原生 AX 语义直操**：支持 Chrome / Arc / Safari 无焦点标签页感知与轻通道操控，结合 `AXUIElement` 语义直操及 `CGEvent` 独立修饰键隔离（彻底避免 Cmd/Shift 粘连）。
- **抓屏前前置屏蔽护栏 & 防 CSRF 本地服务**：密码管理器、无痕窗口与自定义屏蔽应用会在**截图发生前**前置拦截，本地 HTTP/WebSocket 接口强制校验来源防跨站 CSRF。

### 5. 本地零依赖 SQLite 历史、看板与定时宏
- **内置 `node:sqlite` 零 C++ 依赖历史库**：落库记录全部任务与 320px 步骤缩略图时间线回放，支持**无痕会话开关**与按关键词定向清理历史。
- **真实 Token & 耗时模型性价比看板**：在 **Stats** 标签页直观对比各模型实际延迟、Token 消耗与成功率。
- **0ms 一键存为宏 & 轻量定时调度**：将常用任务一键保存为 0ms 本地回放宏，支持 `/` 斜杠别名与定时周期调度。

---

## 安装方式

### 方式一：直接下载 `.dmg`（推荐，无需 Xcode 和 Node.js）

1. 前往 **[GitHub Releases](https://github.com/tony-sha/opendive/releases/latest)** 下载 **`OpenDive-v0.2.0-arm64.dmg`**（或最新 Release，支持 Apple Silicon `arm64`，macOS 14+）。
2. 双击打开 `.dmg`，将 **`OpenDive.app`** 拖入 **`Applications`（应用程序）** 文件夹。
3. **首次打开 Gatekeeper 放行说明（重要）**：
   > **提示：** 当前版本使用本地证书签名，尚未经过 Apple 公证（Notarization）。从浏览器下载后首次打开时，macOS Gatekeeper 可能会拦截并提示「无法验证开发者」或「已损坏」。
   >
   > 请在「终端（Terminal）」中执行一次以下命令解除隔离属性后再打开：
   > ```bash
   > xattr -cr /Applications/OpenDive.app
   > ```
4. 双击打开 **`/Applications/OpenDive.app`**，在控制中心（`http://127.0.0.1:8765`）权限向导指引下前往 **「系统设置 → 隐私与安全性」** 授予权限：
   - **录屏与系统录音**、**辅助功能** *（实时桌面视觉感知与键鼠操控必需）*
   - **麦克风**、**语音识别** *（可选，用于悬浮条实时语音指令）*

### 方式二：Homebrew Cask 安装

```bash
# 从本仓库 Formula 本地安装
brew install --cask ./packaging/homebrew/opendive.rb

# 若首次启动被 Gatekeeper 拦截，执行一次解除隔离属性：
xattr -cr /Applications/OpenDive.app
```

### 方式三：从源码编译

在 macOS 上编译全自包含 `.app` 与 `.dmg` 仅需 **Xcode 命令行工具**（`xcode-select --install`，**无需安装完整版 `Xcode.app`**）和 **Node.js 22+**（或 20+）：

```bash
git clone https://github.com/tony-sha/opendive.git
cd opendive
npm install
npm run build
npm test
npm run test:smoke

# 打包全自包含 OpenDive.app 与 native/macos/build/OpenDive-v<version>-arm64.dmg
# 加上 OPENDIVE_INSTALL_APP=1 可同时自动安装到 /Applications/OpenDive.app
OPENDIVE_INSTALL_APP=1 npm run mac:dmg
```

#### 开发者调试运行与正式 `Developer ID Application` 签名/公证

```bash
# 开发模式启动（拉起本地服务 + 原生悬浮窗）
OPENAI_API_KEY="sk-..." npm run mac:start

# 使用正式 Developer ID Application 证书开启 Hardened Runtime 并提交 Apple 公证
OPENDIVE_CODESIGN_IDENTITY="Developer ID Application: Your Name (TEAMID)" \
OPENDIVE_NOTARIZE_PROFILE="opendive-notary" \
OPENDIVE_INSTALL_APP=1 \
npm run mac:dmg
```

公证凭证可通过 `xcrun notarytool store-credentials "opendive-notary" --apple-id ... --team-id ... --password ...` 预先存入钥匙串。`native/macos/build-mac.sh` 会自动为内置 `Contents/Helpers/node` 附加最小 JIT Entitlements（`native/macos/node-entitlements.plist`），并严格通过 `codesign --verify --deep --strict` 校验。

---

## CLI、MCP Server 与 Homebrew

除原生 macOS 应用外，OpenDive 还内置交互式虚拟桌面沙箱、Linux X11 / Windows 适配器、`doctor --fix` 自检自愈、E2E 冒烟套件以及 **12 项工具的 JSON-RPC 2.0 MCP Server**：

```bash
# 零密钥运行 CLI 沙箱演示
npm run demo

# 启动 5-Tab Web 控制中心与 /realtime/od 实时服务
npm start
# 浏览器访问 http://127.0.0.1:8765

# 体检本机环境、模型来源、0600 密钥文件权限与失效 socket（支持自动修复）
npx opendive doctor
npx opendive doctor --fix

# 运行自动化 E2E 冒烟验证
npm run test:smoke

# 启动 12 项工具的 JSON-RPC 2.0 Stdio MCP Server
npx opendive mcp
```

**内置 MCP 工具（`opendive mcp`）**：`opendive_observe`、`opendive_prompt`、`opendive_execute_dsl`、`opendive_annotate`、`opendive_clear_annotations`、`opendive_stop`、`opendive_som_inspect`、`opendive_ask_screen`、`opendive_list_macros`、`opendive_run_macro`、`opendive_history_query`、`opendive_browser_tabs`。

---

## 快捷键与架构文档

- **`Control + Space`**：全局呼出 / 隐藏 Liquid Glass 悬浮指令条。
- **`↑` / `↓`**、**`Tab`**、**`/`**：翻阅历史指令、采纳幽灵灰字补全、斜杠宏快捷唤起。
- **`? ...` / `问：...`**：零鼠标干扰只读问屏。
- **`Esc`**：一键清除桌面上的水墨标注。
- **连按两次 `Esc`**（1 秒内）或 **物理移动鼠标**：硬件级优先急停 / 让权。
- **完整逆向分析与协议文档**：请参阅 [docs/REVERSE_ENGINEERING.md](docs/REVERSE_ENGINEERING.md) 了解 `/realtime/od` 事件总线与 `settings.sock` NDJSON 协议细节。
