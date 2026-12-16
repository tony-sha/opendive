<div align="center">
  <img src="docs/assets/icon.png" alt="OpenDive Blossom Icon" width="128" height="128" />

  <h1>OpenDive</h1>
  <p><strong>Real-Time Computer Use &amp; Liquid Glass Desktop Agent for macOS</strong></p>
  <p>Zero-dependency standalone macOS menu bar app · 3-Tier Semantic Resolver · Multi-display Liquid Glass HUD · Ask Screen · 5-source dynamic model discovery</p>

  <p>
    <a href="./README.md"><img src="https://img.shields.io/badge/lang-English-0ea5e9?style=flat-square" alt="English" /></a>
    <a href="./README.zh-CN.md"><img src="https://img.shields.io/badge/lang-%E7%AE%80%E4%BD%93%E4%B8%AD%E6%96%87-38bdf8?style=flat-square" alt="简体中文" /></a>
    <a href="https://github.com/tony-sha/opendive/releases/latest"><img src="https://img.shields.io/github/v/release/tony-sha/opendive?label=Download%20.dmg&color=10b981&style=flat-square" alt="Latest Release" /></a>
    <img src="https://img.shields.io/badge/macOS-14%2B%20Apple%20Silicon-1e293b?style=flat-square" alt="macOS 14+ Apple Silicon" />
  </p>

  <p>
    <strong><a href="https://github.com/tony-sha/opendive/releases/latest">Download Latest macOS .dmg (GitHub Releases)</a></strong>
    &nbsp;·&nbsp;
    <a href="#whats-new-in-v030">What's New in v0.3.0</a>
    &nbsp;·&nbsp;
    <a href="#installation">Installation</a>
    &nbsp;·&nbsp;
    <a href="#benchmark-eval">Benchmark</a>
    &nbsp;·&nbsp;
    <a href="docs/ROADMAP_v0.3.md">v0.3 Roadmap</a>
    &nbsp;·&nbsp;
    <a href="docs/REVERSE_ENGINEERING.md">Architecture Spec</a>
  </p>
</div>

---

**OpenDive (`opendive`)** is an open-source, cross-platform clean-room implementation of **OpenAI Skydive (`com.openai.sky.dive`)**, pairing a native Swift/AppKit macOS menu bar & multi-display Liquid Glass overlay with a streaming line-oriented DSL, 3-Tier Semantic Target Resolver, `DisplayFrameFence` stale-click protection, multi-turn Ask Screen, App Playbooks, MCP + Chrome/Arc CDP channels, and a 6-tab Web Control Center.

## Preview

<p align="center">
  <img src="docs/assets/overlay-preview.png" alt="OpenDive Liquid Glass Overlay, Inkwash Annotations & Confirm Ring" width="100%" />
</p>
<p align="center"><em>Liquid Glass floating composer (<code>Ctrl+Space</code>), glowing Inkwash annotations, hover-to-dismiss <code>PlatterGlassView</code> cards, live AI cursor, and target-anchored radial Confirm ring.</em></p>

| 6-Tab Control Center & Privacy Checkup | App Playbooks, MCP Client & CDP Channel (`v0.3.0`) |
| :---: | :---: |
| <img src="docs/assets/console-preview.png" alt="OpenDive 6-Tab Control Center" width="100%" /> | <img src="docs/assets/tools-preview.png" alt="OpenDive App Playbooks, MCP Tools & CDP Channel" width="100%" /> |

<p align="center">
  <img src="docs/assets/settings-preview.png" alt="OpenDive 5-Source Model Selector, Dynamic Execution Modes & 3-Tier Approval Policy" width="78%" />
</p>
<p align="center"><em>5-source dynamic model discovery, execution mode switcher, and 3-tier approval policy cards.</em></p>

---

## What's New in v0.3.0

