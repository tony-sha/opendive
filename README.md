<div align="center">
  <img src="docs/assets/icon.png" alt="OpenDive Blossom Icon" width="128" height="128" />

  <h1>OpenDive</h1>
  <p><strong>Real-Time Computer Use &amp; Liquid Glass Desktop Agent for macOS</strong></p>
  <p>Zero-dependency standalone macOS menu bar app · Set-of-Mark grounding · Inkwash HUD · 5-source dynamic model discovery</p>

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
    <a href="docs/REVERSE_ENGINEERING.md">Reverse-Engineering Spec</a>
  </p>
</div>

---

**OpenDive (`opendive`)** is an open-source, cross-platform clean-room implementation of **OpenAI Skydive (`com.openai.sky.dive`)**, pairing a native Swift/AppKit macOS menu bar & Liquid Glass overlay with a streaming line-oriented DSL, Set-of-Mark (`#N`) visual grounding, and a built-in Web Control Center.

## Preview

<p align="center">
  <img src="docs/assets/overlay-preview.png" alt="OpenDive Liquid Glass Overlay & Inkwash Annotations" width="100%" />
</p>
<p align="center"><em>Liquid Glass floating composer (<code>Ctrl+Space</code>), glowing Inkwash annotations, frosted <code>PlatterGlassView</code> labels, and live cursor compositing.</em></p>

| Control Center & Permissions Checkup | 5-Source Model Discovery & Dual-Model Settings |
| :---: | :---: |
| <img src="docs/assets/console-preview.png" alt="OpenDive Control Center" width="100%" /> | <img src="docs/assets/settings-preview.png" alt="OpenDive Settings Modal" width="100%" /> |

---

## Key Capabilities

- **Self-Contained macOS Menu Bar App (`OpenDive.app`)**:
  - Zero runtime dependencies — embeds an `arm64` Node.js runtime, pre-built Web Studio & Realtime Server, and native `opendive-mac-bridge` (`ScreenCaptureKit` + `AXUIElement` + `CGEvent`).
  - Automatic `LocalServerSupervisor` process management, optional LaunchAgent launch-at-login, one-click grouped model switching directly from the menu bar, and persistent state stored cleanly in `~/Library/Application Support/OpenDive/state.json`.
- **Liquid Glass Floating HUD & Inkwash Overlay**:
  - Press **`Control + Space`** anywhere on macOS to summon or dismiss the floating Liquid Glass composer with animated **Blossom Orb** state feedback.
  - GPU/Quartz **Inkwash** strokes, translucent highlighters, frosted annotation cards with hover-to-dismiss `×`, and radial **Safety Confirmation Ring** (`confirm MILLISECONDS X,Y`).
  - Hardware-priority **Privacy Shield** (password-manager bundle-ID blocklist, incognito/secure-input detection, physical mouse-move yield, `Esc` to clear ink, **`Esc × 2`** emergency stop) plus optional continuous voice real-time control.
- **Set-of-Mark (`#N`) Grounding & Smart Frontmost Crop**:
  - Automatically tags interactive accessibility elements with `#N` badges (`click #3`, `type #5 "..."`) and crops/zooms onto the frontmost window for accurate vision-driven targeting.
- **5-Source Dynamic Model Discovery & Fast/Slow Dual-Model Escalation**:
  - Discovers available models across **ChatGPT**, **Claude**, **AGY (Antigravity / Gemini)**, **DeepSeek**, and **Magpie** gateways.
  - Supports automatic fast-to-deep model escalation (`fastProvider` → `provider` on retry or confirmation gates) alongside `Drive`, `Guide`, `Background`, and `Dry-Run` execution modes.
- **Reusable Local Macros, 4-Item Privacy Checkup & Bilingual UI**:
  - Save any multi-step DSL sequence as a `0ms`-replayable voice/text **Macro Workflow** (`/api/macros`).
  - Built-in **4-item macOS Privacy Permissions Checkup** (Screen Recording, Accessibility, Microphone, Speech Recognition) with one-click System Settings deep links and full **English / 简体中文** UI & voice synchronization.

---

## Installation

### Option 1: Download `.dmg` (Recommended — No Xcode or Node.js Required)

1. Download the latest **`OpenDive-v*-arm64.dmg`** from **[GitHub Releases](https://github.com/tony-sha/opendive/releases/latest)** (Apple Silicon `arm64`, macOS 14+).
2. Open the `.dmg` and drag **`OpenDive.app`** into **`/Applications`**.
3. **First-Launch Gatekeeper Notice (Important)**:
   > **Note:** This release is not yet notarized with an Apple `Developer ID Application` certificate. When launching a browser-downloaded `.dmg` for the first time, macOS Gatekeeper may block it with *"cannot be opened because Apple cannot check it for malicious software"*.
   >
   > Clear the quarantine attribute once in Terminal before opening:
   > ```bash
   > xattr -cr /Applications/OpenDive.app
   > ```
4. Launch **`/Applications/OpenDive.app`**, open the Control Center (`http://127.0.0.1:8765`), and grant the 4 macOS permissions in **System Settings → Privacy & Security**:
   - **Screen Recording** & **Accessibility** *(required for live vision capture and desktop control)*
   - **Microphone** & **Speech Recognition** *(optional, for voice commands)*

---

### Option 2: Build from Source

Only **Xcode Command Line Tools** (`xcode-select --install` — **full `Xcode.app` is NOT required**) and **Node.js 20+** are needed to build the self-contained `.app` and `.dmg` on macOS:

```bash
git clone https://github.com/tony-sha/opendive.git
cd opendive
npm install
npm run build
npm test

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

Store notarization credentials once via `xcrun notarytool store-credentials "opendive-notary" --apple-id ... --team-id ... --password ...`. `native/macos/build-mac.sh` automatically verifies `codesign --verify --deep --strict` and signs the embedded `Contents/Helpers/node` runtime with minimal JIT entitlements (`native/macos/node-entitlements.plist`).

---

## Cross-Platform Sandbox, CLI & MCP Server

OpenDive also includes an interactive virtual desktop sandbox, Linux X11 & Windows adapters, and a JSON-RPC 2.0 Stdio MCP server (`npm run mcp`) that run on macOS, Linux, and Windows:

```bash
# Run zero-key CLI demo
npm run demo

# Launch full Web Studio + Realtime WebSocket Server (/realtime/od)
npm start
# Open http://127.0.0.1:8765

# Inspect system & discovered model sources
npx opendive doctor
```

---

## Architecture & Shortcuts

- **`Control + Space`**: Toggle floating Liquid Glass composer anywhere on macOS.
- **`Esc`**: Clear active Inkwash annotations.
- **`Esc × 2`** (within 1s) or **physical mouse movement**: Immediate hardware-priority emergency stop / yield.
- **Realtime Protocol & Reverse Engineering**: See [docs/REVERSE_ENGINEERING.md](docs/REVERSE_ENGINEERING.md) for the complete binary analysis, `/realtime/od` event bus, and `settings.sock` NDJSON protocol.
