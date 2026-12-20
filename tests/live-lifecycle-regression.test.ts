import type http from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { SandboxDesktopAdapter } from "../src/adapters/sandbox.js";
import { LiveCompanionAgent } from "../src/providers/live/live-agent.js";
import type {
  LiveAudioChunkInput, LiveEvent, LiveSessionStatus, LiveToolResult,
  LiveTransportAdapter, LiveVideoFrameInput
} from "../src/providers/live/types.js";
import { OpenAIRealtimeVoiceBridge } from "../src/providers/openai-realtime-voice.js";
import { handleLiveRoutesRequest } from "../src/server/live-routes.js";
import { startOpenDiveServer, type RunningOpenDiveServer } from "../src/server/index.js";

// Lifecycle tests use only sandbox execution and synthetic transports. Keep WS
// bootstrap independent of local credentials, provider CLIs and network probes.
vi.mock("../src/providers/discovery.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/providers/discovery.js")>();
  const catalog = {
    sources: [], models: [], fetchedAt: 0,
    magpieBaseUrl: null, magpieReachable: false, totalModels: 0
  };
  return {
    ...original,
    discoverProviderCatalog: async () => catalog,
    getCachedProviderCatalog: () => catalog
  };
});

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

class LifecycleAdapter implements LiveTransportAdapter {
  readonly kind = "qwen-omni-realtime" as const;
  constructor(readonly model = "synthetic-lifecycle-model") {}
  connected = false;
  connectGate?: Promise<void>;
  closeGate?: Promise<void>;
  readonly audio: Array<LiveAudioChunkInput | string> = [];
  readonly results: LiveToolResult[] = [];
  private readonly listeners = new Set<(event: LiveEvent) => void>();
  onEvent(listener: (event: LiveEvent) => void) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
  emit(event: LiveEvent) { for (const listener of this.listeners) listener(event); }
  async connect() {
    if (this.connectGate) await this.connectGate;
    this.connected = true;
  }
  isConnected() { return this.connected; }
  sendAudioChunk(chunk: LiveAudioChunkInput | string) { this.audio.push(chunk); }
  sendVideoFrame(_frame: LiveVideoFrameInput | string) { return true; }
  sendText(_text: string) {}
  bargeIn() {}
  sendToolResult(result: LiveToolResult) { this.results.push(result); }
  async close() {
    this.connected = false;
    if (this.closeGate) await this.closeGate;
  }
}

const servers: RunningOpenDiveServer[] = [];
const agents: LiveCompanionAgent[] = [];
const sockets: WebSocket[] = [];
afterEach(async () => {
  for (const ws of sockets.splice(0)) ws.terminate();
  for (const agent of agents.splice(0)) await agent.stop();
  for (const server of servers.splice(0)) await server.close();
  vi.restoreAllMocks();
});

async function sandboxServer() {
  const server = await startOpenDiveServer({
    port: 0, host: "127.0.0.1", platform: "sandbox", provider: "demo:opendive",
    persistPath: null, historyDbPath: null, enableSettingsSocket: false
  });
  servers.push(server);
  return server;
}

function route(
  agent: LiveCompanionAgent,
  path: "start" | "stop",
  adapter?: LifecycleAdapter,
  events: Array<{ type: string; data: Record<string, unknown> }> = []
) {
  let response!: { code: number; body: { status: LiveSessionStatus } };
  const done = handleLiveRoutesRequest(
    { url: `/api/live/${path}`, method: "POST" } as http.IncomingMessage,
    {} as http.ServerResponse,
    {
      agent, adapter, env: {},
      session: { emitEvent(type, data) { events.push({ type, data }); } },
      readJsonBody: async () => ({ provider: "qwen-omni-realtime" }),
      sendJson: (_res, code, body) => { response = { code, body: body as typeof response.body }; }
    }
  );
  return { done: done.then(() => response) };
}