- **3-Tier Semantic Target Resolver (`click_target` / `type_target`)**: Resolves UI targets in three fast stages — **L1** local AX fuzzy matching (0 LLM cost) → **L2** text-only Decider over compact AX trees → **L3** full vision Set-of-Mark (`#N`) + 2× zoom-crop fallback.
- **`DisplayFrameFence` Stale-Click Protection**: Uses `pgrid1` perceptual block fingerprints (ignoring the top menu bar clock) to abort stale clicks automatically if the foreground window switches, closes, or shifts mid-flight.
- **Compact AX Incremental Diff & Context Pruning**: Sends only structural AX deltas and `diff_box` annotations while pruning stale screenshots across multi-turn loops — cutting token overhead and eliminating duplicate form typing.
- **App Playbooks & Post-Action `focused-state` Verify**: Built-in shortcut knowledge for popular messaging, browser, editor, and file apps paired with sub-10ms post-action AX verification instead of waiting for full frame round-trips.
- **External MCP Client & Chrome/Arc CDP Direct Channel**: Mount external stdio/SSE MCP tool servers (`mcp <serverId> <toolName>`) with masked credentials and inspect/control Chrome or Arc DOM pages directly over focus-free CDP.
- **Multi-Turn Ask Screen & One-Click Convert to Action**: Ask follow-up questions in the floating `AskResultPanel` card without cursor interference, then promote any answer straight into a desktop execution prompt.
- **Record by Demonstration (`{{param}}` Macros)**: Record real desktop clicks and keystrokes into reusable parameterized `/` slash macros with auto-extracted `{{placeholders}}`, automatic naming when left blank, and 0ms `/macro arg` replay.
- **Multi-Screen Collage, Voice Auto-Send & `eval/` Benchmark**: Follows active displays with an optional secondary-display collage strip, supports optional auto-send after voice pause refinement, and ships a 16-scenario quantitative benchmark suite (`npm run eval`, see [docs/ROADMAP_v0.3.md](docs/ROADMAP_v0.3.md)).

---

## Key Capabilities

### 1. Native macOS Liquid Glass HUD & Multi-Display Experience
- **Self-Contained Menu Bar App (`OpenDive.app`)**: Zero runtime dependencies — bundles an `arm64` Node.js runtime, pre-built 6-tab Web Control Center & Realtime Server, and native `opendive-mac-bridge` (`ScreenCaptureKit` + `AXUIElement` + `CGEvent`), with automatic `LocalServerSupervisor` management, LaunchAgent launch-at-login, grouped model switching, and one-click **Check for Updates**.
- **Icon-Only Menu Bar & Zero Implicit Mic**: Clean monochrome menu bar icon that lights up with a red indicator dot only while actively listening — never activates the microphone implicitly.
- **Multi-Display Smart Follow, Collage Strip & 30s Onboarding**: Floating Liquid Glass composer (`Control + Space`) and overlays automatically follow your active window/display, with optional multi-display collage awareness and a 30-second first-launch onboarding card.
- **In-Place Radial Confirm Ring & 3-Tier Approval Policy**: Target-anchored circular `ConfirmRingPanel` countdown at the exact action coordinates, governed by three approval tiers: **Ask for approval**, **Auto-approve safe actions** *(default)*, and **Full access**.
- **Smooth AI Cursor, Interactive Cards & Live Step Pill**: Smooth `AgentCursorPanel` with live action pill, hover-to-dismiss `×` frosted annotation cards that also clear linked Inkwash strokes, and a compact execution-state progress pill supporting **Pause / Resume / mid-flight Steer**.

### 2. Zero-Shortcut Voice & Composer Flow
- **Smart Prompt Ergonomics**: Browse prior prompts with `↑` / `↓`, accept ghost-text next-action suggestions with `Tab`, and trigger saved workflows with `/` slash macro autocomplete (including parameterized `/macro value` invocations).
- **Hybrid Typing + Voice, Pause Auto-Refine & Optional Auto-Send**: Edit text manually while dictating incrementally, speak natural self-corrections across pauses (e.g. *"Draft an email to Alice, wait no, open Calendar instead"* → *"Open Calendar"*), and optionally enable **Auto-Send Voice on Pause**.
- **Sanitized Clipboard Context**: Automatically strips sensitive tokens/secrets before referencing clipboard context on demand.

### 3. Multi-Turn Read-Only Ask Screen (`? ...` / `问：...`)
- Prefix any prompt with `? `, `问：`, `/ask `, or `ask: ` to inspect the active screen without moving the cursor or modifying any window.
- Ask follow-up questions in the same thread inside the floating `AskResultPanel`, copy replies in one click, or click **Convert to Action** to run the answer as an execution step.

### 4. Grounding Precision, Speed & Guardrails
- **3-Tier Resolver + `DisplayFrameFence` + AX Incremental Diff**: Combines deterministic L1 AX matching, text-only L2 Decider, L3 SoM (`#N`) + 2× zoom-crop fallback, `pgrid1` frame-fence protection, and `focused-state` post-action verification.
- **Focus-Free Browser Channels (AppleEvents + CDP) & App Playbooks**: Inspect tabs and interact with **Chrome**, **Arc**, and **Safari** without stealing focus, accelerated by App Playbooks shortcut rules, external MCP tools, and isolated `CGEvent` modifier state.
- **Pre-Capture App Guardrails & CSRF Hardening**: Blocked-app and sensitive-app rules (password managers, incognito windows, custom apps) intercept **before** screen capture occurs, backed by origin/CSRF checks on local HTTP/WebSocket endpoints.

