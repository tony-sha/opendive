export interface LiveStatusOrdering {
  serverInstanceId?: string;
  serverStartedAt?: number;
  sessionGeneration?: number;
  statusRevision?: number;
}

function cleanInstanceId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/**
 * Orders browser-side status snapshots by server instance, live session, and
 * status revision. Server restarts retire the previous instance so in-flight
 * responses from the old process cannot overwrite the new server state.
 */
export class LiveStatusOrderTracker {
  private instanceId?: string;
  private instanceStartedAt?: number;
  private generation?: number;
  private revision?: number;
  private readonly retiredInstances = new Set<string>();
  private stopBarrier = false;
  private acceptedCount = 0;

  beginStop(): void {
    this.stopBarrier = true;
  }

  clearStopBarrier(): void {
    this.stopBarrier = false;
  }

  get hasStopBarrier(): boolean {
    return this.stopBarrier;
  }

  get acceptedSnapshots(): number {
    return this.acceptedCount;
  }

  accept(
    incoming: LiveStatusOrdering & {
      active: boolean;
    }
  ): boolean {
    const instance = cleanInstanceId(incoming.serverInstanceId);
    if (instance && this.retiredInstances.has(instance)) {
      return false;
    }
    if (this.stopBarrier && incoming.active) {
      return false;
    }

    const incomingGeneration = finiteNumber(incoming.sessionGeneration);
    const incomingRevision = finiteNumber(incoming.statusRevision);
    const incomingStartedAt = finiteNumber(incoming.serverStartedAt);
    const hasIncomingVersion =
      instance !== undefined ||
      incomingStartedAt !== undefined ||
      incomingGeneration !== undefined ||
      incomingRevision !== undefined;
    const hasCurrentVersion =
      this.instanceId !== undefined ||
      this.instanceStartedAt !== undefined ||
      this.generation !== undefined ||
      this.revision !== undefined;

    if (!hasIncomingVersion) {
      if (hasCurrentVersion) {
        return false;
      }
    } else if (instance && !this.instanceId) {
      this.instanceId = instance;
      this.instanceStartedAt = incomingStartedAt;
      this.generation = incomingGeneration;
      this.revision = incomingRevision;
    } else if (instance && this.instanceId && instance !== this.instanceId) {
      const incomingIsNewer = this.isDifferentInstanceNewer(incomingStartedAt);
      if (!incomingIsNewer) {
        return false;
      }
      this.retiredInstances.add(this.instanceId);
      this.instanceId = instance;
      this.instanceStartedAt = incomingStartedAt;
      this.generation = incomingGeneration;
      this.revision = incomingRevision;
    } else {
      if (
        instance === this.instanceId &&
        incomingStartedAt !== undefined &&
        this.instanceStartedAt === undefined
      ) {
        this.instanceStartedAt = incomingStartedAt;
      }
      if (incomingGeneration !== undefined && this.generation !== undefined) {
        if (incomingGeneration < this.generation) {
          return false;
        }
        if (incomingGeneration > this.generation) {
          this.generation = incomingGeneration;
          this.revision = incomingRevision;
        } else if (incomingRevision !== undefined && this.revision !== undefined) {
          if (incomingRevision < this.revision) {
            return false;
          }
          if (incomingRevision > this.revision) {
            this.revision = incomingRevision;
          }
        } else if (incomingRevision !== undefined) {
          this.revision = incomingRevision;
        }
      } else if (
        incomingRevision !== undefined &&
        this.revision !== undefined
      ) {
        if (incomingRevision < this.revision) {
          return false;
        }
        if (incomingRevision > this.revision) {
          this.revision = incomingRevision;
        }
      } else if (incomingRevision !== undefined && this.revision === undefined) {
        this.revision = incomingRevision;
      }

      if (incomingGeneration !== undefined && this.generation === undefined) {
        this.generation = incomingGeneration;
      }
      if (instance && this.instanceId === undefined) {
        this.instanceId = instance;
      }
    }

    if (this.stopBarrier && !incoming.active) {
      this.stopBarrier = false;
    }
    this.acceptedCount += 1;
    return true;
  }

  private isDifferentInstanceNewer(incomingStartedAt?: number): boolean {
    if (incomingStartedAt !== undefined && this.instanceStartedAt !== undefined) {
      return incomingStartedAt > this.instanceStartedAt;
    }
    if (incomingStartedAt !== undefined) {
      return true;
    }
    if (this.instanceStartedAt !== undefined) {
      return false;
    }
    return true;
  }
}

export interface BrowserMediaTrackLike {
  stop(): void;
}

export interface BrowserMediaStreamLike {
  getTracks(): BrowserMediaTrackLike[];
}

export interface BrowserAudioNodeLike {
  connect(...args: unknown[]): unknown;
  disconnect(): void;
}

export interface BrowserScriptProcessorLike extends BrowserAudioNodeLike {
  onaudioprocess:
    | ((event: {
        inputBuffer: {
          getChannelData(channel: number): Float32Array;
        };
      }) => void)
    | null;
}

