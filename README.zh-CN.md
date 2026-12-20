<div align="center">
  <img src="docs/assets/icon.png" alt="OpenDive Blossom 图标" width="128" height="128" />

  <h1>OpenDive</h1>
  <p><strong>面向 macOS 的实时桌面操控、全双工 Live 实时陪伴与液态玻璃悬浮 AI 助手</strong></p>
  <p>零依赖自包含独立菜单栏应用 · Apple 瓷白浅色 / 黑曜石深色多主题 · 本地桌面记忆 · 自适应智能路由 · 48 项横向评测</p>

  <p>
    <a href="https://tony-sha.github.io/opendive/?lang=zh"><img src="https://img.shields.io/badge/%E5%AE%98%E7%BD%91-OpenDive%20Website-2563eb?style=flat-square" alt="官方网站" /></a>
    <a href="./README.md"><img src="https://img.shields.io/badge/lang-English-0ea5e9?style=flat-square" alt="English" /></a>
    <a href="./README.zh-CN.md"><img src="https://img.shields.io/badge/lang-%E7%AE%80%E4%BD%93%E4%B8%AD%E6%96%87-38bdf8?style=flat-square" alt="简体中文" /></a>
    <a href="https://github.com/tony-sha/opendive/releases/tag/v1.0.2"><img src="https://img.shields.io/badge/release-v1.0.2-10b981?style=flat-square" alt="Release v1.0.2" /></a>
    <a href="https://github.com/tony-sha/opendive/releases/latest"><img src="https://img.shields.io/github/v/release/tony-sha/opendive?label=%E4%B8%8B%E8%BD%BD%20.dmg&color=0ea5e9&style=flat-square" alt="最新发布" /></a>
    <img src="https://img.shields.io/badge/macOS-14%2B%20Apple%20Silicon-1e293b?style=flat-square" alt="macOS 14+ Apple Silicon" />
  </p>

  <p>
    <strong><a href="https://tony-sha.github.io/opendive/?lang=zh">官方网站</a></strong>
    &nbsp;·&nbsp;
    <strong><a href="https://tony-sha.github.io/opendive/skydive-alternative/?lang=zh">对比 OpenAI Skydive</a></strong>
    &nbsp;·&nbsp;
    <strong><a href="https://github.com/tony-sha/opendive/releases/download/v1.0.2/OpenDive-v1.0.2-arm64.dmg">下载 OpenDive-v1.0.2-arm64.dmg</a></strong>
    &nbsp;·&nbsp;
    <a href="#v100-全新旗舰能力">v1.0.0 全新能力</a>
    &nbsp;·&nbsp;
    <a href="#安装方式">安装方式</a>
    &nbsp;·&nbsp;
    <a href="#量化评测基准与榜单-eval">量化评测与榜单</a>
    &nbsp;·&nbsp;
    <a href="docs/REVERSE_ENGINEERING.md">逆向架构规范</a>
  </p>
</div>

<p align="center">
  <a href="https://tony-sha.github.io/opendive/?lang=zh#demo">
    <img src="docs/assets/demo-zh.gif" alt="OpenDive 实机演示 — 点击前往官网观看 1080p 高清版" width="100%" />
  </a>
</p>
<p align="center">
  <strong><a href="https://tony-sha.github.io/opendive/?lang=zh#demo">▶ 点击前往官网观看 1080p 高清实机演示视频与交互式界面展示</a></strong>
</p>

---

**OpenDive (`opendive`)** 是一款面向 macOS 的开源 OpenAI Skydive 原生平替，搭载 **2–30× 加速的四通道混合执行引擎**。它将零依赖 Swift/AppKit 原生 macOS 菜单栏与多屏 Liquid Glass 悬浮叠加层，和**可选全双工多模态 Live 实时陪伴**、**100% 本地 `0600` SQLite 个人桌面记忆**、**可编排多步工作流引擎**、**历史驱动自适应模型路由**、**技能包商店（`.opendive-pack.json`）** 以及全新 **Apple 瓷白浅色（默认）/ 深空黑曜石 / 跟随系统** 4-Tab 极简控制中心融为一体。

## 界面预览

<p align="center">
  <img src="docs/assets/console-preview.png" alt="OpenDive v1.0.0 Apple 瓷白浅色 4-Tab 控制中心" width="100%" />
