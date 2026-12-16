<div align="center">
  <img src="docs/assets/icon.png" alt="OpenDive Blossom 图标" width="128" height="128" />

  <h1>OpenDive</h1>
  <p><strong>面向 macOS 的实时桌面操控与液态玻璃悬浮 AI 助手</strong></p>
  <p>零依赖自包含独立菜单栏应用 · Set-of-Mark 精准定位 · 水墨悬浮标注 · 5 大来源动态模型发现</p>

  <p>
    <a href="./README.md"><img src="https://img.shields.io/badge/lang-English-0ea5e9?style=flat-square" alt="English" /></a>
    <a href="./README.zh-CN.md"><img src="https://img.shields.io/badge/lang-%E7%AE%80%E4%BD%93%E4%B8%AD%E6%96%87-38bdf8?style=flat-square" alt="简体中文" /></a>
    <a href="https://github.com/tony-sha/opendive/releases/latest"><img src="https://img.shields.io/github/v/release/tony-sha/opendive?label=%E4%B8%8B%E8%BD%BD%20.dmg&color=10b981&style=flat-square" alt="最新发布" /></a>
    <img src="https://img.shields.io/badge/macOS-14%2B%20Apple%20Silicon-1e293b?style=flat-square" alt="macOS 14+ Apple Silicon" />
  </p>

  <p>
    <strong><a href="https://github.com/tony-sha/opendive/releases/latest">下载 OpenDive-v0.1.0-arm64.dmg（GitHub Releases）</a></strong>
    &nbsp;·&nbsp;
    <a href="#安装方式">安装方式</a>
    &nbsp;·&nbsp;
    <a href="#核心能力">核心能力</a>
    &nbsp;·&nbsp;
    <a href="docs/REVERSE_ENGINEERING.md">逆向架构规范</a>
  </p>
</div>

---

**OpenDive (`opendive`)** 是 **OpenAI Skydive (`com.openai.sky.dive`)** 的开源跨平台净室复刻与增强实现。它将原生 Swift/AppKit macOS 菜单栏托管与 Liquid Glass 悬浮叠加层，和流式行级操控 DSL、Set-of-Mark (`#N`) 视觉元素标注以及 Web 控制中心融为一体。

## 界面预览

<p align="center">
  <img src="docs/assets/overlay-preview.png" alt="OpenDive 液态玻璃浮窗与水墨标注预览" width="100%" />
</p>
<p align="center"><em>Liquid Glass 悬浮指令条（<code>Ctrl+Space</code> 全局呼出）、水墨高亮笔迹、磨砂玻璃批注标签与指针实时合成。</em></p>

| 控制中心与 4 项隐私权限体检 | 5 大来源模型发现与双模型设置 |
| :---: | :---: |
| <img src="docs/assets/console-preview.png" alt="OpenDive 控制中心" width="100%" /> | <img src="docs/assets/settings-preview.png" alt="OpenDive 设置面板" width="100%" /> |

---

## 核心能力

- **真正零依赖的独立 macOS 菜单栏 App（`OpenDive.app`）**：
  - 全自包含分发包：内置 `arm64` Node.js 运行时、已构建的前端控制台与服务端，以及原生 `opendive-mac-bridge`（`ScreenCaptureKit` + `AXUIElement` + `CGEvent`）。
  - 内建 `LocalServerSupervisor` 自动托管本地服务启停与崩溃自拉起，支持开机自启（LaunchAgent）、菜单栏一键分组切换模型，状态数据持久化至 `~/Library/Application Support/OpenDive/state.json`。
- **Liquid Glass 悬浮交互与水墨叠加层**：
  - 在 macOS 任意界面按 **`Control + Space`** 随时呼出/收起悬浮指令条，搭载 60 FPS 动态 **Blossom Orb** 状态球。
  - 支持水墨画笔（`pen1`）、高亮笔刷（`bg`）、磨砂玻璃标注卡片（悬停 `×` 单条清除）与径向**高危操作确认环**（`confirm MILLISECONDS X,Y`）。
  - 硬件级优先**隐私保护盾**（密码管理器 Bundle ID 黑名单、无痕/安全输入检测、物理移动鼠标立即让权、`Esc` 清除标注、**连按两次 `Esc`** 紧急急停），并支持可选的持续语音实时操控。