export interface BrowserAudioContextLike {
  sampleRate: number;
  destination: unknown;
  createMediaStreamSource(stream: BrowserMediaStreamLike): BrowserAudioNodeLike;
  createScriptProcessor(
    bufferSize: number,
    inputChannels: number,
    outputChannels: number
  ): BrowserScriptProcessorLike;
  close(): Promise<void> | void;
}

export interface WebMicResponseLike {
  ok?: boolean;
  status?: number;
}

export interface WebMicControllerOptions {
  getUserMedia?: (
    constraints: MediaStreamConstraints
  ) => Promise<BrowserMediaStreamLike>;
  createAudioContext?: () => BrowserAudioContextLike;
  encodeAudio?: (input: Float32Array, fromRate: number, toRate?: number) => string;
  sendWs?: (type: string, data?: Record<string, unknown>) => void;
  fetch?: (
    input: string,
    init?: RequestInit
  ) => Promise<WebMicResponseLike | unknown>;
  onActiveChange?: (active: boolean) => void;
  onNotice?: (message: string) => void;
}

interface MicResources {
  stream: BrowserMediaStreamLike;
  audioContext: BrowserAudioContextLike;
  source: BrowserAudioNodeLike;
  processor: BrowserScriptProcessorLike;
  abortController: AbortController;
  sessionGeneration?: number;
  notifiedStart: boolean;
  active: boolean;
  released: boolean;
}

function stopStream(stream: BrowserMediaStreamLike | null | undefined): void {
  if (!stream) return;
  let tracks: BrowserMediaTrackLike[] = [];
  try {
    tracks = stream.getTracks();
  } catch {
    tracks = [];
  }
  for (const track of tracks) {
    try {
      track.stop();
    } catch {
      // Ignore already stopped tracks
    }
  }
}

function closeAudioContext(context: BrowserAudioContextLike | null | undefined): void {
  if (!context) return;
  try {
    void Promise.resolve(context.close()).catch(() => {});
  } catch {
    // Ignore already closed contexts
  }
}

function disconnectNode(node: BrowserAudioNodeLike | null | undefined): void {
  if (!node) return;
  try {
    node.disconnect();
  } catch {
    // Ignore already disconnected nodes
  }
}