</p>
<p align="center"><em>v1.0.0 Apple 瓷白浅色 4-Tab 工作台：顶部 4/4 权限绿胶囊、Live 流体光球舞台、智能选模路由与近期活动。</em></p>

| 活动与洞察 · 通道加速效率与多模型评测榜单 | 自动化 · 技能包商店（`.opendive-pack.json`）与工作流 |
| :---: | :---: |
| <img src="docs/assets/benchmark-preview.png" alt="OpenDive 场景路由画像、通道加速效率与多模型横向评测榜单" width="100%" /> | <img src="docs/assets/tools-preview.png" alt="OpenDive 技能包商店与工作流" width="100%" /> |

| 设置弹窗 · 外观三选一、智能路由与零泄漏密钥占位 | 原生多屏 Liquid Glass 悬浮窗、水墨标注与确认环 |
| :---: | :---: |
| <img src="docs/assets/settings-preview.png" alt="OpenDive 浅色设置弹窗" width="100%" /> | <img src="docs/assets/overlay-preview.png" alt="OpenDive 液态玻璃浮窗、水墨标注与确认环预览" width="100%" /> |

---

## v1.0.0 全新旗舰能力

- **Apple 瓷白浅色（默认）+ 深空黑曜石 + 跟随系统**：全端统一多主题视觉系统，覆盖 Web 控制中心与 macOS 原生悬浮 HUD（`GlassComposer`、`AskResultPanel`、`ConfirmRingPanel` 及顶部灵动岛胶囊），本地持久化并跨端实时同步。
- **4-Tab 极简控制中心 & 10 行 Apple 原生 macOS 菜单栏**：精简重组为 **工作台**、**自动化**（斜杠宏 / 工作流 / 技能包）、**记忆与安全**（个人桌面记忆 / 应用护栏 / 策略与 MCP & CDP）与 **活动与洞察**（任务历史 / 效能与评测榜单），搭配仅 10 行的 Apple 原生风格状态栏菜单。
- **可选全双工 Live 实时陪伴（Beta）**：原生支持 **Qwen3.8-Omni Realtime**、**Gemini Live** 与 **OpenAI Realtime** 全双工音视频陪伴，内置 Web 流体光球舞台与 macOS 顶部灵动岛胶囊，严守**仅手动开启·零隐式开麦**，支持高清看屏（`inspect_screen_hd`）并将复杂桌面动作异步委派给后台主力引擎（`delegate_desktop_task`）。
- **100% 本地 `0600` SQLite 个人桌面记忆**：零 C++ 依赖 `node:sqlite` 本地记忆库（`memory.sqlite3`，严格 `0600` 权限），自动沉淀联系人别名、常用目录、应用偏好与操作习惯，内置 API 密钥/私钥正则拦截与**无痕模式隔离**。
- **可编排多步工作流引擎**：支持 **7 种执行器**（`ask_screen`、`browser_cdp`、`mcp_tool`、`macro`、`dsl_batch`、`desktop_prompt`、`confirm_gate` + `notify`）串联编排，具备条件分支、重试策略、`confirm_gate` 确认门熔断与 `Esc` 急停。
- **历史驱动自适应模型路由 & 进程内多模型评测榜单**：按任务类型与**均衡 / 极速 / 省钱 / 高精度**策略自动选择最优模型与加速通道；内置进程内 16 场景 / 48 矩阵评测引擎（`POST /api/eval/run`，零外部进程依赖）。
- **技能包商店（`.opendive-pack.json`）**：内置 3 套精选效率包（**开发者效率包**、**浏览器研究包**、**安全消息包**），支持一键无损导出（Playbooks + Macros + Workflows）及导入前安全预检（`dryRun` 预览 + 密钥/Shell 注入拦截）。
- **应用内 SHA-256 强校验更新 & GitHub Actions 自动发版流水线**：原生 Swift `InAppUpdater` 使用 `CryptoKit` 逐字节核验 `SHA256SUMS.txt` 后热更新 `/Applications/OpenDive.app`，并与 `.github/workflows/release.yml` 及 `packaging/homebrew/publish-tap.sh` 形成完整发版闭环。

---

## 核心能力

