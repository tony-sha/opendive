# OpenAI Skydive (`com.openai.sky.dive`) Reverse-Engineering Specification

> **Target Analyzed:** Official OpenAI macOS `ChatGPT.app` build `26.1212.41730` (Sparkle version `42668`, published `2026-12-16 03:05:15 UTC`) containing embedded `Skydive.app` build `26.1214.1002552` (commit SHA `9e02b9abfd07fe04508ab8e1376fb203496cfede`) and `SkydiveHelper.app`.
>
> **Method:** Pure static analysis of the public Sparkle release archive (Mach-O arm64 Swift binaries, `Info.plist`, `LaunchAgents`, Metal shaders, Electron `app.asar`, `@oai/sky` v0.8.6, and `SkyNative` `sky.node`), cross-referenced with open-source community clones (`walidboulanouar/freefall` and `saadkamal/opensky`).

---

## 1. Executive Summary

Contrary to early public speculation that OpenAI Skydive is merely an Electron overlay inside ChatGPT, static binary analysis reveals a **three-process hybrid native architecture**:

1. **Host Application (`ChatGPT.app` / `com.openai.codex`)**: Electron + Vite desktop host (`app.asar`) with a compiled Swift N-API addon (`native/sky.node` / `SkyNative`) and `@oai/sky` v0.8.6 CUA runtime. Manages user auth, Statsig feature gates, settings UI, and launches/supervises `Skydive.app`.
2. **Skydive Companion (`Skydive.app` / `com.openai.sky.dive`)**: A standalone **18.3 MB native Swift/SwiftUI/Metal macOS 26+ binary** (originally codenamed **Hyperdrive**, with earlier companion components named **Spot**). It handles:
   - Continuous live desktop capture (`ScreenCaptureKit`, up to 30 FPS) with **software cursor compositing into the outbound video stream** (`"Draw an arrow at the Mac pointer position in the video sent to the model."`).
   - Direct microphone capture & playback via `AVFoundation`/`CoreAudio`.
   - Real-time transport to `/realtime/sd` over **`LiveKitWebRTC.framework`** (video + Opus audio + DataChannel).
   - Native Liquid Glass floating composer UI (`GlassComposer`, `BlossomMetalSurface`, `AgentCursorView`), GPU ink drawing (`SubmittedInk.metallib` + `Inkwash`), click-through overlay (`PointerPassthrough`), and hardware-priority user interrupt detection (`PhysicalInputMonitor`).
   - Local SQLite persistence (`skydive.sqlite3` & `activity.sqlite3`) with VFS task notes and history checkpoints.
3. **Always-On Helper (`SkydiveHelper.app` / `com.openai.sky.dive.agent`)**: Registered as a `LaunchAgent` (`MachServices: com.openai.sky.dive.agent`, `RunAtLoad: true`, `KeepAlive.SuccessfulExit: false`) to keep global hotkeys (`Control + Space`, `Esc × 2`) responsive even when the main Skydive UI is dormant.

---

## 2. Process Topology & IPC Architecture

```mermaid
flowchart TB
    subgraph Host["ChatGPT.app (Electron + SkyNative)"]
        EB["early-bootstrap (Main Process)"]
        SN["native/sky.node (SkyNative Swift N-API)"]
        SOCK["Unix Socket Server\n/tmp/codex-skydive-*/settings.sock\n(32-byte hex auth + NDJSON)"]
        EB --- SN
        EB --- SOCK
    end

    subgraph Helper["SkydiveHelper.app (LaunchAgent)"]
        HK["com.openai.sky.dive.agent\nGlobal Hotkeys (⌃Space / Esc×2)"]
    end

    subgraph Skydive["Skydive.app (Native Swift + Metal, com.openai.sky.dive)"]
        DS["DesktopSession\nState & Command Loop"]
        SCK["ScreenCaptureKit\n<=30 FPS + Cursor Arrow Composite"]
        AUD["AVFAudio / CoreAudio\nDirect Voice Stream"]
        TX["SkydiveTransceiver\nLiveKitWebRTC.framework"]
        DC["DesktopControl\nClickPacing + CGEvent + AXUIElement"]
        INK["Inkwash / SubmittedInk.metallib\nPen, Highlighter, PlatterGlassView"]
        PIM["PhysicalInputMonitor\nMouse Override & Double-Esc Kill"]
        DB["SQLite\nskydive.sqlite3 + activity.sqlite3"]
        UI["GlassComposer + BlossomMetalSurface\n+ AgentCursorView"]

        DS --- SCK
        DS --- AUD
        DS --- TX
        DS --- DC
        DS --- INK
        DS --- PIM
        DS --- DB
        DS --- UI
    end

    subgraph Cloud["OpenAI Realtime Backend"]
        RT["/realtime/sd\nLiveKit WebRTC + GPT-6.1 Terra"]
    end

    SOCK <-->|"Settings Sync, Launcher State,\nHandoff & Login Config"| DS
    HK -->|"Wake / Open / Stop"| DS
    TX <-->|"Video Track (<=30fps)\nAudio Track (Opus)\nDataChannel (Events + DSL)"| RT
```