describe("Live operation ownership", () => {
  it("replaces immediately while old close is pending and returns each start's own snapshot", async () => {
    const agent = new LiveCompanionAgent();
    agents.push(agent);
    const old = new LifecycleAdapter("original-model");
    const connect = deferred();
    const close = deferred();
    old.connectGate = connect.promise;
    old.closeGate = close.promise;
    const first = route(agent, "start", old);
    await vi.waitFor(() => expect(agent.getStatus().sessionGeneration).toBe(1));
    const second = route(agent, "start", new LifecycleAdapter("replacement-model"));
    const fresh = await second.done;
    expect(fresh.body.status).toMatchObject({ active: true, state: "connected", sessionGeneration: 2 });
    const stale = await first.done;
    expect(stale.body.status).toMatchObject({ active: false, state: "idle", sessionGeneration: 1, model: "original-model" });
    close.resolve();
    connect.resolve();
    expect(agent.getStatus()).toMatchObject({ active: true, state: "connected", sessionGeneration: 2 });
  });

  it("does not resurrect a replacing start after a newer stop", async () => {
    const agent = new LiveCompanionAgent();
    agents.push(agent);
    const old = new LifecycleAdapter();
    const close = deferred();
    old.closeGate = close.promise;
    await agent.start({ provider: old.kind, adapter: old });
    const replacement = new LifecycleAdapter();
    const connect = deferred();
    replacement.connectGate = connect.promise;
    const starting = agent.start({ provider: replacement.kind, adapter: replacement });
    const stopped = await agent.stop();
    close.resolve();
    connect.resolve();
    expect(await starting).toMatchObject({ active: false, sessionGeneration: 2 });
    expect(agent.getStatus()).toMatchObject({ active: false, state: "idle", sessionGeneration: stopped.sessionGeneration });
  });

  it("returns the failed operation's own error after a newer start succeeds", async () => {
    const agent = new LiveCompanionAgent();
    agents.push(agent);
    const old = new LifecycleAdapter("failing-model");
    old.connectGate = deferred().promise;
    const events: Array<{ type: string; data: Record<string, unknown> }> = [];
    const starting = route(agent, "start", old, events);
    await vi.waitFor(() => expect(agent.getStatus().state).toBe("connecting"));
    old.emit({ type: "error", message: "Synthetic original failure", recoverable: false, timestamp: Date.now() });
    const fresh = await agent.start({ provider: old.kind, adapter: new LifecycleAdapter("fresh-model") });
    const response = await starting.done;
    expect(response.code).toBe(502);
    expect(response.body.status).toMatchObject({
      active: false, state: "error", sessionGeneration: 1,
      lastError: "Synthetic original failure", model: "failing-model"
    });
    expect(events).toEqual([]);
    expect(agent.getStatus()).toMatchObject({ active: true, sessionGeneration: fresh.sessionGeneration, model: "fresh-model" });
  });

  it("returns the stopped generation and never publishes a new session as stopped", async () => {
    const agent = new LiveCompanionAgent();
    agents.push(agent);
    const old = new LifecycleAdapter();
    const close = deferred();
    old.closeGate = close.promise;
    await agent.start({ provider: old.kind, adapter: old });
    const events: Array<{ type: string; data: Record<string, unknown> }> = [];
    const stopping = route(agent, "stop", undefined, events);
    const fresh = await agent.start({ provider: old.kind, adapter: new LifecycleAdapter() });
    close.resolve();
    const response = await stopping.done;
    expect(response.body.status).toMatchObject({ active: false, sessionGeneration: 1 });
    expect(events).toEqual([]);
    expect(agent.getStatus()).toMatchObject({ active: true, sessionGeneration: fresh.sessionGeneration });
  });
});