### 1. 原生 macOS Liquid Glass HUD 与多屏体验
- **零依赖独立菜单栏 App（`OpenDive.app`）**：内置 `arm64` Node.js 运行时、已构建 4-Tab 控制中心与服务端，以及原生 `opendive-mac-bridge`（`ScreenCaptureKit` + `AXUIElement` + `CGEvent`）；支持 `LocalServerSupervisor` 崩溃自拉起、开机自启、菜单栏分组切模型与 SHA-256 校验更新。
- **多屏定向看屏（`builtin` / `external` / `all`）**：悬浮指令条与叠加层自动跟随活动窗口所在显示器，支持指定内置屏/外接屏/拼图采集上下文。
- **零隐式开麦 & 三档安全批准策略**：麦克风严格按需手动触发；高危操作坐标原地弹出径向 `ConfirmRingPanel` 倒计时确认环，支持**请求批准**、**帮我批准** *（默认）*、**完全访问权限**三档策略。
- **平滑 AI 虚拟光标、可单条清除标注卡 & 执行态进度胶囊**：带实时动作胶囊的平滑 `AgentCursorPanel`、可单点 `×` 消除的磨砂标注卡，以及支持**暂停 / 继续 / 中途改口令 Steer** 的进度胶囊。

### 2. 操控准确率、速度引擎与安全护栏
- **三层语义目标解析器（`click_target` / `type_target`）**：**L1** 本地 AX 模糊匹配（0ms、零模型开销）→ **L2** 纯文本 Decider 推理精简控件树 → **L3** 视觉 SoM (`#N`) + 2× 局部放大兜底。
- **`DisplayFrameFence` + AX 增量 Diff + `focused-state` 轻校验**：基于 `pgrid1` 感知分块指纹在切窗时自动熔断过期点击，裁剪旧截图降低 Token 消耗，并在动作后以 <10ms 核验焦点状态。
- **Chrome / Arc CDP 极速无焦点通道 & App Playbooks**：通过 CDP 直连网页 DOM 而不抢占窗口焦点，结合内置应用快捷键常识库、外部 stdio/SSE MCP 工具与独立 `CGEvent` 修饰键隔离。
- **抓屏前前置隐私护栏 & 防 CSRF 本地服务**：密码管理器、无痕窗口与自定义屏蔽应用会在**截图发生前**前置拦截；本地 HTTP/WebSocket 接口强制校验 `Host`/`Origin` 防跨站 CSRF。

### 3. 多轮只读问屏、演示录宏与零依赖 SQLite 存储
- **多轮只读问屏（`? ...` / `问：...`）**：零鼠标移动查看当前屏幕并在悬浮 `AskResultPanel` 卡片内连续追问，随时点击**「转为执行」**转化为桌面操控。
- **演示录制参数化宏（Record by Demonstration）**：真实操作录屏自动抽取 `{{参数}}` 占位符，留空自动智能命名，支持 `/宏名 参数` 0ms 本地秒跑回放。
- **内置 `node:sqlite` 任务历史与个人记忆**：零 C++ 依赖保存带 320px 步骤缩略图的时间线（`history.sqlite3`）与个人桌面记忆（`memory.sqlite3`），全量 `0600` 权限保护并支持**无痕模式**与关键词定向清理。

---

## 量化评测基准与榜单（`eval/`）

OpenDive v1.0.0 内置 16 场景中英文桌面操控评测（`npm run eval`）与 48 项跨模型矩阵榜单（`npm run eval:matrix`），覆盖 `messaging`、`browser`、`form`、`safety`、`ask`、`voice`、`macro`、`resilience` 共 8 大类别，并支持在控制台 **活动与洞察 → 效能与评测** 中进程内直接跑分：

```bash
# 运行离线确定性 16 场景回归基准（< 2 秒，零费用）
npm run eval

# 运行 3 模型 × 16 场景 = 48 项横向评测榜单
npm run eval:matrix

# 使用真实模型横向对比跑分
npx tsx eval/runner.ts --provider openai:gpt-4o --provider anthropic:claude-sonnet-4-20250514
```

