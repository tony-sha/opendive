<div align="center">
  <img src="docs/assets/icon.png" alt="OpenDive Blossom Icon" width="128" height="128" />

  <h1>OpenDive</h1>
  <p><strong>Real-Time Computer Use, Full-Duplex Live Companion &amp; Liquid Glass Desktop Agent for macOS</strong></p>
  <p>Self-Contained macOS Menu Bar App · Apple Porcelain Light &amp; Obsidian Dark · Local Desktop Memory · Adaptive Model Router · 48-Cell Live Eval</p>

  <p>
    <a href="https://tony-sha.github.io/opendive/"><img src="https://img.shields.io/badge/Website-opendive.pages-2563eb?style=flat-square" alt="Official Website" /></a>
    <a href="./README.md"><img src="https://img.shields.io/badge/lang-English-0ea5e9?style=flat-square" alt="English" /></a>
    <a href="./README.zh-CN.md"><img src="https://img.shields.io/badge/lang-%E7%AE%80%E4%BD%93%E4%B8%AD%E6%96%87-38bdf8?style=flat-square" alt="简体中文" /></a>
    <a href="https://github.com/tony-sha/opendive/releases/tag/v1.0.1"><img src="https://img.shields.io/badge/release-v1.0.1-10b981?style=flat-square" alt="Release v1.0.1" /></a>
    <a href="https://github.com/tony-sha/opendive/releases/latest"><img src="https://img.shields.io/github/v/release/tony-sha/opendive?label=Download%20.dmg&color=0ea5e9&style=flat-square" alt="Latest Release" /></a>
    <img src="https://img.shields.io/badge/macOS-14%2B%20Apple%20Silicon-1e293b?style=flat-square" alt="macOS 14+ Apple Silicon" />
  </p>

  <p>
    <strong><a href="https://tony-sha.github.io/opendive/">Official Website</a></strong>
    &nbsp;·&nbsp;
    <strong><a href="https://tony-sha.github.io/opendive/skydive-alternative/">vs OpenAI Skydive</a></strong>
    &nbsp;·&nbsp;
    <strong><a href="https://github.com/tony-sha/opendive/releases/download/v1.0.1/OpenDive-v1.0.1-arm64.dmg">Download OpenDive-v1.0.1-arm64.dmg</a></strong>
    &nbsp;·&nbsp;
    <a href="#whats-new-in-v100">What's New in v1.0.0</a>
    &nbsp;·&nbsp;
    <a href="#installation">Installation</a>
    &nbsp;·&nbsp;
    <a href="#benchmark-eval">Benchmark &amp; Leaderboard</a>
    &nbsp;·&nbsp;
    <a href="docs/REVERSE_ENGINEERING.md">Architecture Spec</a>
  </p>
</div>

<p align="center">
  <a href="https://tony-sha.github.io/opendive/#demo">
    <img src="docs/assets/demo-en.gif" alt="OpenDive Real-Machine Demo — Click for 1080p HD Playback on Official Website" width="100%" />
  </a>
</p>
<p align="center">
  <strong><a href="https://tony-sha.github.io/opendive/#demo">▶ Watch 1080p HD Real-Machine Demo &amp; Interactive Showcase on the Official Website</a></strong>
</p>

---

**OpenDive (`opendive`)** is an open-source native macOS alternative to OpenAI Skydive featuring a **2–30× faster 4-channel hybrid execution engine**. It pairs a zero-dependency Swift/AppKit macOS menu bar app & multi-display Liquid Glass HUD with a full-duplex multimodal **Live Companion**, **100% local `0600` SQLite Personal Desktop Memory**, a **Composable Multi-Step Workflow Engine**, a **History-Driven Adaptive Model Router**, **Skill Packs (`.opendive-pack.json`)**, and a streamlined **4-Tab Control Center** styled in **Apple Porcelain Light** (default), **Obsidian Dark**, or **Follow System**.

## Preview

<p align="center">
  <img src="docs/assets/console-preview.png" alt="OpenDive v1.0.0 Apple Porcelain Light 4-Tab Control Center" width="100%" />