describe("Live cancellation reaches desktop execution", () => {
  it("does not launch an app after cancellation during the initial observation", async () => {
    const server = await sandboxServer();
    const agent = server.session.getLiveAgent()!;
    const transport = new LifecycleAdapter();
    await agent.start({ provider: transport.kind, adapter: transport });
    const snapshot = await new SandboxDesktopAdapter().captureSnapshot(false);
    const capture = deferred<typeof snapshot>();
    const entered = deferred();
    vi.spyOn(server.session, "observe").mockImplementationOnce(async () => {
      entered.resolve();
      return capture.promise;
    });
    const openApp = vi.spyOn(SandboxDesktopAdapter.prototype, "openApp");
    const submit = vi.spyOn(server.session, "submitPrompt");
    transport.emit({
      type: "tool_call", callId: "slow-observation", name: "delegate_desktop_task",
      args: { instruction: "open Safari and inspect the public documentation" }, timestamp: Date.now()
    });
    await entered.promise;
    await agent.stop();
    capture.resolve(snapshot);
    const result = await submit.mock.results[0].value;
    expect(result).toMatchObject({ taskId: 0, results: [] });
    expect(openApp).not.toHaveBeenCalled();
  });

  it("ignores an already cancelled delegation without superseding an ordinary task", async () => {
    const server = await sandboxServer();
    const entered = deferred();
    const release = deferred();
    vi.spyOn(SandboxDesktopAdapter.prototype, "pressKey").mockImplementationOnce(async () => {
      entered.resolve(); await release.promise;
    });
    const ordinary = server.session.submitPrompt("press cmd+t", "text");
    await entered.promise;
    const cancelled = new AbortController();
    cancelled.abort();
    expect(await server.session.submitPrompt("type obsolete input", "voice", { signal: cancelled.signal }))
      .toMatchObject({ taskId: 0, results: [] });
    release.resolve();
    expect((await ordinary).results.some((step) => step.ok && step.raw === "press cmd+t")).toBe(true);
  });

  it.each(["stop", "closed", "error", "replace"] as const)("cancels unexecuted adapter input on %s", async (ending) => {
    const server = await sandboxServer();
    const agent = server.session.getLiveAgent()!;
    const transport = new LifecycleAdapter();
    await agent.start({ provider: transport.kind, adapter: transport });
    const entered = deferred();
    const release = deferred();
    vi.spyOn(SandboxDesktopAdapter.prototype, "releaseAll").mockImplementationOnce(async () => {
      entered.resolve();
      await release.promise;
    });
    const type = vi.spyOn(SandboxDesktopAdapter.prototype, "typeText");
    const submit = vi.spyOn(server.session, "submitPrompt");
    transport.emit({
      type: "tool_call", callId: "synthetic-delegation", name: "delegate_desktop_task",
      args: { instruction: "type synthetic lifecycle regression" }, timestamp: Date.now()
    });
    await entered.promise;
    const signal = submit.mock.calls[0][2]?.signal;
    expect(signal).toBeInstanceOf(AbortSignal);
    if (ending === "stop") await agent.stop();
    if (ending === "closed") transport.emit({ type: "closed", timestamp: Date.now() });
    if (ending === "error") transport.emit({ type: "error", message: "Synthetic terminal error", recoverable: false, timestamp: Date.now() });
    if (ending === "replace") await agent.start({ provider: transport.kind, adapter: new LifecycleAdapter() });
    release.resolve();
    await submit.mock.results[0].value;
    expect(signal?.aborted).toBe(true);
    expect(type).not.toHaveBeenCalled();
    expect(transport.results).toEqual([]);
    expect(agent.getStatus().pendingDelegations).toBe(0);
  });

  it("cancelling an old Live task does not cancel a newer ordinary task", async () => {
    const server = await sandboxServer();
    const agent = server.session.getLiveAgent()!;
    const transport = new LifecycleAdapter();
    await agent.start({ provider: transport.kind, adapter: transport });
    const oldEntered = deferred();
    const oldRelease = deferred();
    vi.spyOn(SandboxDesktopAdapter.prototype, "releaseAll").mockImplementationOnce(async () => {
      oldEntered.resolve(); await oldRelease.promise;
    });
    const submit = vi.spyOn(server.session, "submitPrompt");
    transport.emit({ type: "tool_call", callId: "old", name: "delegate_desktop_task", args: { instruction: "type obsolete synthetic input" }, timestamp: Date.now() });
    await oldEntered.promise;
    const newEntered = deferred();
    const newRelease = deferred();
    vi.spyOn(SandboxDesktopAdapter.prototype, "pressKey").mockImplementationOnce(async () => {
      newEntered.resolve(); await newRelease.promise;
    });
    const ordinary = server.session.submitPrompt("press cmd+t", "text");
    await newEntered.promise;
    await agent.stop();
    oldRelease.resolve();
    newRelease.resolve();
    const result = await ordinary;
    await submit.mock.results[0].value;
    expect(result.results.some((step) => step.ok && step.raw === "press cmd+t")).toBe(true);
  });
});

