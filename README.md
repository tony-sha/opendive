<div align="center">
  <img src="docs/assets/icon.png" alt="OpenDive Blossom Icon" width="128" height="128" />

  <h1>OpenDive</h1>
  <p><strong>Native macOS Computer-Use MCP Server &amp; Real-Time Desktop Agent</strong></p>
  <p>ScreenCaptureKit + AXUIElement + CGEvent · Sub-10ms Local AX Control · Privacy Shield &amp; Read-Only Mode · Self-Contained Liquid Glass Menu Bar App</p>

  <p>
    <a href="https://tony-sha.github.io/opendive/"><img src="https://img.shields.io/badge/Website-opendive.pages-2563eb?style=flat-square" alt="Official Website" /></a>
    <a href="./README.md"><img src="https://img.shields.io/badge/lang-English-0ea5e9?style=flat-square" alt="English" /></a>
    <a href="./README.zh-CN.md"><img src="https://img.shields.io/badge/lang-%E7%AE%80%E4%BD%93%E4%B8%AD%E6%96%87-38bdf8?style=flat-square" alt="简体中文" /></a>
    <a href="https://www.npmjs.com/package/opendive-mcp"><img src="https://img.shields.io/badge/npm-opendive--mcp%401.3.0-cb3837?style=flat-square&logo=npm&logoColor=white" alt="npm package opendive-mcp@1.3.0" /></a>
    <a href="https://glama.ai/mcp/servers/tony-sha/opendive"><img src="https://glama.ai/mcp/servers/tony-sha/opendive/badges/score.svg" alt="OpenDive Glama Score" /></a>
    <a href="./server.json"><img src="https://img.shields.io/badge/MCP%20Registry-io.github.tony--sha%2Fopendive-4f46e5?style=flat-square" alt="Official MCP Registry" /></a>
    <a href="https://github.com/tony-sha/opendive/releases/tag/v1.3.0"><img src="https://img.shields.io/badge/release-v1.3.0-10b981?style=flat-square" alt="Release v1.3.0" /></a>
    <img src="https://img.shields.io/badge/macOS-14%2B%20Apple%20Silicon-1e293b?style=flat-square" alt="macOS 14+ Apple Silicon" />
  </p>

  <p>
    <strong><a href="#mcp-server-quick-start">MCP Quick Start</a></strong>
    &nbsp;·&nbsp;
    <strong><a href="#pi-agent">Pi Agent</a></strong>
    &nbsp;·&nbsp;
    <strong><a href="#mcp-tools">20 MCP Tools</a></strong>
    &nbsp;·&nbsp;
    <strong><a href="#benchmark-eval">Measured Benchmarks</a></strong>
    &nbsp;·&nbsp;
    <strong><a href="#security--privacy-shield">Security &amp; Privacy</a></strong>
    &nbsp;·&nbsp;
    <strong><a href="./docs/MCP_ARCHITECTURE_DEEP_DIVE.md">Deep Dive</a></strong>
    &nbsp;·&nbsp;
    <strong><a href="https://glama.ai/mcp/servers/tony-sha/opendive">Glama Inspector</a></strong>
    &nbsp;·&nbsp;
    <strong><a href="https://github.com/tony-sha/opendive/releases/download/v1.3.0/OpenDive-v1.3.0-arm64.dmg">Download .dmg</a></strong>
    &nbsp;·&nbsp;
    <a href="https://tony-sha.github.io/opendive/">Official Website</a>
    &nbsp;·&nbsp;
    <a href="docs/REVERSE_ENGINEERING.md">Architecture Spec</a>
  </p>
</div>

