# OpenDive v1.1.0 MCP Architecture Deep Dive

> **Language:** [English](./MCP_ARCHITECTURE_DEEP_DIVE.md) · [简体中文](./MCP_ARCHITECTURE_DEEP_DIVE.zh-CN.md)  
> **Related:** [README](../README.md) · [Official MCP Registry (`server.json`)](../server.json) · [Glama Inspector](https://glama.ai/mcp/servers/tony-sha/opendive) · [npm (`opendive-mcp`)](https://www.npmjs.com/package/opendive-mcp)

This document is an implementation-level walkthrough of how **OpenDive v1.1.0** exposes native macOS computer-use capabilities over the Model Context Protocol (MCP). Every symbol, file path, threshold, and trade-off below reflects the actual source code in `origin/main` — including the failure modes we hit, the security bugs caught in a strict read-only pre-release audit, and the boundaries that are still unfinished.

---

## Table of Contents

1. [Why Native Swift Instead of Electron + Pure Screenshot Loops](#1-why-native-swift-instead-of-electron--pure-screenshot-loops)
2. [System Architecture & 4-Channel `HybridExecutor`](#2-system-architecture--4-channel-hybridexecutor)
3. [Breaking the macOS Gatekeeper Deadlock with Local `swiftc`](#3-breaking-the-macos-gatekeeper-deadlock-with-local-swiftc)
4. [Six Real Security Bugs Caught Before v1.1.0](#4-six-real-security-bugs-caught-before-v110)
5. [Protocol & Operational Hardening](#5-protocol--operational-hardening)
6. [30-Second Reproducible Setup & Verification](#6-30-second-reproducible-setup--verification)
7. [Honest Limitations & Known Trade-Offs](#7-honest-limitations--known-trade-offs)

---

## 1. Why Native Swift Instead of Electron + Pure Screenshot Loops

Most computer-use stacks default to a familiar loop: capture a full Retina screenshot, send base64 pixels to a vision-language model, guess `(x, y)` coordinates, shell out to an automation binary, and repeat. On macOS, that approach runs into four practical walls:

| Dimension | Pure Screenshot Loop / Spawning CLI per Step | OpenDive Native Swift Daemon + `HybridExecutor` |
| --- | --- | --- |
| **Capture path** | Spawns `screencapture` on every turn (disk I/O + cold process) | Persistent `ScreenStreamCache` using `ScreenCaptureKit` (`SCStream`) in RAM at 20 FPS default (5–30 FPS clamped) with strided pixel change-gating |
| **Action path** | Every click and keystroke depends on VLM pixel grounding | Prefers zero-screenshot fast-paths, native `AXUIElement` (`kAXPressAction` / `kAXValueAttribute`), and focus-free browser CDP/AppleScript before falling back to `CGEvent` |
| **Input safety** | Shelling out or posting blind coordinates ignores side-by-side sensitive windows | Dual-layer Node + Swift Privacy Shield with `AXUIElementCopyElementAtPosition` hit-testing, `IsSecureEventInputEnabled()`, and `AXSecureTextField` checks |
| **Distribution** | Prebuilt unsigned helper binaries trigger macOS `com.apple.quarantine` Gatekeeper blocks | Ships `native/macos/OpenDiveBridge.swift` in the npm tarball and compiles locally on demand via `swiftc` with SHA-256 caching |

The core design rule in OpenDive is straightforward: **keep the MCP server thin, deterministic, and pure on `stdout`, while delegating OS observation, Accessibility inspection, and input injection to a single long-lived native Swift daemon (`opendive-mac-bridge daemon`) communicating over NDJSON.**

---

## 2. System Architecture & 4-Channel `HybridExecutor`

```mermaid
flowchart TB
  Client["MCP Client (Claude Desktop / Cursor / Claude Code / Codex)"]
  Stdio["stdio JSON-RPC 2.0 (NDJSON / Content-Length)<br/>stdout-pure, console.log → stderr"]
  Server["OpenDiveMcpServer (src/mcp/server.ts)<br/>Schema check · --read-only · FIFO queue"]
  Bypass["Bypass Queue<br/>opendive_permissions · opendive_stop"]
  Session["DesktopSession (src/core/session.ts)<br/>lastSnapshot (raw) · Safety Gate · fail_closed confirm"]
  Redact["Outbound Redaction (src/mcp/redaction.ts)<br/>Cloned DTOs only · skips image data URLs"]
  Hybrid["HybridExecutor (src/core/hybrid-executor.ts)"]
  C1["instant<br/>Zero-screenshot bilingual fast-path"]
  C2["ax_direct<br/>kAXPressAction / kAXValueAttribute"]
  C3["browser<br/>CDP (300ms probe) → AppleScript"]
  C4["vision<br/>SCStream + SoM (#N) + CGEvent"]
  Resolver["macos-bridge-resolver.ts<br/>Async single-flight · SHA-256 cache · swiftc"]
  Bridge["opendive-mac-bridge daemon (OpenDiveBridge.swift)<br/>ScreenCaptureKit · AXUIElement · CGEvent · Privacy Shield"]

  Client <--> Stdio
  Stdio <--> Server
  Server --> Bypass
  Server --> Session
  Session --> Redact --> Stdio
  Session --> Hybrid
  Hybrid --> C1
  Hybrid --> C2
  Hybrid --> C3
  Hybrid --> C4
  C2 --> Bridge
  C4 --> Bridge
  Server -. "non-blocking warm-up" .-> Resolver
  Resolver -. "spawn / probe" .-> Bridge
```

### Inside the Four Runtime Channels

OpenDive tracks per-step execution channels via `HistoryStepChannel` (`"instant" | "ax_direct" | "browser" | "vision" | "macro"` in [`src/core/types.ts`](../src/core/types.ts#L489)). Inside [`src/core/hybrid-executor.ts`](../src/core/hybrid-executor.ts), `HybridExecutor` routes live desktop work across four channels before reaching for a pixel click (with `"macro"` handling recorded 0-LLM replay):

1. **`instant` (Zero-Screenshot Bilingual Fast-Path)**  
   `HybridExecutor.matchFastPath` resolves deterministic English and Chinese intents directly (`open_url`, pure single-app launches via `isPureAppLaunchTarget` + `MACOS_APP_ALIASES`, safe shortcuts like `cmd+w`/`cmd+t`/`cmd+f`, scrolling, and annotation clearing) with `zeroScreenshot: true` — zero `captureSnapshot` calls and zero VLM turns.  
   Safety invariant: lock-screen chords (`ctrl+cmd+q`, `cmd+ctrl+q`) are never fast-pathed, and risky submit/delete chords (`RISKY_FASTPATH_CHORDS`, e.g., `enter`, `return`, `cmd+enter`, `delete`, `backspace`, `cmd+shift+delete`) force `zeroScreenshot: false` so the Safety Gate always sees the real frontmost window and AX tree.

2. **`ax_direct` (Native AppKit AX Semantic Control)**  
   - `dispatchClick` tries `adapter.axPress` (`kAXPressAction`), and `dispatchText` tries `adapter.axSetValue` (`kAXValueAttribute`) with read-back verification (`axRawValueString` before vs. after).
   - **Hard-earned Electron/Chromium lesson:** Both Node (`shouldUseNativeAxPress` / `shouldUseNativeAxSetValue` in [`src/core/hybrid-executor.ts`](../src/core/hybrid-executor.ts#L386-L412)) and Swift (`isElectronOrBrowserApp` / `axElementInsideWebArea` in [`native/macos/OpenDiveBridge.swift`](../native/macos/OpenDiveBridge.swift#L2607-L2686)) **intentionally bypass** `axPress` and `axSetValue` on Electron/Chromium/WebArea controls and text inputs:
     - Electron/browser controls can burn seconds in AX IPC without reliably moving keyboard focus; direct `CGEvent` clicks land focus cleanly.
     - Rich-text editors (e.g., ProseMirror contenteditable) frequently accept a partial `kAXValueAttribute` write while failing read-back verification, causing the fallback paste path to insert the text or emoji a second time (literally producing duplicate `😊😊`).
     - In `performAxSetValue` ([`OpenDiveBridge.swift`](../native/macos/OpenDiveBridge.swift#L2992-L2997)), fallback paste is allowed **only** when `afterValue` is unchanged (a true no-op). If the value mutated at all, it never pastes a duplicate.

3. **`browser` (Focus-Free CDP + AppleScript Bridge)**  
   `executeBrowserAction` probes local Chromium CDP (`cdp-bridge.ts`) with a `300ms` timeout (`list`, `active`, `open`, `click_dom`, `type_dom`) and falls back to AppleScript (`browser-bridge.ts`) for Google Chrome, Arc, Safari, and Microsoft Edge. Every read and mutation is gated by `evaluateBrowserBridgeGuardrail` and `verifyCdpDomGuardrails`, checking Privacy Shield and `blockedApps` / `alwaysConfirmApps` against both the frontmost window and the target tab's title/URL.

4. **`vision` (Persistent `ScreenCaptureKit` + SoM + `CGEvent` Fallback)**  
   When neither AX direct nor the browser bridge applies — or when Swift returns `fallbackNeeded: true` (as opposed to `fallbackNeeded: false`, which signals a hard `PRIVACY_BLOCKED` error and aborts fallback immediately) — `HybridExecutor` falls back to:
   - **`ScreenStreamCache`** ([`OpenDiveBridge.swift`](../native/macos/OpenDiveBridge.swift#L340-L499)): holds an active `SCStream` excluding `oss.opendive.app` windows, hashes strided samples of each `CVPixelBuffer` (skipping frame conversion when unchanged), and composites the cursor arrow and optional Set-of-Mark (`#N`) badges via CoreGraphics/CoreText.
   - **Adaptive payload capping**: `encodeAdaptiveFrameDataURL` steps down width/quality (`1024` → `800` → `640` → `512` → `400` → `320`) to stay within `DEFAULT_MAX_IMAGE_BASE64_CHARS = 450_000`.
   - **Isolated `CGEvent` source**: Every pointer and keyboard action uses `CGEventSource(stateID: .privateState)` (`makeIsolatedInputSource`) so synthetic flags do not collide with the user's physical modifier state.
   - **Unicode & multiline reliability**: `postTextReliably` uses `NSPasteboard` + `cmd+v` for non-ASCII, multiline, or >16-character strings, snapshotting existing `NSPasteboardItem` entries and restoring them only if `pb.changeCount` still matches `pastedChangeCount` (never clobbering a concurrent user copy).

### AX Target Resolution & Drift Guard

When resolving an AX target in `resolveTargetAxElement` ([`OpenDiveBridge.swift`](../native/macos/OpenDiveBridge.swift#L2766-L2865)), Swift enforces a three-stage fallback with strict drift protection:

1. **System-wide coordinate hit-test** (`AXUIElementCopyElementAtPosition`), walking up to 6 ancestors while checking Privacy Shield PIDs, `AXSecureTextField`, and skipping transparent watermark overlays.
2. **Coordinate containment** inside the frontmost window's collected interactive tree (capped at `maxVisited = 4000`, `maxDepth = 48`, `limit = 40`, and `timeBudgetSec = 0.12`).
3. **Verified SoM `#N` / semantic match**, which refuses to click if `axTitlesCompatible` or `axRolesCompatible` fails or if geometry drifted beyond `80.0` points (`axDistance`).

---

## 3. Breaking the macOS Gatekeeper Deadlock with Local `swiftc`

Shipping a macOS computer-use tool via `npx` hits an immediate distribution snag: if you bundle a precompiled unsigned (or ad-hoc signed) Mach-O binary inside an npm tarball or browser-downloaded `.dmg`, macOS Gatekeeper slaps `com.apple.quarantine` on it and blocks execution — a terrible first-run experience for developers. Paying for an Apple Developer ID + notarization pipeline fixes `.dmg` distribution, but doesn't solve source/npm builds transparently when contributors modify `OpenDiveBridge.swift`.

OpenDive breaks this deadlock in [`src/adapters/macos-bridge-resolver.ts`](../src/adapters/macos-bridge-resolver.ts):

### 1. Ship Swift Source, Compile Locally Only When Needed

[`package.json`](../package.json#L41-L48) publishes `native/macos/OpenDiveBridge.swift` directly inside the npm package. When `ensureMacBridgeBinary` runs on macOS, it computes the first 16 lowercase hex chars of the SHA-256 hash of `OpenDiveBridge.swift` (`computeBridgeSourceHash`) and checks candidates in deterministic order:

1. Explicit `--bridge` / `OPENDIVE_MAC_BRIDGE`
2. App bundle helper (`OPENDIVE_APP_BUNDLE`, `/Applications/OpenDive.app/Contents/Helpers/opendive-mac-bridge`, etc.)
3. Local package/cwd build (`native/macos/build/opendive-mac-bridge`)
4. Versioned local cache (`~/Library/Application Support/OpenDive/bin/opendive-mac-bridge-<hash16>`)
5. `PATH` lookup

Every non-explicit candidate is probed with `--version` (`2,500ms` timeout). If `probe.sourceHash !== expectedHash`, the binary is skipped with a stderr log — ensuring an older v1.0.2 unversioned bundle can never be silently reused with v1.1.0 security assumptions.

### 2. Injected Build Identity (`-DOPENDIVE_HAS_BUILD_INFO`)

When no matching binary exists, `defaultCompileBridge` generates a temporary `BridgeBuildInfo.<nonce>.swift` defining `let opendiveBridgeSourceHash = "<hash16>"` and invokes `swiftc` with Xcode Command Line Tools (`xcode-select --install`, full `Xcode.app` is **not** required):

```text
swiftc -O -parse-as-library -DOPENDIVE_HAS_BUILD_INFO \
  OpenDiveBridge.swift BridgeBuildInfo.<nonce>.swift \
  -framework AppKit -framework CoreGraphics -framework CoreImage \
  -framework CoreText -framework CoreMedia -framework CoreVideo \
  -framework ApplicationServices -framework Carbon -framework ScreenCaptureKit \
  -o opendive-mac-bridge-<hash16>.tmp.<nonce>
```

Because the binary is compiled locally on the user's machine into `~/Library/Application Support/OpenDive/bin/`, it carries **zero `com.apple.quarantine` extended attribute** and launches cleanly with no Gatekeeper popup. After `chmod 0o755`, it is atomically swapped into place with `fs.renameSync(tempOutputPath, targetPath)` and re-probed with `--version`.

### 3. Single-Flight + Cross-Process `O_CREAT | O_EXCL` Lock Recovery

Multiple MCP hosts (e.g., Claude Desktop and Cursor starting simultaneously) can trigger compilation at the exact same moment. `macos-bridge-resolver.ts` guards against races on two levels:

- **In-process single-flight:** `inFlightResolve` deduplicates concurrent calls sharing the same resolution key.
- **Cross-process lockfile:** `tryAcquireLock` opens `<targetPath>.lock` with `O_CREAT | O_EXCL | O_WRONLY` (`0o600`) and writes `{ pid, startedAt }`. Contenders poll every `150ms` (up to `120,000ms`), checking both whether the target binary has appeared and whether the lock is stale via `isLockStale`:
  - Lock file age > `120,000ms`, **or**
  - Lock holder PID is no longer alive (`process.kill(pid, 0)` where `EPERM` still counts as alive), **or**
  - `startedAt` age > `120,000ms`, **or**
  - Corrupt/missing PID JSON older than `5,000ms`.
- `SIGINT` / `SIGTERM` handlers (`onSignal`) remove temp binaries, `BridgeBuildInfo`, and the lock file cleanly on abort.

### 4. Non-Blocking Warm-Up (~92ms MCP `initialize` Handshake)

First-time `swiftc` compilation takes seconds, which would blow past MCP host startup timeouts if awaited synchronously. Instead, `startMcpStdioServer` ([`src/mcp/server.ts`](../src/mcp/server.ts#L2250-L2255)) kicks off compilation in the background without awaiting:

```ts
if (typeof adapter.ensureBridge === "function") {
  void Promise.resolve(adapter.ensureBridge()).catch((err) => {
    console.error("[opendive-mcp] Background bridge warmup warning:", err);
  });
}
```

Meanwhile:
- `console.log` is hijacked to `console.error` for the lifetime of the stdio server, and `swiftc` stdout/stderr are both routed to `process.stderr` — keeping `stdout` 100% pure JSON-RPC 2.0.
- MCP `initialize`, `ping`, and `tools/list` bypass the FIFO queue and respond immediately (~92ms observed during v1.1.0 release verification).
- Calling `opendive_permissions` while compilation is in flight skips RPC (`if (!skipRpcWhileCompiling)`) and returns `engineStatus: "compiling"` with clear guidance instead of timing out.

---

## 4. Six Real Security Bugs Caught Before v1.1.0

During a strict read-only pre-release security audit of the desktop-control path, six real, high-severity bugs surfaced — each subtle enough to slip past happy-path testing. Here is every one of them, the exact failure mode, and how v1.1.0 fixed it.

| # | Vulnerability / Failure Mode | Severity | Primary Fix Locations |
| --- | --- | --- | --- |
| 1 | Privacy Shield blocking `release` → stuck modifier keys | High | `src/core/safety.ts`, `native/macos/OpenDiveBridge.swift` |
| 2 | Frontmost-only checks allowing side-by-side 1Password click-through | Critical | `native/macos/OpenDiveBridge.swift` |
| 3 | Missing localized names & naive `windowTitle` substring false positives | High | `src/core/app-guardrails.ts`, `src/core/safety.ts`, `OpenDiveBridge.swift` |
| 4 | Shortcut bypasses (`cmd+space`, `ctrl+\``) vs. breaking `cmd+\`` | High | `src/core/safety.ts`, `src/core/session.ts` |
| 5 | Headless confirmation hanging 6–8s & confirm-chaining bypasses | High | `src/core/session.ts`, `src/mcp/server.ts` |
| 6 | Secret redaction mutating internal AX snapshots and breaking `elementId` | Medium–High | `src/mcp/redaction.ts`, `src/core/session.ts`, `src/mcp/server.ts` |

### 4.1 Why `release` Must Be Permanently Exempt from Privacy Shield

**The bug:** Suppose the agent holds down `shift` or `cmd` (or a mouse button) and the user immediately switches to 1Password or triggers a password field (`IsSecureEventInputEnabled() == true`). If the emergency cleanup command `release` runs through the same Privacy Shield gate as input-posting actions, it gets blocked — leaving OS modifier keys or mouse buttons **permanently stuck down** until the user hits physical keys to clear them.

**The fix:**
- Node ([`src/core/safety.ts`](../src/core/safety.ts#L501-L505)): `isExemptFromWindowBlock` explicitly exempts `release`, `erase`, `label`, and `speak`.
- Swift daemon ([`native/macos/OpenDiveBridge.swift`](../native/macos/OpenDiveBridge.swift#L3506-L3508)): `case "release":` skips `checkInputPrivacyShield` unconditionally and invokes `releaseAllInputs()` ([`OpenDiveBridge.swift`](../native/macos/OpenDiveBridge.swift#L2438-L2457)), which posts `.flagsChanged` with `flags = []` for all 8 left/right modifier virtual key codes (`[54, 55, 56, 58, 59, 60, 61, 62]`) on **both** the isolated `.privateState` source and the global `nil` event source, plus `.leftMouseUp` at the current cursor location.
- **Candid code note:** `case "keyup":` in `OpenDiveBridge.swift` (line 3493) still invokes `checkInputPrivacyShield`, which is why `opendive_stop` calls `emergencyStop` → `release` as the guaranteed unstick path.

### 4.2 Blocking Side-by-Side Window Click-Through (`AXUIElementCopyElementAtPosition`)

**The bug:** Checking only `NSWorkspace.shared.frontmostApplication` is insufficient on wide monitors. If Safari is focused on the left half of the screen and 1Password (or Apple Passwords) is visible side-by-side on the right half, a coordinate `click`, `down`, `up`, or `drag` targeting the right half passes the frontmost check and clicks straight into the password manager.

**The fix:** In [`native/macos/OpenDiveBridge.swift`](../native/macos/OpenDiveBridge.swift#L2521-L2547), `checkInputPrivacyShield(guardrails:points:checkFocusedSecure:)` creates a system-wide `AXUIElement` and calls `AXUIElementCopyElementAtPosition(sysWide, Float(pt.x), Float(pt.y), &hitRef)` for **every target coordinate** — including **both** endpoints `[(x1, y1), (x2, y2)]` of a `drag`. It extracts the owning PID via `AXUIElementGetPid` and blocks immediately if `isPrivacyBlockedPid(hitPid, guardrails: guardrails)` matches. The same check runs inside `resolveTargetAxElement` (lines 2783–2792). Text input (`type`, `press`, `keydown`, `ax-set-value`) additionally passes `checkFocusedSecure: true`, probing both system-wide and app-level `kAXFocusedUIElementAttribute` for `AXSecureTextField` and checking `IsSecureEventInputEnabled()`.

### 4.3 Chinese macOS Localization & Exact Matching (Zero Title False Positives)

**The bug:** Two opposite failures happen when blocking terminals and password managers on localized macOS:
1. Checking only English names (`Terminal`, `Passwords`, `Keychain Access`, `Script Editor`) misses Chinese macOS localized `localizedName` values (`终端`, `密码`, `钥匙串访问`, `脚本编辑器`, `快捷指令`, `自动操作`, `系统设置`).
2. Naively substring-matching generic words against `windowTitle` blocks legitimate browser tabs — for instance, a docs tab titled `"macOS 终端快捷键"` or a GitHub page titled `"Reset password / 密码"`.

**The fix:**
- [`src/core/app-guardrails.ts`](../src/core/app-guardrails.ts#L44-L88) separates exact lists:
  - `MCP_DEFAULT_BLOCKED_BUNDLE_IDS` (12 exact IDs: `com.apple.Terminal`, `com.googlecode.iterm2`, `dev.warp.Warp-Stable`, `dev.warp.Warp-Preview`, `org.alacritty`, `net.kovidgoyal.kitty`, `co.zeit.hyper`, `com.github.wez.wezterm`, `com.mitchellh.ghostty`, `com.apple.ScriptEditor2`, `com.apple.shortcuts`, `com.apple.Automator`).
  - `MCP_DEFAULT_BLOCKED_EXACT_APP_NAMES` (16 exact names including `Terminal`/`终端`, `Script Editor`/`脚本编辑器`, `Shortcuts`/`快捷指令`, `Automator`/`自动操作`).
  - `PROTECTED_EXACT_APP_NAMES` (9 exact names including `Passwords`/`密码`, `Keychain Access`/`钥匙串访问`, `System Settings`/`System Preferences`/`系统设置`/`系统偏好设置`, `LastPass`).
- `PROTECTED_BUNDLE_IDS` in both [`src/core/safety.ts`](../src/core/safety.ts#L30-L43) and [`OpenDiveBridge.swift`](../native/macos/OpenDiveBridge.swift#L112-L125) includes macOS 15+ standalone `com.apple.Passwords` (lowercased to `com.apple.passwords` for normalized comparison).
- `evaluateAppGuardrailDetail` (lines 448–477), `checkPrivacyShield` (`safety.ts:275-284`), and Swift's `matchesExactApp` / `matchesBlockedAppRule` (`OpenDiveBridge.swift:86-96, 958-961`) match these exact lists strictly against `bundleId` and `appName` — **never** against `windowTitle` substrings. Target apps passed to `open_app` are also expanded through `expandTargetAppCandidates` so `.app` paths, Chinese aliases, and bundle IDs are all normalized before launching.
- **Candid nuance:** `PROTECTED_APP_PATTERNS` (`safety.ts:57-67`) still applies belt-and-suspenders regexes for distinctive brand/vault tokens (e.g., `/1password/i`, `/bitwarden/i`, `/keychain/i`, `/proton\s*pass/i`) against both `win.app` and `win.title`. Generic localized nouns like `终端`, `密码`, `Terminal`, and `Passwords` are strictly exact-matched.

### 4.4 Blocking `cmd+space` and `ctrl+backtick` While Preserving `cmd+backtick`

**The bug:** Even when `open_app` blocks launching Terminal and Spotlight isn't called directly, a prompt-injected agent can press `cmd+space` to open Spotlight and launch anything, or press `ctrl+\`` inside VS Code/Cursor to pop open an integrated shell — bypassing `TERMINAL_BLOCKED`. Conversely, naively banning all backtick chords would break `cmd+\``, macOS's built-in same-app window switcher.

**The fix:** `normalizeShortcutChord` ([`src/core/safety.ts`](../src/core/safety.ts#L314-L347)) canonicalizes modifier aliases (`Command`, `Meta`, `Super`, `⌘`, `Control`, `⌃`, `Option`, `⌥`, `Shift`, `⇧`) and key aliases (`` ` `` / `backtick` / `grave` / `backquote`, ` ` / `spacebar`) into sorted canonical form. Then [`src/core/safety.ts`](../src/core/safety.ts#L656-L678) blocks:
- `cmd+space` → `PRIVACY_BLOCKED` (Spotlight guardrail bypass)
- `ctrl+backtick` → `TERMINAL_BLOCKED` (IDE integrated terminal toggle, unless `--allow-terminal`)
- `cmd+backtick` → **explicitly allowed** (native macOS window switcher within the current app).

In [`src/core/session.ts`](../src/core/session.ts#L4205-L4206), `press_key` normalizes before evaluating safety and maps `backtick` back to `` ` `` for the Swift adapter's keycode table (virtual key `50`).

### 4.5 Immediate Headless `fail_closed` Confirmation (No 8-Second Hangs)

**The bug:** OpenDive's desktop app has a visual Confirm Ring that waits `6,000ms` (`smart_risk`) or `8,000ms` (`always_ask`) before auto-cancelling. In a standalone headless MCP session (`npx -y opendive-mcp`), there is no overlay UI to click — so every risky action stalled the MCP tool call for 6–8 seconds. Worse, in interactive multi-step flows, an approved `confirm` line set `turnExplicitConfirmApproved` / `batchExplicitConfirmApproved` to allow the immediately following command; that flag must never carry over in headless mode.

**The fix:**
- `startMcpStdioServer` defaults `headlessConfirmation` to `"fail_closed"` ([`src/mcp/server.ts`](../src/mcp/server.ts#L2274)).
- `DesktopSession.awaitConfirmation` ([`src/core/session.ts`](../src/core/session.ts#L4491-L4504)) short-circuits immediately when `this.headlessConfirmation === "fail_closed"`, emitting `confirm.cancel` and returning `{ approved: false, code: "CONFIRMATION_REQUIRED", reason }` with zero timer wait.
- `runPlannerTurn` and `executeDslBatch` ([`src/core/session.ts`](../src/core/session.ts#L2879-L2928), [`L3080-L3104`](../src/core/session.ts#L3080-L3104)) never set or consume `justApprovedExplicitConfirm` under `fail_closed`.
- For `opendive_type({ submit: true })` ([`src/core/session.ts`](../src/core/session.ts#L4291-L4309)), Node explicitly evaluates a synthetic `press enter` command through `evaluateCommandSafety` **before** forwarding `submit: true` to the native adapter, closing the silent-Enter bypass in messaging apps.

### 4.6 Clone-Only Outbound Secret Redaction (Preserving `elementId` AX Matching)

**The bug:** Scrubbing secrets like `sk-ant-...` or `ghp_...` out of `DesktopSession.lastSnapshot` in place prevents leaking credentials to the LLM, **but** mutating the cached `AxElement.label` / `value` breaks subsequent `opendive_click({ elementId })` or `opendive_type({ elementId })` calls because Swift's `axTitlesCompatible` check compares the expected label against the live unredacted AX control.

**The fix:** [`src/mcp/redaction.ts`](../src/mcp/redaction.ts) applies seven ordered high-confidence patterns (`PEM_PRIVATE_KEY_BLOCK_RE`, `ANTHROPIC_KEY_RE`, `OPENAI_LIKE_KEY_RE`, `GITHUB_PAT_FINE_RE`, `GITHUB_CLASSIC_RE`, `AWS_ACCESS_KEY_RE`, `BEARER_TOKEN_RE`) strictly to **cloned outbound objects**:
- Skips `data:image/...;base64,...` data URLs (`IMAGE_DATA_URL_RE`) so native MCP image blocks are never corrupted.
- `redactWindowInfo`, `redactAxElement`, `redactDesktopSnapshot`, and `redactUnknownOutbound` never mutate `DesktopSession.lastSnapshot`.
- When `executeAtomicAction` ([`src/core/session.ts`](../src/core/session.ts#L4112-L4151)) runs, it looks up the **raw unredacted** element by `elementId` from `this.lastSnapshot` (preferring a fresh match with the same ID if still present).
- **Important caveat:** `includeImage: true` defaults to **`false`** on both `opendive_observe` and `opendive_som_inspect`. When enabled, screenshot pixels are sent as an MCP image content block and **cannot** be regex-redacted.

---

## 5. Protocol & Operational Hardening

- **Strict JSON-RPC 2.0 & Tool Validation:** Supports protocol versions `2025-11-25`, `2025-06-18`, `2025-03-26`, and `2024-11-05`. Every tool schema sets `additionalProperties: false` and is validated before entering the FIFO queue (`-32602` on unknown fields, bad enums, or non-finite numbers).
- **Shared-Desktop Serialization + Emergency Bypass:** All `DesktopSession`-mutating calls run strictly serially in a FIFO queue (`drainQueue`). Only `opendive_permissions` and `opendive_stop` (`BYPASS_QUEUE_TOOLS`) bypass the queue, and `notifications/cancelled` aborts both queued and in-flight requests via `AbortController`.
- **`--read-only` Mode:** Filters `tools/list` down to the 8 safe tools (`READ_ONLY_VISIBLE_TOOLS`) and hard-rejects mutating `tools/call` requests — including `opendive_browser_tabs` with `action: "switch"` — with `isError: true` and `code: "READ_ONLY_MODE"`. `opendive_stop` remains always allowed.
- **URL Scheme Whitelist:** Both Node (`validateHttpUrl`) and Swift (`performOpenUrl`, lines 3224–3240) restrict `open_url` strictly to `http:` and `https:` with a non-empty host — blocking `file://`, `smb://`, `afp://`, and `javascript:`.
- **Fail-Loud Platform Guard:** `--platform auto` refuses to run on non-macOS hosts rather than silently degrading into a fake sandbox; CI/tests must pass `--platform sandbox` explicitly.
- **Owner-Only Persistence:** `guardrails.json`, `state.json`, and SQLite history/memory files are written inside a `0o700` directory with `0o600` file permissions (`ensureSecureFileMode`).

---

## 6. 30-Second Reproducible Setup & Verification

### Safe First Run (`--read-only`)

Requires **macOS 14+**, **Node.js 22+**, and **Xcode Command Line Tools** (`xcode-select --install`, no full `Xcode.app` needed).

**Claude Desktop** (`~/Library/Application Support/Claude/claude_desktop_config.json`) or **Cursor** (`~/.cursor/mcp.json`):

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

**Claude Code:**

```bash
claude mcp add opendive -- npx -y opendive-mcp --read-only
```

When you are ready to allow clicks, typing, and window switching, drop `--read-only`. Terminal and scripting apps remain blocked unless you explicitly pass `--allow-terminal`.

### Distribution & Registry Links

- **Official MCP Registry:** `io.github.tony-sha/opendive` (manifest in [`server.json`](../server.json), published via GitHub OIDC and Cosign-verified `mcp-publisher` in [`.github/workflows/publish-mcp-registry.yml`](../.github/workflows/publish-mcp-registry.yml))
- **npm Package:** [`opendive-mcp@1.1.0`](https://www.npmjs.com/package/opendive-mcp)
- **Glama Directory & Inspector:** [glama.ai/mcp/servers/tony-sha/opendive](https://glama.ai/mcp/servers/tony-sha/opendive)
- **Source Repository:** [github.com/tony-sha/opendive](https://github.com/tony-sha/opendive) (MIT License)

### Local Verification from Source

```bash
git clone https://github.com/tony-sha/opendive.git
cd opendive
npm ci
npm run build:server
node ./dist-server/mcp/cli.js --help
npm run eval          # Deterministic 16-scenario offline benchmark (< 2s, $0)
```

---

## 7. Honest Limitations & Known Trade-Offs

- **macOS 14+ Apple Silicon (`arm64`) only.** `ScreenCaptureKit` stream capture and release artifacts target macOS 14+ on `arm64`. Linux/Windows hosts fail loudly unless `--platform sandbox` is passed for testing.
- **Desktop `.dmg` is ad-hoc signed, not notarized.** Prebuilt `.dmg` / Homebrew Cask releases are not yet signed with an Apple `Developer ID Application` certificate. Browser-downloaded `.dmg` installs require clearing quarantine once (`xattr -cr /Applications/OpenDive.app`). The `npx -y opendive-mcp` path avoids this by compiling locally with `swiftc`.
- **macOS 15+ TCC permission cache.** After granting **Screen Recording** and **Accessibility** to your MCP host app (Claude Desktop, Cursor, or Terminal) in System Settings → Privacy & Security, you must **restart the host app** so macOS 15+ refreshes its TCC cache.
- **Image pixels cannot be redacted.** Regex secret redaction applies only to text fields (window titles, AX labels/values, SoM summaries, history queries). Setting `includeImage: true` sends raw compressed pixels to your MCP client.
- **First-run `npx` compilation dependency.** Local compilation requires Xcode Command Line Tools (`xcode-select --install`). While compiling in the background, `opendive_permissions` reports `engineStatus: "compiling"`.
- **AX traversal & `keyup` boundaries.** AX tree collection is bounded (`maxVisited = 4000`, `maxDepth = 48`, `limit = 40`, `0.12s` budget for action resolution) to avoid UI stalls in massive apps. As noted in §4.1, `keyup` still checks Privacy Shield — use `opendive_stop` / `release` as the guaranteed emergency unstick path.
