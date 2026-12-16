<div align="center">
  <img src="docs/assets/icon.png" alt="OpenDive Blossom Icon" width="128" height="128" />

  <h1>OpenDive</h1>
  <p><strong>Real-Time Computer Use &amp; Liquid Glass Desktop Agent for macOS</strong></p>
  <p>Zero-dependency standalone macOS menu bar app · Multi-display Liquid Glass HUD · Ask Screen · 5-source dynamic model discovery</p>

  <p>
    <a href="./README.md"><img src="https://img.shields.io/badge/lang-English-0ea5e9?style=flat-square" alt="English" /></a>
    <a href="./README.zh-CN.md"><img src="https://img.shields.io/badge/lang-%E7%AE%80%E4%BD%93%E4%B8%AD%E6%96%87-38bdf8?style=flat-square" alt="简体中文" /></a>
    <a href="https://github.com/tony-sha/opendive/releases/latest"><img src="https://img.shields.io/github/v/release/tony-sha/opendive?label=Download%20.dmg&color=10b981&style=flat-square" alt="Latest Release" /></a>
    <img src="https://img.shields.io/badge/macOS-14%2B%20Apple%20Silicon-1e293b?style=flat-square" alt="macOS 14+ Apple Silicon" />
  </p>

  <p>
    <strong><a href="https://github.com/tony-sha/opendive/releases/latest">Download Latest macOS .dmg (GitHub Releases)</a></strong>
    &nbsp;·&nbsp;
    <a href="#installation">Installation</a>
    &nbsp;·&nbsp;
    <a href="#key-capabilities">Capabilities</a>
    &nbsp;·&nbsp;
    <a href="#cli-mcp-server--homebrew">CLI &amp; MCP</a>
    &nbsp;·&nbsp;
    <a href="docs/REVERSE_ENGINEERING.md">Architecture Spec</a>
  </p>
</div>

---

**OpenDive (`opendive`)** is an open-source, cross-platform clean-room implementation of **OpenAI Skydive (`com.openai.sky.dive`)**, pairing a native Swift/AppKit macOS menu bar & Liquid Glass overlay with a streaming line-oriented DSL, Set-of-Mark (`#N`) visual grounding, read-only Ask Screen, and a 5-tab Web Control Center.

## Preview

<p align="center">
  <img src="docs/assets/overlay-preview.png" alt="OpenDive Liquid Glass Overlay & Inkwash Annotations" width="100%" />
</p>
<p align="center"><em>Liquid Glass floating composer (<code>Ctrl+Space</code>), glowing Inkwash annotations, frosted <code>PlatterGlassView</code> cards, and live cursor compositing.</em></p>

| 5-Tab Control Center & Permissions Checkup | 5-Source Model Discovery & 3-Tier Approval Policy |
| :---: | :---: |
| <img src="docs/assets/console-preview.png" alt="OpenDive Control Center" width="100%" /> | <img src="docs/assets/settings-preview.png" alt="OpenDive Settings & Approval Policy" width="100%" /> |

---

## Key Capabilities

### 1. Native macOS Liquid Glass HUD & Multi-Display Experience
- **Self-Contained Menu Bar App (`OpenDive.app`)**: Zero runtime dependencies — bundles an `arm64` Node.js runtime, pre-built Web Control Center & Realtime Server, and native `opendive-mac-bridge` (`ScreenCaptureKit` + `AXUIElement` + `CGEvent`), with automatic `LocalServerSupervisor` management, LaunchAgent launch-at-login, grouped model switching, and one-click **Check for Updates**.
- **Icon-Only Menu Bar & Zero Implicit Mic**: Clean monochrome menu bar icon that lights up with a red indicator dot only while actively listening — never activates the microphone implicitly.
- **Multi-Display Smart Follow & 30s Onboarding**: Floating Liquid Glass composer (`Control + Space`) and overlays automatically follow your active window/display, paired with a 3-step 30-second first-launch onboarding card.
- **In-Place Radial Confirm Ring & 3-Tier Approval Policy**: Target-anchored circular `ConfirmRingPanel` countdown at the exact action coordinates, governed by three approval tiers: **Ask for approval**, **Auto-approve safe actions** *(default)*, and **Full access**.
- **Smooth AI Cursor, Interactive Cards & Live Step Pill**: Smooth `AgentCursorPanel` with live action pill, hover-to-dismiss `×` frosted annotation cards that also clear linked Inkwash strokes, and a compact execution-state progress pill supporting **Pause / Resume / mid-flight Steer**.