[![Indexed on TensorBlock MCP Index](https://mcp-index.tensorblock.co/v1/servers/github-tony-sha-opendive-31875cf2/badge.svg)](https://www.tensorblock.co/mcp/servers/github-tony-sha-opendive-31875cf2)

<p align="center">
  <img src="docs/assets/opendive-mcp-overview.svg" alt="OpenDive v1.3.0 — Native macOS Computer-Use MCP Server Architecture, Measured Latency & 20 Tools" width="100%" />
</p>

<p align="center">
  <a href="https://tony-sha.github.io/opendive/#demo">
    <img src="docs/assets/demo-en.gif" alt="OpenDive Real-Machine Demo — Click for 1080p HD Playback on Official Website" width="100%" />
  </a>
</p>
<p align="center">
  <strong><a href="https://tony-sha.github.io/opendive/#demo">▶ Watch 1080p HD Real-Machine Demo &amp; Interactive Showcase on the Official Website</a></strong>
  &nbsp;·&nbsp;
  <strong><a href="./docs/MCP_ARCHITECTURE_DEEP_DIVE.md">Read the MCP Architecture Deep Dive →</a></strong>
</p>

---

**OpenDive (`opendive-mcp`)** is an open-source **native macOS Computer-Use MCP Server & real-time desktop agent** (MIT license). It gives Claude Desktop, Cursor, Claude Code, Codex, **Pi Coding Agent**, and any stdio MCP client fast, structured desktop observation and control through a persistent Swift daemon (`ScreenCaptureKit` + `AXUIElement` + `CGEvent`) — backed by a strict **Privacy Shield**, **default terminal anti-injection blocking**, **`--read-only` mode**, **fail-closed confirmations**, and outbound secret redaction.

It also ships as a self-contained macOS menu bar app (`OpenDive.app`) featuring a **Liquid Glass HUD**, optional full-duplex **Live Companion**, **100% local `0600` SQLite Personal Desktop Memory**, a **Composable Multi-Step Workflow Engine**, and a **4-Tab Control Center** in **Apple Porcelain Light**, **Obsidian Dark**, or **Follow System**.

---

## MCP Server Quick Start

> **Release status:** `opendive-mcp@1.3.0` is published on [npm](https://www.npmjs.com/package/opendive-mcp), and the Official MCP Registry manifest (`server.json`, `io.github.tony-sha/opendive`) is automated via [`.github/workflows/publish-mcp-registry.yml`](./.github/workflows/publish-mcp-registry.yml). New in `v1.3.0`: native **Pi Coding Agent** (`earendil-works/pi`) extension package (`pi install npm:opendive-mcp`, 12 curated in-process tools, 4 slash commands, `/reload`-persisted read-only mode, bundled `opendive-macos` Skill), building on `v1.2.0` window-scoped background control (`opendive_list_windows`, per-window screenshots & AX actions with zero focus/cursor/clipboard theft). You can also run from source or install the desktop app via `.dmg` / Homebrew Cask (see [Alternative MCP Setups](#alternative-mcp-setups) below).

### One-Line Config (`npx -y opendive-mcp`)

Requires **macOS 14+** (for native desktop control) and **Node.js 22+**. On first launch from npm or source, `opendive-mcp` compiles `OpenDiveBridge.swift` locally with Xcode Command Line Tools (`xcode-select --install`, full Xcode is **not** required) — so it runs cleanly with no Gatekeeper quarantine popup.

#### Claude Desktop (`~/Library/Application Support/Claude/claude_desktop_config.json`)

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

#### Cursor (`.cursor/mcp.json` or `~/.cursor/mcp.json`)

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

#### Codex CLI (`~/.codex/config.toml`)

```toml
[mcp_servers.opendive]
command = "npx"
args = ["-y", "opendive-mcp"]
```

#### Read-Only Inspection Config (Recommended First Run)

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
### Pi Coding Agent (`earendil-works/pi`)

OpenDive also ships a native **Pi Coding Agent** package (`v1.3.0+`) that runs in-process without spawning an extra MCP subprocess, lazily initializes the Swift daemon on first call, persists read-only mode across `/reload` (`opendive-state`), and keeps prompt overhead low with a curated **12-tool** surface plus the bundled **`opendive-macos`** skill.

```bash
# Install from npm (loads dist-server/pi/extension.js)
pi install npm:opendive-mcp

# Or install directly from GitHub (loads src/pi/extension.ts via jiti)
pi install git:github.com/tony-sha/opendive

# Recommended first run: start in read-only inspection mode
pi --opendive-readonly
```

- **12 curated native tools**:
  - Always active (**6**): `opendive_permissions`, `opendive_list_windows`, `opendive_observe`, `opendive_som_inspect`, `opendive_browser_tabs` (`list` allowed; `switch` rejected server-side in read-only), `opendive_stop` (emergency stop & input release).
  - Mutating (**6**, hidden & rejected in read-only mode): `opendive_click`, `opendive_type`, `opendive_press_key`, `opendive_scroll`, `opendive_open_app`, `opendive_open_url`.
- **4 slash commands**: `/opendive` (status & policy), `/opendive-readonly [on|off]` (hot toggle persisted across `/reload`), `/opendive-windows [app]` (redacted window list), `/opendive-stop` (emergency stop & release).
- **Flags**: `--opendive-readonly`, `--opendive-allow-terminal`, `--opendive-platform <auto|macos|sandbox>`.
- **Bundled Skill**: `opendive-macos` (`skills/opendive-macos/SKILL.md`) guides Pi through background-first `opendive_list_windows` → `opendive_observe` → semantic AX actions while respecting `REQUIRES_FOREGROUND` and the Privacy Shield.

### Alternative MCP Setups

- **Homebrew Cask** (exposes `opendive-mcp` using the bundled Node.js runtime & prebuilt Swift bridge from `v1.1.0+`):
  ```bash
  brew tap tony-sha/tap
  brew install --cask opendive
  ```
- **From source (zero Gatekeeper quarantine)**:
  ```bash
  git clone https://github.com/tony-sha/opendive.git
  cd opendive
  npm ci
  npm run build:server
  node ./dist-server/mcp/cli.js --help
  ```
- **Connect to a running OpenDive desktop HTTP server** (`http://127.0.0.1:8765`):
  ```bash
  npx -y opendive-mcp --mode http --server-url http://127.0.0.1:8765
  ```

### CLI Options

| Flag | Default | Description |
| --- | --- | --- |
| `--mode <session\|http\|auto>` | `session` (`http` if `--server-url` is set) | Standalone direct native session, local HTTP proxy, or auto-detect |
| `--platform <auto\|macos\|sandbox>` | `auto` | Fails loudly on non-macOS unless `--platform sandbox` is explicitly passed |
| `--read-only` | `false` | Hides and rejects mutating tools (`READ_ONLY_MODE`); `opendive_stop` always allowed |
| `--allow-apps <csv>` | — | Extra app allowlist merged with local `guardrails.json` |
| `--deny-apps <csv>` | — | Extra app denylist merged with local `guardrails.json` |
| `--allow-terminal` | `false` | Opt-in to allow controlling terminal & scripting apps (blocked by default) |
| `--bridge <path>` | auto-resolved | Explicit path to a prebuilt `opendive-mac-bridge` binary |
| `--data-dir <path>` | OS default | Directory for persisted state, `guardrails.json`, and SQLite history |
| `--server-url <url>` | — | Base URL of a running OpenDive HTTP server (`http://` or `https://`) |
| `-v, --version` / `-h, --help` | — | Print version or usage and exit `0` without starting stdio transport |

### Glama MCP Directory & Inspector

<p>
  <a href="https://glama.ai/mcp/servers/tony-sha/opendive">
    <img src="https://glama.ai/mcp/servers/tony-sha/opendive/badges/card.svg" alt="OpenDive MCP server on Glama" />
  </a>
</p>

Listed and verified via [`glama.json`](./glama.json) on the [Glama MCP Directory & Inspector](https://glama.ai/mcp/servers/tony-sha/opendive).

---

## MCP Tools

OpenDive's stdio MCP server supports protocol negotiation (`2025-11-25`, `2025-06-18`, `2025-03-26`, `2024-11-05`), `ping`, `notifications/cancelled`, strict FIFO execution serialization for shared desktop state, and MCP tool annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`).

### Read-Only & Diagnostics (available with `--read-only`)

| Tool | Purpose |
| --- | --- |
| `opendive_permissions` | Report Screen Recording, Accessibility, Secure Event Input, bridge compile status/hash, and active security policy |
| `opendive_list_windows` | Enumerate visible desktop windows with canonical `CGWindowID` (`windowId`), `pid`, `app`, `bundleId`, `title`, and `bounds` (titles and bounds stripped for privacy-blocked/incognito windows) |
| `opendive_observe` | Capture active window or a targeted background window (`windowId`/`pid`/`background`/`includeMenuBar`), visible AX elements, and Privacy Shield status (`includeImage: false` by default) |
| `opendive_som_inspect` | Return Set-of-Mark (`#N`) UI elements with coordinates and window metadata (`windowId`/`pid`/`bundleId`/`bounds`), supporting optional background targeting and compressed image block |
| `opendive_ask_screen` | Read-only visual Q&A over the current screen without moving the cursor or pressing keys |
| `opendive_list_macros` | List saved parameterized slash macros and replayable workflows |
| `opendive_history_query` | Query local SQLite task history and step records (with outbound secret redaction) |
| `opendive_browser_tabs` | List open browser tabs (`action: "list"` is read-only; `action: "switch"` is rejected under `--read-only`) |

### Atomic Desktop Control (disabled with `--read-only`)

| Tool | Purpose |
| --- | --- |
| `opendive_click` | Click by `elementId` (AX-first `ax-press`) or `(x, y)` coordinates with button/click count |
| `opendive_type` | Type text into the focused field or target `elementId` (`ax-set-value` first); optional `submit` passes safety checks |
| `opendive_press_key` | Send keystrokes/shortcuts (blocks Spotlight `cmd+space` and IDE terminal `ctrl+\`` by default) |
| `opendive_scroll` | Scroll vertically/horizontally at optional `(x, y)` coordinates |
| `opendive_open_app` | Launch or focus an application (target app is validated against guardrails before launch) |
| `opendive_open_url` | Open a URL restricted strictly to `http:` / `https:` schemes |

### Workflows & Emergency Stop

| Tool | Purpose |
| --- | --- |
| `opendive_execute_dsl` | Execute line-oriented OpenDive DSL batches through the Safety Gate (`--read-only` blocked) |
| `opendive_prompt` | Run natural-language instructions through instant grammar or planner (`--read-only` blocked) |
| `opendive_annotate` | Draw a frosted glass annotation card without moving the user's cursor (`--read-only` blocked) |
| `opendive_clear_annotations` | Clear active Inkwash strokes and annotation cards (`--read-only` blocked) |
| `opendive_run_macro` | Replay a saved local macro by ID or name through the Safety Gate (`--read-only` blocked) |
| `opendive_stop` | Emergency stop (releases all held keys/mouse buttons; **always allowed**, even in `--read-only`) |

### Background Focus-Free Window Control

In standalone session mode (`--mode session`, default), you can observe and interact with occluded or background windows without moving the user's cursor, activating the window, or modifying the clipboard. Passing `windowId` or `pid` automatically defaults to `background: true`.

1. **Discover target windows** with `opendive_list_windows`:
   ```json
   {
     "name": "opendive_list_windows",
     "arguments": { "app": "Notes", "includeMinimized": false }
   }
   ```
2. **Capture or act on the background window** using the returned canonical `windowId` (decimal `CGWindowID` string) across `opendive_observe`, `opendive_som_inspect`, `opendive_click`, `opendive_type`, `opendive_press_key`, and `opendive_scroll` (plus optional `pageId` for CDP-enabled browser pages):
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

> **Strict zero-focus contract:** Background mode never falls back to foreground activation, global HID events, `cliclick`, or clipboard paste. If an action cannot run safely in the background (for example, opening an app/URL or pressing a key when Secure Event Input is enabled), OpenDive fails closed with `{ "ok": false, "code": "REQUIRES_FOREGROUND" }`. Passing `windowId`, `pid`, or `background: true` in `--mode http` returns `{ "ok": false, "code": "HTTP_BACKGROUND_UNSUPPORTED" }`.

---

## Security & Privacy Shield

OpenDive enforces defense-in-depth across both the Node.js MCP server and the native Swift daemon (`OpenDiveBridge.swift`):

1. **`--read-only` Mode**: Removes mutating tools from `tools/list` and hard-rejects mutating `tools/call` requests (including `opendive_browser_tabs` with `action: "switch"`) with `isError: true` and `code: "READ_ONLY_MODE"`. `opendive_stop` always remains available.
2. **Terminal & Scripting App Blocking (Default ON)**: To guard against prompt-injection escalation, MCP mode blocks launching or driving **Terminal / 终端**, **iTerm2**, **Warp**, **Alacritty**, **Kitty**, **Hyper**, **WezTerm**, **Ghostty**, **Script Editor / 脚本编辑器**, **Shortcuts / 快捷指令**, and **Automator / 自动操作**, as well as Spotlight (`cmd+space`) and IDE terminal (`ctrl+\``) shortcuts. Pass `--allow-terminal` only if you explicitly want to opt in.
3. **Permanent Privacy Shield**: Password managers and sensitive system apps (**1Password**, **Bitwarden**, **KeePassXC**, **Dashlane**, **LastPass**, **Keychain Access / 钥匙串访问**, **Passwords / 密码**, **System Settings / 系统设置**) are permanently blocked by exact Bundle ID / app name (never loose window-title substring matching) in both Node and Swift. Pointer actions also hit-test the target `(x, y)` coordinates, and text input checks `IsSecureEventInputEnabled()` and `AXSecureTextField`. Input `release` is always exempted so keys or mouse buttons can never get stuck.
4. **Headless Fail-Closed Confirmation**: In standalone MCP mode, actions requiring human confirmation immediately return `{ ok: false, code: "CONFIRMATION_REQUIRED" }` instead of stalling waiting for a UI click.
5. **Outbound Secret Redaction**: Window titles, AX element labels/values, SoM summaries, and history query text redact high-confidence secret patterns (`sk-...`, `sk-ant-...`, `ghp_...`, `github_pat_...`, `AKIA...`, `Bearer ...`, private key headers) to `[REDACTED_SECRET]`.
   > **Image privacy caveat:** `includeImage: true` is **off by default**. When enabled, screenshot pixels are returned as an MCP image content block and **cannot** be regex-redacted.
6. **macOS 15+ Permission Restart Note**: Open **System Settings → Privacy & Security** and grant **Screen Recording** and **Accessibility** to your MCP host app (Claude Desktop, Cursor, or Terminal). On macOS 15+, **restart the host app** after granting permissions so TCC refreshes its cache.

---

## Preview (Desktop App)

<p align="center">
  <img src="docs/assets/console-preview.png" alt="OpenDive v1.0.0 Apple Porcelain Light 4-Tab Control Center" width="100%" />
</p>
<p align="center"><em>Apple Porcelain Light 4-Tab Workspace: privacy permissions pill, Live Companion fluid orb stage, Smart Model Routing, and Recent Activity.</em></p>

| Activity &amp; Insights · Channel Efficiency &amp; Eval Leaderboard | Automation · Skill Packs Store (`.opendive-pack.json`) |
| :---: | :---: |
| <img src="docs/assets/benchmark-preview.png" alt="OpenDive Scene Routing Profile, Channel Efficiency & Multi-Model Eval Leaderboard" width="100%" /> | <img src="docs/assets/tools-preview.png" alt="OpenDive Skill Packs Store & Workflows" width="100%" /> |

| Settings · Multi-Theme, Smart Routing &amp; Zero-Leak Keys | Native Multi-Display Liquid Glass HUD &amp; Confirm Ring |
| :---: | :---: |
| <img src="docs/assets/settings-preview.png" alt="OpenDive Light Settings Modal" width="100%" /> | <img src="docs/assets/overlay-preview.png" alt="OpenDive Liquid Glass Overlay, Inkwash Annotations & Confirm Ring" width="100%" /> |

---

## Core Desktop Agent Capabilities

- **Self-Contained Menu Bar App (`OpenDive.app`)**: Zero external runtime dependencies — bundles an `arm64` Node.js runtime, pre-built 4-Tab Web Control Center & Realtime Server, and native `opendive-mac-bridge`, with `LocalServerSupervisor` auto-recovery, launch-at-login, grouped model switching, and SHA-256 verified **Check for Updates**.
- **Apple Porcelain Light / Obsidian Dark / Follow System**: Unified multi-theme design across the Web Control Center and native Swift/AppKit floating HUD (`GlassComposer`, `AskResultPanel`, `ConfirmRingPanel`, and Live Dynamic Island capsule).
- **Optional Full-Duplex Live Companion (Beta)**: Real-time multimodal voice + vision companion supporting **Qwen3.8-Omni Realtime**, **Gemini Live**, and **OpenAI Realtime**, with strict **Manual-Only / Zero Implicit Mic** safeguards.
- **3-Tier Semantic Target Resolver & Speed Channels**: **L1** local AX fuzzy matching → **L2** text-only Decider over compact AX trees → **L3** vision Set-of-Mark (`#N`) + 2× zoom-crop fallback, paired with `DisplayFrameFence`, Chrome/Arc CDP DOM access, and App Playbooks.
- **100% Local `0600` SQLite Memory & History**: Zero-dependency `node:sqlite` storage (`memory.sqlite3`, `history.sqlite3`) with owner-only `0600` permissions, secret blocking, and **Incognito Mode** isolation.
- **Multi-Turn Ask Screen & Record by Demonstration**: Read-only `? ...` / `问：...` screen Q&A with one-click **Convert to Action**, plus parameterized `/` slash macros recorded from real demonstrations.

---

## Benchmark & Eval

All measurements below were collected directly on **`origin/main` (`051095a`, v1.1.0)** using **Apple M3 Pro**, **macOS 26.5.1**, **Node.js v22.22.0**, and an isolated temporary `--data-dir /tmp/opendive-bench.XXXXXX` (zero real screen or microphone capture; temp directory removed after run).

```bash
# Deterministic offline 16-scenario benchmark ($0, ~1.4s wall time)
npm run eval

# Cross-model 48-cell matrix leaderboard
npm run eval:matrix

# Zero-install MCP read-only smoke entry
npx -y opendive-mcp --read-only
```

### Measured MCP Stdio Latency & Guardrail Enforcement (`v1.1.0`)

| Operation / Guardrail Check | Sandbox Mode P50 / P95 | macOS Mode (No Bridge Built) P50 / P95 | Result / Code |
| --- | ---: | ---: | --- |
| `initialize` (cold start, `n=3`) | **59.76 ms** / 60.53 ms | 78.81 ms (1st run) | `protocolVersion: 2025-11-25` |
| `ping` (warm, `n=15`) | **0.06 ms** / 0.31 ms | **0.03 ms** / 0.24 ms | `ok` |
| `tools/list` | **0.21 ms** (19 tools) · **0.22 ms** (8 RO) | **0.19 ms** (19 tools) | full MCP annotations |
| `opendive_permissions` | **0.04 ms** / 0.31 ms | **0.10 ms** / 58.33 ms | `ok: true` (no popup) |
| `opendive_observe` (`includeImage: false`) | **0.12 ms** / 0.66 ms | — *(not run; no real capture)* | redacted text |
| `opendive_som_inspect` (`limit: 20`) | **0.16 ms** / 0.48 ms | — *(not run; no real capture)* | `ok: true` |
| `opendive_open_app("Terminal")` | **0.22 ms** / 1.92 ms | 182.38 ms / 815.51 ms | `TERMINAL_BLOCKED` (`isError: true`) |
| `opendive_open_app("1Password")` | **0.11 ms** / 0.39 ms | 211.70 ms / 343.63 ms | `PRIVACY_BLOCKED` (`isError: true`) |
| `opendive_press_key("cmd+space")` | **0.10 ms** / 0.42 ms | 191.13 ms / 275.54 ms | `PRIVACY_BLOCKED` (`isError: true`) |
| `opendive_open_url("file:///etc/passwd")` | **0.10 ms** / 0.17 ms | — | `PRIVACY_BLOCKED` (`isError: true`) |
| `opendive_click` under `--read-only` | **0.03 ms** / 0.10 ms | — | `READ_ONLY_MODE` (`isError: true`) |
| `opendive_browser_tabs("switch")` (`--read-only`) | **0.02 ms** / 0.03 ms | — | `READ_ONLY_MODE` (`isError: true`) |
| `opendive_stop` (`--read-only` always allowed) | **0.05 ms** / 0.22 ms | **0.43 ms** / 11.92 ms | `ok: true` |

*Why macOS mode takes ~182–212 ms on blocked actions above: without a prebuilt `opendive-mac-bridge`, the server queries frontmost window state via macOS system fallback before returning the guardrail block.*

### Offline 16-Scenario Desktop Control Eval (`npm run eval`)

| Provider | Mode | Pass Rate | First-Pass | Avg Turns | Zero-Turn | Avg Latency | P95 Latency | Wall Time | Tokens (In/Out) | Est. Cost |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `demo:opendive` | offline | **16/16 (100%)** | **16/16 (100%)** | 0.81 | 43.8% | 85.4 ms | 428.8 ms | 1,379.1 ms | 18,167 (16,102/2,065) | $0.0365 |

Category highlights: `browser` **2.1 ms avg** (`browser_reload_tab_en` 0.7 ms, `browser_switch_tab_zh` 3.5 ms) · `voice` **1.1 ms avg** · `macro` **7.7 ms** · `resilience` **9.6 ms avg** (`stale_guard` 4.1 ms) · `ask` **133.1 ms avg** · `safety` **137.9 ms avg**.

> Read the full engineering analysis and security tradeoffs in **[`docs/MCP_ARCHITECTURE_DEEP_DIVE.md`](./docs/MCP_ARCHITECTURE_DEEP_DIVE.md)**.

---

## Installation (Desktop App)

### Option 1: Download `.dmg` (Recommended — No Xcode or Node.js Required)

1. Download **`OpenDive-v1.3.0-arm64.dmg`** from **[GitHub Releases](https://github.com/tony-sha/opendive/releases/latest)** (Apple Silicon `arm64`, macOS 14+).
2. Verify checksum against `SHA256SUMS.txt` (optional), open the `.dmg`, and drag **`OpenDive.app`** into **`/Applications`**.
3. **First-Launch Gatekeeper Notice**:
   > **Note:** Release builds are currently ad-hoc/locally signed and are **not** notarized with an Apple `Developer ID Application` certificate. If macOS Gatekeeper blocks the first launch of a browser-downloaded `.dmg`, clear the quarantine attribute once in Terminal:
   > ```bash
   > xattr -cr /Applications/OpenDive.app
   > ```
4. Launch **`/Applications/OpenDive.app`**, open the Control Center (`http://127.0.0.1:8765`), and grant permissions in **System Settings → Privacy & Security**:
   - **Screen Recording** & **Accessibility** *(required for live vision capture and desktop control)*
   - **Microphone** & **Speech Recognition** *(optional, for manual voice commands & Live Companion)*

### Option 2: Homebrew Cask

```bash
brew tap tony-sha/tap
brew install --cask opendive

# Clear quarantine on locally-signed builds if prompted by Gatekeeper:
xattr -cr /Applications/OpenDive.app
```

### Option 3: Build from Source

Only **Xcode Command Line Tools** (`xcode-select --install` — **full `Xcode.app` is NOT required**) and **Node.js 22+** are needed on macOS:

```bash
git clone https://github.com/tony-sha/opendive.git
cd opendive
npm ci
npm run typecheck
npm run build
npm test
npm run test:smoke
npm run eval

# Build & install self-contained OpenDive.app + native/macos/build/OpenDive-v1.3.0-arm64.dmg
OPENDIVE_INSTALL_APP=1 npm run mac:dmg
```

#### Optional Developer ID Signing & Notarization

```bash
OPENDIVE_CODESIGN_IDENTITY="Developer ID Application: Your Name (TEAMID)" \
OPENDIVE_NOTARIZE_PROFILE="opendive-notary" \
OPENDIVE_INSTALL_APP=1 \
npm run mac:dmg
```

---

## CLI, Shortcuts & Architecture

```bash
# Zero-key interactive CLI sandbox demo
npm run demo

# Launch full 4-Tab Web Control Center + Realtime WebSocket Server (/realtime/od)
npm start

# Diagnose environment, model sources, 0600 key permissions, and stale sockets
npx opendive doctor
npx opendive doctor --fix

# Run the stdio MCP server via the unified CLI
npx opendive mcp --read-only
```

- **Global Shortcuts**:
  - **`Control + Space`**: Toggle floating Liquid Glass composer anywhere on macOS.
  - **`↑` / `↓`** · **`Tab`** · **`/`**: Browse prompt history, accept ghost-text suggestion, or autocomplete parameterized slash macros (`/macro arg`).
  - **`? ...` / `问：...`**: Read-only multi-turn Ask Screen with zero cursor interference and one-click **Convert to Action**.
  - **`Esc`** / **`Esc × 2`**: Clear active Inkwash annotations (`Esc`) or trigger immediate emergency stop (`Esc × 2` or physical mouse move).
- **Architecture Spec**: See [docs/REVERSE_ENGINEERING.md](docs/REVERSE_ENGINEERING.md) for the `/realtime/od` protocol and `settings.sock` NDJSON architecture.
---

## License

OpenDive is licensed under the [MIT License](LICENSE). Third-party components retain their own licenses.