export function encodeFloat32ResampledToPcm16Base64(
  input: Float32Array,
  fromRate: number,
  toRate = 16000
): string {
  const ratio = fromRate / toRate;
  const outLength = Math.max(1, Math.floor(input.length / ratio));
  const buf = new ArrayBuffer(outLength * 2);
  const view = new DataView(buf);
  for (let index = 0; index < outLength; index += 1) {
    const pos = index * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const s0 = input[idx] ?? 0;
    const s1 = idx + 1 < input.length ? input[idx + 1] : s0;
    const sample = Math.max(-1, Math.min(1, s0 + (s1 - s0) * frac));
    view.setInt16(index * 2, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
  }
  const bytes = new Uint8Array(buf);
  let binary = "";
  for (let index = 0; index < bytes.length; index += 1) {
    binary += String.fromCharCode(bytes[index]);
  }
  return btoa(binary);
}

/**
 * Owns browser microphone tracks, MediaStreamSource, ScriptProcessor, and the
 * capture AudioContext. Every await is followed by an ownership check and
 * invalidation synchronously releases all resources before notifying anyone.
 */
export class WebMicController {
  private readonly options: WebMicControllerOptions;
  private resources: MicResources | null = null;
  private attempt = 0;
  private starting = false;

  constructor(options: WebMicControllerOptions = {}) {
    this.options = options;
  }

  get active(): boolean {
    return Boolean(this.resources?.active && !this.resources.released);
  }

  get pending(): boolean {
    return this.starting;
  }

  async start(opts: {
    sessionGeneration?: number;
    language?: string;
  } = {}): Promise<boolean> {
    if (this.resources || this.starting) return false;
    const attempt = ++this.attempt;
    const isCurrent = () => attempt === this.attempt;
    const sessionGeneration = finiteNumber(opts.sessionGeneration);
    this.starting = true;

    const getUserMedia =
      this.options.getUserMedia ??
      (typeof navigator !== "undefined" && navigator.mediaDevices?.getUserMedia
        ? navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices)
        : undefined);
    if (!getUserMedia) {
      this.starting = false;
      this.options.onNotice?.("Browser audio input unavailable");
      return false;
    }

    let stream: BrowserMediaStreamLike | null = null;
    let audioContext: BrowserAudioContextLike | null = null;
    let source: BrowserAudioNodeLike | null = null;
    let processor: BrowserScriptProcessorLike | null = null;

    try {
      stream = await getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true
        }
      });
      if (!isCurrent()) {
        stopStream(stream);
        return false;
      }

      const createAudioContext =
        this.options.createAudioContext ??
        (() => {
          if (typeof window === "undefined") {
            throw new Error("AudioContext unavailable");
          }
          const Ctx =
            window.AudioContext ||
            (window as unknown as { webkitAudioContext?: typeof AudioContext })
              .webkitAudioContext;
          if (!Ctx) throw new Error("AudioContext unavailable");
          return new Ctx() as unknown as BrowserAudioContextLike;
        });
      const ctx = createAudioContext();
      audioContext = ctx;
      if (!isCurrent()) {
        stopStream(stream);
        closeAudioContext(ctx);
        return false;
      }
      source = ctx.createMediaStreamSource(stream);
      processor = ctx.createScriptProcessor(4096, 1, 1);
      const abortController = new AbortController();
      const resources: MicResources = {
        stream,
        audioContext: ctx,
        source,
        processor,
        abortController,
        sessionGeneration,
        notifiedStart: false,
        active: false,
        released: false
      };
      this.resources = resources;
      this.starting = false;

      if (!isCurrent()) {
        this.releaseResources(resources);
        return false;
      }

      this.options.sendWs?.("input.audio.start", {
        ...(opts.language ? { language: opts.language } : {}),
        sampleRateHz: 16000,
        ...(sessionGeneration !== undefined ? { sessionGeneration } : {})
      });
      resources.notifiedStart = true;

      const micResponse = await this.postMicState(
        true,
        sessionGeneration,
        abortController.signal
      ).catch(() => null);
      if (!isCurrent() || resources.released) {
        this.releaseResources(resources);
        return false;
      }
      if (micResponse && micResponse.ok === false) {
        this.releaseResources(resources);
        return false;
      }

      const encodeAudio =
        this.options.encodeAudio ?? encodeFloat32ResampledToPcm16Base64;
      processor.onaudioprocess = (event) => {
        if (!isCurrent() || this.resources !== resources || !resources.active) {
          return;
        }
        const input = event.inputBuffer.getChannelData(0);
        const encoded = encodeAudio(input, ctx.sampleRate, 16000);
        if (!encoded) return;
        if (this.options.sendWs) {
          this.options.sendWs("input.audio.append", {
            audio: encoded,
            sampleRateHz: 16000,
            ...(sessionGeneration !== undefined ? { sessionGeneration } : {})
          });
        } else {
          void this.options
            .fetch?.("/api/live/audio", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                audio: encoded,
                sampleRateHz: 16000,
                ...(sessionGeneration !== undefined ? { sessionGeneration } : {})
              })
            })
            ?.catch(() => {});
        }
      };
      source.connect(processor);
      processor.connect(ctx.destination);
      resources.active = true;
      this.options.onActiveChange?.(true);
      return true;
    } catch (error) {
      stopStream(stream);
      disconnectNode(source);
      disconnectNode(processor);
      closeAudioContext(audioContext);
      if (this.resources && this.resources.stream === stream) {
        this.resources.released = true;
        this.resources = null;
      }
      if (isCurrent()) {
        this.starting = false;
        this.options.onNotice?.(
          error instanceof Error ? error.message : "Failed to start microphone"
        );
      }
      return false;
    }
  }

  invalidate(opts: { notifyBackend?: boolean } = {}): void {
    const resources = this.resources;
    this.attempt += 1;
    this.starting = false;
    this.resources = null;
    if (resources) {
      const shouldNotify =
        opts.notifyBackend === true &&
        (resources.notifiedStart || resources.active);
      const generation = resources.sessionGeneration;
      this.releaseResources(resources);
      if (shouldNotify) {
        this.options.sendWs?.(
          "input.audio.stop",
          generation !== undefined ? { sessionGeneration: generation } : {}
        );
        void this.postMicState(false, generation).catch(() => {});
      }
    }
  }

  private releaseResources(resources: MicResources): void {
    if (resources.released) return;
    resources.released = true;
    try {
      resources.abortController.abort();
    } catch {
      // Ignore already aborted controllers
    }
    resources.processor.onaudioprocess = null;
    disconnectNode(resources.processor);
    disconnectNode(resources.source);
    stopStream(resources.stream);
    closeAudioContext(resources.audioContext);
    if (this.resources === resources) {
      this.resources = null;
    }
    if (resources.active) {
      resources.active = false;
      this.options.onActiveChange?.(false);
    }
  }

  private async postMicState(
    enabled: boolean,
    sessionGeneration?: number,
    signal?: AbortSignal
  ): Promise<WebMicResponseLike | null> {
    const fetchImpl =
      this.options.fetch ??
      (typeof fetch !== "undefined" ? fetch.bind(globalThis) : undefined);
    if (!fetchImpl) return null;
    return (await fetchImpl("/api/live/mic", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        enabled,
        ...(sessionGeneration !== undefined ? { sessionGeneration } : {})
      }),
      ...(signal ? { signal } : {})
    })) as WebMicResponseLike | null;
  }
}