### 2. Zero-Shortcut Voice & Composer Flow
- **Smart Prompt Ergonomics**: Browse prior prompts with `↑` / `↓`, accept ghost-text next-action suggestions with `Tab`, and trigger saved workflows with `/` slash macro autocomplete.
- **Hybrid Typing + Voice & Pause Auto-Refine**: Edit text manually while dictating incrementally, and speak natural self-corrections across pauses (e.g. *"Draft an email to Alice, wait no, open Calendar instead"* → automatically refined to *"Open Calendar"*).
- **Sanitized Clipboard Context**: Automatically strips sensitive tokens/secrets before referencing clipboard context on demand.

### 3. Read-Only Ask Screen (`? ...` / `问：...`)
- Prefix any prompt with `? `, `问：`, `/ask `, or `ask: ` to inspect the active screen without moving the cursor or modifying any window.
- Answers appear immediately in a floating, one-click copyable `AskResultPanel` card.

### 4. Grounding Precision, Speed & Guardrails
- **Set-of-Mark (`#N`) + Frame Diff Self-Healing + 2× Zoom Crop**: Tags interactive accessibility elements with `#N` badges, detects frame diffs to self-heal stalled steps, and crops 2× around target regions for high-precision clicks.
- **Focus-Free Browser Light Channel & Native AX Direct Actions**: Inspect tabs and interact with **Chrome**, **Arc**, and **Safari** without stealing focus, combined with native `AXUIElement` direct actions and isolated `CGEvent` modifier state to prevent stuck modifier keys.
- **Pre-Capture App Guardrails & CSRF Hardening**: Blocked-app and sensitive-app rules (password managers, incognito windows, custom apps) intercept **before** screen capture occurs, backed by origin/CSRF checks on local HTTP/WebSocket endpoints.

### 5. Local Zero-Dependency SQLite History & Macro Workflows
- **Built-In `node:sqlite` Storage**: Zero native C++ build dependencies — stores task history and 320px step thumbnail timelines for visual replay, complete with an **Incognito Mode** toggle and keyword-based history cleanup.
- **Real Token & Latency Benchmark Dashboard**: Inspect actual per-model latency, token cost, and success rates in the **Stats** tab.
- **0ms Replay Macros & Lightweight Scheduler**: Save any task or history run as a reusable macro with `/` slash aliases and lightweight recurring schedules.

---

## Installation

### Option 1: Download `.dmg` (Recommended — No Xcode or Node.js Required)