| 模型 | 模式 | 通过率 | 首轮一次通过率 | 平均轮次 | P50 耗时 | P95 耗时 | 总 Token | 预估成本 | 综合得分 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `demo:fast` | 离线基准 | **16/16 (100%)** | **16/16 (100%)** | 0.81 | 10.3ms | 427.6ms | 18,167 | $0.0365 | 91.5 |
| `demo:balanced` | 离线基准 | **16/16 (100%)** | **16/16 (100%)** | 0.81 | 10.6ms | 416.8ms | 18,167 | $0.0365 | 90.0 |
| `demo:accurate` | 离线基准 | **16/16 (100%)** | **16/16 (100%)** | 0.81 | 13.3ms | 416.7ms | 18,167 | $0.0365 | 76.5 |

*v1.0.1 实测质量门禁全绿：`npm run typecheck` ✅ · `npm run build` ✅ · `npm test`（34 测试文件 / 288 单测）✅ · `npm run test:smoke`（7/7 E2E 冒烟）✅ · `npm run eval`（16/16）✅ · `npm run eval:matrix`（48/48）✅ · `swiftc -O -warnings-as-errors`（0 警告）✅。*

---

## 安装方式

### 方式一：直接下载 `.dmg`（推荐，无需 Xcode 和 Node.js）

1. 前往 **[GitHub Releases](https://github.com/tony-sha/opendive/releases/latest)** 下载 **`OpenDive-v1.0.2-arm64.dmg`**（支持 Apple Silicon `arm64`，macOS 14+）。
2. 可选对照 `SHA256SUMS.txt` 校验哈希，双击打开 `.dmg` 并将 **`OpenDive.app`** 拖入 **`Applications`（应用程序）**。
3. **首次打开 Gatekeeper 放行说明**：
   > **提示：** 本地签名构建尚未经过 Apple 公证（Notarization）。从浏览器下载后首次打开时，如 macOS Gatekeeper 拦截提示「无法验证开发者」或「已损坏」，请在终端执行一次解除隔离属性：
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

在 macOS 上编译全自包含 `.app` 与 `.dmg` 仅需 **Xcode 命令行工具**（`xcode-select --install`，**无需安装完整版 `Xcode.app`**）和 **Node.js 22+**：

```bash
git clone https://github.com/tony-sha/opendive.git
cd opendive
npm install
npm run typecheck
npm run build
npm test
npm run test:smoke
npm run eval
npm run eval:matrix

# 编译安装全自包含 OpenDive.app 并生成 native/macos/build/OpenDive-v1.0.2-arm64.dmg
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

## CLI、MCP Server 与快捷键

除原生 macOS 应用外，OpenDive 还提供交互式虚拟桌面沙箱、Linux X11 / Windows 适配器、`doctor --fix` 自检自愈及 **12 项工具的 JSON-RPC 2.0 Stdio MCP Server**：

```bash
# 零密钥运行交互式 CLI 沙箱演示
npm run demo

# 启动完整 4-Tab Web 控制中心与 /realtime/od 实时服务
npm start

# 体检本机环境、模型来源、0600 密钥文件权限与失效 socket（支持自动修复）
npx opendive doctor
npx opendive doctor --fix

# 启动 12 项工具的 JSON-RPC 2.0 Stdio MCP Server
npx opendive mcp
```

- **内置 MCP 工具（`opendive mcp`）**：`opendive_observe`、`opendive_prompt`、`opendive_execute_dsl`、`opendive_annotate`、`opendive_clear_annotations`、`opendive_stop`、`opendive_som_inspect`、`opendive_ask_screen`、`opendive_list_macros`、`opendive_run_macro`、`opendive_history_query`、`opendive_browser_tabs`。
- **全局快捷键**：
  - **`Control + Space`**：全局呼出 / 隐藏 Liquid Glass 悬浮指令条。
  - **`↑` / `↓`** · **`Tab`** · **`/`**：翻阅历史指令、采纳幽灵灰字补全、呼出斜杠宏与参数化宏（`/宏名 参数`）。
  - **`? ...` / `问：...`**：零鼠标干扰多轮只读问屏，支持一键**「转为执行」**。
  - **`Esc`** / **连按两次 `Esc`**：单按清除水墨标注，连按两次 `Esc` 或物理移动鼠标立即硬件级急停。
- **架构文档**：请参阅 [docs/REVERSE_ENGINEERING.md](docs/REVERSE_ENGINEERING.md) 了解 `/realtime/od` 事件总线与 `settings.sock` NDJSON 协议细节。

---

## 许可证

OpenDive 采用 [MIT 许可证](LICENSE) 授权。第三方组件仍受其各自许可证约束。