</p>
<p align="center"><em>v1.0.0 Apple Porcelain Light 4-Tab Workspace: 4/4 privacy permissions pill, Live Companion fluid orb stage, Smart Model Routing, and Recent Activity.</em></p>

| Activity &amp; Insights · Channel Efficiency &amp; Eval Leaderboard | Automation · Skill Packs Store (`.opendive-pack.json`) |
| :---: | :---: |
| <img src="docs/assets/benchmark-preview.png" alt="OpenDive Scene Routing Profile, Channel Efficiency & Multi-Model Eval Leaderboard" width="100%" /> | <img src="docs/assets/tools-preview.png" alt="OpenDive Skill Packs Store & Workflows" width="100%" /> |

| Settings · Multi-Theme, Smart Routing &amp; Zero-Leak Keys | Native Multi-Display Liquid Glass HUD &amp; Confirm Ring |
| :---: | :---: |
| <img src="docs/assets/settings-preview.png" alt="OpenDive Light Settings Modal" width="100%" /> | <img src="docs/assets/overlay-preview.png" alt="OpenDive Liquid Glass Overlay, Inkwash Annotations & Confirm Ring" width="100%" /> |

---

## What's New in v1.0.0

- **Apple Porcelain Light (Default) + Obsidian Dark + Follow System**: Unified multi-theme design across the Web Control Center and native Swift/AppKit floating HUD (`GlassComposer`, `AskResultPanel`, `ConfirmRingPanel`, and Live Dynamic Island capsule), persisted locally and synced in real time.
- **4-Tab Minimal Control Center & 10-Row Apple-Native Menu Bar**: Reorganized from 6 tabs into 4 crisp workspaces — **Workspace**, **Automation** (Macros / Workflows / Skill Packs), **Memory & Safety** (Desktop Memory / Guardrails / Playbooks & MCP & CDP), and **Activity & Insights** (History / Benchmark & Leaderboard) — paired with an Apple-native 10-row macOS status bar menu.
- **Optional Full-Duplex Live Companion (Beta)**: Real-time multimodal voice + vision companion supporting **Qwen3.8-Omni Realtime**, **Gemini Live**, and **OpenAI Realtime**, featuring a fluid Voice Orb stage in Web UI, a top macOS Dynamic Island capsule, strict **Manual-Only / Zero Implicit Mic** safeguards, high-resolution screen inspection (`inspect_screen_hd`), and async background handoff to the main desktop execution engine (`delegate_desktop_task`).
- **100% Local `0600` SQLite Personal Desktop Memory**: Zero-dependency `node:sqlite` memory store (`memory.sqlite3`, owner-only `0600`) for contacts, workspace paths, app preferences, and workflow habits — featuring automatic API key/secret blocking and strict **Incognito Mode** isolation.
- **Composable Multi-Step Workflow Engine**: Orchestrates **7 step executors** (`ask_screen`, `browser_cdp`, `mcp_tool`, `macro`, `dsl_batch`, `desktop_prompt`, `confirm_gate`, plus `notify`) with conditional branching, retry policies, `confirm_gate` safety circuit breaking, and `Esc` emergency abort.
- **History-Driven Adaptive Model Router & In-Process Eval Leaderboard**: Routes each task automatically across **Balanced / Fast / Cost-Saving / Accurate** strategies based on task category and historical success/latency, backed by an in-process 16-scenario / 48-cell cross-model evaluation runner (`POST /api/eval/run`, zero external CLI spawn).
- **Skill Packs Store (`.opendive-pack.json`)**: Ships 3 curated built-in packs (**Developer Efficiency**, **Browser Research**, **Messaging Safe**), lossless bundle export (Playbooks + Macros + Workflows), and security pre-flight validation on import (`dryRun` preview + secret/shell rejection).
- **In-App SHA-256 Verified Updater & GitHub Actions Release Pipeline**: Native Swift `InAppUpdater` verifies release DMG binaries against `SHA256SUMS.txt` using `CryptoKit` before replacing `/Applications/OpenDive.app`, automated alongside `.github/workflows/release.yml` and `packaging/homebrew/publish-tap.sh`.

