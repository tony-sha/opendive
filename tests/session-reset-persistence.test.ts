import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { SandboxDesktopAdapter } from "../src/adapters/sandbox.js";
import { DesktopSession } from "../src/core/session.js";
import { makeSafeTempDirSync } from "../src/core/tmpdir.js";
import { DEFAULT_OPENDIVE_SETTINGS, type OpenDiveEnvelope } from "../src/core/types.js";
import {
  extractIncrementalUtterance,
  isEmergencyVoiceStopCommand,
  isInstantVoiceCommand,
  isMeaningfulUtterance
} from "../src/core/voice-utterance.js";
import { clearProviderCatalogCache, resolveProvider } from "../src/providers/index.js";
import { buildOpenDiveSystemPrompt } from "../src/providers/types.js";
import { startOpenDiveServer, type RunningOpenDiveServer } from "../src/server/index.js";

const tempDirs: string[] = [];
let srv: RunningOpenDiveServer | null = null;

afterEach(async () => {
  clearProviderCatalogCache();
  if (srv) {
    await srv.close();
    srv = null;
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Settings Persistence, Session Reset, Language Sync & Continuous Voice Helpers", () => {
  it("persists runtime settings to .opendive-state.json across restarts while never persisting customApiKey", async () => {
    const dir = makeSafeTempDirSync("opendive-persist-");
    tempDirs.push(dir);
    const dbPath = path.join(dir, ".opendive-state.json");

    // 1. First boot with CLI default provider
    srv = await startOpenDiveServer({
      port: 0,
      platform: "sandbox",
      provider: "demo:opendive",
      persistPath: dbPath,
      enableSettingsSocket: false
    });

    // Update settings via POST /api/settings including customApiKey, language, continuousVoice, provider
    const updateRes = await fetch(`${srv.url}/api/settings`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        provider: "magpie:codex/gpt-6.1-terra",
        language: "en-US",
        continuousVoice: true,
        mode: "guide",
        customApiKey: "sk-SECRET-DO-NOT-PERSIST",
        customBaseUrl: "http://127.0.0.1:3425/v1"
      })
    });
    expect(updateRes.ok).toBe(true);
    const updateJson = (await updateRes.json()) as { settings: Record<string, unknown> };
    expect(updateJson.settings.provider).toBe("magpie:codex/gpt-6.1-terra");
    expect(updateJson.settings.language).toBe("en-US");
    expect(updateJson.settings.continuousVoice).toBe(true);
    expect(updateJson.settings.customApiKey).toBeUndefined();

    const diskRaw = fs.readFileSync(dbPath, "utf8");
    expect(diskRaw).not.toContain("sk-SECRET-DO-NOT-PERSIST");
    const diskJson = JSON.parse(diskRaw) as { settings?: Record<string, unknown> };
    expect(diskJson.settings?.provider).toBe("magpie:codex/gpt-6.1-terra");
    expect(diskJson.settings?.language).toBe("en-US");
    expect(diskJson.settings?.continuousVoice).toBe(true);

    await srv.close();
    srv = null;

    // 2. Restart with a different CLI default --provider; persisted selection must win!
    srv = await startOpenDiveServer({
      port: 0,
      platform: "sandbox",
      provider: "openai:gpt-4o",
      persistPath: dbPath,
      enableSettingsSocket: false
    });

    const stateRes = await fetch(`${srv.url}/api/state`);
    const state = (await stateRes.json()) as {
      settings: Record<string, unknown>;
      providerCatalog: { sources: Array<{ id: string }> };
    };
    expect(state.settings.provider).toBe("magpie:codex/gpt-6.1-terra");
    expect(state.settings.language).toBe("en-US");
    expect(state.settings.continuousVoice).toBe(true);
    expect(state.settings.mode).toBe("guide");
    expect(state.settings.customApiKey).toBeUndefined();
    expect(state.providerCatalog.sources.length).toBeGreaterThanOrEqual(5);

    const providersRes = await fetch(`${srv.url}/api/providers`);
    expect(providersRes.ok).toBe(true);
    const refreshRes = await fetch(`${srv.url}/api/providers/refresh`, { method: "POST" });
    expect(refreshRes.ok).toBe(true);
  }, 30_000);

  it("resets pending confirm, active tasks, and overlay state via /api/sandbox/reset and broadcasts to WS clients", async () => {
    srv = await startOpenDiveServer({
      port: 0,
      platform: "sandbox",
      enableSettingsSocket: false
    });

    const ws = new WebSocket(srv.wsUrl);
    const seen: OpenDiveEnvelope[] = [];
    await new Promise<void>((resolve) => {
      ws.on("message", (raw) => {
        const env = JSON.parse(raw.toString("utf8")) as OpenDiveEnvelope;
        seen.push(env);
        if (env.type === "session.created") resolve();
      });
    });

    // Trigger pendingConfirm ("Buy the camera now")
    const confirmReady = new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("Timed out waiting for pendingConfirm")), 4000);
      ws.on("message", (raw) => {
        const env = JSON.parse(raw.toString("utf8")) as OpenDiveEnvelope;
        if (env.type === "overlay.state" && env.data.pendingConfirm) {
          clearTimeout(t);
          resolve();
        }
      });
    });

    ws.send(JSON.stringify({ type: "input.text.append", data: { text: "Buy the camera now" } }));
    await confirmReady;

    // Now hit /api/sandbox/reset while confirm is stuck/pending
    const resetRes = await fetch(`${srv.url}/api/sandbox/reset`, { method: "POST" });
    expect(resetRes.ok).toBe(true);
    const resetBody = (await resetRes.json()) as {
      ok: boolean;
      overlay: { pendingConfirm: unknown; launcherState: string; strokes: unknown[]; annotations: unknown[] };
      tasks: Array<{ state: string }>;
    };
    expect(resetBody.ok).toBe(true);
    expect(resetBody.overlay.pendingConfirm).toBeNull();
    expect(resetBody.overlay.launcherState).toBe("visible");
    expect(resetBody.overlay.strokes).toHaveLength(0);
    expect(resetBody.overlay.annotations).toHaveLength(0);
    expect(resetBody.tasks.some((t) => t.state === "active")).toBe(false);

    ws.close();
  }, 15_000);

  it("propagates language setting into system prompt and WebSocket settings.updated", async () => {
    const snapshot = await new SandboxDesktopAdapter().captureSnapshot(false);
    const zhPrompt = buildOpenDiveSystemPrompt({
      prompt: "test",
      snapshot,
      settings: { ...DEFAULT_OPENDIVE_SETTINGS, language: "zh-CN" },
      history: [],
      signal: new AbortController().signal
    });
    const enPrompt = buildOpenDiveSystemPrompt({
      prompt: "test",
      snapshot,
      settings: { ...DEFAULT_OPENDIVE_SETTINGS, language: "en-US" },
      history: [],
      signal: new AbortController().signal
    });
    expect(zhPrompt).toContain("Simplified Chinese (zh-CN)");
    expect(enPrompt).toContain("English (en-US)");

    srv = await startOpenDiveServer({
      port: 0,
      platform: "sandbox",
      enableSettingsSocket: false
    });
    const ws = new WebSocket(srv.wsUrl);
    await new Promise<void>((resolve) => {
      ws.on("message", (raw) => {
        const env = JSON.parse(raw.toString("utf8")) as OpenDiveEnvelope;
        if (env.type === "session.created") resolve();
      });
    });

    const updatedEvt = new Promise<OpenDiveEnvelope>((resolve) => {
      ws.on("message", (raw) => {
        const env = JSON.parse(raw.toString("utf8")) as OpenDiveEnvelope;
        if (env.type === "settings.updated") resolve(env);
      });
    });
    ws.send(JSON.stringify({ type: "settings.update", data: { language: "en-US", continuousVoice: true } }));
    const evt = await updatedEvt;
    expect((evt.data.settings as Record<string, unknown>).language).toBe("en-US");
    expect((evt.data.settings as Record<string, unknown>).continuousVoice).toBe(true);
    ws.close();
  });

  it("segments continuous voice utterances, filters filler noise, and detects stop/instant commands", () => {
    expect(isMeaningfulUtterance("嗯")).toBe(false);
    expect(isMeaningfulUtterance("... ！")).toBe(false);
    expect(isMeaningfulUtterance("uh")).toBe(false);
    expect(isMeaningfulUtterance("打开飞书")).toBe(true);

    expect(isEmergencyVoiceStopCommand("停止。")).toBe(true);
    expect(isEmergencyVoiceStopCommand("Stop!")).toBe(true);
    expect(isEmergencyVoiceStopCommand("取消")).toBe(true);
    expect(isEmergencyVoiceStopCommand("打开浏览器")).toBe(false);

    expect(isInstantVoiceCommand("向下滚动")).toBe(true);
    expect(isInstantVoiceCommand("Scroll down.")).toBe(true);
    expect(isInstantVoiceCommand("帮我写一段话")).toBe(false);

    const step1 = extractIncrementalUtterance("打开飞书，", 0);
    expect(step1.delta).toBe("打开飞书");
    const step2 = extractIncrementalUtterance("打开飞书，向下滚动", step1.nextCommittedLength);
    expect(step2.delta).toBe("向下滚动");
    expect(isInstantVoiceCommand(step2.delta)).toBe(true);

    // Session constructor keeps defaults clean when no store file exists
    const session = new DesktopSession({
      adapter: new SandboxDesktopAdapter(),
      providerResolver: (spec) => resolveProvider(spec)
    });
    expect(session.getSettings().language).toBe("zh-CN");
    expect(session.getSettings().continuousVoice).toBe(false);
  });

  it("auto-migrates legacy .skydive-state.json to .opendive-state.json preserving provider and macros", async () => {
    const dir = makeSafeTempDirSync("opendive-migrate-");
    tempDirs.push(dir);
    const legacyPath = path.join(dir, ".skydive-state.json");
    const dbPath = path.join(dir, ".opendive-state.json");

    fs.writeFileSync(
      legacyPath,
      JSON.stringify({
        nextTaskId: 3,
        nextCursor: 5,
        activeTaskId: null,
        tasks: [],
        history: [],
        vfsNotes: [],
        activityByHour: {},
        macros: [
          {
            id: "mac_legacy",
            name: "Legacy Macro",
            triggers: ["legacy macro"],
            commands: ["label Migrated"],
            createdAt: 1,
            updatedAt: 1,
            runCount: 2
          }
        ],
        settings: {
          provider: "magpie:codex/gpt-6.1-terra",
          language: "en-US"
        }
      }),
      "utf8"
    );

    srv = await startOpenDiveServer({
      port: 0,
      platform: "sandbox",
      persistPath: dbPath,
      enableSettingsSocket: false
    });

    expect(fs.existsSync(dbPath)).toBe(true);
    expect(srv.session.getSettings().provider).toBe("magpie:codex/gpt-6.1-terra");
    expect(srv.session.getSettings().language).toBe("en-US");
    expect(srv.session.getStore().listMacros()).toHaveLength(1);
    expect(srv.session.getStore().listMacros()[0].name).toBe("Legacy Macro");
  });

  it("persists providerKeys with 0600 file permissions, never exposes plaintext via HTTP/WS, and avoids blank overwrites", async () => {
    const dir = makeSafeTempDirSync("opendive-keys-0600-");
    tempDirs.push(dir);
    const dbPath = path.join(dir, ".opendive-state.json");

    srv = await startOpenDiveServer({
      port: 0,
      platform: "sandbox",
      persistPath: dbPath,
      enableSettingsSocket: false
    });

    // Save vendor keys
    const saveRes = await fetch(`${srv.url}/api/settings`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        providerKeys: {
          openai: "sk-openai-persisted-secret",
          anthropic: "sk-ant-persisted-secret"
        }
      })
    });
    expect(saveRes.ok).toBe(true);
    const saveJson = (await saveRes.json()) as {
      settings: Record<string, unknown>;
    };
    expect(saveJson.settings.providerKeys).toBeUndefined();
    expect(saveJson.settings.configuredProviderKeys).toEqual({
      openai: true,
      anthropic: true,
      gemini: false,
      deepseek: false,
      dashscope: false,
      custom: false
    });

    // Verify 0600 file mode on disk
    const stat = fs.statSync(dbPath);
    expect(stat.mode & 0o777).toBe(0o600);

    // Blank / masked updates must NOT overwrite existing keys
    await fetch(`${srv.url}/api/settings`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        providerKeys: {
          openai: "",
          anthropic: "••••••",
          deepseek: "sk-ds-persisted-secret"
        }
      })
    });
    expect(srv.session.getSettings().providerKeys).toEqual({
      openai: "sk-openai-persisted-secret",
      anthropic: "sk-ant-persisted-secret",
      deepseek: "sk-ds-persisted-secret"
    });

    // /api/providers & /api/state must never leak plaintext keys
    const [providersRes, stateRes] = await Promise.all([
      fetch(`${srv.url}/api/providers`),
      fetch(`${srv.url}/api/state`)
    ]);
    const providersText = await providersRes.text();
    const stateText = await stateRes.text();
    for (const secret of [
      "sk-openai-persisted-secret",
      "sk-ant-persisted-secret",
      "sk-ds-persisted-secret"
    ]) {
      expect(providersText).not.toContain(secret);
      expect(stateText).not.toContain(secret);
    }

    await srv.close();
    srv = null;

    // Reload from disk and verify keys survive restart
    srv = await startOpenDiveServer({
      port: 0,
      platform: "sandbox",
      persistPath: dbPath,
      enableSettingsSocket: false
    });
    expect(srv.session.getSettings().providerKeys).toEqual({
      openai: "sk-openai-persisted-secret",
      anthropic: "sk-ant-persisted-secret",
      deepseek: "sk-ds-persisted-secret"
    });
    expect(srv.session.getPublicSettings().providerKeys).toBeUndefined();
    expect(srv.session.getPublicSettings().configuredProviderKeys).toEqual({
      openai: true,
      anthropic: true,
      gemini: false,
      deepseek: true,
      dashscope: false,
      custom: false
    });
  }, 15_000);
});