- **Set-of-Mark (`#N`) 精准点击 + 前景窗口智能裁剪放大**：
  - 自动为前台应用可交互控件生成 `#N` 编号标签（支持 `click #3`、`type #5 "..."` 等精准动作），并对前景窗口进行智能裁剪放大，显著提升小控件识别与点击精度。
- **5 大来源动态模型发现 + 快慢双模型自动升级**：
  - 自动扫描并聚合 **ChatGPT**、**Claude**、**AGY (Antigravity / Gemini)**、**DeepSeek** 与 **Magpie** 网关可用模型。
  - 支持快慢双模型协作（`fastProvider` → 失败或确认节点自动升级至高精度 `provider`），并提供 `Drive`（操控）、`Guide`（仅引导）、`Background`（后台）、`Dry-Run`（演练）四种执行模式。
- **本地可复用宏工作流 + 4 项权限体检向导 + 中英文双语界面**：
  - 将多步操作沉淀为 `0ms` 本地复用的**快捷宏（Macros）**，支持语音/文本触发一键回放（`/api/macros`）。
  - 内置 **4 项 macOS 隐私权限体检向导**（屏幕录制、辅助功能、麦克风、语音识别），一键跳转对应系统设置面板，并支持**简体中文 / English** 界面、语音识别与状态播报全链路同步切换。

---

## 安装方式

### 方式一：直接下载 `.dmg`（推荐，无需 Xcode 和 Node.js）

1. 前往 **[GitHub Releases](https://github.com/tony-sha/opendive/releases/latest)** 下载 **`OpenDive-v0.1.0-arm64.dmg`**（支持 Apple Silicon `arm64`，macOS 14+）。
2. 双击打开 `.dmg`，将 **`OpenDive.app`** 拖入 **`Applications`（应用程序）** 文件夹。
3. **首次打开 Gatekeeper 放行说明（重要）**：
   > **提示：** 当前版本使用本地开发证书签名，尚未经过 Apple 公证（Notarization）。从浏览器下载后首次打开时，macOS Gatekeeper 可能会拦截并提示「无法验证开发者」或「已损坏」。
   >
   > 请在「终端（Terminal）」中执行一次以下命令解除隔离属性后再打开：
   > ```bash
   > xattr -cr /Applications/OpenDive.app
   > ```
4. 双击打开 **`/Applications/OpenDive.app`**，在 Web 控制中心（`http://127.0.0.1:8765`）的权限向导指引下前往 **「系统设置 → 隐私与安全性」** 授予以下权限：
   - **录屏与系统录音**、**辅助功能** *（实时桌面视觉感知与键鼠操控必需）*
   - **麦克风**、**语音识别** *（可选，用于悬浮条实时语音指令）*

---

### 方式二：从源码编译

在 macOS 上编译全自包含 `.app` 与 `.dmg` 仅需 **Xcode 命令行工具**（`xcode-select --install`，**无需安装完整版 `Xcode.app`**）和 **Node.js 20+**：

```bash
git clone https://github.com/tony-sha/opendive.git
cd opendive
npm install
npm run build
npm test

# 打包全自包含 OpenDive.app 与 native/macos/build/OpenDive-v0.1.0-arm64.dmg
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

## 跨平台沙箱、CLI 与 MCP Server

除原生 macOS 应用外，OpenDive 还内置交互式虚拟桌面沙箱、Linux X11 / Windows 适配器以及 JSON-RPC 2.0 Stdio MCP Server（`npm run mcp`）：

```bash
# 零密钥运行 CLI 沙箱演示
npm run demo

# 启动 Web 控制中心与 /realtime/od 实时服务
npm start
# 浏览器访问 http://127.0.0.1:8765

# 体检本机环境与已发现的可用模型来源
npx opendive doctor
```

---

## 快捷键与架构文档

- **`Control + Space`**：全局呼出 / 隐藏 Liquid Glass 悬浮指令条。
- **`Esc`**：一键清除桌面上的水墨标注。
- **连按两次 `Esc`**（1 秒内）或 **物理移动鼠标**：硬件级优先急停 / 让权。
- **完整逆向分析与协议文档**：请参阅 [docs/REVERSE_ENGINEERING.md](docs/REVERSE_ENGINEERING.md) 了解 `/realtime/od` 事件总线与 `settings.sock` NDJSON 协议细节。
