import { afterEach, describe, expect, it, vi } from "vitest";
import {
  hasLiveSessionGenerationChanged,
  LiveStatusCoordinator,
  normalizeLiveStatus
} from "../src/ui/components/LiveCompanionCard.js";
import {
  WebMicController,
  type BrowserAudioContextLike,
  type BrowserMediaStreamLike,
  type BrowserScriptProcessorLike
} from "../src/ui/components/live-session-state.js";

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createMockStream(trackCount = 2): BrowserMediaStreamLike & {
  tracks: Array<{ stopCalls: number; stop(): void }>;
} {
  const tracks = Array.from({ length: trackCount }, () => ({
    stopCalls: 0,
    stop() {
      this.stopCalls += 1;
    }
  }));
  return {
    tracks,
    getTracks: () => tracks
  };
}

function createMockAudioContext() {
  const source = {
    connectCalls: 0,
    disconnectCalls: 0,
    connect() {
      this.connectCalls += 1;
      return this;
    },
    disconnect() {
      this.disconnectCalls += 1;
    }
  };
  const processor = {
    connectCalls: 0,
    disconnectCalls: 0,
    onaudioprocess: null as BrowserScriptProcessorLike["onaudioprocess"],
    connect() {
      this.connectCalls += 1;
      return this;
    },
    disconnect() {
      this.disconnectCalls += 1;
    }
  };
  const context: BrowserAudioContextLike & { closeCalls: number } = {
    sampleRate: 48000,
    destination: { kind: "destination" },
    closeCalls: 0,
    createMediaStreamSource: () => source,
    createScriptProcessor: () => processor,
    close() {
      this.closeCalls += 1;
      return Promise.resolve();
    }
  };
  return { context, source, processor };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("Live status ordering (Web/native shared contract)", () => {
  it("retires resources when an active connected status crosses server or session generation", () => {
    const connected = {
      active: true as const,
      serverInstanceId: "server-a",
      sessionGeneration: 1
    };
    expect(
      hasLiveSessionGenerationChanged(connected, {
        ...connected,
        sessionGeneration: 2
      })
    ).toBe(true);
    expect(
      hasLiveSessionGenerationChanged(connected, {
        ...connected,
        serverInstanceId: "server-b"
      })
    ).toBe(true);
    expect(
      hasLiveSessionGenerationChanged(connected, {
        ...connected,
        active: true,
        state: "connected"
      })
    ).toBe(false);
  });

  it("preserves server instance, session generation and status revision in normalized status", () => {
    const normalized = normalizeLiveStatus({
      active: false,
      state: "error",
      provider: "qwen-omni-realtime",
      lastError: "Input data may contain inappropriate content.",
      lastErrorCode: "DataInspectionFailed",
      lastErrorRecoverable: false,
      serverInstanceId: "server-a",
      serverStartedAt: 1_700_000_000_000,
      sessionGeneration: 4,
      statusRevision: 17
    });
    expect(normalized).toMatchObject({
      serverInstanceId: "server-a",
      serverStartedAt: 1_700_000_000_000,
      sessionGeneration: 4,
      statusRevision: 17,
      phase: "error"
    });
  });

  it("keeps a WS terminal error when a delayed HTTP connecting response arrives, after 3s and after refresh", () => {
    vi.useFakeTimers();
    const coordinator = new LiveStatusCoordinator("qwen-omni-realtime");
    const wsError = coordinator.apply({
      active: false,
      state: "error",
      provider: "qwen-omni-realtime",
      lastError: "Input data may contain inappropriate content.",
      lastErrorCode: "DataInspectionFailed",
      lastErrorRecoverable: false,
      serverInstanceId: "server-a",
      sessionGeneration: 1,
      statusRevision: 12
    });
    expect(wsError).toMatchObject({
      phase: "error",
      lastErrorCode: "DataInspectionFailed"
    });

    // HTTP start captured a connecting snapshot before the WS error was emitted.
    const staleHttp = coordinator.apply({
      ok: true,
      status: {
        active: true,
        state: "connecting",
        provider: "qwen-omni-realtime",
        serverInstanceId: "server-a",
        sessionGeneration: 1,
        statusRevision: 5
      }
    });
    expect(staleHttp).toBeNull();

    vi.advanceTimersByTime(3000);
    expect(coordinator.status).toMatchObject({
      active: false,
      phase: "error",
      lastError: "Input data may contain inappropriate content.",
      lastErrorCode: "DataInspectionFailed"
    });

    // A status refresh reads the persisted server error (higher revision).
    const refreshed = coordinator.apply({
      active: false,
      state: "error",
      provider: "qwen-omni-realtime",
      lastError: "Input data may contain inappropriate content.",
      lastErrorCode: "DataInspectionFailed",
      lastErrorRecoverable: false,
      serverInstanceId: "server-a",
      sessionGeneration: 1,
      statusRevision: 18
    });
    expect(refreshed).toMatchObject({
      phase: "error",
      lastErrorCode: "DataInspectionFailed",
      statusRevision: 18
    });

    // A full page reload starts with a fresh coordinator and shows the same error.
    const reloaded = new LiveStatusCoordinator("qwen-omni-realtime");
    const fresh = reloaded.apply({
      active: false,
      state: "error",
      provider: "qwen-omni-realtime",
      lastError: "Input data may contain inappropriate content.",
      lastErrorCode: "DataInspectionFailed",
      lastErrorRecoverable: false,
      serverInstanceId: "server-a",
      sessionGeneration: 1,
      statusRevision: 19
    });
    expect(fresh?.lastError).toBe("Input data may contain inappropriate content.");
  });

  it("keeps a WS ready state when a delayed HTTP connecting response arrives", () => {
    const coordinator = new LiveStatusCoordinator("qwen-omni-realtime");
    const ready = coordinator.apply({
      active: true,
      state: "connected",
      provider: "qwen-omni-realtime",
      serverInstanceId: "server-a",
      sessionGeneration: 2,
      statusRevision: 20
    });
    expect(ready).toMatchObject({ active: true, state: "connected" });

    const stale = coordinator.apply({
      ok: true,
      status: {
        active: true,
        state: "connecting",
        provider: "qwen-omni-realtime",
        serverInstanceId: "server-a",
        sessionGeneration: 2,
        statusRevision: 16
      }
    });
    expect(stale).toBeNull();
    expect(coordinator.status).toMatchObject({
      active: true,
      state: "connected",
      statusRevision: 20
    });
  });

  it("handles service restart by retiring the old instance and rejecting its late responses", () => {
    const coordinator = new LiveStatusCoordinator();
    expect(
      coordinator.apply({
        active: false,
        state: "error",
        lastError: "old server failure",
        serverInstanceId: "server-old",
        sessionGeneration: 7,
        statusRevision: 80
      })
    ).not.toBeNull();

    expect(
      coordinator.apply({
        active: true,
        state: "connecting",
        serverInstanceId: "server-new",
        sessionGeneration: 1,
        statusRevision: 1
      })
    ).toMatchObject({
      serverInstanceId: "server-new",
      statusRevision: 1
    });

    const lateOldResponse = coordinator.apply({
      active: false,
      state: "error",
      lastError: "old server failure",
      serverInstanceId: "server-old",
      sessionGeneration: 7,
      statusRevision: 99
    });
    expect(lateOldResponse).toBeNull();
    expect(coordinator.status).toMatchObject({
      serverInstanceId: "server-new",
      active: true,
      lastError: undefined
    });
  });

  it.each(["HTTP", "WS"])("rejects a late %s old server instance that was never seen once a newer instance is authoritative", (source) => {
    const coordinator = new LiveStatusCoordinator();
    const authoritative = coordinator.apply({
      active: true,
      state: "connected",
      serverInstanceId: "server-new",
      serverStartedAt: 2000,
      sessionGeneration: 1,
      statusRevision: 1
    });
    expect(authoritative).toMatchObject({
      serverInstanceId: "server-new",
      active: true
    });

    const oldStatus = {
      active: false,
      state: "error",
      lastError: "stale old server",
      serverInstanceId: "server-old-never-seen",
      serverStartedAt: 1000,
      sessionGeneration: 7,
      statusRevision: 999
    };
    const unseenOld = coordinator.apply(source === "HTTP" ? { ok: true, status: oldStatus } : oldStatus);
    expect(unseenOld).toBeNull();
    expect(coordinator.status).toMatchObject({
      serverInstanceId: "server-new",
      active: true,
      lastError: undefined
    });

    // An unversioned unknown instance cannot beat an ordered authoritative instance either.
    expect(
      coordinator.apply({
        active: false,
        state: "idle",
        serverInstanceId: "server-ancient",
        sessionGeneration: 99,
        statusRevision: 1000
      })
    ).toBeNull();

    // A genuinely newer server instance is still accepted and retires the previous one.
    expect(
      coordinator.apply({
        active: true,
        state: "connecting",
        serverInstanceId: "server-next",
        serverStartedAt: 3000,
        sessionGeneration: 1,
        statusRevision: 1
      })
    ).toMatchObject({ serverInstanceId: "server-next" });
    expect(
      coordinator.apply({
        active: false,
        state: "error",
        serverInstanceId: "server-new",
        serverStartedAt: 2000,
        sessionGeneration: 2,
        statusRevision: 500
      })
    ).toBeNull();
    expect(coordinator.status).toMatchObject({
      serverInstanceId: "server-next",
      active: true
    });
  });

  it("blocks active snapshots during stop and clears the barrier only on an accepted inactive snapshot", () => {
    const coordinator = new LiveStatusCoordinator();
    coordinator.apply({
      active: true,
      state: "connected",
      serverInstanceId: "server-a",
      sessionGeneration: 1,
      statusRevision: 10
    });
    coordinator.beginStop();
    expect(
      coordinator.apply({
        active: true,
        state: "connected",
        serverInstanceId: "server-a",
        sessionGeneration: 1,
        statusRevision: 11
      })
    ).toBeNull();

    expect(
      coordinator.apply({
        active: false,
        state: "idle",
        serverInstanceId: "server-a",
        sessionGeneration: 1,
        statusRevision: 12
      })
    ).toMatchObject({ active: false, phase: "idle" });

    expect(
      coordinator.apply({
        active: true,
        state: "connected",
        serverInstanceId: "server-a",
        sessionGeneration: 1,
        statusRevision: 11
      })
    ).toBeNull();
    expect(
      coordinator.apply({
        active: true,
        state: "connected",
        serverInstanceId: "server-a",
        sessionGeneration: 2,
        statusRevision: 13
      })
    ).toMatchObject({ active: true, sessionGeneration: 2 });
  });

  it("force-inactivates live.stopped while retaining ordering metadata", () => {
    const coordinator = new LiveStatusCoordinator();
    coordinator.apply({
      active: true,
      state: "connected",
      serverInstanceId: "server-a",
      sessionGeneration: 3,
      statusRevision: 30
    });
    const stopped = coordinator.apply(
      {
        active: true,
        state: "connected",
        serverInstanceId: "server-a",
        sessionGeneration: 3,
        statusRevision: 31
      },
      { forceInactive: true }
    );
    expect(stopped).toMatchObject({
      active: false,
      phase: "idle",
      serverInstanceId: "server-a",
      sessionGeneration: 3,
      statusRevision: 31
    });
  });
});

describe("WebMicController ownership and resource release", () => {
  it("stops a late permission stream after stop and never sends a mic-enable request", async () => {
    const latePermission = createDeferred<BrowserMediaStreamLike>();
    const stream = createMockStream(2);
    const sendWs = vi.fn();
    const fetchMock = vi.fn();
    const createAudioContext = vi.fn(() => createMockAudioContext().context);
    const activeChanges: boolean[] = [];
    const controller = new WebMicController({
      getUserMedia: () => latePermission.promise,
      createAudioContext,
      sendWs,
      fetch: fetchMock,
      onActiveChange: (active) => activeChanges.push(active)
    });

    const startPromise = controller.start({
      language: "en-US",
      sessionGeneration: 5
    });
    controller.invalidate({ notifyBackend: true });
    latePermission.resolve(stream);
    await expect(startPromise).resolves.toBe(false);

    expect(stream.tracks.map((track) => track.stopCalls)).toEqual([1, 1]);
    expect(createAudioContext).not.toHaveBeenCalled();
    expect(sendWs).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(activeChanges).toEqual([]);
    expect(controller.active).toBe(false);
    expect(controller.pending).toBe(false);
  });

  it("releases tracks synchronously during an in-flight mic-enable request and revalidates after it resolves", async () => {
    const stream = createMockStream(2);
    const audio = createMockAudioContext();
    const micResponse = createDeferred<{ ok: boolean; status: number }>();
    const sendWs = vi.fn();
    const fetchMock = vi.fn(
      (_input: string, _init?: RequestInit) => micResponse.promise
    );
    const activeChanges: boolean[] = [];
    const controller = new WebMicController({
      getUserMedia: async () => stream,
      createAudioContext: () => audio.context,
      sendWs,
      fetch: fetchMock,
      encodeAudio: () => "U1lOVEg=",
      onActiveChange: (active) => activeChanges.push(active)
    });

    const startPromise = controller.start({
      language: "zh-CN",
      sessionGeneration: 6
    });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(sendWs).toHaveBeenCalledWith(
      "input.audio.start",
      expect.objectContaining({ sessionGeneration: 6, sampleRateHz: 16000 })
    );
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toMatchObject({
      enabled: true,
      sessionGeneration: 6
    });
    const inFlightSignal = fetchMock.mock.calls[0]?.[1]?.signal as AbortSignal | undefined;
    expect(inFlightSignal).toBeDefined();
    expect(inFlightSignal?.aborted).toBe(false);

    controller.invalidate({ notifyBackend: true });
    expect(inFlightSignal?.aborted).toBe(true);
    expect(stream.tracks.map((track) => track.stopCalls)).toEqual([1, 1]);
    expect(audio.context.closeCalls).toBe(1);
    expect(audio.source.disconnectCalls).toBe(1);
    expect(audio.processor.disconnectCalls).toBe(1);
    expect(audio.processor.onaudioprocess).toBeNull();

    micResponse.resolve({ ok: true, status: 200 });
    await expect(startPromise).resolves.toBe(false);
    expect(activeChanges).toEqual([]);
    expect(controller.active).toBe(false);
    expect(sendWs).not.toHaveBeenCalledWith("input.audio.append", expect.anything());
    expect(sendWs).toHaveBeenCalledWith("input.audio.stop", { sessionGeneration: 6 });
  });

  it("releases an already active microphone and blocks stale audio callbacks on terminal invalidation", async () => {
    const stream = createMockStream(2);
    const audio = createMockAudioContext();
    const sendWs = vi.fn();
    const fetchMock = vi.fn(async () => ({ ok: true, status: 200 }));
    const activeChanges: boolean[] = [];
    const controller = new WebMicController({
      getUserMedia: async () => stream,
      createAudioContext: () => audio.context,
      sendWs,
      fetch: fetchMock,
      encodeAudio: () => "U1lOVEg=",
      onActiveChange: (active) => activeChanges.push(active)
    });

    await expect(
      controller.start({ language: "zh-CN", sessionGeneration: 9 })
    ).resolves.toBe(true);
    expect(activeChanges).toEqual([true]);
    expect(controller.active).toBe(true);
    const staleHandler = audio.processor.onaudioprocess;
    expect(staleHandler).not.toBeNull();

    controller.invalidate({ notifyBackend: false });
    expect(stream.tracks.map((track) => track.stopCalls)).toEqual([1, 1]);
    expect(audio.context.closeCalls).toBe(1);
    expect(audio.source.disconnectCalls).toBe(1);
    expect(audio.processor.disconnectCalls).toBe(1);
    expect(activeChanges).toEqual([true, false]);
    expect(controller.active).toBe(false);

    staleHandler?.({
      inputBuffer: {
        getChannelData: () => new Float32Array([0.1, 0.2])
      }
    });
    expect(sendWs).not.toHaveBeenCalledWith("input.audio.append", expect.anything());
  });

  it("does not let a late old-session permission affect a new session's microphone", async () => {
    const firstPermission = createDeferred<BrowserMediaStreamLike>();
    const firstStream = createMockStream(1);
    const secondStream = createMockStream(1);
    const audio = createMockAudioContext();
    const sendWs = vi.fn();
    const fetchMock = vi.fn(async () => ({ ok: true, status: 200 }));
    const controller = new WebMicController({
      getUserMedia: vi
        .fn()
        .mockReturnValueOnce(firstPermission.promise)
        .mockResolvedValueOnce(secondStream),
      createAudioContext: () => audio.context,
      sendWs,
      fetch: fetchMock,
      encodeAudio: () => "U1lOVEg="
    });

    const firstStart = controller.start({
      language: "zh-CN",
      sessionGeneration: 1
    });
    controller.invalidate({ notifyBackend: false });
    const secondStart = controller.start({
      language: "zh-CN",
      sessionGeneration: 2
    });
    await expect(secondStart).resolves.toBe(true);
    expect(controller.active).toBe(true);

    firstPermission.resolve(firstStream);
    await expect(firstStart).resolves.toBe(false);
    expect(firstStream.tracks[0].stopCalls).toBe(1);
    expect(secondStream.tracks[0].stopCalls).toBe(0);
    expect(controller.active).toBe(true);
    expect(sendWs.mock.calls.filter(([type]) => type === "input.audio.start")).toEqual([
      [
        "input.audio.start",
        expect.objectContaining({ sessionGeneration: 2, sampleRateHz: 16000 })
      ]
    ]);

    const handler = audio.processor.onaudioprocess;
    handler?.({
      inputBuffer: {
        getChannelData: () => new Float32Array([0.25, -0.25])
      }
    });
    expect(sendWs).toHaveBeenCalledWith(
      "input.audio.append",
      expect.objectContaining({ sessionGeneration: 2, sampleRateHz: 16000 })
    );
  });

  it("releases resources and stays inactive when the mic-enable endpoint rejects the session", async () => {
    const stream = createMockStream(1);
    const audio = createMockAudioContext();
    const fetchMock = vi.fn(async () => ({ ok: false, status: 409 }));
    const sendWs = vi.fn();
    const controller = new WebMicController({
      getUserMedia: async () => stream,
      createAudioContext: () => audio.context,
      sendWs,
      fetch: fetchMock,
      onActiveChange: () => {}
    });

    await expect(
      controller.start({ language: "en-US", sessionGeneration: 3 })
    ).resolves.toBe(false);
    expect(stream.tracks[0].stopCalls).toBe(1);
    expect(audio.context.closeCalls).toBe(1);
    expect(audio.processor.onaudioprocess).toBeNull();
    expect(controller.active).toBe(false);
  });

  it("allows a clean retry after permission denial", async () => {
    const stream = createMockStream(1);
    const audio = createMockAudioContext();
    const notice = vi.fn();
    const getUserMedia = vi
      .fn()
      .mockRejectedValueOnce(new Error("denied"))
      .mockResolvedValueOnce(stream);
    const controller = new WebMicController({
      getUserMedia,
      createAudioContext: () => audio.context,
      fetch: async () => ({ ok: true, status: 200 }),
      sendWs: () => {},
      onNotice: notice
    });

    await expect(controller.start({ sessionGeneration: 1 })).resolves.toBe(false);
    expect(notice).toHaveBeenCalledWith("denied");
    await expect(controller.start({ sessionGeneration: 2 })).resolves.toBe(true);
    expect(controller.active).toBe(true);
    expect(stream.tracks[0].stopCalls).toBe(0);
  });
});