describe("Native Live audio session binding at server ingress", () => {
  it("drops old instance/generation PCM and stop/start messages, with ordinary voice behavior preserved", async () => {
    const startVoice = vi.spyOn(OpenAIRealtimeVoiceBridge.prototype, "start").mockImplementation(() => {});
    const appendVoice = vi.spyOn(OpenAIRealtimeVoiceBridge.prototype, "appendAudio").mockImplementation(() => {});
    const stopVoice = vi.spyOn(OpenAIRealtimeVoiceBridge.prototype, "stop").mockImplementation(() => {});
    const server = await sandboxServer();
    const agent = server.session.getLiveAgent()!;
    const old = new LifecycleAdapter();
    const first = await agent.start({ provider: old.kind, adapter: old });
    const fresh = new LifecycleAdapter();
    const current = await agent.start({ provider: fresh.kind, adapter: fresh, micEnabled: true });
    const ws = new WebSocket(server.wsUrl);
    sockets.push(ws);
    await new Promise<void>((resolve, reject) => {
      const listener = (raw: WebSocket.RawData) => {
        if (JSON.parse(String(raw)).type === "session.created") {
          ws.off("message", listener);
          resolve();
        }
      };
      ws.on("message", listener);
      ws.once("error", reject);
    });
    const pcm = Buffer.alloc(960, 0).toString("base64");
    const send = (type: string, data: Record<string, unknown>) => ws.send(JSON.stringify({ type, data }));
    // A following request on the same socket is a deterministic processing barrier.
    const flush = async () => {
      const done = new Promise<void>((resolve) => {
        const listener = (raw: WebSocket.RawData) => {
          if (JSON.parse(String(raw)).type === "memory.history.page") { ws.off("message", listener); resolve(); }
        };
        ws.on("message", listener);
      });
      send("memory.history.request", {});
      await done;
    };
    for (const binding of [
      { serverInstanceId: first.serverInstanceId, sessionGeneration: first.sessionGeneration },
      { serverInstanceId: "previously-unseen-old-instance", sessionGeneration: current.sessionGeneration }
    ]) {
      send("input.audio.start", binding);
      send("input.audio.append", { ...binding, audio: pcm, sampleRateHz: 24000 });
      send("input.audio.stop", binding);
    }
    await flush();
    expect(fresh.audio).toEqual([]);
    expect(agent.getStatus().micEnabled).toBe(true);
    for (const [path, body] of [
      ["mic", { enabled: false }],
      ["audio", { audio: pcm, sampleRateHz: 24000 }]
    ] as const) {
      const stale = await fetch(`${server.url}/api/live/${path}`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...body, serverInstanceId: "previously-unseen-old-instance",
          sessionGeneration: current.sessionGeneration
        })
      });
      expect(stale.status).toBe(409);
    }
    expect(fresh.audio).toEqual([]);
    expect(agent.getStatus().micEnabled).toBe(true);
    const binding = { serverInstanceId: current.serverInstanceId, sessionGeneration: current.sessionGeneration };
    send("input.audio.append", { ...binding, audio: pcm, sampleRateHz: 24000 });
    await flush();
    await vi.waitFor(() => expect(fresh.audio).toHaveLength(1));
    expect(fresh.audio[0]).toEqual({ pcm16Base64: pcm, sampleRateHz: 24000 });
    await agent.stop();
    startVoice.mockClear(); appendVoice.mockClear(); stopVoice.mockClear();
    send("input.audio.start", binding);
    send("input.audio.append", { ...binding, audio: pcm });
    send("input.audio.stop", binding);
    await flush();
    expect(startVoice).not.toHaveBeenCalled();
    expect(appendVoice).not.toHaveBeenCalled();
    expect(stopVoice).not.toHaveBeenCalled();
    send("input.audio.start", { language: "en" });
    send("input.audio.append", { audio: pcm });
    send("input.audio.stop", {});
    await flush();
    expect(startVoice).toHaveBeenCalledWith("en");
    expect(appendVoice).toHaveBeenCalledWith(pcm);
    expect(stopVoice).toHaveBeenCalledOnce();
  });
});