---

## Core Capabilities

### 1. Native macOS Liquid Glass HUD & Multi-Display Control
- **Self-Contained Menu Bar App (`OpenDive.app`)**: Zero runtime dependencies — bundles an `arm64` Node.js runtime, pre-built 4-Tab Web Control Center & Realtime Server, and native `opendive-mac-bridge` (`ScreenCaptureKit` + `AXUIElement` + `CGEvent`), with `LocalServerSupervisor` auto-recovery, LaunchAgent launch-at-login, grouped model switching, and SHA-256 verified **Check for Updates**.
- **Multi-Screen Targeted Capture (`builtin` / `external` / `all`)**: Target a specific display or capture secondary-display collage strips without losing active-window follow behavior.
- **Zero Implicit Mic & 3-Tier Approval Policy**: Microphone activates strictly on explicit user action. Target-anchored radial `ConfirmRingPanel` enforces **Ask for approval**, **Auto-approve safe actions** *(default)*, or **Full access**.
- **Smooth AI Cursor, Interactive Cards & Live Step Pill**: Smooth `AgentCursorPanel` with live action pill, hover-to-dismiss `×` frosted annotation cards, and a compact progress pill supporting **Pause / Resume / mid-flight Steer**.

### 2. Grounding Precision, Speed Channels & Safety Guardrails
- **3-Tier Semantic Target Resolver (`click_target` / `type_target`)**: **L1** local AX fuzzy matching (0ms, $0) → **L2** text-only Decider over compact AX trees → **L3** full vision Set-of-Mark (`#N`) + 2× zoom-crop fallback.
- **`DisplayFrameFence` + AX Incremental Diff + Post-Action `focused-state`**: Uses `pgrid1` perceptual block fingerprints to abort stale clicks on mid-flight window switches, prunes stale screenshots, and verifies post-action focus in sub-10ms.
- **Focus-Free Chrome/Arc CDP & App Playbooks**: Inspect tabs and drive Chrome/Arc DOM directly over CDP without stealing window focus, accelerated by built-in App Playbooks, external stdio/SSE MCP servers, and isolated `CGEvent` modifier state.
- **Pre-Capture Privacy Shield & CSRF Protection**: Password managers, incognito windows, and blocked apps halt capture **before** pixels leave the screen; all local HTTP/WebSocket routes enforce strict loopback `Host`/`Origin` CSRF checks.

### 3. Multi-Turn Ask Screen, Record by Demonstration & Local SQLite Storage
- **Multi-Turn Read-Only Ask Screen (`? ...` / `问：...`)**: Inspect any display without moving the cursor, ask follow-up questions inside `AskResultPanel`, and click **Convert to Action** to execute.
- **Record by Demonstration (`{{param}}` Macros)**: Capture real clicks and keystrokes into parameterized `/` slash macros with auto-extracted `{{placeholders}}`, automatic blank-name inference, and 0ms `/macro arg` replay.
- **Zero-Dependency `node:sqlite` History & Memory**: Stores task timelines (`history.sqlite3`) with 320px thumbnails and personal desktop memory (`memory.sqlite3`), protected by `0600` file permissions and **Incognito Mode** isolation.

---

## Benchmark & Eval

OpenDive v1.0.0 runs both a 16-scenario bilingual (`en-US` / `zh-CN`) desktop control suite (`npm run eval`) and a 48-cell cross-model matrix (`npm run eval:matrix`) spanning 8 categories (`messaging`, `browser`, `form`, `safety`, `ask`, `voice`, `macro`, `resilience`) — plus in-process execution directly from **Activity & Insights → Insights**.

```bash
# Deterministic offline 16-scenario benchmark (< 2s, $0)
npm run eval

# Cross-model 48-cell matrix leaderboard
npm run eval:matrix

# Compare live models across categories
npx tsx eval/runner.ts --provider openai:gpt-4o --provider anthropic:claude-sonnet-4-20250514
```