### 2.1 Host ↔ Skydive Unix Settings Socket (`settings.sock`)
Extracted from `early-bootstrap-916-9df7c52764eb9540.js`:
- **Path:** Temporary directory `/tmp/codex-skydive-<random>/settings.sock`.
- **Authentication:** Host generates a 32-byte random hex token (`randomBytes(32).toString("hex")`). First line sent by `Skydive.app` over the Unix socket MUST match the exact hex token within 5,000 ms, or the connection is destroyed.
- **Framing:** Newline-delimited JSON (NDJSON).
- **Schema (`sections` & `controls`):**
  - Control kinds: `toggle`, `choice`, `slider`, `text`, `action`, `info`, `shortcut`.
  - Discovered Control IDs & defaults (`com.openai.sky.dive`):
    - `launcherShortcut` (`skydive.launcherShortcut`) — Default `Control + Space` (note legacy rename hook from `"Open Hyperdrive"` → `"Open Skydive"`).
    - `stopShortcut` (`skydive.stopShortcut`) — Default `Esc × 2` (renamed from `"Stop Hyperdrive"` → `"Stop Skydive"`).
    - `modelSpeed` (`skydive.modelSpeed.*`) — Tier selector (`Default`, `Fast`, `Fastest`, hint: `"Applies next time you stop Skydive."`).
    - `cursorSpeed` (`CursorSpeed`) — Preset controlling pointer travel speed (`ClickPacing.swift`).
    - `skydive.startWithChatGPT` — Background launch preference (`SkydiveSupportsBackgroundLaunch`).
    - `skydive.websocketLog.showCommands` — Live streaming command log toggle.
- **Launcher State Machine:** `closed` → `visible` → `working` → `returning` (with launcher geometry measurement `{x, y, diameter}` for smooth dock-to-composer spring transitions).

---

## 3. Swift Module Map of `Skydive.app`

Recovered directly from embedded source path symbols in `Contents/MacOS/Skydive`:

