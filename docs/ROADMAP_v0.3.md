# OpenDive v0.3.0 Roadmap

> **From Interactive Prototype to Measurable, High-Reliability Real-Time Desktop Agent**

Building on OpenDive v0.2.0 (native macOS Liquid Glass HUD, read-only Ask Screen, voice self-correction, pre-capture guardrails, focus-free browser bridge, and SQLite history/macros), v0.3.0 establishes quantitative quality gates, stronger UI grounding, richer workflow automation, and multi-display polish.

---

## 1. Four North Star Goals

1. **Verifiable Desktop Reliability (可验证的桌面操控可靠性)**
   - Achieve ≥ 90% first-pass success rate across the standardized 16-scenario bilingual benchmark (`eval/`), covering messaging, browser control, form filling, safety gates, Ask Screen, voice refinement, macros, and fault resilience.
   - Eliminate blind/stale coordinate clicks during rapid window switches and dynamic WebView/Electron updates.
2. **Sub-Second Hybrid Acceleration (亚秒级混合加速通路)**
   - Maximize the share of steps handled by zero-screenshot fast paths (`instant` grammar, `/` slash macros, Focus-Free Browser Bridge) and native `ax_direct` (`AXUIElement`) actions, reserving multi-turn vision loops for genuine UI exploration.
3. **Zero-Friction Safety & Privacy (零妥协安全与隐私护栏)**
   - Enforce pre-capture Privacy Shield & custom `blockedApps` isolation before any frame leaves the host, paired with target-anchored radial confirmation (`ConfirmRingPanel`) and fail-closed cancel circuit-breaking.
4. **Composable Workflows & Ecosystem Interop (可组合工作流与生态互通)**
   - Turn real sessions into deterministic `/` slash macros automatically, support contextual multi-turn Ask Screen Q&A, and unify MCP + browser CDP automation.

---

## 2. Four Core Problems Addressed in v0.3.0

| # | Core Problem | Root Cause in v0.2.0 | v0.3.0 Resolution |
| --- | --- | --- | --- |
| **P1** | **No Quantitative Regression Gate** | Changes were verified via ad-hoc manual runs or unit tests without an end-to-end scored benchmark across models and categories. | Introduce `eval/scenarios.ts` (16 bilingual scenarios) & `eval/runner.ts` (sub-5s offline deterministic CI mode + live `--provider` leaderboard). |
| **P2** | **Grounding Drift & Stale Targets** | Dynamic Electron/WebView trees, multi-display scaling, and mid-flight focus changes can invalidate `#N` SoM targets or stall clicks. | Tighten SoM resolver fences, AX structural diffing, 2× zoom-crop self-healing, and pre-dispatch focus/snapshot re-verification. |
| **P3** | **Single-Turn Ask & Manual Macros** | Ask Screen answered one-shot queries without follow-up context; saving multi-step tasks as `/` macros required manual command cleanup. | Add multi-turn Ask Screen conversation threads and a session-to-macro recorder with automatic DSL sanitization. |
| **P4** | **Browser & Multi-Screen Ceiling** | Focus-free AppleEvents cover tab management well, but complex web apps and multi-monitor HUDs need deeper DOM/CDP reach and collage awareness. | Add optional CDP browser playbooks, expanded MCP tooling, and multi-screen collage/HUD coordination in the native overlay. |

---

## 3. Phased Evolution Roadmap (Phase 1 – Phase 3)

### Phase 1 — Measurement & Grounding Foundations (Wave 1)
- **Quantitative Eval Engine (`eval/`)**:
  - 16 standardized EN/ZH scenarios across 8 categories (`messaging`, `browser`, `form`, `safety`, `ask`, `voice`, `macro`, `resilience`).
  - Dual-mode runner: deterministic offline sandbox (<5s in CI, $0) + live cross-model comparison (`--provider openai:...`, `anthropic:...`, `gemini:...`, `deepseek:...`) outputting JSON & Markdown scorecards.
- **Grounding & Resilience Hardening**:
  - SoM element resolution fences, AX structural diff verification, anti-duplicate form-typing guards (`cmd+a` replace), and mid-flight window-switch stale-click protection.

### Phase 2 — Acceleration, Workflows & Ecosystem Interop (Wave 2)
- **Macro Recorder & Playbooks**:
  - One-click capture from completed task history into sanitized `/` slash macros with deterministic replay and schedule validation.
- **Multi-Turn Ask Screen**:
  - Context-preserving follow-up Q&A over live snapshots and sanitized clipboard/selection context with zero cursor interference.
- **Browser CDP & MCP Expansion**:
  - Complement the Focus-Free macOS Browser Bridge with optional Chrome DevTools Protocol (CDP) inspection/interaction and expanded MCP tools.

### Phase 3 — Native Multi-Screen HUD & Release Calibration (Wave 3)
- **Multi-Display Collage & HUD Polish**:
  - Seamless cross-display `AgentCursorPanel`, `ConfirmRingPanel`, and `PlatterGlassView` follow with multi-screen snapshot context.
- **Cross-Model Benchmark Calibration**:
  - Publish baseline latency, token cost, first-pass rate, and acceleration-ratio scorecards across supported providers in the Control Center Stats tab and release notes.