| Model | Mode | Pass Rate | First-Pass | Avg Turns | P50 Latency | P95 Latency | Total Tokens | Est. Cost | Score |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `demo:fast` | offline | **16/16 (100%)** | **16/16 (100%)** | 0.81 | 10.3ms | 427.6ms | 18,167 | $0.0365 | 91.5 |
| `demo:balanced` | offline | **16/16 (100%)** | **16/16 (100%)** | 0.81 | 10.6ms | 416.8ms | 18,167 | $0.0365 | 90.0 |
| `demo:accurate` | offline | **16/16 (100%)** | **16/16 (100%)** | 0.81 | 13.3ms | 416.7ms | 18,167 | $0.0365 | 76.5 |

*Verified verification gates on v1.0.1: `npm run typecheck` ✅ · `npm run build` ✅ · `npm test` (34 test files / 288 tests) ✅ · `npm run test:smoke` (7/7 E2E checks) ✅ · `npm run eval` (16/16) ✅ · `npm run eval:matrix` (48/48) ✅ · `swiftc -O -warnings-as-errors` (0 warnings) ✅.*

---

## Installation

### Option 1: Download `.dmg` (Recommended — No Xcode or Node.js Required)

1. Download **`OpenDive-v1.0.1-arm64.dmg`** from **[GitHub Releases](https://github.com/tony-sha/opendive/releases/latest)** (Apple Silicon `arm64`, macOS 14+).
2. Verify checksum against `SHA256SUMS.txt` (optional), open the `.dmg`, and drag **`OpenDive.app`** into **`/Applications`**.
3. **First-Launch Gatekeeper Notice**:
   > **Note:** Locally signed builds are not yet notarized with an Apple `Developer ID Application` certificate. If macOS Gatekeeper blocks the first launch of a browser-downloaded `.dmg`, clear the quarantine attribute once in Terminal:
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
npm install
npm run typecheck
npm run build
npm test
npm run test:smoke
npm run eval
npm run eval:matrix

# Build & install self-contained OpenDive.app + native/macos/build/OpenDive-v1.0.1-arm64.dmg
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

## CLI, MCP Server & Shortcuts

OpenDive includes an interactive virtual desktop sandbox, Linux X11 & Windows adapters, a self-healing `doctor --fix` CLI, and a **12-tool JSON-RPC 2.0 Stdio MCP Server**:

```bash
# Zero-key interactive CLI sandbox demo
npm run demo

# Launch full 4-Tab Web Control Center + Realtime WebSocket Server (/realtime/od)
npm start

# Diagnose environment, model sources, 0600 key permissions, and stale sockets
npx opendive doctor
npx opendive doctor --fix

# Start the 12-tool JSON-RPC 2.0 Stdio MCP Server
npx opendive mcp
```

- **Built-in MCP Tools (`opendive mcp`)**: `opendive_observe`, `opendive_prompt`, `opendive_execute_dsl`, `opendive_annotate`, `opendive_clear_annotations`, `opendive_stop`, `opendive_som_inspect`, `opendive_ask_screen`, `opendive_list_macros`, `opendive_run_macro`, `opendive_history_query`, and `opendive_browser_tabs`.
- **Shortcuts**:
  - **`Control + Space`**: Toggle floating Liquid Glass composer anywhere on macOS.
  - **`↑` / `↓`** · **`Tab`** · **`/`**: Browse prompt history, accept ghost-text suggestion, or autocomplete parameterized slash macros (`/macro arg`).
  - **`? ...` / `问：...`**: Read-only multi-turn Ask Screen with zero cursor interference and one-click **Convert to Action**.
  - **`Esc`** / **`Esc × 2`**: Clear active Inkwash annotations (`Esc`) or trigger immediate hardware-priority emergency stop (`Esc × 2` or physical mouse move).
- **Architecture Spec**: See [docs/REVERSE_ENGINEERING.md](docs/REVERSE_ENGINEERING.md) for the `/realtime/od` protocol and `settings.sock` NDJSON architecture.

---

## License

OpenDive is licensed under the [MIT License](LICENSE). Third-party components retain their own licenses.