| Module / Directory | Source Files | Responsibility |
|---|---|---|
| `Skydive/` | `SkydiveApp.swift`, `DesktopSession.swift`, `AgentCursorView.swift`, `BlossomMetalSurface.swift`, `BlossomTiming.swift`, `ComposerGlass.swift`, `GlassComposer.swift`, `GlassDockTile.swift`, `ComposerMenuBar.swift`, `ComposerOverview.swift`, `LauncherPanel.swift`, `LauncherPrompt.swift`, `PhysicalInputMonitor.swift`, `PointerPassthrough.swift`, `RemoteDesktopWindow.swift`, `SecureInputFocus.swift`, `SkydiveOnboardingView.swift`, `VirtualInput.swift` | Core session lifecycle, Liquid Glass UI, animated Metal petal orb (`DockPetalMask.png` + `DockArtwork-26/27`), angled AI cursor, physical mouse/keyboard override detection, click-through overlay, secure-input focus detection, and virtual cursor capture. |
| `DesktopControl/` | `ClickPacing.swift`, `DesktopInput.swift`, `DesktopText.swift`, `DrawingLabelLayer.swift`, `DrawingRemovalContent.swift`, `InkMotion.swift`, `InkTracking.swift`, `PlatterGlassView.swift`, `PointerHover.swift` | Paced cursor interpolation, CGEvent synthesis, keyboard layout mapping, Inkwash stroke rendering, frosted glass annotation labels with hover-to-dismiss `×`, and click quiet period / text event delay. |
| `SkydiveTransceiver/` | `TransceiverPeer.swift` | `LiveKitWebRTC.framework` wrapper managing `/realtime/sd` connection, video/audio tracks, DataChannel framing, and `TelemetryPayload`. |
| `Animation/` | `AnimationCoordinator.swift`, `AnimationFrameSource.swift`, `DisplayLinkAnimationDriver.swift`, `DynamicPropertyAnimator.swift` | VSync-locked `CVDisplayLink` spring animation engine for cursor & blossom transitions. |
| `AccessibilitySupport/` | `UIElementTreeTransaction.swift`, `KeyWindowTracker` | Transactional `AXUIElement` reading and active window tracking. |
| `SkyPermissions/` | `SystemSettingsAccessCoordinator.swift`, `SystemSettingsAccessoryWindow.swift`, `SystemSettingsAccessoryTransitionOverlayWindow.swift` | Interactive macOS System Settings guide for Screen Recording, Accessibility, and Microphone TCC grants (`--skydive-after-tcc-restart`). |
| `RemoteDesktop/` | `RemoteVideo.swift` | Remote display streaming and multi-display thumbnail peek. |
| `SQLite/` & `SQLiteSchema/` | `Authorization.swift`, `ClientDataKey.swift`, `PreparedStatement.swift`, `Table.swift`, `Updates.swift` | Local `skydive.sqlite3` (tasks, `history_entries`, `history_items`, `context_inputs`, `file_task_refs`) and `activity.sqlite3` (hourly metrics). |

---

## 4. Real-Time Protocol Specification (`/realtime/sd`)

Skydive replaces legacy HTTP screenshot-polling with a persistent **LiveKit WebRTC** session:
- **Outbound Media:**
  1. **Video track**: Continuous compressed desktop stream (up to 30 FPS, configurable max FPS, keyframe recovery) with **a visible pointer arrow drawn at the cursor position** so the vision model has closed-loop visual verification of cursor position.
  2. **Audio track**: Live Opus microphone stream (`AVFAudio` / `CoreAudio`), allowing barge-in and action execution before the user finishes speaking.
- **Bidirectional Control DataChannel (21 Discovered Event Types):**

| Event Name | Direction | Purpose |
|---|---|---|
| `session.created` | Server → Client | Confirms realtime session bootstrap, capabilities, and initial config. |
| `input.text.append` | Client → Server | Sends typed user prompt (seamless mid-session switch from voice to text). |
| `computer.commands` | Server → Client | Streams a batch of line-oriented DSL commands to execute immediately as lines complete. |
| `computer.command.results` | Client → Server | Returns per-command acknowledgments, receipts, errors, and state feedback with next frame. |
| `computer.input.nack` | Client → Server | Signals immediate interruption/rejection (`escape`, `mouse_override`, `stale_context`, `safety_denied`); all held keys & mouse buttons are released. |
| `computer.inspect.started` | Bidirectional | Signals active AX/screen inspection phase. |
| `computer.label.updated` | Server → Client | Updates live status label on the floating composer/cursor pill. |
| `computer.safety.started` | Server → Client | Signals safety/auto-review evaluation in progress. |
| `computer.safety.finished` | Server → Client | Signals safety evaluation completed (allow / require `confirm` / block). |
| `confirm.cancel` | Client → Server | Dismisses a pending `confirm MILLISECONDS X,Y` review overlay. |
| `annotations.clear` | Bidirectional | Clears all active Inkwash strokes and glass annotation labels. |
| `canvas.list` | Bidirectional | Lists active drawing canvases (hard cap: 32 canvases). |
| `task.activate` | Bidirectional | Activates a task context and switches active task VFS scope. |
| `task.dismiss` | Bidirectional | Dismisses a task from active view. |
| `task.finish` | Bidirectional | Marks a task completed with summary/reason. |
| `memory.history.request` | Server → Client | Queries persisted `skydive.sqlite3` session history. |
| `memory.history.page` | Client → Server | Returns paginated history checkpoints/snapshots. |
| `memory.attachment.request` | Server → Client | Requests binary attachment / VFS note content (up to 8 MB). |
| `memory.attachment.chunk` | Client → Server | Streams chunked attachment bytes. |
| `memory.attachment.unavailable` | Client → Server | Reports missing/expired attachment. |
| `tool.result.submit` | Client → Server | Submits structured tool output back to the realtime session. |
| `telemetry.report` | Client → Server | Reports session lifecycle, latency, retry, and usage metrics. |

