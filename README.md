# OpenDive — Real-Time Computer Use at the Speed of Thought

**OpenDive (`opendive`)** is an open-source, cross-platform clean-room replication of **OpenAI Skydive (`com.openai.sky.dive` build `26.1214.1002552`)**, grounded in first-hand static reverse engineering of the official macOS `ChatGPT.app` (`26.1212.41730`) and embedded `Skydive.app` release.

Read the complete binary reverse-engineering report in [docs/REVERSE_ENGINEERING.md](docs/REVERSE_ENGINEERING.md).

## Key Features Replicated & Extended

- **Authentic Streaming Line-Oriented DSL (`src/core/dsl.ts`)**: `move X,Y [SPEED]`, `move +DX,+DY`, `click`, `down`, `up`, `drag`, `scroll DY[,DX]`, `text`, `press`, `release` (with strict invariant validation before `text` & `confirm`), `sleep`, `wait`, `confirm MILLISECONDS X,Y`, `pen1`, `bg move/down/up/on/off`, `text1`, `erase`, `selection copy/cut/paste`, and `note.write`.
- **Sub-Millisecond Bilingual Instant Grammar (`src/core/instant-commands.ts`)**: English + 中文 instant local commands (`scroll down` / `向下滚动`, `next tab`, `clear annotations` / `清除标注`, `label Hello`, `again`) executed without an LLM round-trip.
- **21-Event `/realtime/od` (and `/realtime/sd` compat) WebSocket Protocol + Authentic Unix `settings.sock`**: Full event bus (`session.created`, `computer.commands`, `computer.command.results`, `computer.input.nack`, `computer.safety.started/finished`, `confirm.cancel`, `annotations.clear`, `task.activate/finish`, `memory.history.request/page`, `telemetry.report`, etc.) plus `/tmp/opendive-*/settings.sock` with 32-byte hex authentication and NDJSON schema.
- **Liquid Glass UI, Blossom Orb, Angled Spring Cursor & Inkwash Overlay (`src/ui/`)**:
  - 60 FPS multi-petal animated **Blossom Orb** reacting to idle/listening/working/confirm/shield states
  - Frosted **Liquid Glass Composer** (`Ctrl+Space` toggle, Voice + Text switching, mode switcher, speed tiers)
  - Smooth **Inkwash** pen strokes, translucent highlighters, frosted **PlatterGlassView** annotation cards with hover-to-reveal `×` dismiss, and radial **Safety Confirmation Ring**
  - Live 30 FPS change-gated video feed mini-monitor with **pointer arrow compositing**
- **Exact Privacy Shield & Hardware-Priority Interrupts (`src/core/safety.ts`)**: Hardcoded password-manager bundle-ID blocklist (`com.bitwarden.desktop`, `com.apple.keychainaccess`, `com.dashlane.dashlanephonefinal`, `com.nordsec.nordpass`, `me.proton.pass.*`) + incognito detection, 4 execution modes (`drive`, `guide`, `background`, `dry-run`), mouse-move override yield, and `Esc` / `Esc × 2` emergency stop.
- **Model-Agnostic Streaming Brain (`src/providers/`)**: Works out of the box with zero API keys (`demo:opendive`), or plug in OpenAI, Anthropic, Gemini, OpenRouter, Ollama, or Volcengine Ark.
- **Cross-Platform Adapters + MCP Server (`src/adapters/`, `src/mcp/`, `native/macos/`)**: Built-in interactive virtual desktop sandbox, Linux X11 adapter, macOS Quartz/Swift companion (`native/macos/OpenDiveBridge.swift`), Windows PowerShell/Win32 adapter, and JSON-RPC 2.0 Stdio MCP server (`npm run mcp`).

## Quick Start

### 1. Native macOS Desktop Control + GPT-6.1 Terra (Recommended on Mac)

Requires macOS 14+ with Xcode Command Line Tools (`xcode-select --install`).

```bash
git clone https://github.com/your-org/opendive.git
cd opendive
npm install
npm run build
npm run mac:build   # Compiles native opendive-mac-bridge + OpenDive.app

# Grant Screen Recording & Accessibility to Terminal / OpenDive in:
# System Settings -> Privacy & Security

# Launch native click-through Inkwash overlay + GPT-6.1 Terra brain:
export OPENAI_API_KEY="sk-..."
# Optional if using a corporate/custom OpenAI-compatible gateway:
# export OPENAI_BASE_URL="https://your-gateway/v1"
# Optional: override model or port (OPENDIVE_PROVIDER / OPENDIVE_PORT; legacy SKYDIVE_* also supported)
npm run mac:start
```

- Press **`Control + Space`** anywhere on macOS to summon/hide the floating Liquid Glass composer.
- Press **`Esc`** once to clear Inkwash drawings; press **`Esc × 2`** within 1s for immediate emergency stop.
- Web Inspector & Settings Studio also runs simultaneously at `http://127.0.0.1:8765`.
- Switch models directly from the macOS menu bar (**Model / 切换模型** submenu, grouped by subscription) or in the Web Studio Settings modal.

#### Code Signing, Hardened Runtime & Notarization (macOS)

`native/macos/build-mac.sh` bundles `opendive-mac-bridge` inside `OpenDive.app/Contents/Helpers/` and automatically picks the best signing identity from your keychain (`security find-identity -v -p codesigning`):

1. Explicit `OPENDIVE_CODESIGN_IDENTITY` (legacy `SKYDIVE_CODESIGN_IDENTITY` also supported; strict — fails if missing)
2. First valid `Developer ID Application:` certificate (automatically enables Hardened Runtime `--options runtime`, `--timestamp`, `native/macos/entitlements.plist`, and `codesign --verify --deep --strict`)
3. `Apple Development:` / `OpenDive Local Dev` certificate
4. Ad-hoc `--sign -` fallback (rebuilding changes cdhash, so macOS TCC may ask to re-grant permissions until a `Developer ID Application` or `Apple Development` certificate is imported)

```bash
# Auto-detect signing identity in keychain
npm run mac:build

# Optional: specify signing identity, notarize + staple, and install to /Applications/OpenDive.app
OPENDIVE_CODESIGN_IDENTITY="Developer ID Application: Your Name (TEAMID)" \
OPENDIVE_NOTARIZE_PROFILE="opendive-notary" \
OPENDIVE_INSTALL_APP=1 \
npm run mac:build
```

Store notarization credentials once with `xcrun notarytool store-credentials "opendive-notary" --apple-id ... --team-id ... --password ...`.

### 2. Zero-Key Interactive Sandbox Mode (Any OS)

```bash
npm install
npm run build
npm test

# Run zero-key CLI demo
npm run demo

# Launch full Studio UI + Realtime Server (/realtime/od)
npm start
# Open http://127.0.0.1:8765
```