1. Download **`OpenDive-v0.2.0-arm64.dmg`** (or the latest release) from **[GitHub Releases](https://github.com/tony-sha/opendive/releases/latest)** (Apple Silicon `arm64`, macOS 14+).
2. Open the `.dmg` and drag **`OpenDive.app`** into **`/Applications`**.
3. **First-Launch Gatekeeper Notice (Important)**:
   > **Note:** This release is signed locally and not yet notarized with an Apple `Developer ID Application` certificate. When launching a browser-downloaded `.dmg` for the first time, macOS Gatekeeper may block it with *"cannot be opened because Apple cannot check it for malicious software"*.
   >
   > Clear the quarantine attribute once in Terminal before opening:
   > ```bash
   > xattr -cr /Applications/OpenDive.app
   > ```
4. Launch **`/Applications/OpenDive.app`**, open the Control Center (`http://127.0.0.1:8765`), and grant permissions in **System Settings → Privacy & Security**:
   - **Screen Recording** & **Accessibility** *(required for live vision capture and desktop control)*
   - **Microphone** & **Speech Recognition** *(optional, for voice commands)*

### Option 2: Homebrew Cask

```bash
# Install directly from the repository formula
brew install --cask ./packaging/homebrew/opendive.rb

# If Gatekeeper blocks first launch on ad-hoc signed builds:
xattr -cr /Applications/OpenDive.app
```

### Option 3: Build from Source

Only **Xcode Command Line Tools** (`xcode-select --install` — **full `Xcode.app` is NOT required**) and **Node.js 22+** (or 20+) are needed on macOS:

```bash
git clone https://github.com/tony-sha/opendive.git
cd opendive
npm install
npm run build
npm test
npm run test:smoke

# Package self-contained OpenDive.app + native/macos/build/OpenDive-v<version>-arm64.dmg
# Set OPENDIVE_INSTALL_APP=1 to also install directly to /Applications/OpenDive.app
OPENDIVE_INSTALL_APP=1 npm run mac:dmg
```

#### Developer Launch & Code Signing / Notarization

```bash
# Run in development mode (launches local server + native overlay)
OPENAI_API_KEY="sk-..." npm run mac:start

# Sign with Developer ID Application + Hardened Runtime + Apple Notarization
OPENDIVE_CODESIGN_IDENTITY="Developer ID Application: Your Name (TEAMID)" \
OPENDIVE_NOTARIZE_PROFILE="opendive-notary" \
OPENDIVE_INSTALL_APP=1 \
npm run mac:dmg
```

Store notarization credentials once via `xcrun notarytool store-credentials "opendive-notary" --apple-id ... --team-id ... --password ...`. `native/macos/build-mac.sh` verifies `codesign --verify --deep --strict` and signs the embedded `Contents/Helpers/node` runtime with minimal JIT entitlements (`native/macos/node-entitlements.plist`).

---

## CLI, MCP Server & Homebrew

OpenDive also includes an interactive virtual desktop sandbox, Linux X11 & Windows adapters, a self-healing `doctor` CLI, an automated E2E smoke suite, and a **12-tool JSON-RPC 2.0 MCP Server**:

```bash
# Run zero-key CLI sandbox demo
npm run demo

# Launch full Web Control Center + Realtime WebSocket Server (/realtime/od)
npm start
# Open http://127.0.0.1:8765

# Diagnose environment, model sources, file permissions (0600), and stale sockets
npx opendive doctor
npx opendive doctor --fix

# Run automated E2E smoke verification
npm run test:smoke

# Start the 12-tool JSON-RPC 2.0 Stdio MCP Server
npx opendive mcp
```

**MCP Tools (`opendive mcp`)**: `opendive_observe`, `opendive_prompt`, `opendive_execute_dsl`, `opendive_annotate`, `opendive_clear_annotations`, `opendive_stop`, `opendive_som_inspect`, `opendive_ask_screen`, `opendive_list_macros`, `opendive_run_macro`, `opendive_history_query`, and `opendive_browser_tabs`.

---

## Shortcuts & Architecture

- **`Control + Space`**: Toggle floating Liquid Glass composer anywhere on macOS.
- **`↑` / `↓`** & **`Tab`** & **`/`**: Browse prompt history, accept ghost-text suggestion, or autocomplete slash macros.
- **`? ...` / `问：...`**: Read-only Ask Screen query with zero cursor interference.
- **`Esc`**: Clear active Inkwash annotations.
- **`Esc × 2`** (within 1s) or **physical mouse movement**: Immediate hardware-priority emergency stop / yield.
- **Realtime Protocol & Reverse Engineering**: See [docs/REVERSE_ENGINEERING.md](docs/REVERSE_ENGINEERING.md) for the complete binary analysis, `/realtime/od` event bus, and `settings.sock` NDJSON protocol.