### 5. Local Zero-Dependency SQLite History, Recorder & Stats
- **Built-In `node:sqlite` Storage**: Zero native C++ build dependencies — stores task history and 320px step thumbnail timelines for visual replay, complete with an **Incognito Mode** toggle and keyword-based history cleanup.
- **Record by Demonstration & Lightweight Scheduler**: Record desktop actions into parameterized `{{var}}` macros with `/` slash aliases and recurring schedules, or save any completed history run as a 0ms replay macro.
- **Real Token, Channel & Benchmark Stats**: Inspect per-model latency, token cost, acceleration-channel breakdown, and recent `eval/` scorecard results in the **Stats** tab.

---

## Benchmark (`eval/`)

OpenDive v0.3.0 introduces a standardized 16-scenario bilingual (`en-US` / `zh-CN`) desktop control evaluation suite (`eval/scenarios.ts`, `eval/runner.ts`) spanning 8 categories: `messaging`, `browser`, `form`, `safety`, `ask`, `voice`, `macro`, and `resilience`.

```bash
# Run deterministic offline CI benchmark (< 2s, $0)
npm run eval

# Compare live models across categories
npx tsx eval/runner.ts --provider openai:gpt-4o --provider anthropic:claude-sonnet-4-20250514
```

| Provider | Mode | Pass Rate | First-Pass | Avg Turns | Avg Latency | P95 Latency | Accel Ratio | Zero-Turn |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `demo:opendive` | offline | **16/16 (100%)** | **16/16 (100%)** | 0.81 | 81.1ms | 416.1ms | 40.7% | 43.8% |

See [docs/ROADMAP_v0.3.md](docs/ROADMAP_v0.3.md) for the full v0.3.0 reliability goals, category metrics, and architecture roadmap.

---

## Installation

### Option 1: Download `.dmg` (Recommended — No Xcode or Node.js Required)

1. Download **`OpenDive-v0.3.0-arm64.dmg`** (or the latest release) from **[GitHub Releases](https://github.com/tony-sha/opendive/releases/latest)** (Apple Silicon `arm64`, macOS 14+).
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
brew tap tony-sha/tap
brew install --cask opendive

# If Gatekeeper blocks first launch on locally-signed builds:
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
npm run eval

# Package self-contained OpenDive.app + native/macos/build/OpenDive-v0.3.0-arm64.dmg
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

OpenDive also includes an interactive virtual desktop sandbox, Linux X11 & Windows adapters, a self-healing `doctor` CLI, an automated E2E smoke suite, a 16-scenario `eval` runner, and a **12-tool JSON-RPC 2.0 MCP Server**:

```bash
# Run zero-key CLI sandbox demo
npm run demo

# Launch full 6-Tab Web Control Center + Realtime WebSocket Server (/realtime/od)
npm start
# Open http://127.0.0.1:8765

# Diagnose environment, model sources, file permissions (0600), and stale sockets
npx opendive doctor
npx opendive doctor --fix

# Run automated E2E smoke verification (7/7) & 16-scenario desktop eval (16/16)
npm run test:smoke
npm run eval

# Start the 12-tool JSON-RPC 2.0 Stdio MCP Server
npx opendive mcp
```

**Built-in MCP Tools (`opendive mcp`)**: `opendive_observe`, `opendive_prompt`, `opendive_execute_dsl`, `opendive_annotate`, `opendive_clear_annotations`, `opendive_stop`, `opendive_som_inspect`, `opendive_ask_screen`, `opendive_list_macros`, `opendive_run_macro`, `opendive_history_query`, and `opendive_browser_tabs`.

---

## Shortcuts & Architecture

- **`Control + Space`**: Toggle floating Liquid Glass composer anywhere on macOS.
- **`↑` / `↓`** & **`Tab`** & **`/`**: Browse prompt history, accept ghost-text suggestion, or autocomplete parameterized slash macros (`/macro arg`).
- **`? ...` / `问：...`**: Read-only multi-turn Ask Screen query with zero cursor interference and one-click **Convert to Action**.
- **`Esc`**: Clear active Inkwash annotations.
- **`Esc × 2`** (within 1s) or **physical mouse movement**: Immediate hardware-priority emergency stop / yield.
- **Roadmaps & Architecture**: See [docs/ROADMAP_v0.3.md](docs/ROADMAP_v0.3.md) for the v0.3.0 reliability roadmap and [docs/REVERSE_ENGINEERING.md](docs/REVERSE_ENGINEERING.md) for the binary analysis, `/realtime/od` event bus, and `settings.sock` NDJSON protocol.