---

## 5. Line-Oriented Command DSL Specification

A defining innovation of OpenAI Skydive is its **streaming line-oriented DSL**: the model emits one terse command per newline, and the client parses & executes each line the millisecond the newline arrives.

### 5.1 Mouse, Keyboard & Timing Commands
- `move X,Y [SPEED]` — Move cursor to absolute picture coordinates `(X, Y)` at optional finite speed (desktop pts/sec, minimum `1`).
- `move +DX,+DY [SPEED]` — Relative cursor offset using explicit `+` / `-` signs.
- `click [left|right|double] [X,Y]` — Click (subject to `Click Quiet Period`).
- `down [X,Y]` / `up [X,Y]` — Press or release mouse button (for drag or hold gestures).
- `scroll DY` / `scroll DY,DX` — Scroll by integer pixels (`DY` vertical, optional `DX` horizontal).
- `text <literal>` — Type literal text (paced by `Text Event Delay`). **Safety Invariant:** `"Use release before text when any keys or modifiers are held."`
- `press <chord>` — Press key or modifier chord (e.g., `cmd+t`, `ctrl+c`, `enter`).
- `release` — Takes no arguments; immediately releases **all** held keys, modifiers, and mouse buttons.
- `sleep` / `sleep MILLISECONDS` — Pause execution.
- `wait TIMESTAMP` — Wait until a finite, nonnegative monotonic reference timestamp (seconds).
- `confirm MILLISECONDS X,Y` — Pauses execution and displays a timed confirmation ring at `(X, Y)`. User can click/press key to approve, or cancel (`confirm cancel`). **Safety Invariant:** `"Use release before confirm."`

### 5.2 Inkwash Drawing & Glass Annotation DSL
Backed by `SubmittedInk.metallib` + `Inkwash` (MIT, Jonathan Whitaker 2026) + `PlatterGlassView`:
- **Drawing Speed Token:** `@1` through `@10000` (controls animated stroke drawing speed on pens, `bg`, and `erase`).
- **Pen Strokes:** `pen1 [@SPEED] [COLOR] [WIDTH] X1,Y1 X2,Y2 ...` — Draws smooth animated ink polylines on the desktop or a named canvas.
- **Background Highlighter / Marker:**
  - `bg move [@SPEED] X,Y` — Position background highlighter before pressing down (`"Position bg with move before down."`).
  - `bg down [COLOR] [WIDTH]` — Press highlighter down with color & width.
  - `bg up` — Lift highlighter (`"Use bg up without arguments."`).
  - `bg on [COLOR]` / `bg off` — Toggle text background highlighting.
- **Glass Text Annotations:** `text1 [COLOR] [SIZE] X,Y:TEXT` — Renders a frosted `PlatterGlassView` callout at `(X, Y)`. Hovering reveals a top-left `×` dismiss button (`DrawingRemovalContent.swift`); plain left click dismisses.
- **Eraser & Selection:** `erase [@SPEED] [ID|all]`, `selection copy`, `selection cut`, `selection paste [X,Y]` (`"Selection does not accept color, size or speed."`).

---

## 6. Security, Privacy & Human-in-the-Loop Guardrails

1. **Hardcoded Password Manager & Private Window Exclusion List:**
   Extracted verbatim from `Skydive` binary bundle identifiers:
   - `com.apple.keychainaccess` (macOS Keychain Access)
   - `com.bitwarden.desktop` (Bitwarden)
   - `com.dashlane.dashlanephonefinal` (Dashlane)
   - `com.nordsec.nordpass` (NordPass)
   - `me.proton.pass.catalyst` / `me.proton.pass.electron` (Proton Pass)
   - Plus browser incognito/private window title detection (`(Inkognito)`, `(Private)`, etc.) and macOS `SecureInputFocus` detection (password fields never captured or drawn over).
