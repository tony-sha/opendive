---
name: opendive-macos
description: Observe and control macOS desktop apps in the background using OpenDive tools (permissions, window listing, AX/SoM observation, clicking, typing, keys, scrolling, and browser tabs). Use when the user asks to inspect or automate a native macOS window or browser tab.
license: MIT
---

# OpenDive macOS Background Automation

Use this workflow to inspect and operate macOS applications cleanly without stealing focus, moving the user's cursor, or hijacking the clipboard.

## Golden Workflow

1. **Check permissions when needed**: Run `opendive_permissions` if you suspect missing Screen Recording / Accessibility permissions, bridge compilation, or security policy limits (`readOnly`, `allowTerminal`, `fail_closed`).
2. **List windows first**: Call `opendive_list_windows` (optionally with `app`) to obtain the canonical `windowId` (CGWindowID) and `pid`. Do not guess window IDs.
3. **Observe in the background**: Call `opendive_observe({ windowId })` or `opendive_som_inspect({ windowId })` to inspect Accessibility elements. Pass `includeImage: true` only when visual verification is needed (note: screenshot pixels cannot be regex-redacted).
4. **Act semantically with `windowId`**: Prefer `opendive_click({ elementId, windowId })` and `opendive_type({ elementId, text, windowId })` over raw screen coordinates. Use `opendive_press_key` and `opendive_scroll` with `windowId` for navigation.
5. **Handle guardrails and errors explicitly**:
   - `REQUIRES_FOREGROUND`: Background delivery is unsupported for that action/app. Stop and inform the user instead of silently stealing focus or retrying blindly.
   - `PRIVACY_BLOCKED`: The target window, tab, or app is protected by Privacy Shield or incognito detection. Do not attempt workarounds.
   - `READ_ONLY_MODE`: Only inspection tools and `opendive_browser_tabs({ action: "list" })` are allowed (`switch` and the 6 mutating tools are blocked). Suggest `/opendive-readonly off` if the user wants writes enabled.
   - `STALE_OR_MISMATCHED_ELEMENT`: Re-run `opendive_observe({ windowId })` to refresh element IDs before retrying.
6. **Emergency stop**: Call `opendive_stop` immediately if an action must be halted or held inputs need to be released.

## Browser Tabs & Terminal Policy

- `opendive_browser_tabs({ action: "list" })` is safe in read-only mode; `action: "switch"` requires read-write mode.
- Terminal/script-engine apps and shortcuts (`cmd+space`, `` ctrl+` ``) are blocked unless the user launches Pi with `--opendive-allow-terminal`.
