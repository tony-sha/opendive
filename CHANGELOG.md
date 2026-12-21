# Changelog

All notable changes to OpenDive (`opendive-mcp`) are documented in this file.

## [1.3.0] - 2026-12-21

### Added
- Native **Pi Coding Agent** (`earendil-works/pi`) package integration via `package.json` `pi` manifest (`extensions`, `skills`, `image`), discovery keywords (`pi`, `pi-package`, `pi-extension`, `pi-coding-agent`), and optional `peerDependencies` (`@earendil-works/pi-coding-agent`).
- Dual-path extension entrypoint (`extensions/opendive.ts`) supporting both `pi install npm:opendive-mcp` (`dist-server/pi/extension.js`) and `pi install git:github.com/tony-sha/opendive` (`src/pi/extension.ts`) without spawning subprocesses, compiling Swift, or opening SQLite handles during module load or factory execution.
- 12 curated in-process native tools (6 always-active read-only/mixed/stop tools: `opendive_permissions`, `opendive_list_windows`, `opendive_observe`, `opendive_som_inspect`, `opendive_browser_tabs`, `opendive_stop`; 6 mutating tools: `opendive_click`, `opendive_type`, `opendive_press_key`, `opendive_scroll`, `opendive_open_app`, `opendive_open_url`).
- 4 Pi slash commands (`/opendive`, `/opendive-readonly [on|off]`, `/opendive-windows [app]`, `/opendive-stop`) and 3 flags (`--opendive-readonly`, `--opendive-allow-terminal`, `--opendive-platform`).
- Bundled `opendive-macos` Pi Skill (`skills/opendive-macos/SKILL.md`) guiding the background-first observation and semantic action workflow.
- In-process runtime hooks in `src/mcp/server.ts` (`createOpenDiveMcpRuntime`, mutable `setReadOnly`/`isReadOnly`, `AbortSignal` propagation in `handleRequest`, and idempotent ordered `dispose()`).

### Changed
- Read-only state in the Pi extension persists across `/reload` and `session_start` via custom entry `opendive-state` and updates active tools incrementally via `pi.setActiveTools` without overwriting built-in or third-party tools.
- `tsconfig.server.json` includes `src/pi/**/*` so server builds emit `dist-server/pi/extension.js`; `tsconfig.json` includes `extensions/**/*` for typechecking.
- npm package `files` allowlist now includes `extensions`, `skills`, and `CHANGELOG.md` while keeping `dependencies` limited to `ws`.

## [1.2.0] - 2026-12-21

### Added
- Window-scoped background control in standalone session mode (`--mode session`), bringing the MCP tool surface to 20 tools.
- `opendive_list_windows` to enumerate visible desktop windows with canonical `CGWindowID` (`windowId`), `pid`, `app`, `bundleId`, `title`, and `bounds` (privacy-blocked and incognito window titles/bounds redacted).
- Background targeting (`windowId`, `pid`, `background`, `includeMenuBar`) across `opendive_observe`, `opendive_som_inspect`, `opendive_click`, `opendive_type`, `opendive_press_key`, and `opendive_scroll` with zero focus, cursor, or clipboard theft.
- Optional `pageId` targeting for Chrome/Arc CDP-enabled browser pages in background mode.

### Changed
- Background mode enforces a strict fail-closed contract: unsupported operations return `REQUIRES_FOREGROUND` instead of falling back to window activation, global HID events, or clipboard paste; passing background flags in `--mode http` returns `HTTP_BACKGROUND_UNSUPPORTED`.

### Fixed
- Tightened `opendive_browser_tabs` privacy and read-only guardrails, foreground `windowId` leakage, `bridge.state` synchronization, and Swift submit fallback guards.

## [1.1.0] - 2026-12-21

### Added
- Published `opendive-mcp` standalone native macOS Computer-Use MCP Server with stdio transport, protocol negotiation (`2025-11-25`, `2025-06-18`, `2025-03-26`, `2024-11-05`), `ping`, `notifications/cancelled`, FIFO execution serialization, and 19 annotated tools.
- Unified `opendive-mcp` CLI flags (`--mode`, `--platform`, `--read-only`, `--allow-apps`, `--deny-apps`, `--allow-terminal`, `--bridge`, `--data-dir`, `--server-url`).
- Async single-flight Swift bridge resolver compiling `OpenDiveBridge.swift` locally on first run via Xcode Command Line Tools.
- Packaging and registry metadata: `glama.json`, `server.json`, `.github/workflows/publish-mcp-registry.yml`, and Homebrew Cask `opendive-mcp` CLI exposure.

### Security
- Dual-layer Privacy Shield (Node.js + `OpenDiveBridge.swift`) blocking password managers and System Settings by exact Bundle ID/app name, plus `IsSecureEventInputEnabled()` and `AXSecureTextField` checks.
- Default blocking for terminal and scripting apps (`TERMINAL_BLOCKED`) as well as Spotlight (`cmd+space`) and IDE terminal (`ctrl+\``) shortcuts unless `--allow-terminal` is passed.
- `--read-only` hard rejection (`READ_ONLY_MODE`), headless fail-closed confirmations (`CONFIRMATION_REQUIRED`), and outbound secret redaction (`[REDACTED_SECRET]`).

## [1.0.2] - 2026-12-20

### Fixed
- Hardened Live Companion session ownership, cancellation handling, and error retention across `OpenDiveMacApp.swift`, `live-agent.ts`, `LiveCompanionCard.tsx`, `live-session-state.ts`, and `live-routes.ts`.
- Adjusted DMG packaging image sizing in `native/macos/package-dmg.sh`.

### Added
- Added MIT `LICENSE` file and synchronized package license metadata.
- Added Qwen Live diagnostic script (`scripts/diagnose-live-qwen.ts`) and expanded live lifecycle regression tests.

## [1.0.1] - 2026-12-17

### Fixed
- Fixed macOS Live 24kHz PCM audio playback, audio device switching recovery, and Web echo suppression (`OpenDiveMacApp.swift`, `LiveCompanionCard.tsx`, `live-routes.ts`, `src/server/index.ts`).
- Expanded console UI and integration test coverage for Live audio and playback recovery.