2. **Hardware-Priority User Interruption (`PhysicalInputMonitor.swift`):**
   - Moving the physical mouse immediately pauses/yields control (`computer.input.nack`).
   - Pressing `Esc` once clears active drawings/annotations.
   - Pressing `Esc` twice within 1 second kills the active task, releases all held keys/modifiers/mouse buttons, and resets cursor state.
3. **Auto-Review & Confirm Gate:**
   - Sensitive actions (sending messages, deleting files, payments, credential entry, shell execution) trigger `computer.safety.started` → `confirm MILLISECONDS X,Y` or `"Action blocked by auto-review"`.

---

## 7. Comparison Matrix: OpenAI Skydive vs. Community Clones vs. OpenDive

| Capability | OpenAI Skydive (`26.1214`) | Freefall (`walidboulanouar`) | Opensky (`saadkamal`) | **OpenDive (This Replication)** |
|---|---|---|---|---|
| **Platforms** | macOS 26+ only | macOS 14+ (Win/Linux preview) | macOS, Windows, Linux | **Cross-platform Web/Desktop Studio + macOS/Linux/Win Native Adapters** |
| **Models** | Closed GPT-6.1 Terra (Pro/Biz) | OpenAI, Anthropic, Gemini, Ollama | Codex, Gemini Live, Ollama, Whisper | **Model-Agnostic (OpenAI, Anthropic, Gemini, OpenRouter, Ollama/Ark) + Zero-Key Interactive Demo Brain** |
| **Streaming Line DSL** | Yes (`move`, `click`, `scroll`, `text`, `release`, `confirm`, `pen1`, `bg`, `text1`) | Partial (text lines + basic draw) | Tool JSON / basic labels | **100% Full Skydive DSL + Invariant Validator (`release` before `text`/`confirm`)** |
| **Live Video + Cursor Arrow Composite** | Yes (`ScreenCaptureKit` + arrow overlay) | Change-gated frames | Periodic / Gemini Live | **Yes — 30 FPS Change-Gated Compositor with Live Cursor Arrow Overlay** |
| **Inkwash + Glass Annotations** | Metal `SubmittedInk` + `PlatterGlassView` + hover `×` | macOS only (Linux/Win TODO) | Basic labels | **Full Cross-Platform Canvas Inkwash (`pen1`, `bg`, `text1`, hover `×`, `confirm` countdown ring)** |
| **Blossom Orb & Liquid Glass Pill** | `BlossomMetalSurface` + `GlassComposer` | Menu bar + small companion | Floating bar | **Animated Multi-Petal Blossom Orb + Liquid Glass Composer (`Ctrl+Space`) + Angled Spring Cursor** |
| **Execution Modes** | Drive + Guide | Dry-run, Background, Drive, Guide | Drive + Local Pointing | **All 4 Modes: Drive, Guide (hard-blocks input), Background, Dry-Run** |
| **Instant Local Commands** | Server-side | English local grammar | Multi-language phrases | **<1ms Bilingual (EN + 中文) Instant Local Grammar** |
| **Safety & Privacy Shield** | Password manager blocklist + `Esc×2` + Mouse Yield + Auto-review | Confirm + Dry-run + `Esc×2` | Review prompts + `Esc` | **Exact Password Manager/Incognito Shield + Risk Classifier + `confirm` Ring + Mouse Yield + `Esc×2`** |
| **21-Event Wire Protocol + `settings.sock`** | `/realtime/sd` + Unix socket | Custom v1 JSON | Internal Electron IPC | **Full 21-Event `/realtime/sd` WebSocket + Authentic 32-byte Hex `settings.sock`** |
| **Six-Clock Telemetry & VFS Memory** | `skydive.sqlite3` + `activity.sqlite3` | 6-clock JSONL | Benchmarks | **Live 6-Clock Profiler + Persistent Task & VFS Notes Store (`notes.md`, `task1/notes.md`)** |
| **MCP Server** | Bundled `@oai/cua-repl` | `freefall mcp` | No | **Full JSON-RPC 2.0 Stdio MCP Server (`opendive mcp`)** |
